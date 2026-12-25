// The batcher's collateral in the head (spec §6): an ADA-only UTxO of its own, which a withdrawal
// puts up and does not spend. When the head has none and none is on its way, the service places
// one deposit order for its own address from the fee wallet, and the next batch takes it like any
// other order. It has no transfer, so it is reported to nobody and counts for no game.

import type { DepositOrder } from '../../ports.ts';
import { readHydraDeposit, readOrder } from '../contract.ts';
import { msToSlot, refOf, type Utxo } from '../ledger.ts';
import { depositEligible, REFUND_AFTER_MS, type DepositRules } from '../select.ts';
import type { JobData } from '../store.ts';
import type { OrderUtxo } from '../tx/batch.ts';
import { NotEnoughFunds } from '../tx/build.ts';
import { buildDepositOrder, buildRefund } from '../tx/player.ts';
import {
  close,
  confirmed,
  depositTiming,
  feeWallet,
  headIsFree,
  headMinAdaTooLow,
  holdsLease,
  inFlight,
  nodeWalletLow,
  reservedLovelace,
  send,
  settle,
  spendableLovelace,
  warn,
  type Engine,
  type World,
} from './context.ts';
import { adoptBatch, quotedFee } from './deposits.ts';

const VALID_SLOTS = 180;
/** What the order and its batch may cost the fee wallet beside the money that moves. */
const MARGIN = 2_000_000n;
/** How far back the wallet's history is read for a batch the database does not know. */
const HISTORY = 50;

export const NONE = 'the batcher has no ADA in the head to put up as collateral; withdrawals wait';
const COMING = 'the collateral of the batcher is on its way into the head; withdrawals wait for it';
const LOW = `${NONE}. The fee wallet is too low to put some there: top it up`;
const CODES = new Map([
  [NONE, 'collateral-waits'],
  [COMING, 'collateral-coming'],
  [LOW, 'collateral-wallet-low'],
]);

/**
 * Deposit orders the batcher's key owns. Anybody can write one, so only one of ADA alone counts:
 * another could be neither batched nor taken back.
 */
const ownOrders = (engine: Engine, utxos: readonly Utxo[]): OrderUtxo<DepositOrder>[] =>
  utxos.flatMap((utxo) => {
    if (utxo.hasAssets || utxo.refScriptHash !== undefined) return [];
    const order = readOrder(utxo.datum);
    const own = order?.kind === 'deposit' && order.owner === engine.batcher.keyHash && order.batcher === engine.batcher.keyHash;
    return own ? [{ utxo, order }] : [];
  });

/** Whether a batch can still take the order. */
const takeable = (engine: Engine, world: World, order: OrderUtxo<DepositOrder>): boolean => {
  const rules: DepositRules = {
    batcher: engine.batcher.keyHash,
    operator: engine.settings.operator,
    headId: world.head.headId ?? '',
    fee: engine.settings.depositFee,
    now: engine.now(),
    excluded: new Set(),
    quoted: (ref) => quotedFee(engine, ref),
  };
  return depositEligible(order, rules);
};

/** An open batch for this head carries an order of the batcher's own. */
const inBatch = (engine: Engine, headId: string): boolean =>
  engine.store
    .openJobs('deposit')
    .some(
      (job) =>
        (job.data.headId ?? headId) === headId && job.data.orders?.some((o) => o.owner === engine.batcher.keyHash),
    );

/** A deposit the head has not taken yet pays the batcher. */
async function inPending(engine: Engine, world: World): Promise<boolean> {
  for (const id of world.pendingDeposits ?? []) {
    const deposit = readHydraDeposit((await engine.chain.transaction(id))?.outputs[0]?.datum);
    if (deposit?.commits.some((c) => c.recipient.bech32 === engine.batcher.address)) return true;
  }
  return false;
}

async function follow(engine: Engine, world: World): Promise<void> {
  for (const job of engine.store.openJobs('collateral')) {
    const result = await settle(engine, world, job);
    if (result.state === 'expired') close(engine, job, 'failed');
    if (result.state !== 'onchain' || !(await confirmed(engine, job.txId))) continue;
    // A placed order stays this job's until the script, or what spent it, shows it: a provider
    // that lags must not lead to a second one.
    const placed = `${job.txId}#0`;
    const shown = result.tx.outputs[0]?.consumedBy || world.script.some((u) => refOf(u) === placed);
    if (job.data.refunded || shown) close(engine, job, 'done');
  }
}

async function store(
  engine: Engine,
  tx: { cbor: string; txId: string },
  validTo: number,
  data: JobData,
): Promise<void> {
  if (!holdsLease(engine)) return;
  // Stored before it is sent: a restart then sends the same bytes and builds no second one.
  const job = engine.store.addJob({
    txId: tx.txId,
    kind: 'collateral',
    cbor: engine.batcher.sign(tx.cbor),
    validTo,
    data,
  });
  await send(engine, job);
}

/**
 * An order of its own still at the script past `refundAfter` will be taken by no batch: its head
 * closed, or deposits were paused too long. It comes back to the fee wallet.
 */
