// Withdrawals: a decommit in the head, or a transaction on L1 for orders that got there
// when the head closed. The head takes one thing at a time (spec §3.1, §6).

import type { WithdrawOrder } from '../../ports.ts';
import type { Params } from '../record.ts';
import { enterpriseAddress } from '../address.ts';
import { ChainUnavailable } from '../chain/api.ts';
import { readOrder } from '../contract.ts';
import { refOf, type Utxo } from '../ledger.ts';
import { BATCH_SIZE, selectWithdrawals, WINDOW_MS, type WithdrawalRules } from '../select.ts';
import type { Job, JobOrder } from '../store.ts';
import { buildHeadWithdraw, buildL1Withdraw, type OrderUtxo } from '../tx/batch.ts';
import { available, giveBack, msUntil, spend } from './budget.ts';
import { headBusy } from './deposits.ts';
import {
  brokenOrders,
  buildWhatFits,
  close,
  confirmed,
  EXPIRY_MARGIN_SLOTS,
  feeWallet,
  headIsFree,
  holdsLease,
  inFlight,
  nowSlot,
  RESEND_MS,
  reservedLovelace,
  send,
  settle,
  spendableLovelace,
  warn,
  type Engine,
  type World,
} from './context.ts';

/** With no word from the node this long after sending, L1 is searched for the payout. */
const SEARCH_AFTER_MS = 2 * 60 * 1000;
const SEARCH_EVERY_MS = 60 * 1000;
/** With no payout found this long, the batch stops holding the next one back. */
const UNPROVEN_AFTER_MS = 10 * 60 * 1000;
/** What an L1 withdrawal may cost the fee wallet. */
const L1_COST = 2_000_000n;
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
    close(engine, job, 'done', { code: 'batch-done', message: 'Paid out on L1' });
  });
  engine.events.refused.delete(job.txId);
}

const RELEASED = { code: 'batch-released', message: 'Not paid out: its orders wait again' };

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
    close(engine, job, 'failed', RELEASED);
  });
  engine.events.refused.delete(job.txId);
}

/**
 * Sends a stored decommit. The answer can only say that the node took it: a refusal in the
 * HTTP body may be of anybody's request, so it is believed only from the node's event that
 * names this transaction.
 */
async function decommit(engine: Engine, job: Job): Promise<void> {
  if (!holdsLease(engine)) return;
  const first = job.sentAt === null;
  // Stored as sent before the request: a restart then knows the node may have it.
  job.sentAt = engine.now();
  engine.store.saveJob(job);
  const txId = job.txId;
  engine.trace.did(first ? 'batch-sent' : 'batch-resent', `sent the withdrawal ${txId} to the head`, { kind: job.kind, txId }, txId);
  engine.trace.batch(txId, 'batch-sent', 'Sent to the head');
  const answer = await engine.head.decommit(job.cbor);
  // Another process may have taken over while this one waited.
  if (!holdsLease(engine)) return;
  // The node holds the request until the money is on L1, so no answer yet is the rule.
  engine.log('info', 'decommit', { txId: job.txId, answer: answer.ok ? 'ok' : answer.reason.slice(0, 80) });
  if (answer.ok) {
    job.data.accepted = true;
    engine.trace.batch(txId, 'batch-head-accepted', 'The head accepted the request');
  }
  engine.store.saveJob(job);
}

/** Past its upper bound, with a margin: the head can no longer apply it, nor anybody replay it. */
const lapsed = (world: World, job: Job): boolean => world.tipSlot > job.validTo! + EXPIRY_MARGIN_SLOTS;

/** Every order is paid by an output of its own, to its recipient and for its amount. */
function covers(outputs: readonly { address: string; lovelace: bigint }[], orders: readonly JobOrder[]): boolean {
  const left = [...outputs];
  return orders.every((o) => {
    const i = left.findIndex((x) => x.address === o.recipient && x.lovelace === BigInt(o.amount));
    if (i >= 0) left.splice(i, 1);
    return i >= 0;
  });
}

/** One payout on L1 proves one batch: two batches may pay the same players the same. */
const usedBy = (engine: Engine, l1TxId: string): string | null => engine.store.meta(`paid:${l1TxId}`);

