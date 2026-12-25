// Deposits: one batch at a time (spec §5.1), what happens to it, taking back what the head
// did not take and giving the fees back (spec §4.2), and reading history from the chain.

import type { DepositOrder } from '../../ports.ts';
import type { Params } from '../record.ts';
import { enterpriseAddress } from '../address.ts';
import { ChainUnavailable, type TxOnChain } from '../chain/api.ts';
import { readHydraDeposit, readOrder, type Commit } from '../contract.ts';
import { msToSlot, parseRef, refOf, slotToMs, sortInputs, type Utxo } from '../ledger.ts';
import { BATCH_SIZE, selectDeposits, type DepositRules } from '../select.ts';
import { MAX_FEE } from '../settings.ts';
import type { Job, JobOrder } from '../store.ts';
import { buildBatchDeposit, drawNames, FEE_REFUND_LABEL, type OrderUtxo } from '../tx/batch.ts';
import { NotEnoughFunds } from '../tx/build.ts';
import { buildFeeRefund, buildRecovery, refundOutputs, type FeeRefund } from '../tx/recover.ts';
import {
  brokenOrders,
  buildWhatFits,
  close,
  confirmed,
  depositTiming,
  depositWindow,
  headIsFree,
  headMinAdaTooLow,
  nodeWalletLow,
  EXPIRY_MARGIN_SLOTS,
  feeWallet,
  holdsLease,
  inFlight,
  nowSlot,
  reservedLovelace,
  send,
  settle,
  spendableLovelace,
  warn,
  type Engine,
  type World,
} from './context.ts';

/** The upper bound of a batch, from the last block (spec §6). */
const BATCH_VALID_SLOTS = 90;
const BATCH_LOWER_MARGIN_SLOTS = 30;
/** Past its upper bound by this, some blocks, a batch not seen can be given up. */
const BATCH_GIVE_UP_SLOTS = 180;
/** What the fee wallet keeps beside the fees it may have to give back, for the recoveries. */
const RECOVERY_FLOOR = 10_000_000n;
const RECOVERY_VALID_SLOTS = 300;
export const FEE_REFUND_VALID_SLOTS = 180;
const HISTORY_LIMIT = 200;

const hydraAddress = (engine: Engine) => enterpriseAddress(engine.script.hydraDepositHash, true);

/**
 * The fee an order was quoted by this service, or null for one made elsewhere. A player who
 * signed it keeps that fee when the published one changes.
 */
export function quotedFee(engine: Engine, ref: string): bigint | null {
  const transfer = engine.store.transferByRef(ref);
  if (transfer?.kind === 'deposit' && transfer.unsignedCbor !== null) return transfer.fee;
  // The batcher's own collateral order: the fee is kept with the job that placed it.
  const job = engine.store.job(parseRef(ref).txHash);
  return job?.kind === 'collateral' && job.data.fee !== undefined ? BigInt(job.data.fee) : null;
}

/** With this many stalled batches something is wrong with the head, and deposits pause. */
export const MAX_STALLED = 2;

export const stalledBatches = (engine: Engine): Job[] =>
  engine.store.openJobs('deposit').filter((j) => j.data.stalled);

/** No batch is being waited for, and not too many are stalled. */
export const laneFree = (engine: Engine): boolean =>
  stalledBatches(engine).length < MAX_STALLED &&
  engine.store.openJobs('deposit').every((j) => j.data.overdue || j.data.stalled);

/**
 * The head is taking a deposit, anybody's: a decommit sent now would be refused, and the
 * node would show it, signed, to its clients.
 */
export const headBusy = (engine: Engine, pending: readonly string[]): boolean => {
  const jobs = engine.store.openJobs('deposit');
  if (jobs.some((j) => j.data.activated && !j.data.overdue && !j.data.stalled)) return true;
  // The node skips a deposit it cannot take; neither ours nor a stranger's holds the head.
  const stalled = new Set(jobs.filter((j) => j.data.stalled).map((j) => j.txId));
  return pending.some((id) => {
    const since = engine.events.activated.get(id);
    return (
      since !== undefined &&
      engine.now() - since < engine.settings.depositStallMs &&
      !stalled.has(id) &&
      !engine.events.expired.has(id) &&
      !engine.events.finalized.has(id)
    );
  });
};

