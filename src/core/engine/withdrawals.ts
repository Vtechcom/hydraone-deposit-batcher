// Withdrawals: a decommit in the head, or a transaction on L1 for orders that got there
// when the head closed. The head takes one thing at a time (spec §3.1, §6).

import type { WithdrawOrder } from '../../ports.ts';
import { readOrder } from '../contract.ts';
import { ScriptFailed } from '../evaluate.ts';
import { msToSlot, refOf, type Utxo } from '../ledger.ts';
import { selectWithdrawals, WINDOW_MS, type WithdrawalRules } from '../select.ts';
import type { Job, JobOrder } from '../store.ts';
import { TxTooLarge } from '../tx/build.ts';
import { buildHeadWithdraw, buildL1Withdraw, type OrderUtxo } from '../tx/batch.ts';
import { headBusy } from './deposits.ts';
import {
  close,
  feeWallet,
  holdsLease,
  inFlight,
  RESEND_MS,
  send,
  settle,
  warn,
  type Engine,
  type World,
} from './context.ts';

/** A finalization missed, as after a restart: the orders have been gone this long. */
const DECOMMIT_GRACE_MS = 5 * 60 * 1000;
/** A request the node took and never acted on is made again. */
const DECOMMIT_RETRY_MS = 10 * 60 * 1000;
const L1_VALID_SLOTS = 180;

const withdrawOrders = (utxos: Utxo[]): OrderUtxo<WithdrawOrder>[] =>
  utxos.flatMap((utxo) => {
    const order = readOrder(utxo.datum);
    return order?.kind === 'withdraw' ? [{ utxo, order }] : [];
  });

const jobOrders = (orders: OrderUtxo<WithdrawOrder>[]): JobOrder[] =>
  orders.map((o) => ({
    ref: refOf(o.utxo),
    owner: o.order.owner,
    recipient: o.order.recipient,
    amount: String(o.utxo.lovelace),
    fee: '0',
  }));

function paidOut(engine: Engine, job: Job): void {
  engine.store.atomic(() => {
    for (const o of job.data.orders ?? []) {
      const taken = engine.store.cancelOf(o.ref);
      engine.store.setStatus(o.ref, taken ? 'cancelled' : 'done', { seen: true });
    }
    close(engine, job, 'done');
  });
  engine.events.refused.delete(job.txId);
}

/** The orders go back to waiting; those their owner took back are cancelled. */
function released(engine: Engine, job: Job, present: ReadonlySet<string>): void {
  engine.store.atomic(() => {
    for (const o of job.data.orders ?? []) {
      engine.store.setStatus(o.ref, present.has(o.ref) ? 'waiting' : 'cancelled', { seen: true });
    }
    close(engine, job, 'failed');
  });
  engine.events.refused.delete(job.txId);
}

async function decommit(engine: Engine, job: Job): Promise<string | null> {
  if (!holdsLease(engine)) return null;
  // Stored as sent before the request: a restart then knows the node may have it.
  job.sentAt = engine.now();
  job.data.blocked = false;
  engine.store.saveJob(job);
  const answer = await engine.head.decommit(job.cbor);
  engine.log('info', 'decommit', { txId: job.txId, ok: answer.ok ? 1 : 0 });
  if (answer.ok || /AlreadyInFlight/.test(answer.reason)) {
    job.data.accepted = true;
    engine.store.saveJob(job);
    return null;
  }
  return answer.reason;
}

async function followHeadWithdrawal(engine: Engine, world: World, job: Job): Promise<void> {
  if (world.head.status === 'Unreachable') return;
  if (world.head.status !== 'Open') {
    // What was not paid out comes to L1 with the fanout and is paid there.
    for (const o of job.data.orders ?? []) engine.store.setStatus(o.ref, 'waiting');
    return close(engine, job, 'failed');
  }
  if (!world.snapshot) return;
  const present = new Set(world.snapshot.map(refOf));
  const left = (job.data.orders ?? []).filter((o) => present.has(o.ref)).length;
  const finalized = job.sentAt !== null && engine.events.decommitFinalizedAt > job.sentAt;
  const refusal = engine.events.refused.get(job.txId);
  engine.events.refused.delete(job.txId);

  if (refusal !== undefined && /DepositInFlight/.test(refusal)) {
    job.data.blocked = true;
    job.data.accepted = false;
    engine.store.saveJob(job);
  } else if (refusal !== undefined && !/AlreadyInFlight/.test(refusal) && !job.data.accepted) {
    return released(engine, job, present);
  }

  if (left === 0) {
    // Gone from the snapshot: paid out once the node says the money is on L1.
    if (finalized || engine.now() - (job.sentAt ?? job.createdAt) > DECOMMIT_GRACE_MS) paidOut(engine, job);
    return;
  }
  // An order was taken back by its owner: this transaction can no longer apply.
  if (left < (job.data.orders?.length ?? 0)) return released(engine, job, present);

  const since = engine.now() - (job.sentAt ?? 0);
  const again = job.data.blocked
    ? !headBusy(engine) && since >= 5000
    : job.data.accepted
      ? since >= DECOMMIT_RETRY_MS
      : since >= RESEND_MS;
  if (!again || headBusy(engine)) return;
  const reason = await decommit(engine, job);
  if (reason === null) return;
  if (/DepositInFlight/.test(reason)) {
    job.data.blocked = true;
    engine.store.saveJob(job);
  } else released(engine, job, present);
}

