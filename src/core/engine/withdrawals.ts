// Withdrawals: a decommit in the head, or a transaction on L1 for orders that got there
// when the head closed. The head takes one thing at a time (spec §3.1, §6).

import type { WithdrawOrder } from '../../ports.ts';
import { readOrder } from '../contract.ts';
import { msToSlot, refOf, type Utxo } from '../ledger.ts';
import { BATCH_SIZE, selectWithdrawals, WINDOW_MS, type WithdrawalRules } from '../select.ts';
import type { Job, JobOrder } from '../store.ts';
import { buildHeadWithdraw, buildL1Withdraw, type OrderUtxo } from '../tx/batch.ts';
import { available, giveBack, spend } from './budget.ts';
import { headBusy } from './deposits.ts';
import {
  brokenOrders,
  buildWhatFits,
  close,
  EXPIRY_MARGIN_SLOTS,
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
/** The upper bound of a withdrawal batch, on L1 and in the head. */
const WITHDRAW_VALID_SLOTS = 60;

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

/**
 * For a batch that was not paid out: the orders go back to waiting, those their owner took
 * back are cancelled, and the batch does not count against the budget.
 */
function released(engine: Engine, job: Job, present: ReadonlySet<string>): void {
  engine.store.atomic(() => {
    giveBack(engine, job.kind === 'withdraw-l1' ? 'l1' : 'decommit');
    for (const o of job.data.orders ?? []) {
      engine.store.setStatus(o.ref, present.has(o.ref) ? 'waiting' : 'cancelled', { seen: true });
    }
    close(engine, job, 'failed');
  });
  engine.events.refused.delete(job.txId);
}

/** Sends a stored decommit; whether the node took or refused it is kept with it. */
async function decommit(engine: Engine, job: Job): Promise<void> {
  if (!holdsLease(engine)) return;
  // Stored as sent before the request: a restart then knows the node may have it.
  job.sentAt = engine.now();
  engine.store.saveJob(job);
  const answer = await engine.head.decommit(job.cbor);
  engine.log('info', 'decommit', { txId: job.txId, ok: answer.ok ? 1 : 0 });
  if (answer.ok || /AlreadyInFlight/.test(answer.reason)) job.data.accepted = true;
  else job.data.refused = true;
  engine.store.saveJob(job);
}

/** Past its upper bound, with a margin: the head can no longer apply it, nor anybody replay it. */
const lapsed = (world: World, job: Job): boolean => world.tipSlot > job.validTo! + EXPIRY_MARGIN_SLOTS;

async function followHeadWithdrawal(engine: Engine, world: World, job: Job): Promise<void> {
  if (world.head.status === 'Unreachable') return;
  if (world.head.status !== 'Open') {
    // What was not paid out comes to L1 with the fanout and is paid there.
    for (const o of job.data.orders ?? []) engine.store.setStatus(o.ref, 'waiting');
    return close(engine, job, 'failed');
  }
  if (!world.snapshot) return;
  const present = new Set(world.snapshot.map(refOf));
  const total = job.data.orders?.length ?? 0;
  const left = (job.data.orders ?? []).filter((o) => present.has(o.ref)).length;
  const finalized = job.sentAt !== null && engine.events.decommitFinalizedAt > job.sentAt;
  const refusal = engine.events.refused.get(job.txId);
  engine.events.refused.delete(job.txId);
  if (refusal !== undefined && !/AlreadyInFlight/.test(refusal)) {
    job.data.refused = true;
    engine.store.saveJob(job);
  }
  const refused = job.data.refused === true && job.data.accepted !== true;

  if (left === 0) {
    if (finalized) return paidOut(engine, job);
    // Refused, and the orders gone all the same: somebody sent the signed transaction as an
    // ordinary one in the head, which pays the players there.
    if (refused) {
      if (lapsed(world, job)) released(engine, job, present);
      return;
    }
    // Gone from the snapshot: paid out once the node says the money is on L1.
    if (engine.now() - (job.sentAt ?? job.createdAt) > DECOMMIT_GRACE_MS) paidOut(engine, job);
    return;
  }
  // An order was taken back by its owner: this transaction can no longer apply.
  if (left < total) return released(engine, job, present);
  // A refused one is out in the open until it lapses; only then are the orders free.
  if (lapsed(world, job)) return released(engine, job, present);

  const unanswered = !job.data.accepted && !job.data.refused;
  if (unanswered && engine.now() - (job.sentAt ?? 0) >= RESEND_MS && !headBusy(engine, world.pendingDeposits ?? [])) {
    await decommit(engine, job);
  }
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
  excluded: new Set([...excluded, ...brokenOrders(engine)]),
  since: (ref) => engine.store.transferByRef(ref)?.createdAt ?? engine.now(),
});