const isRecovery = (tx: TxOnChain, commits: Commit[]): boolean =>
  commits.every(
    (c, i) => tx.outputs[i]?.address === c.recipient.bech32 && tx.outputs[i]?.lovelace === c.lovelace,
  );

/** Orders a transaction of this wallet says it gave the fee back for. */
async function markedRefunds(engine: Engine, txId: string, tx: TxOnChain): Promise<string[]> {
  // Anybody can write the label; only what this wallet paid for counts.
  if (!tx.inputs.some((i) => i.address === engine.batcher.address)) return [];
  const data = await engine.chain.metadata(txId, FEE_REFUND_LABEL);
  if (!Array.isArray(data)) return [];
  return data.flatMap((entry: unknown) => {
    const [hash, index] = Array.isArray(entry) ? (entry as unknown[]) : [];
    return typeof hash === 'string' && typeof index === 'number' ? [`${hash.replace(/^0x/, '')}#${index}`] : [];
  });
}

function settleOrders(engine: Engine, job: Job, status: 'done' | 'returned' | 'batched' | 'waiting'): void {
  for (const order of job.data.orders ?? []) engine.store.setStatus(order.ref, status, { seen: true });
}

/** An order of the batcher's own, its collateral: no fee of it is owed to anybody else. */
const ownOrder = (engine: Engine, order: { owner: string }): boolean => order.owner === engine.batcher.keyHash;

/** The deposit went back to the wallets; fees not given back by that transaction are owed. */
function returned(engine: Engine, job: Job, refunded: readonly string[]): void {
  engine.store.atomic(() => {
    for (const order of job.data.orders ?? []) {
      if (BigInt(order.fee) > 0n && !refunded.includes(order.ref) && !ownOrder(engine, order)) {
        engine.store.owe({ ref: order.ref, depositTxId: job.txId, address: order.recipient, fee: BigInt(order.fee) });
      }
    }
    settleOrders(engine, job, 'returned');
    close(engine, job, 'done', { code: 'batch-recovered', message: "The money went back to the owners' wallets" });
  });
}

/**
 * The head holds what the order said: the reference, the address and the amount. One that
 * is no longer listed was spent since, which only its owner can.
 */
function arrived(engine: Engine, world: World, order: JobOrder): boolean {
  // Not to be checked now: the deposit waits until the head can be read.
  if (!world.snapshot) return false;
  const held = world.snapshot.find((u) => refOf(u) === order.head);
  if (!held) return true;
  const right = held.address === order.recipient && held.lovelace === BigInt(order.amount);
  if (!right) {
    const { ref } = order;
    warn(engine, 'deposit-mismatch', `the head holds something else than the deposit of ${ref}`, { ref });
  }
  return right;
}

/** Call once the head has taken this deposit, and no other. */
function finished(engine: Engine, world: World, job: Job): void {
  const orders = job.data.orders ?? [];
  const there = orders.filter((o) => arrived(engine, world, o));
  engine.trace.batch(job.txId, 'batch-head-took', 'The head took it');
  engine.store.atomic(() => {
    for (const order of there) engine.store.setStatus(order.ref, 'done', { seen: true });
    if (there.length === orders.length) close(engine, job, 'done');
  });
  if (there.length !== orders.length) {
    const txId = job.txId;
    engine.trace.why('deposit-not-listed', `the head took ${txId}, and not all of its outputs can be checked yet`, { txId });
    return;
  }
  engine.events.finalized.delete(job.txId);
  engine.events.activated.delete(job.txId);
  engine.events.expired.delete(job.txId);
}

async function hydraScript(engine: Engine): Promise<string> {
  const cached = engine.store.meta('hydra_script');
  if (cached) return cached;
  const script = await engine.chain.script(engine.script.hydraDepositHash);
  engine.store.setMeta('hydra_script', script);
  return script;
}

