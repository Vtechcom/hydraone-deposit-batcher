// Deposits: one batch at a time (spec §5.1), what happens to it, taking back what the head
// did not take and giving the fees back (spec §4.2), and reading history from the chain.

import type { DepositOrder } from '../../ports.ts';
import { enterpriseAddress } from '../address.ts';
import type { TxOnChain } from '../chain/api.ts';
import { readHydraDeposit, readOrder, type Commit } from '../contract.ts';
import { msToSlot, parseRef, refOf, slotToMs, sortInputs, type Utxo } from '../ledger.ts';
import { BATCH_SIZE, selectDeposits, type DepositRules } from '../select.ts';
import type { Job, JobOrder } from '../store.ts';
import { buildBatchDeposit, drawNames, FEE_REFUND_LABEL, type OrderUtxo } from '../tx/batch.ts';
import { buildFeeRefund, buildRecovery, type FeeRefund } from '../tx/recover.ts';
import {
  brokenOrders,
  buildWhatFits,
  close,
  depositTiming,
  depositWindow,
  headMinAdaTooLow,
  nodeWalletLow,
  EXPIRY_MARGIN_SLOTS,
  feeWallet,
  holdsLease,
  inFlight,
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
const RECOVERY_VALID_SLOTS = 300;
export const FEE_REFUND_VALID_SLOTS = 180;
const HISTORY_LIMIT = 200;

const hydraAddress = (engine: Engine) => enterpriseAddress(engine.script.hydraDepositHash, true);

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

/** The deposit went back to the wallets; fees not given back by that transaction are owed. */
function returned(engine: Engine, job: Job, refunded: readonly string[]): void {
  engine.store.atomic(() => {
    for (const order of job.data.orders ?? []) {
      if (BigInt(order.fee) > 0n && !refunded.includes(order.ref)) {
        engine.store.owe({ ref: order.ref, depositTxId: job.txId, address: order.recipient, fee: BigInt(order.fee) });
      }
    }
    settleOrders(engine, job, 'returned');
    close(engine, job, 'done');
  });
}

/**
 * The head holds what the order said: the reference, the address and the amount. One that
 * is no longer listed was spent since, which only its owner can.
 */
function arrived(engine: Engine, world: World, order: JobOrder): boolean {
  const held = world.snapshot?.find((u) => refOf(u) === order.head);
  if (!held) return true;
  const right = held.address === order.recipient && held.lovelace === BigInt(order.amount);
  if (!right) warn(engine, 'deposit-mismatch', `the head holds something else than the deposit of ${order.ref}`);
  return right;
}

/** Call once the head has taken this deposit, and no other. */
function finished(engine: Engine, world: World, job: Job): void {
  const orders = job.data.orders ?? [];
  const there = orders.filter((o) => arrived(engine, world, o));
  engine.store.atomic(() => {
    for (const order of there) engine.store.setStatus(order.ref, 'done', { seen: true });
    if (there.length === orders.length) close(engine, job, 'done');
  });
  if (there.length !== orders.length) return;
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
  if (engine.store.openJobs('recover').some((j) => j.data.depositTxId === job.txId)) return;
  const validFrom = msToSlot(job.data.deadline!) + 1;
  if (world.tipSlot <= validFrom) return;
  const orders = job.data.orders ?? [];
  const refunds: FeeRefund[] = orders.map((o) => ({ ...parseRef(o.ref), address: o.recipient, fee: BigInt(o.fee) }));
  const validTo = world.tipSlot + RECOVERY_VALID_SLOTS;
  const tx = buildRecovery({
    params: world.params,
    wallet: feeWallet(engine, world),
    deposit,
    commits,
    hydraScript: await hydraScript(engine),
    refunds,
    validFrom,
    validTo,
  });
  const stored = engine.store.addJob({
    txId: tx.txId,
    kind: 'recover',
    cbor: engine.batcher.sign(tx.cbor),
    validTo,
    data: { depositTxId: job.txId, refunded: orders.filter((o) => BigInt(o.fee) > 0n).map((o) => o.ref) },
  });
  await send(engine, stored);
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
    } else if (result.state === 'expired' || !job.cbor) {
      // Also a rebuilt batch that was rolled back: there are no bytes to send again.
      engine.store.atomic(() => {
        settleOrders(engine, job, 'waiting');
        close(engine, job, 'failed');
      });
    }
    return;
  }

  const tx = await engine.chain.transaction(job.txId);
  if (!tx) {
    // Rolled back: the same bytes may be included again.
    job.onChain = false;
    engine.store.saveJob(job);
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
    const activation = job.data.deadline! - depositWindow(engine.script) + (depositActivationMs ?? 0);
    const stalled =
      job.data.stalled === true ||
      (status === 'Open' && synced && chainTime > activation + engine.settings.depositStallMs);
    if (
      overdue !== (job.data.overdue === true) ||
      activated !== (job.data.activated === true) ||
      stalled !== (job.data.stalled === true)
    ) {
      job.data.overdue = overdue;
      job.data.activated = activated;
      job.data.stalled = stalled;
      engine.store.saveJob(job);
    }
    if (chainTime > job.data.deadline!) await recover(engine, world, job, deposit, commits);
    return;
  }

  const consumer = await engine.chain.transaction(deposit.consumedBy);
  if (!consumer) return;
  if (isRecovery(consumer, commits)) {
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
  }
}