async function takeBack(engine: Engine, world: World, referenceScript: Utxo): Promise<void> {
  if (engine.store.openJobs('collateral').length) return;
  const busy = inFlight(engine);
  const dead = ownOrders(engine, world.script).find(
    (o) => !busy.has(refOf(o.utxo)) && world.tipSlot > msToSlot(o.order.refundAfter) + 1,
  );
  if (!dead) return;
  const validTo = world.tipSlot + VALID_SLOTS;
  const tx = buildRefund({
    script: engine.script,
    params: world.params,
    order: dead.utxo,
    owner: engine.batcher.keyHash,
    address: engine.batcher.address,
    funds: feeWallet(engine, world).funds,
    referenceScript,
    // Not the datum's own slot alone: somebody may have written any time there.
    validFrom: Math.max(msToSlot(dead.order.refundAfter) + 1, world.tipSlot - 60),
    validTo,
    inHead: false,
  });
  await store(engine, tx, validTo, { refunded: [refOf(dead.utxo)] });
  engine.trace.did('collateral-taken-back', 'took back an order of the collateral that no batch can take', {}, tx.txId);
}

/** Places the order when the head lacks collateral. Returns what the operator should know. */
async function place(engine: Engine, world: World, headId: string): Promise<string | null> {
  const { head, snapshot } = world;
  // Nothing uses the collateral of a head that charges, and its own warning says why.
  if (!snapshot || !headIsFree(world)) return null;
  if (snapshot.some((u) => u.address === engine.batcher.address && !u.hasAssets && u.datum === undefined)) return null;
  const coming = (atScript: readonly Utxo[]) =>
    inBatch(engine, headId) || ownOrders(engine, atScript).some((o) => takeable(engine, world, o));
  if (engine.store.openJobs('collateral').some((j) => !j.data.refunded) || coming(world.script)) return COMING;
  const fee = engine.settings.depositFee;
  const total = engine.settings.headCollateral + fee;
  // Placed only if its batch can follow: below the level that pauses, no batch is made.
  const enough = () =>
    spendableLovelace(world) - reservedLovelace(engine, world.params) - total - MARGIN >= engine.settings.pauseBelow;
  // Before anything is asked of the chain, so that a low wallet costs no requests each pass.
  if (!enough()) return LOW;
  if (await inPending(engine, world)) return COMING;

  if (!head.synced || !world.pendingDeposits || depositTiming(engine.script, head, engine.settings.depositWindowMs)) {
    return NONE;
  }
  if (headMinAdaTooLow(world) || nodeWalletLow(engine) || engine.store.openJobs('collateral').length) return NONE;
  // A lost database may have sent an order or a batch that is not on the chain yet.
  if (engine.now() < Number(engine.store.meta('refunds_after') ?? 0)) return NONE;

  // The chain before the database: a batch it does not know of is taken on here.
  for (const txId of await engine.chain.addressTransactions(engine.batcher.address, HISTORY)) {
    holdsLease(engine);
    await adoptBatch(engine, txId);
  }
  if (coming(await engine.chain.utxos(engine.script.address))) return COMING;

  world.wallet = await engine.chain.utxos(engine.batcher.address);
  engine.read.wallet = { at: engine.now(), value: world.wallet };
  if (!enough()) return LOW;

  const validTo = Math.max(world.tipSlot, msToSlot(engine.now())) + VALID_SLOTS;
  let tx;
  try {
    tx = buildDepositOrder({
      script: engine.script,
      params: world.params,
      order: {
        kind: 'deposit',
        owner: engine.batcher.keyHash,
        recipient: engine.batcher.address,
        headId,
        batcher: engine.batcher.keyHash,
        operator: engine.settings.operator,
        fee,
        refundAfter: engine.now() + REFUND_AFTER_MS,
      },
      total,
      funds: feeWallet(engine, world).funds,
      validTo,
    });
  } catch (error) {
    if (error instanceof NotEnoughFunds) return LOW;
    throw error;
  }
  await store(engine, tx, validTo, { fee: String(fee) });
  engine.trace.did('collateral-placed', `placed ${total - fee} lovelace of collateral for the head`, {
    amount: String(total - fee),
  }, tx.txId);
  return COMING;
}

export async function keepCollateral(engine: Engine, world: World, referenceScript: Utxo): Promise<void> {
  await follow(engine, world);
  if (!engine.settings.headCollateral) {
    engine.trace.why('collateral-disabled', 'the service keeps no collateral in the head: its amount is 0');
    return;
  }
  const { status, headId } = world.head;
  if (status === 'Open' && headId && world.headParams && !headIsFree(world)) {
    // Nothing uses the collateral of a head that charges, and its own warning says why.
    warn(engine, 'head-collateral', null);
    engine.trace.why('head-fees', 'no collateral is placed: the head charges fees');
  } else if (status === 'Open' && headId) {
    const missing = await place(engine, world, headId);
    warn(engine, 'head-collateral', missing, {}, missing === null ? undefined : CODES.get(missing));
    if (missing !== null) engine.trace.why(CODES.get(missing) ?? 'collateral-waits', missing);
    else if (world.snapshot) engine.trace.why('collateral-present', 'the head holds the collateral');
    else engine.trace.why('head-unreadable', 'the head cannot be read');
  } else {
    warn(engine, 'head-collateral', null);
    engine.trace.why('head-not-open', `no collateral is placed: the head is ${status}`, { status });
  }
  // Last: whatever goes wrong with an old order does not keep the collateral from the head.
  await takeBack(engine, world, referenceScript);
}