async function recover(engine: Engine, world: World, job: Job, deposit: Utxo, commits: Commit[]): Promise<void> {
  const txId = job.txId;
  if (engine.store.openJobs('recover').some((j) => j.data.depositTxId === job.txId)) {
    engine.trace.why('recovery-pending', `the recovery of ${txId} is on its way`, { txId });
    return;
  }
  const validFrom = msToSlot(job.data.deadline!) + 1;
  if (world.tipSlot <= validFrom) {
    engine.trace.why('recovery-waits-deadline', `${txId} is recovered once the chain is past its deadline`, { txId });
    return;
  }
  const orders = job.data.orders ?? [];
  const refunds: FeeRefund[] = orders
    .filter((o) => !ownOrder(engine, o))
    .map((o) => ({ ...parseRef(o.ref), address: o.recipient, fee: BigInt(o.fee) }));
  const validTo = world.tipSlot + RECOVERY_VALID_SLOTS;
  const wallet = feeWallet(engine, world);
  const script = await hydraScript(engine);
  const build = (given: FeeRefund[]) =>
    buildRecovery({
      params: world.params,
      wallet,
      deposit,
      commits,
      hydraScript: script,
      refunds: given,
      validFrom,
      validTo,
    });
  let given = refunds;
  let tx;
  try {
    tx = build(given);
  } catch (error) {
    if (!(error instanceof NotEnoughFunds)) throw error;
    // The players' own money comes first; the fees stay owed until the wallet can pay them.
    given = [];
    tx = build(given);
  }
  const stored = engine.store.addJob({
    txId: tx.txId,
    kind: 'recover',
    cbor: engine.batcher.sign(tx.cbor),
    validTo,
    data: { depositTxId: job.txId, refunded: given.length ? given.filter((g) => g.fee > 0n).map(refOf) : [] },
  });
  engine.trace.batch(txId, 'batch-recovery-sent', 'Sent a transaction that takes the money back to its owners', {
    txId: stored.txId,
  });
  await send(engine, stored);
}

/** The upper bound of a batch in POSIX ms: kept with it, or worked back from the deadline. */
const upperBound = (engine: Engine, job: Job): number =>
  job.validTo !== null
    ? slotToMs(job.validTo)
    : job.data.deadline! - depositWindow(engine.script, engine.settings.depositWindowMs);

/**
 * Whether a batch that is not on the chain can no longer get there: well past its upper
 * bound, and an order of it is still unspent or was spent by something else.
 */
async function cannotLand(engine: Engine, world: World, job: Job): Promise<boolean> {
  const bound = job.validTo ?? msToSlot(upperBound(engine, job));
  if (world.tipSlot <= bound + BATCH_GIVE_UP_SLOTS) return false;
  const orders = job.data.orders ?? [];
  const unspent = new Set(world.script.map(refOf));
  if (orders.some((o) => unspent.has(o.ref))) return true;
  for (const order of orders) {
    const { txHash, index } = parseRef(order.ref);
    const spentBy = (await engine.chain.transaction(txHash))?.outputs[index]?.consumedBy;
    if (spentBy && spentBy !== job.txId) return true;
  }
  return false;
}