export async function followDeposits(engine: Engine, world: World): Promise<void> {
  for (const job of engine.store.openJobs('recover')) {
    const result = await settle(engine, world, job);
    // Once on chain, the deposit's own job reads the outcome and closes this one.
    if (result.state === 'expired') close(engine, job, 'failed');
  }
  for (const job of engine.store.openJobs('deposit')) await followDeposit(engine, world, job);
}

/** Fees of deposits somebody else recovered: given back once, after looking at the chain. */
export async function giveFeesBack(engine: Engine, world: World): Promise<void> {
  for (const job of engine.store.openJobs('fee-refund')) {
    const result = await settle(engine, world, job);
    if (result.state === 'onchain') {
      engine.store.atomic(() => {
        engine.store.paid(job.data.refunded ?? []);
        close(engine, job, 'done');
      });
    } else if (result.state === 'expired') close(engine, job, 'failed');
  }
  if (engine.store.openJobs('fee-refund').length || !engine.store.debts().length) return;
  // A lost database may have sent a refund that is still on its way.
  if (engine.now() < Number(engine.store.meta('refunds_after') ?? 0)) return;

  const history = await engine.chain.addressTransactions(engine.batcher.address, HISTORY_LIMIT);
  for (const txId of history) {
    if ((await engine.chain.metadata(txId, FEE_REFUND_LABEL)) === null) continue;
    const tx = await engine.chain.transaction(txId);
    if (tx) engine.store.paid(await markedRefunds(engine, txId, tx));
    if (!engine.store.debts().length) return;
  }
  const debts = engine.store.debts().slice(0, BATCH_SIZE);
  const validTo = world.tipSlot + FEE_REFUND_VALID_SLOTS;
  const tx = buildFeeRefund({
    params: world.params,
    wallet: feeWallet(engine, world),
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
  if (head.status !== 'Open' || !head.synced || !head.headId || !laneFree(engine)) return;
  const timing = depositTiming(engine.script, head);
  warn(engine, 'deposit-timing', timing);
  if (timing || !world.snapshot || headMinAdaTooLow(world) || nodeWalletLow(engine)) return;
  const spendable = spendableLovelace(world) - reservedLovelace(engine, params);
  if (spendable < engine.settings.pauseBelow) return;

  const busy = inFlight(engine);
  for (const cancel of engine.store.sentCancels()) busy.add(cancel.ref);
  const rules: DepositRules = {
    batcher: engine.batcher.keyHash,
    operator: engine.settings.operator,
    headId: head.headId,
    fee: engine.settings.depositFee,
    now: engine.now(),
    excluded: new Set([...busy, ...brokenOrders(engine)]),
  };
  const atScript = world.script.map((utxo) => ({ utxo, order: readOrder(utxo.datum) }));
  const orders = selectDeposits(
    atScript.filter((o): o is OrderUtxo<DepositOrder> => o.order?.kind === 'deposit'),
    rules,
  );
  if (!orders.length) return;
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
  const validTo = Math.max(world.tipSlot, msToSlot(engine.now())) + BATCH_VALID_SLOTS;
  const deadline = slotToMs(validTo) + depositWindow(engine.script);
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
  if (!built || !holdsLease(engine)) return;
  // The names are stored with the signed batch before anybody else sees them.
  const job = engine.store.addJob({
    txId: built.tx.txId,
    kind: 'deposit',
    cbor: engine.batcher.sign(built.tx.cbor),
    validTo,
    data: { orders: built.tx.rows.map((r) => jobOrder(r, r.name)), deadline },
  });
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
 * For an empty database: the batches this wallet sent that are still on their way, and the
 * fees owed for deposits somebody else recovered.
 */
export async function rebuild(engine: Engine): Promise<void> {
  const history = await engine.chain.addressTransactions(engine.batcher.address, HISTORY_LIMIT);
  for (const txId of history) {
    holdsLease(engine);
    if (engine.store.job(txId)) continue;
    const tx = await engine.chain.transaction(txId);
    const output = tx?.outputs[0];
    if (!tx || !output || output.address !== hydraAddress(engine)) continue;
    if (!tx.inputs.some((i) => i.address === engine.batcher.address)) continue;
    const deposit = readHydraDeposit(output.datum);
    if (!deposit) continue;

    const consumer = output.consumedBy ? await engine.chain.transaction(output.consumedBy) : null;
    if (output.consumedBy && (!consumer || !isRecovery(consumer, deposit.commits))) continue;
    const refunded = consumer ? await markedRefunds(engine, output.consumedBy!, consumer) : [];

    const orders = await ordersOfBatch(engine, tx, deposit.commits);
    if (!orders) {
      engine.log('error', 'rebuild-unreadable', { txId });
      continue;
    }
    if (!orders.length) continue;
    engine.store.atomic(() => {
      for (const o of orders) {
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
        data: { orders: orders.map(({ txId: _, ...o }) => o), deadline: deposit.deadline },
      });
      job.onChain = true;
      engine.store.saveJob(job);
      if (consumer) returned(engine, job, refunded);
    });
    engine.log('info', 'rebuilt', { txId, orders: orders.length });
  }
  engine.store.setMeta('refunds_after', String(engine.now() + (FEE_REFUND_VALID_SLOTS + EXPIRY_MARGIN_SLOTS) * 1000));
  engine.store.setMeta('rebuilt_at', String(engine.now()));
  warn(engine, 'rebuild', null);
}