export async function startHeadWithdrawal(engine: Engine, world: World): Promise<void> {
  const { head, snapshot } = world;
  if (head.status !== 'Open' || !head.synced || !snapshot) return;
  if (!world.pendingDeposits || !world.headParams) return;
  if (engine.store.openJobs('withdraw-head').length || headBusy(engine, world.pendingDeposits)) return;
  const waiting = withdrawOrders(snapshot.filter((u) => u.address === engine.script.address));
  const budget = available(engine, 'decommit');
  warn(
    engine,
    'withdrawal-queue',
    budget < 1 && waiting.length > BATCH_SIZE
      ? `${waiting.length} withdrawals are waiting; the head's budget of decommits is used up`
      : null,
  );
  if (budget < 1) return;

  const excluded = new Set(engine.store.sentCancels().map((c) => c.ref));
  const now = engine.now();
  const chosen = selectWithdrawals(waiting, {
    ...rules(engine, world, excluded),
    // Anybody can write an order into the head, so the limit is applied here too.
    quota: (owner) => engine.settings.withdrawalsPerDay - engine.store.picksSince(owner, now - WINDOW_MS),
    counted: (ref) => engine.store.picked(ref),
  });
  if (!chosen.length) return;

  // Outputs of a deposit not yet final are listed and cannot be spent.
  const unripe = new Set(engine.store.openJobs('deposit').flatMap((j) => (j.data.orders ?? []).map((o) => o.head)));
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

  const params = world.headParams;
  const validTo = Math.max(world.tipSlot, msToSlot(engine.now())) + WITHDRAW_VALID_SLOTS;
  const built = buildWhatFits(engine, chosen, (orders: OrderUtxo<WithdrawOrder>[]) =>
    buildHeadWithdraw({ script: engine.script, params, batcher: engine.batcher.keyHash, orders, collateral, validTo }),
  );
  if (!built || !holdsLease(engine)) return;
  const orders = jobOrders(built.used);
  const job = engine.store.atomic(() => {
    spend(engine, 'decommit');
    for (const o of orders) {
      engine.store.pick(o.ref, o.owner);
      engine.store.setStatus(o.ref, 'batched', { seen: true });
    }
    return engine.store.addJob({
      txId: built.tx.txId,
      kind: 'withdraw-head',
      cbor: engine.batcher.sign(built.tx.cbor),
      validTo,
      data: { orders },
    });
  });
  await decommit(engine, job);
}

export async function startL1Withdrawal(engine: Engine, world: World, referenceScript: Utxo): Promise<void> {
  if (engine.store.openJobs('withdraw-l1').length || available(engine, 'l1') < 1) return;
  const excluded = inFlight(engine);
  for (const cancel of engine.store.sentCancels()) excluded.add(cancel.ref);
  const chosen = selectWithdrawals(withdrawOrders(world.script), rules(engine, world, excluded));
  if (!chosen.length) return;
  const wallet = feeWallet(engine, world);
  if (!wallet.funds.length) return;
  const validTo = Math.max(world.tipSlot, msToSlot(engine.now())) + WITHDRAW_VALID_SLOTS;
  const built = buildWhatFits(engine, chosen, (orders: OrderUtxo<WithdrawOrder>[]) =>
    buildL1Withdraw({ referenceScript, params: world.params, wallet, orders, validTo }),
  );
  if (!built || !holdsLease(engine)) return;
  const orders = jobOrders(built.used);
  const job = engine.store.atomic(() => {
    spend(engine, 'l1');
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