async function followDeposit(engine: Engine, world: World, job: Job): Promise<void> {
  if (!job.onChain) {
    const result = await settle(engine, world, job);
    if (result.state === 'onchain') {
      engine.store.atomic(() => {
        job.onChain = true;
        engine.store.saveJob(job);
        settleOrders(engine, job, 'batched');
      });
      const txId = job.txId;
      engine.trace.did('deposit-in-block', `the deposit batch ${txId} is in a block`, { txId }, txId);
    } else if (await cannotLand(engine, world, job)) {
      engine.store.atomic(() => {
        settleOrders(engine, job, 'waiting');
        close(engine, job, 'failed');
      });
    } else {
      engine.trace.why('deposit-waits-block', `${job.txId} waits for a block`, { txId: job.txId });
    }
    return;
  }

  const tx = await engine.chain.transaction(job.txId);
  if (!tx) {
    // Rolled back: the same bytes may be included again.
    job.onChain = false;
    engine.store.saveJob(job);
    const txId = job.txId;
    engine.trace.did('batch-rolled-back', `${txId} was rolled back`, { txId }, txId);
    engine.trace.batch(txId, 'batch-rolled-back', 'Rolled back: it is sent again');
    return;
  }
  const deposit = tx.outputs[0]!;
  const commits = readHydraDeposit(deposit.datum)?.commits;
  if (!commits) throw new Error(`the deposit of ${job.txId} cannot be read`);
  const finalized = engine.events.finalized.has(job.txId);

  if (deposit.consumedBy === null) {
    if (finalized) return finished(engine, world, job);
    const chainTime = slotToMs(world.tipSlot);
    const { depositPeriodMs } = world.head;
    const overdue =
      engine.events.expired.has(job.txId) ||
      chainTime > job.data.deadline! - (depositPeriodMs ?? 0);
    const activated = engine.events.activated.has(job.txId) || job.data.activated === true;
    // Activation counts from the upper bound of the batch. A head that is not open or not
    // in sync takes nothing, which says nothing about this batch.
    const { status, synced, depositActivationMs } = world.head;
    const activation = upperBound(engine, job) + (depositActivationMs ?? 0);
    const stalled =
      job.data.stalled === true ||
      (status === 'Open' && synced && chainTime > activation + engine.settings.depositStallMs);
    if (
      overdue !== (job.data.overdue === true) ||
      activated !== (job.data.activated === true) ||
      stalled !== (job.data.stalled === true)
    ) {
      const txId = job.txId;
      const reached = (code: string, message: string, event: string) => {
        engine.trace.did(code, message, { txId }, txId);
        engine.trace.batch(txId, code, event);
      };
      if (activated && !job.data.activated) {
        reached('batch-head-active', `the head is about to take ${txId}`, 'The head is about to take it');
      }
      if (stalled && !job.data.stalled) {
        reached('batch-stalled', `the head has not taken ${txId} in time`, 'The head has not taken it in time');
      }
      if (overdue && !job.data.overdue) {
        reached('batch-overdue', `the head will no longer take ${txId}`, 'The head will no longer take it');
      }
      job.data.overdue = overdue;
      job.data.activated = activated;
      job.data.stalled = stalled;
      engine.store.saveJob(job);
    }
    if (chainTime > job.data.deadline!) await recover(engine, world, job, deposit, commits);
    else engine.trace.why('deposit-waits-head', `${job.txId} waits for the head`, { txId: job.txId });
    return;
  }

  const consumer = await engine.chain.transaction(deposit.consumedBy);
  if (!consumer) return;
  if (isRecovery(consumer, commits)) {
    // A recovery that a rollback undid would leave the money at the Hydra script.
    if (!(await confirmed(engine, deposit.consumedBy))) {
      engine.trace.why('recovery-waits-block', `the recovery of ${job.txId} waits for more blocks`, { txId: job.txId });
      return;
    }
    const ours = engine.store.job(deposit.consumedBy);
    const refunded = ours?.data.refunded ?? (await markedRefunds(engine, deposit.consumedBy, consumer));
    for (const other of engine.store.openJobs('recover')) {
      if (other.data.depositTxId === job.txId) close(engine, other, other.txId === deposit.consumedBy ? 'done' : 'failed');
    }
    return returned(engine, job, refunded);
  }
  // Taken into the head. `done` waits for the node to say so too.
  if (finalized || (world.pendingDeposits !== null && !world.pendingDeposits.includes(job.txId))) {
    finished(engine, world, job);
  } else {
    engine.trace.why('deposit-waits-head', `${job.txId} waits for the head`, { txId: job.txId });
  }
}