/** The node's own word: a decrement, told after the batch was sent, that pays its orders. */
function paidByEvent(engine: Engine, job: Job): boolean {
  const orders = job.data.orders ?? [];
  const event = engine.events.decommitted.find((e) => {
    const l1 = e.outputs[0]?.txId;
    return (
      job.sentAt !== null && e.at >= job.sentAt && l1 !== undefined && !usedBy(engine, l1) && covers(e.outputs, orders)
    );
  });
  if (event) engine.store.setMeta(`paid:${event.outputs[0]!.txId}`, job.txId);
  return event !== undefined;
}

/**
 * The payout found on L1: a transaction the node's wallet paid for, made after the batch
 * was built, that pays every order of it.
 */
async function paidOnChain(engine: Engine, world: World, job: Job): Promise<boolean> {
  const key = world.head.nodeKeyHash;
  const orders = job.data.orders ?? [];
  if (!key || !orders.length) return false;
  const node = enterpriseAddress(key);
  for (const txId of await engine.chain.addressTransactions(orders[0]!.recipient, 20)) {
    const at = await engine.chain.inclusion(txId);
    if (!at) continue;
    if (at.time < job.createdAt - 10_000) break;
    const used = usedBy(engine, txId);
    if (used && used !== job.txId) continue;
    const tx = await engine.chain.transaction(txId);
    if (!tx?.inputs.some((i) => i.address === node)) continue;
    if (covers(tx.outputs, orders)) {
      engine.store.setMeta(`paid:${txId}`, job.txId);
      return true;
    }
  }
  return false;
}

/**
 * A withdrawal is paid when the money is seen on L1, and only then reported. Gone from the
 * head is not enough: the node drops an order from its snapshot before it pays, and its
 * owner can take it back.
 */
async function followHeadWithdrawal(engine: Engine, world: World, job: Job): Promise<void> {
  if (paidByEvent(engine, job)) return paidOut(engine, job);
  const txId = job.txId;
  const waits = (code: string, message: string) => engine.trace.why(code, `the withdrawal ${txId} ${message}`, { txId });
  if (world.head.status === 'Unreachable') return waits('withdrawal-waits-head', 'waits: the head cannot be reached');
  const open = world.head.status === 'Open';
  if (open && !world.snapshot) return waits('withdrawal-waits-head', 'waits: the head cannot be read');
  const orders = job.data.orders ?? [];
  const refusal = engine.events.refused.get(job.txId);
  engine.events.refused.delete(job.txId);
  if (refusal !== undefined && !/AlreadyInFlight/.test(refusal)) {
    job.data.refused = true;
    engine.store.saveJob(job);
    engine.trace.fail('head-refused', `the head refused the withdrawal ${txId}: ${refusal.slice(0, 100)}`, {
      txId,
      reason: refusal.slice(0, 100),
    });
    engine.trace.batch(txId, 'batch-head-refused', 'The head refused it', { reason: refusal.slice(0, 100) });
  }
  const since = engine.now() - (job.sentAt ?? job.createdAt);

  if (open) {
    const present = new Set(world.snapshot!.map(refOf));
    const left = orders.filter((o) => present.has(o.ref)).length;
    if (!job.data.unproven) {
      if (left === orders.length) {
        // A refused one is out in the open until it lapses; only then are the orders free.
        if (lapsed(world, job)) return released(engine, job, present);
        const unanswered = !job.data.accepted && !job.data.refused;
        if (unanswered && since >= RESEND_MS && headIsFree(world) && !headBusy(engine, world.pendingDeposits ?? [])) {
          await decommit(engine, job);
        } else if (unanswered && world.headParams && !headIsFree(world)) {
          waits('head-fees', 'is held: the head charges fees');
        } else waits('withdrawal-waits-head', 'waits for the head');
        return;
      }
      // An order was taken back by its owner: this transaction can no longer apply.
      if (left > 0) return released(engine, job, present);
    }
  } else if (orders.every((o) => engine.store.transferByRef(o.ref) === null)) {
    // The fanout carried the orders to L1 under new references: they are paid there.
    return close(engine, job, 'failed', { code: 'batch-released', message: 'The head closed: its orders are paid on L1' });
  }

  // Gone from the head, or the head closed: only L1 says whether it was paid.
  const payout = () => waits('withdrawal-waits-payout', 'waits for its payout on L1');
  if (open && since < SEARCH_AFTER_MS) return payout();
  const every = job.data.unproven ? UNPROVEN_AFTER_MS : SEARCH_EVERY_MS;
  if (job.data.searchedAt !== undefined && engine.now() - job.data.searchedAt < every) return payout();
  job.data.searchedAt = engine.now();
  engine.store.saveJob(job);
  if (await paidOnChain(engine, world, job)) return paidOut(engine, job);
  // Not on L1, and the money is back with its owner in the head: taken back.
  const back = orders.every(
    (o) =>
      engine.store.cancelOf(o.ref) !== null ||
      world.snapshot?.some((u) => u.address === o.recipient && u.lovelace === BigInt(o.amount) && !u.datum),
  );
  if (open && back && lapsed(world, job) && (job.data.refused || since >= UNPROVEN_AFTER_MS)) {
    return released(engine, job, new Set());
  }
  if (since >= UNPROVEN_AFTER_MS && !job.data.unproven) {
    job.data.unproven = true;
    engine.store.saveJob(job);
    engine.trace.fail('withdrawal-unproven', `no payout of ${txId} was found on L1`, { txId });
    engine.trace.batch(txId, 'batch-unproven', 'No payout was found on L1');
    return;
  }
  payout();
}