export async function followWithdrawals(engine: Engine, world: World): Promise<void> {
  for (const job of engine.store.openJobs('withdraw-head')) await followHeadWithdrawal(engine, world, job);
  for (const job of engine.store.openJobs('withdraw-l1')) {
    const result = await settle(engine, world, job);
    if (result.state === 'onchain') paidOut(engine, job);
    else if (result.state === 'expired') released(engine, job, new Set((job.data.orders ?? []).map((o) => o.ref)));
  }
}

const rules = (engine: Engine, world: World, excluded: Set<string>): WithdrawalRules => ({
  batcher: engine.batcher.keyHash,
  coinsPerUtxoByte: world.params.coinsPerUtxoByte,
  excluded: new Set([...excluded, ...engine.broken]),
});

/** Takes as many orders as fit, and leaves out any the contract refuses on its own. */
function buildWhatFits<T>(
  engine: Engine,
  orders: OrderUtxo<WithdrawOrder>[],
  attempt: (list: OrderUtxo<WithdrawOrder>[]) => T,
): { tx: T; used: OrderUtxo<WithdrawOrder>[] } | null {
  let list = orders;
  while (list.length) {
    try {
      return { tx: attempt(list), used: list };
    } catch (error) {
      if (error instanceof TxTooLarge && list.length > 1) {
        list = list.slice(0, -1);
        continue;
      }
      if (!(error instanceof ScriptFailed)) throw error;
      const good = list.filter((o) => {
        try {
          attempt([o]);
          return true;
        } catch (alone) {
          if (!(alone instanceof ScriptFailed)) throw alone;
          engine.broken.add(refOf(o.utxo));
          engine.log('error', 'order-breaks-batch', { ref: refOf(o.utxo), reason: alone.message.slice(0, 300) });
          return false;
        }
      });
      if (good.length === list.length) throw error;
      list = good;
    }
  }
  return null;
}

export async function startHeadWithdrawal(engine: Engine, world: World): Promise<void> {
  const { head, snapshot } = world;
  if (head.status !== 'Open' || !head.synced || !snapshot) return;
  if (engine.store.openJobs('withdraw-head').length || headBusy(engine)) return;

  const excluded = new Set(engine.store.sentCancels().map((c) => c.ref));
  const now = engine.now();
  const chosen = selectWithdrawals(withdrawOrders(snapshot.filter((u) => u.address === engine.script.address)), {
    ...rules(engine, world, excluded),
    // Anybody can write an order into the head, so the limit is applied here too.
    quota: (owner) => engine.settings.withdrawalsPerDay - engine.store.picksSince(owner, now - WINDOW_MS),
    counted: (ref) => engine.store.picked(ref),
  });
  if (!chosen.length) return;

  // Outputs of a deposit not yet final are listed and cannot be spent.
  const unripe = new Set(engine.store.openJobs('deposit').flatMap((j) => (j.data.orders ?? []).map((o) => o.ref)));
  const collateral = snapshot
    .filter(
      (u) => u.address === engine.batcher.address && !u.hasAssets && u.datum === undefined && !unripe.has(refOf(u)),
    )
    .sort((a, b) => (a.lovelace < b.lovelace ? -1 : 1))[0];
  if (!collateral) {
    warn(engine, 'head-collateral', 'the batcher has no ADA in the head to put up as collateral; withdrawals wait');
    return;
  }
  warn(engine, 'head-collateral', null);

  const params = await engine.head.params();
  const built = buildWhatFits(engine, chosen, (orders) =>
    buildHeadWithdraw({ script: engine.script, params, batcher: engine.batcher.keyHash, orders, collateral }),
  );
  if (!built || !holdsLease(engine)) return;
  const orders = jobOrders(built.used);
  const job = engine.store.atomic(() => {
    for (const o of orders) {
      engine.store.pick(o.ref, o.owner);
      engine.store.setStatus(o.ref, 'batched', { seen: true });
    }
    return engine.store.addJob({
      txId: built.tx.txId,
      kind: 'withdraw-head',
      cbor: engine.batcher.sign(built.tx.cbor),
      validTo: null,
      data: { orders },
    });
  });
  const reason = await decommit(engine, job);
  if (reason === null) return;
  if (/DepositInFlight/.test(reason)) {
    job.data.blocked = true;
    engine.store.saveJob(job);
  } else released(engine, job, new Set(orders.map((o) => o.ref)));
}

export async function startL1Withdrawal(engine: Engine, world: World, referenceScript: Utxo): Promise<void> {
  if (engine.store.openJobs('withdraw-l1').length) return;
  const excluded = inFlight(engine);
  for (const cancel of engine.store.sentCancels()) excluded.add(cancel.ref);
  const chosen = selectWithdrawals(withdrawOrders(world.script), rules(engine, world, excluded));
  if (!chosen.length) return;
  const wallet = feeWallet(engine, world);
  if (!wallet.funds.length) return;
  const validTo = Math.max(world.tipSlot, msToSlot(engine.now())) + L1_VALID_SLOTS;
  const built = buildWhatFits(engine, chosen, (orders) =>
    buildL1Withdraw({ referenceScript, params: world.params, wallet, orders, validTo }),
  );
  if (!built || !holdsLease(engine)) return;
  const orders = jobOrders(built.used);
  const job = engine.store.atomic(() => {
    for (const o of orders) engine.store.setStatus(o.ref, 'batched', { seen: true });
    return engine.store.addJob({
      txId: built.tx.txId,
      kind: 'withdraw-l1',
      cbor: engine.batcher.sign(built.tx.cbor),
      validTo,
      data: { orders },
    });
  });
  await send(engine, job);
}