/** One job that fails must not stop the others. */
async function alone(engine: Engine, job: Job, work: () => Promise<void>): Promise<void> {
  try {
    await work();
    warn(engine, `job-${job.txId}`, null);
  } catch (error) {
    if (error instanceof ChainUnavailable) throw error;
    const reason = (error as Error).message.slice(0, 250);
    const params = { kind: job.kind, txId: job.txId, reason };
    warn(engine, `job-${job.txId}`, `${job.kind} ${job.txId}: ${reason}`, params, 'job-failed');
    engine.trace.fail('job-failed', `${job.kind} ${job.txId}: ${reason}`, params);
  }
}

export async function followDeposits(engine: Engine, world: World): Promise<void> {
  if (!engine.store.openJobs('deposit', 'recover').length) {
    engine.trace.why('no-deposit-batches', 'no deposit batch is on its way');
  }
  for (const job of engine.store.openJobs('recover')) {
    // Once on chain, the deposit's own job reads the outcome and closes this one.
    await alone(engine, job, async () => {
      if ((await settle(engine, world, job)).state === 'expired') close(engine, job, 'failed');
    });
  }
  for (const job of engine.store.openJobs('deposit')) {
    await alone(engine, job, () => followDeposit(engine, world, job));
  }
}

/** Fees of deposits somebody else recovered: given back once, after looking at the chain. */
export async function giveFeesBack(engine: Engine, world: World): Promise<void> {
  for (const job of engine.store.openJobs('fee-refund')) {
    await alone(engine, job, async () => {
      const result = await settle(engine, world, job);
      if (result.state === 'onchain' && (await confirmed(engine, job.txId))) {
        engine.store.atomic(() => {
          engine.store.paid(job.data.refunded ?? []);
          close(engine, job, 'done');
        });
      } else if (result.state === 'expired') close(engine, job, 'failed');
    });
  }
  if (engine.store.openJobs('fee-refund').length) {
    engine.trace.why('fee-refund-pending', 'a fee refund is on its way');
    return;
  }
  if (!engine.store.debts().length) {
    engine.trace.why('no-fee-owed', 'no fee is owed to anybody');
    return;
  }
  // A lost database may have sent a refund that is still on its way.
  if (engine.now() < Number(engine.store.meta('refunds_after') ?? 0)) {
    engine.trace.why('fee-refund-holdoff', 'the database is new: fee refunds wait a few minutes for what may have been sent');
    return;
  }

  const history = await engine.chain.addressTransactions(engine.batcher.address, HISTORY_LIMIT);
  for (const txId of history) {
    if ((await engine.chain.metadata(txId, FEE_REFUND_LABEL)) === null) continue;
    const tx = await engine.chain.transaction(txId);
    if (tx && (await confirmed(engine, txId))) engine.store.paid(await markedRefunds(engine, txId, tx));
    if (!engine.store.debts().length) {
      engine.trace.why('fee-refund-found', 'the fees owed were given back already');
      return;
    }
  }
  // The smallest debts the wallet can pay: one too large must not hold back the rest.
  const wallet = feeWallet(engine, world);
  let free = wallet.funds.reduce((s, u) => s + u.lovelace, 0n) - 2_000_000n;
  const debts = [];
  for (const d of engine.store.debts().sort((a, b) => (a.fee < b.fee ? -1 : 1))) {
    const cost = refundOutputs([{ ...parseRef(d.ref), address: d.address, fee: d.fee }], world.params)[0]!.lovelace;
    if (cost > free || debts.length === BATCH_SIZE) break;
    free -= cost;
    debts.push(d);
  }
  warn(
    engine,
    'fee-debts',
    debts.length < Math.min(BATCH_SIZE, engine.store.debts().length)
      ? 'the fee wallet cannot give back every fee it owes; top it up'
      : null,
  );
  if (!debts.length) {
    engine.trace.why('fee-refund-no-funds', 'the fee wallet cannot give back any of the fees it owes; top it up');
    return;
  }
  const validTo = world.tipSlot + FEE_REFUND_VALID_SLOTS;
  const tx = buildFeeRefund({
    params: world.params,
    wallet,
    refunds: debts.map((d) => ({ ...parseRef(d.ref), address: d.address, fee: d.fee })),
    validTo,
  });
  const stored = engine.store.addJob({
    txId: tx.txId,
    kind: 'fee-refund',
    cbor: engine.batcher.sign(tx.cbor),
    validTo,
    data: { refunded: debts.map((d) => d.ref) },
  });
  await send(engine, stored);
}