export async function followWithdrawals(engine: Engine, world: World): Promise<void> {
  if (!engine.store.openJobs('withdraw-head', 'withdraw-l1').length) {
    engine.trace.why('no-withdrawal-batches', 'no withdrawal batch is on its way');
  }
  for (const job of engine.store.openJobs('withdraw-head', 'withdraw-l1')) {
    try {
      if (job.kind === 'withdraw-head') {
        await followHeadWithdrawal(engine, world, job);
      } else {
        const result = await settle(engine, world, job);
        const { txId } = job;
        if (result.state === 'onchain') {
          if (await confirmed(engine, job.txId)) paidOut(engine, job);
          else engine.trace.why('withdrawal-waits-block', `the withdrawal ${txId} waits for more blocks`, { txId });
        } else if (result.state === 'expired') {
          released(engine, job, new Set((job.data.orders ?? []).map((o) => o.ref)));
        } else engine.trace.why('withdrawal-waits-block', `the withdrawal ${txId} waits for a block`, { txId });
      }
      warn(engine, `job-${job.txId}`, null);
    } catch (error) {
      // One job that fails must not stop the others.
      if (error instanceof ChainUnavailable) throw error;
      const reason = (error as Error).message.slice(0, 250);
      const params = { kind: job.kind, txId: job.txId, reason };
      warn(engine, `job-${job.txId}`, `${job.kind} ${job.txId}: ${reason}`, params, 'job-failed');
      engine.trace.fail('job-failed', `${job.kind} ${job.txId}: ${reason}`, params);
    }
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
  const no = (code: string, message: string, values: Params = {}) =>
    engine.trace.why(code, `no withdrawal from the head: ${message}`, values);
  if (head.status !== 'Open') return no('head-not-open', `the head is ${head.status}`, { status: head.status });
  if (!head.synced) return no('head-not-synced', 'the node is not in sync with the chain');
  if (!snapshot || !world.pendingDeposits || !world.headParams) return no('head-unreadable', 'the head cannot be read');
  // Against a head that charges the orders wait: no batch, and nothing of the budget spent.
  if (!headIsFree(world)) return no('head-fees', 'the head charges fees');
  const open = engine.store.openJobs('withdraw-head').find((j) => !j.data.unproven);
  if (open) return no('withdrawal-batch-open', `${open.txId} is not finished`, { txId: open.txId });
  if (headBusy(engine, world.pendingDeposits)) return no('head-busy', 'the head is taking a deposit');
  const waiting = withdrawOrders(snapshot.filter((u) => u.address === engine.script.address));
  const budget = available(engine, 'decommit');
  warn(
    engine,
    'withdrawal-queue',
    budget < 1 && waiting.length > BATCH_SIZE
      ? `${waiting.length} withdrawals are waiting; the head's budget of decommits is used up`
      : null,
    { count: waiting.length },
  );
  if (!waiting.length) return no('no-withdrawals', 'no order is waiting');
  if (budget < 1) {
    const seconds = Math.ceil(msUntil(engine, 'decommit', 1) / 1000);
    return no('withdrawal-budget-used-up', `the budget of the head allows the next one in ${seconds} s`, { seconds });
  }

  const excluded = new Set(engine.store.sentCancels().map((c) => c.ref));
  const now = engine.now();
  const chosen = selectWithdrawals(waiting, {
    ...rules(engine, world, excluded),
    // Anybody can write an order into the head, so the limit is applied here too.
    quota: (owner) => engine.settings.withdrawalsPerDay - engine.store.picksSince(owner, now - WINDOW_MS),
    counted: (ref) => engine.store.picked(ref),
  });
  if (!chosen.length) {
    const count = waiting.length;
    return no('withdrawals-held', `${count} waiting orders cannot be taken now (their limit, or not payable)`, { count });
  }

  // Outputs of a deposit not yet final are listed and cannot be spent.
  const unripe = new Set(engine.store.openJobs('deposit').flatMap((j) => (j.data.orders ?? []).map((o) => o.head)));
  const collateral = snapshot
    .filter(
      (u) => u.address === engine.batcher.address && !u.hasAssets && u.datum === undefined && !unripe.has(refOf(u)),
    )
    .sort((a, b) => (a.lovelace < b.lovelace ? -1 : 1))[0];
  // The status says so; collateral.ts puts it there.
  if (!collateral) return no('no-collateral', 'the head holds no collateral of the batcher');

  const params = world.headParams;
  const validTo = nowSlot(engine, world) + WITHDRAW_VALID_SLOTS;
  const built = buildWhatFits(engine, chosen, (orders: OrderUtxo<WithdrawOrder>[]) =>
    buildHeadWithdraw({ script: engine.script, params, batcher: engine.batcher.keyHash, orders, collateral, validTo }),
  );
  if (!built) return no('batch-does-not-fit', 'no batch of the waiting orders fits the limits of the ledger');
  if (!holdsLease(engine)) return no('not-holding-lease', 'this process stopped or lost its lease');
  const orders = jobOrders(built.used);
  engine.trace.did('withdrawal-batch', `made a withdrawal of ${orders.length} orders from the head`, {
    orders: orders.length,
    amount: String(orders.reduce((sum, o) => sum + BigInt(o.amount), 0n)),
  }, built.tx.txId);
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
  const no = (code: string, message: string, values: Params = {}) =>
    engine.trace.why(code, `no withdrawal on L1: ${message}`, values);
  const [open] = engine.store.openJobs('withdraw-l1');
  if (open) return no('withdrawal-batch-open', `${open.txId} is not finished`, { txId: open.txId });
  if (!withdrawOrders(world.script).length) return no('no-withdrawals', 'no order is waiting');
  if (available(engine, 'l1') < 1) {
    const seconds = Math.ceil(msUntil(engine, 'l1', 1) / 1000);
    return no('withdrawal-budget-used-up', `the next one may be made in ${seconds} s`, { seconds });
  }
  const excluded = inFlight(engine);
  for (const cancel of engine.store.sentCancels()) excluded.add(cancel.ref);
  // While the head may be open, only an order that was in it is paid here: anybody can
  // write one straight to L1, and paying costs the fee wallet.
  const over = world.head.status !== 'Open' && world.head.status !== 'Unreachable';
  const payable = withdrawOrders(world.script).filter(
    (o) => over || engine.store.transferByRef(refOf(o.utxo))?.headSeen,
  );
  const chosen = selectWithdrawals(payable, rules(engine, world, excluded));
  // Never out of what is owed to players.
  const short = spendableLovelace(world) - reservedLovelace(engine, world.params) < L1_COST;
  warn(
    engine,
    'l1-withdrawals-held',
    chosen.length && short ? 'withdrawals on L1 wait: the fee wallet holds only what is owed to players' : null,
  );
  if (!chosen.length) return no('no-withdrawals', 'no order can be paid on L1 now');
  if (short) return no('fee-wallet-reserved', 'the fee wallet holds only what is owed to players');
  const wallet = feeWallet(engine, world);
  if (!wallet.funds.length) return no('fee-wallet-empty', 'the fee wallet has nothing to pay with');
  const validTo = nowSlot(engine, world) + WITHDRAW_VALID_SLOTS;
  const built = buildWhatFits(engine, chosen, (orders: OrderUtxo<WithdrawOrder>[]) =>
    buildL1Withdraw({ referenceScript, params: world.params, wallet, orders, validTo }),
  );
  if (!built) return no('batch-does-not-fit', 'no batch of the waiting orders fits the limits of the ledger');
  if (!holdsLease(engine)) return no('not-holding-lease', 'this process stopped or lost its lease');
  const orders = jobOrders(built.used);
  engine.trace.did('withdrawal-batch', `made a withdrawal of ${orders.length} orders on L1`, {
    orders: orders.length,
    amount: String(orders.reduce((sum, o) => sum + BigInt(o.amount), 0n)),
  }, built.tx.txId);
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
