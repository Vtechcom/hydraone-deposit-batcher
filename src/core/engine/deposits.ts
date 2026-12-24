// Deposits: one batch at a time (spec §5.1), what happens to it, taking back what the head
// did not take and giving the fees back (spec §4.2), and reading history from the chain.

import type { DepositOrder } from '../../ports.ts';
import { enterpriseAddress } from '../address.ts';
import type { TxOnChain } from '../chain/api.ts';
import { readHydraDeposit, readOrder, type Commit } from '../contract.ts';
import { ScriptFailed } from '../evaluate.ts';
import { msToSlot, parseRef, refOf, slotToMs, type Utxo } from '../ledger.ts';
import { BATCH_SIZE, selectDeposits, type DepositRules } from '../select.ts';
import type { Job, JobOrder } from '../store.ts';
import { TxTooLarge } from '../tx/build.ts';
import { buildBatchDeposit, FEE_REFUND_LABEL, type BuiltBatchDeposit, type OrderUtxo } from '../tx/batch.ts';
import { buildFeeRefund, buildRecovery, type FeeRefund } from '../tx/recover.ts';
import {
  close,
  depositTiming,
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

/** A batch that no longer holds the next one back. */
export const laneFree = (engine: Engine): boolean => engine.store.openJobs('deposit').every((j) => j.data.overdue);

/** The head is taking a deposit now: a decommit would be refused. */
export const headBusy = (engine: Engine): boolean =>
  engine.store.openJobs('deposit').some((j) => j.data.activated && !j.data.overdue);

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
  const held = world.snapshot?.find((u) => refOf(u) === order.ref);
  if (!held) return true;
  const right = held.address === order.recipient && held.lovelace === BigInt(order.amount);
  if (!right) warn(engine, 'deposit-mismatch', `the head holds something else at ${order.ref}`);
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
    } else if (result.state === 'expired') {
      close(engine, job, 'failed');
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
    if (overdue !== (job.data.overdue === true) || activated !== (job.data.activated === true)) {
      job.data.overdue = overdue;
      job.data.activated = activated;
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

const jobOrder = (o: OrderUtxo<DepositOrder>): JobOrder => ({
  ref: refOf(o.utxo),
  owner: o.order.owner,
  recipient: o.order.recipient,
  amount: String(o.utxo.lovelace - o.order.fee),
  fee: String(o.order.fee),
});

/**
 * Builds from as many of the orders as fit. An order the contract refuses is found by
 * trying them one by one, and left out: one broken order must not block the rest.
 */
function buildWhatFits(
  engine: Engine,
  orders: OrderUtxo<DepositOrder>[],
  attempt: (list: OrderUtxo<DepositOrder>[]) => BuiltBatchDeposit,
): { tx: BuiltBatchDeposit; used: OrderUtxo<DepositOrder>[] } | null {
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

export async function startDepositBatch(engine: Engine, world: World, referenceScript: Utxo): Promise<void> {
  const { head, params } = world;
  if (head.status !== 'Open' || !head.synced || !head.headId || !laneFree(engine)) return;
  const timing = depositTiming(engine.script, head);
  warn(engine, 'deposit-timing', timing);
  // Nothing is batched without knowing what other deposits claim.
  if (timing || !world.snapshot || !world.claimed) return;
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
    excluded: new Set([...busy, ...engine.broken]),
  };
  const atScript = world.script.map((utxo) => ({ utxo, order: readOrder(utxo.datum) }));
  const deposits = atScript.filter((o): o is OrderUtxo<DepositOrder> => o.order?.kind === 'deposit');
  // A deposit of a stranger can name the reference of a player's order. The node would
  // then refuse the whole batch, so that order waits for its owner to take it back.
  const listed = new Set(world.snapshot.map(refOf));
  const claimed = deposits.map((o) => refOf(o.utxo)).filter((ref) => listed.has(ref) || world.claimed!.has(ref));
  warn(
    engine,
    'claimed-orders',
    claimed.length
      ? `left out because another deposit names them; their owners can take them back: ${claimed.slice(0, 5).join(', ')}`
      : null,
  );
  for (const ref of claimed) rules.excluded = new Set([...rules.excluded, ref]);
  const orders = selectDeposits(deposits, rules);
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
  // Long enough for the node to activate the deposit and take it, and what the contract asks.
  const deadline =
    slotToMs(validTo) + Math.max(engine.script.minLockMs, head.depositActivationMs! + 2 * head.depositPeriodMs!);
  const wallet = feeWallet(engine, world);
  const built = buildWhatFits(engine, orders, (list) =>
    buildBatchDeposit({
      script: engine.script,
      referenceScript,
      params,
      wallet,
      operator: engine.settings.operator,
      headId: head.headId!,
      orders: list,
      pots,
      deadline,
      validFrom,
      validTo,
    }),
  );
  if (!built || !holdsLease(engine)) return;
  const job = engine.store.addJob({
    txId: built.tx.txId,
    kind: 'deposit',
    cbor: engine.batcher.sign(built.tx.cbor),
    validTo,
    data: { orders: built.used.map(jobOrder), deadline },
  });
  await send(engine, job);
}

/**
 * For an empty database: the batches this wallet sent that are still on their way, and the
 * fees owed for deposits somebody else recovered.
 */
export async function rebuild(engine: Engine, headId: string): Promise<void> {
  const history = await engine.chain.addressTransactions(engine.batcher.address, HISTORY_LIMIT);
  for (const txId of history) {
    holdsLease(engine);
    if (engine.store.job(txId)) continue;
    const tx = await engine.chain.transaction(txId);
    const output = tx?.outputs[0];
    if (!tx || !output || output.address !== hydraAddress(engine)) continue;
    if (!tx.inputs.some((i) => i.address === engine.batcher.address)) continue;
    const deposit = readHydraDeposit(output.datum);
    if (!deposit || deposit.headId !== headId) continue;

    const consumer = output.consumedBy ? await engine.chain.transaction(output.consumedBy) : null;
    if (output.consumedBy && (!consumer || !isRecovery(consumer, deposit.commits))) continue;
    const refunded = consumer ? await markedRefunds(engine, output.consumedBy!, consumer) : [];

    const orders: (JobOrder & { txId: string })[] = [];
    for (const commit of deposit.commits) {
      const placed = await engine.chain.transaction(commit.txHash);
      const utxo = placed?.outputs[commit.index];
      const order = readOrder(utxo?.datum);
      if (!utxo || order?.kind !== 'deposit' || order.batcher !== engine.batcher.keyHash) continue;
      orders.push({ ...jobOrder({ utxo, order }), txId: commit.txHash });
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