const jobOrder = (o: OrderUtxo<DepositOrder>, name: string): JobOrder => ({
  head: name,
  ref: refOf(o.utxo),
  owner: o.order.owner,
  recipient: o.order.recipient,
  amount: String(o.utxo.lovelace - o.order.fee),
  fee: String(o.order.fee),
});

export async function startDepositBatch(engine: Engine, world: World, referenceScript: Utxo): Promise<void> {
  const { head, params } = world;
  const no = (code: string, message: string, values: Params = {}) =>
    engine.trace.why(code, `no deposit batch: ${message}`, values);
  if (head.status !== 'Open' || !head.headId) return no('head-not-open', `the head is ${head.status}`, { status: head.status });
  if (!head.synced) return no('head-not-synced', 'the node is not in sync with the chain');
  if (!laneFree(engine)) {
    const waiting = engine.store.openJobs('deposit').find((j) => !j.data.overdue && !j.data.stalled);
    return waiting
      ? no('deposit-batch-open', `${waiting.txId} is not finished`, { txId: waiting.txId })
      : no('deposits-stalled', 'the head has not taken two batches');
  }
  const timing = depositTiming(engine.script, head, engine.settings.depositWindowMs);
  warn(engine, 'deposit-timing', timing, { reason: timing ?? '' });
  if (timing) return no('deposit-timing', timing, { reason: timing });
  if (!world.snapshot || !world.headParams) return no('head-unreadable', 'the head cannot be read');
  if (headMinAdaTooLow(world)) return no('head-min-ada', "the head's utxoCostPerByte is below L1's");
  if (nodeWalletLow(engine)) return no('node-wallet-low', "the node's wallet is too low");
  if (!headIsFree(world)) return no('head-fees', 'the head charges fees');
  const spendable = spendableLovelace(world) - reservedLovelace(engine, params);
  const low = () =>
    no('fee-wallet-low', `the fee wallet has ${spendable} lovelace free, and ${engine.settings.pauseBelow} are needed`, {
      free: String(spendable),
      pauseBelow: String(engine.settings.pauseBelow),
    });
  if (spendable < engine.settings.pauseBelow) return low();

  const busy = inFlight(engine);
  for (const cancel of engine.store.sentCancels()) busy.add(cancel.ref);
  const rules: DepositRules = {
    batcher: engine.batcher.keyHash,
    operator: engine.settings.operator,
    headId: head.headId,
    fee: engine.settings.depositFee,
    now: engine.now(),
    excluded: new Set([...busy, ...brokenOrders(engine)]),
    quoted: (ref) => quotedFee(engine, ref),
  };
  const atScript = world.script.map((utxo) => ({ utxo, order: readOrder(utxo.datum) }));
  const selected = selectDeposits(
    atScript.filter((o): o is OrderUtxo<DepositOrder> => o.order?.kind === 'deposit'),
    rules,
  );
  // This batch's own fees may all have to be given back: they are counted before it is made.
  let free = spendable - RECOVERY_FLOOR;
  const orders = selected.filter((o) => {
    if (ownOrder(engine, o.order)) return true;
    const owed = refundOutputs([{ txHash: o.utxo.txHash, index: o.utxo.index, address: o.order.recipient, fee: o.order.fee }], params);
    const cost = owed[0]?.lovelace ?? 0n;
    if (cost > free) return false;
    free -= cost;
    return true;
  });
  if (!orders.length) {
    if (selected.length) return low();
    const count = atScript.filter((o) => o.order?.kind === 'deposit' && o.order.batcher === engine.batcher.keyHash).length;
    return count
      ? no('no-eligible-deposits', `none of the ${count} orders at the script can be taken now`, { count })
      : no('no-deposits', 'no order is waiting');
  }
  const pots = atScript
    .filter(
      (o) =>
        o.order?.kind === 'fees' &&
        o.order.batcher === engine.batcher.keyHash &&
        o.order.operator === engine.settings.operator &&
        !o.utxo.hasAssets &&
        o.utxo.refScriptHash === undefined &&
        !busy.has(refOf(o.utxo)),
    )
    .map((o) => o.utxo);

  const validFrom = world.tipSlot - BATCH_LOWER_MARGIN_SLOTS;
  const validTo = nowSlot(engine, world) + BATCH_VALID_SLOTS;
  const deadline = slotToMs(validTo) + depositWindow(engine.script, engine.settings.depositWindowMs);
  const wallet = feeWallet(engine, world);
  const taken = new Set(world.snapshot.map(refOf));
  /** Names no output of the head has. */
  const names = (count: number): string[] => {
    for (;;) {
      const drawn = drawNames(count);
      if (!drawn.some((n) => taken.has(`${n}#0`))) return drawn;
    }
  };
  const built = buildWhatFits(engine, orders, (list: OrderUtxo<DepositOrder>[]) =>
    buildBatchDeposit({
      script: engine.script,
      referenceScript,
      params,
      wallet,
      operator: engine.settings.operator,
      headId: head.headId!,
      orders: list,
      names: names(list.length),
      pots,
      deadline,
      validFrom,
      validTo,
    }),
  );
  if (!built) return no('batch-does-not-fit', 'no batch of the waiting orders fits the limits of the ledger');
  if (!holdsLease(engine)) return no('not-holding-lease', 'this process stopped or lost its lease');
  // The names are stored with the signed batch before anybody else sees them.
  const job = engine.store.addJob({
    txId: built.tx.txId,
    kind: 'deposit',
    cbor: engine.batcher.sign(built.tx.cbor),
    validTo,
    data: { orders: built.tx.rows.map((r) => jobOrder(r, r.name)), deadline, headId: head.headId },
  });
  const count = built.tx.rows.length;
  const amount = String(job.data.orders!.reduce((sum, o) => sum + BigInt(o.amount), 0n));
  engine.trace.did('deposit-batch', `made a deposit batch of ${count} orders`, { orders: count, amount }, job.txId);
  await send(engine, job);
}

/**
 * The orders a batch of this service spent, with the names they got: the rows of the
 * deposit's datum follow the order of the batch's inputs. Null if the two do not match.
 */
async function ordersOfBatch(
  engine: Engine,
  batch: TxOnChain,
  commits: Commit[],
): Promise<(JobOrder & { txId: string })[] | null> {
  const orders: (JobOrder & { txId: string })[] = [];
  for (const input of sortInputs(batch.inputs.filter((i) => i.address === engine.script.address))) {
    const placed = await engine.chain.transaction(input.txHash);
    const utxo = placed?.outputs[input.index];
    const order = readOrder(utxo?.datum);
    if (!utxo || !order) return null;
    if (order.kind !== 'deposit') continue;
    const commit = commits[orders.length];
    if (!commit || commit.recipient.bech32 !== order.recipient || commit.lovelace !== utxo.lovelace - order.fee) {
      return null;
    }
    orders.push({ ...jobOrder({ utxo, order }, refOf(commit)), txId: input.txHash });
  }
  return orders.length === commits.length ? orders : null;
}

/**
 * Gives a batch of this wallet that is on the chain a job again: reopens the one that was
 * closed as failed, or reads it from the chain. With `finished`, also one the head has
 * already taken, which only its players' orders tell of.
 */
export async function adoptBatch(engine: Engine, txId: string, { finished = false } = {}): Promise<void> {
  const known = engine.store.job(txId);
  if (known) {
    if (known.kind !== 'deposit' || known.status !== 'failed') return;
    known.status = 'open';
    known.onChain = true;
    engine.store.atomic(() => {
      engine.store.saveJob(known);
      settleOrders(engine, known, 'batched');
    });
    engine.log('warn', 'batch-reopened', { txId });
    engine.trace.did('batch-reopened', `${txId} is in a block after all`, { txId }, txId);
    engine.trace.batch(txId, 'batch-reopened', 'Found in a block after it was given up');
    return;
  }
  const tx = await engine.chain.transaction(txId);
  const output = tx?.outputs[0];
  if (!tx || !output || output.address !== hydraAddress(engine)) return;
  if (!tx.inputs.some((i) => i.address === engine.batcher.address)) return;
  const deposit = readHydraDeposit(output.datum);
  if (!deposit) return;

  const consumer = output.consumedBy ? await engine.chain.transaction(output.consumedBy) : null;
  if (output.consumedBy && !consumer) return;
  if (consumer && !isRecovery(consumer, deposit.commits) && !finished) return;
  const recovered = consumer && isRecovery(consumer, deposit.commits);
  const refunded = recovered ? await markedRefunds(engine, output.consumedBy!, consumer) : [];

  const orders = await ordersOfBatch(engine, tx, deposit.commits);
  if (!orders) {
    engine.log('error', 'rebuild-unreadable', { txId });
    return;
  }
  if (!orders.length) return;
  // Somebody who answers for the chain can invent a batch, and a debt is paid from the fee
  // wallet: a fee this service cannot have asked is owed to nobody until a person has looked.
  const most = engine.settings.depositFee > MAX_FEE ? engine.settings.depositFee : MAX_FEE;
  const doubted = orders.filter((o) => !ownOrder(engine, o) && BigInt(o.fee) > most);
  engine.store.atomic(() => {
    for (const o of orders.filter((order) => !ownOrder(engine, order))) {
      engine.store.insertTransfer({
        ref: o.ref,
        txId: o.txId,
        kind: 'deposit',
        status: 'batched',
        amount: BigInt(o.amount),
        fee: BigInt(o.fee),
        address: o.recipient,
        owner: o.owner,
        game: null,
        seen: true,
        unsignedCbor: null,
        signedCbor: null,
        validTo: null,
      });
    }
    const job = engine.store.addJob({
      txId,
      kind: 'deposit',
      cbor: '',
      validTo: null,
      data: {
        orders: orders.map(({ txId: _, ...o }) => (BigInt(o.fee) > most && !ownOrder(engine, o) ? { ...o, fee: '0' } : o)),
        deadline: deposit.deadline,
        headId: deposit.headId,
      },
    });
    job.onChain = true;
    engine.store.saveJob(job);
    settleOrders(engine, job, 'batched');
    if (recovered) returned(engine, job, refunded);
  });
  for (const { ref, fee } of doubted) {
    const claim = `the batch ${txId} read from the chain claims a fee of ${fee} lovelace for ${ref}`;
    const message = `${claim}, more than this service ever asks: no debt is kept for it; look at it`;
    warn(engine, `fee-doubted-${ref}`, message, { txId, ref, fee }, 'fee-doubted');
    engine.trace.batch(txId, 'batch-fee-doubted', 'A fee in it is more than this service ever asks: no debt is kept');
  }
  engine.log('info', 'rebuilt', { txId, orders: orders.length });
  engine.trace.did('batch-rebuilt', `read ${txId} again from the chain`, { txId }, txId);
  engine.trace.batch(txId, 'batch-rebuilt', 'Read again from the chain');
}

/**
 * For an empty database: the batches this wallet sent that are still on their way, and the
 * fees owed for deposits somebody else recovered.
 */
export async function rebuild(engine: Engine): Promise<void> {
  const history = await engine.chain.addressTransactions(engine.batcher.address, HISTORY_LIMIT);
  for (const txId of history) {
    holdsLease(engine);
    await adoptBatch(engine, txId);
  }
  engine.store.setMeta('refunds_after', String(engine.now() + (FEE_REFUND_VALID_SLOTS + EXPIRY_MARGIN_SLOTS) * 1000));
  engine.store.setMeta('rebuilt_at', String(engine.now()));
  warn(engine, 'rebuild', null);
}
