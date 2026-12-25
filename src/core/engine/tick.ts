// One pass of the loop: read the world, carry what is in flight forward, then start what
// can be started. Every step leaves the store in a state the next pass can continue from.

import { ChainUnavailable } from '../chain/api.ts';
import { enterpriseAddress } from '../address.ts';
import { HeadUnavailable } from '../head/api.ts';
import { headCharges, headChargesWarning } from '../head/fees.ts';
import { msToSlot, parseRef, type ProtocolParams, type Utxo } from '../ledger.ts';
import { readOrder } from '../contract.ts';
import { buildReferenceScript } from '../tx/batch.ts';
import { keepCollateral, NONE as NO_COLLATERAL } from './collateral.ts';
import {
  busyOnL1,
  close,
  confirmed,
  depositTiming,
  feeWallet,
  headMinAdaTooLow,
  nodeWalletLow,
  holdsLease,
  reservedLovelace,
  send,
  settle,
  spendableLovelace,
  warn,
  type Engine,
  type World,
} from './context.ts';
import { followDeposits, giveFeesBack, MAX_STALLED, rebuild, stalledBatches, startDepositBatch } from './deposits.ts';
import { discover, followPlayers } from './players.ts';
import { followWithdrawals, startHeadWithdrawal, startL1Withdrawal } from './withdrawals.ts';

const PUBLISH_VALID_SLOTS = 180;

/** What the last pass saw, for the API. */
export interface Seen {
  spendable: bigint;
  reserved: bigint;
  feeFund: bigint;
  referenceScript: Utxo | null;
  pendingDeposits: string[];
  /** Something is under way or waiting: the next pass should not be long. */
  busy: boolean;
}

/** How old a reading may be while nothing is going on. */
const SCRIPT_IDLE_MS = 30_000;
const WALLET_IDLE_MS = 5 * 60 * 1000;
/** The node's wallet empties slowly. */
const NODE_WALLET_MS = 5 * 60 * 1000;

const fresh = (engine: Engine, reading: { at: number } | null, ttl: number): boolean =>
  reading !== null && !engine.stale && engine.now() - reading.at < ttl;

/** The script and the head; the chain's time and the wallets follow in `readMoney`. */
async function readWorld(engine: Engine): Promise<World> {
  const head = engine.head.state();
  const open = head.status === 'Open';
  const params = await engine.chain.params();
  const cached = engine.read.script;
  const ttl = cached && !busyOnL1(engine, cached.value) ? SCRIPT_IDLE_MS : 0;
  if (!fresh(engine, cached, ttl)) {
    engine.read.script = { at: engine.now(), value: await engine.chain.utxos(engine.script.address) };
  }
  const script = engine.read.script!.value;
  let snapshot: Utxo[] | null = null;
  let pendingDeposits: string[] | null = null;
  if (open) {
    try {
      snapshot = await engine.head.utxos();
      pendingDeposits = await engine.head.pendingDeposits();
      warn(engine, 'head-api', null);
    } catch (error) {
      if (!(error instanceof HeadUnavailable)) throw error;
      // Layer 1 work, refunds and recoveries among it, goes on without the head.
      warn(engine, 'head-api', error.message, { reason: error.message });
      engine.trace.fail('head-unreadable', error.message, { reason: error.message });
    }
  }
  const headParams = open ? await readHeadParams(engine) : null;
  const tipSlot = msToSlot(engine.now());
  // Kept for the console: which head the batches on their way were made for.
  if (head.headId && engine.store.meta('head_id') !== head.headId) engine.store.setMeta('head_id', head.headId);
  const count = script.length;
  engine.trace.why('world-read', `the head is ${head.status}; ${count} outputs at the script`, { status: head.status, count });
  return { params, tipSlot, head, script, wallet: [], snapshot, pendingDeposits, headParams };
}

/**
 * The fee wallet, the chain's time and the node's wallet. While nothing is going on the
 * time is taken from the clock and the fee wallet is read every five minutes.
 */
async function readMoney(engine: Engine, world: World): Promise<boolean> {
  const busy = engine.stale || busyOnL1(engine, world.script);
  if (busy) {
    world.tipSlot = (await engine.chain.tip()).slot;
    const ahead = msToSlot(engine.now()) - world.tipSlot;
    warn(
      engine,
      'clock',
      ahead > 300 || ahead < -120
        ? `this machine's clock and the chain differ by ${ahead} seconds; set the clock`
        : null,
      { seconds: ahead },
    );
  }
  if (!fresh(engine, engine.read.wallet, busy ? 0 : WALLET_IDLE_MS)) {
    engine.read.wallet = { at: engine.now(), value: await engine.chain.utxos(engine.batcher.address) };
    engine.trace.why('money-read', 'read the fee wallet');
  } else engine.trace.why('money-cached', 'nothing is going on: the fee wallet is read every five minutes');
  world.wallet = engine.read.wallet!.value;
  const keyHash = world.head.nodeKeyHash;
  const node = engine.read.nodeWallet;
  if (keyHash && !(node?.keyHash === keyHash && fresh(engine, node, NODE_WALLET_MS))) {
    const lovelace = (await engine.chain.utxos(enterpriseAddress(keyHash)))
      .filter((u) => !u.hasAssets && u.refScriptHash === undefined)
      .reduce((sum, u) => sum + u.lovelace, 0n);
    engine.read.nodeWallet = { at: engine.now(), keyHash, lovelace };
  }
  engine.stale = false;
  return busy;
}

/**
 * The head's ledger parameters change rarely. They are read again at once when the node says
 * something changed, a restart included, and at every pass while the head charges.
 */
const HEAD_PARAMS_TTL_MS = 5 * 60 * 1000;

async function readHeadParams(engine: Engine): Promise<ProtocolParams | null> {
  const known = engine.headParams;
  if (known && !headCharges(known.value).length && engine.now() - known.at < HEAD_PARAMS_TTL_MS) return known.value;
  try {
    const value = await engine.head.params();
    engine.headParams = { at: engine.now(), value };
    return value;
  } catch (error) {
    if (!(error instanceof HeadUnavailable)) throw error;
    warn(engine, 'head-api', error.message, { reason: error.message });
    return null;
  }
}

/**
 * The UTxO that holds the validator. Looked for at the fee wallet and published from it
 * once if it is not there; a configured reference replaces both.
 */
async function referenceScript(engine: Engine, world: World): Promise<Utxo | null> {
  const { hash, cbor } = engine.script;
  const override = engine.settings.scriptReference;
  if (override) {
    const known = engine.read.reference;
    if (known?.value && engine.now() - known.at < WALLET_IDLE_MS) return known.value;
    const { txHash, index } = parseRef(override);
    const output = (await engine.chain.transaction(txHash))?.outputs[index];
    const good = output && output.consumedBy === null && output.refScriptHash === hash;
    warn(engine, 'reference-script', good ? null : 'SCRIPT_REFERENCE does not hold the validator of this service', {
      variable: 'SCRIPT_REFERENCE',
    });
    const value = good ? { ...output, refScript: cbor } : null;
    engine.read.reference = { at: engine.now(), value };
    if (good) engine.trace.why('reference-present', 'the validator is published');
    else engine.trace.fail('reference-invalid', 'SCRIPT_REFERENCE does not hold the validator of this service');
    return value;
  }
  const found = world.wallet.find((u) => u.refScriptHash === hash);
  const jobs = engine.store.openJobs('reference');
  if (found) {
    for (const job of jobs) if (await confirmed(engine, job.txId)) close(engine, job, 'done');
    warn(engine, 'reference-script', null);
    engine.trace.why('reference-present', 'the validator is published');
    return { ...found, refScript: cbor };
  }
  warn(engine, 'reference-script', 'the validator is not published yet; batches wait');
  for (const job of jobs) {
    // In a block and not listed yet: wait rather than publish a second copy.
    if ((await settle(engine, world, job)).state === 'expired') close(engine, job, 'failed');
  }
  if (jobs.length) {
    engine.trace.why('reference-pending', 'the validator is being published');
    return null;
  }
  const wallet = feeWallet(engine, world);
  if (!wallet.funds.length) {
    engine.trace.why('reference-no-funds', 'the validator is not published: the fee wallet has nothing to pay with');
    return null;
  }
  const validTo = Math.max(world.tipSlot, msToSlot(engine.now())) + PUBLISH_VALID_SLOTS;
  const tx = buildReferenceScript({ script: engine.script, params: world.params, wallet, validTo });
  if (!holdsLease(engine)) {
    engine.trace.why('not-holding-lease', 'this process stopped or lost its lease');
    return null;
  }
  const job = engine.store.addJob({
    txId: tx.txId,
    kind: 'reference',
    cbor: engine.batcher.sign(tx.cbor),
    validTo,
    data: {},
  });
  await send(engine, job);
  return null;
}

function survey(engine: Engine, world: World): void {
  warn(
    engine,
    'head-min-ada',
    headMinAdaTooLow(world)
      ? "the head's utxoCostPerByte is below L1's: deposits are paused, as their outputs could not leave the head"
      : null,
  );
  const charged = world.headParams ? headCharges(world.headParams) : [];
  // Kept while an open head cannot be asked: what it was last known to charge still holds.
  if (world.headParams || world.head.status !== 'Open') {
    warn(engine, 'head-fees', charged.length ? headChargesWarning(charged) : null, { parameters: charged.join(', ') });
  }
  if (world.head.status === 'Open') {
    const timing = depositTiming(engine.script, world.head, engine.settings.depositWindowMs);
    warn(engine, 'deposit-timing', timing, { reason: timing ?? '' });
  }
  const { head, settings } = { head: world.head, settings: engine.settings };
  const node = engine.read.nodeWallet?.lovelace;
  if (node === undefined) {
    const unnamed = 'the node did not name its Cardano key: its wallet, which pays increments and decrements, is not watched';
    warn(engine, 'node-wallet', head.status === 'Open' ? unnamed : null, {}, 'node-wallet-unknown');
  } else {
    // Only the level that is crossed: the console picks its sentence by what came.
    const low = nodeWalletLow(engine);
    const under = low ? settings.nodeWalletPauseBelow : settings.nodeWalletWarnBelow;
    warn(
      engine,
      'node-wallet',
      low || node < under
        ? `the node's wallet holds ${node} lovelace, under ${under}${low ? ': deposits are paused' : ''}`
        : null,
      { free: String(node), [low ? 'pauseBelow' : 'warnBelow']: String(under) },
    );
  }
  if (head.status !== 'Open') {
    const what = head.status === 'Unreachable' ? 'the head cannot be reached' : `the head is ${head.status}`;
    warn(engine, 'head', what, { status: head.status });
  } else {
    warn(engine, 'head', head.synced ? null : 'the node is not in sync with the chain', {}, 'head-not-synced');
  }
  const free = spendableLovelace(world) - reservedLovelace(engine, world.params);
  const paused = free < settings.pauseBelow;
  const under = paused ? settings.pauseBelow : settings.warnBelow;
  warn(
    engine,
    'fee-wallet',
    paused || free < under
      ? `the fee wallet has ${free} lovelace free, under ${under}${paused ? ': deposits are paused' : ''}`
      : null,
    { free: String(free), [paused ? 'pauseBelow' : 'warnBelow']: String(under) },
  );
  if (world.snapshot) {
    const held = world.snapshot.some((u) => u.address === engine.batcher.address && !u.hasAssets && !u.datum);
    // With a collateral to keep, the step that keeps it may have said more: left as it is.
    if (held || charged.length) warn(engine, 'head-collateral', null);
    else if (!settings.headCollateral || !engine.warnings.has('head-collateral')) {
      warn(engine, 'head-collateral', NO_COLLATERAL, {}, 'collateral-waits');
    }
  }
}

function warnUnproven(engine: Engine): void {
  const lost = engine.store.openJobs('withdraw-head').filter((j) => j.data.unproven);
  const txIds = lost.map((j) => j.txId).join(', ');
  warn(
    engine,
    'withdrawal-unproven',
    lost.length ? `no payout on L1 was found for ${txIds}: nothing is reported for their orders` : null,
    { txIds },
  );
}

function warnStalled(engine: Engine): void {
  const stalled = stalledBatches(engine).map((j) => j.txId);
  warn(
    engine,
    'stalled-batch',
    stalled.length
      ? `the head has not taken ${stalled.join(', ')}; it is recovered with its fees after its deadline` +
          (stalled.length >= MAX_STALLED ? ': deposits are paused' : '')
      : null,
    { count: stalled.length },
  );
}

const feeFund = (engine: Engine, world: World): bigint =>
  world.script.reduce((sum, u) => {
    const order = readOrder(u.datum);
    return order?.kind === 'fees' && order.batcher === engine.batcher.keyHash ? sum + u.lovelace : sum;
  }, 0n);

/** Runs one pass. Null when another process holds the lease. */
export async function tick(engine: Engine): Promise<Seen | null> {
  if (!holdsLease(engine)) return null;
  engine.trace.begin();
  try {
    const world = await engine.trace.step('read-world', () => readWorld(engine));
    // Each part on its own: a failing deposit must not hold back withdrawals or refunds.
    // An empty database learns what is in flight before it starts anything.
    if (engine.store.meta('rebuilt_at') === null) await attempt(engine, 'rebuild', () => rebuild(engine));
    const ready = engine.store.meta('rebuilt_at') !== null;
    await attempt(engine, 'discover', async () =>
      counted(engine, () => discover(engine, world), 'orders-found', 'found new orders', 'no-new-orders', 'no new order'),
    );
    const busy = await engine.trace.step('read-money', () => readMoney(engine, world));
    survey(engine, world);
    let reference: Utxo | null = null;
    await attempt(engine, 'reference-publish', async () => {
      reference = await referenceScript(engine, world);
    });

    await attempt(engine, 'follow-deposits', () => followDeposits(engine, world));
    warnStalled(engine);
    await attempt(engine, 'follow-withdrawals', () => followWithdrawals(engine, world));
    warnUnproven(engine);
    await attempt(engine, 'follow-players', () =>
      counted(
        engine,
        () => followPlayers(engine, world),
        'transfers-updated',
        'updated the orders of players',
        'no-transfer-changes',
        'no order of a player changed',
      ),
    );
    if (ready) {
      await attempt(engine, 'fee-refunds', () => giveFeesBack(engine, world));
      await attempt(engine, 'withdraw-head', () => startHeadWithdrawal(engine, world));
      const found = reference as Utxo | null;
      if (found) {
        await attempt(engine, 'withdraw-l1', () => startL1Withdrawal(engine, world, found));
        // Before the batch: what it places is for one of the next.
        await attempt(engine, 'collateral', () => keepCollateral(engine, world, found));
        await attempt(engine, 'deposit', () => startDepositBatch(engine, world, found));
      } else {
        for (const step of ['withdraw-l1', 'collateral', 'deposit']) {
          engine.trace.skip(step, 'no-reference-script', 'the validator is not published yet');
        }
      }
    } else {
      for (const step of ['fee-refunds', 'withdraw-head', 'withdraw-l1', 'collateral', 'deposit']) {
        engine.trace.skip(step, 'rebuild-pending', 'what is in flight has not been read from the chain yet');
      }
    }
    engine.store.prune();
    warn(engine, 'chain', null);
    return {
      spendable: spendableLovelace(world),
      reserved: reservedLovelace(engine, world.params),
      feeFund: feeFund(engine, world),
      referenceScript: reference,
      pendingDeposits: world.pendingDeposits ?? [],
      // A withdrawal in the head needs no more of L1, but should not wait long for a pass.
      busy: busy || engine.store.transfersByStatus('submitted', 'waiting', 'batched').length > 0,
    };
  } catch (error) {
    if (!(error instanceof ChainUnavailable) && !(error instanceof HeadUnavailable)) throw error;
    warn(engine, error instanceof ChainUnavailable ? 'chain' : 'head-api', error.message, { reason: error.message });
    return null;
  } finally {
    engine.trace.end();
  }
}

/** A step that did something if it changed an order. */
async function counted(
  engine: Engine,
  work: () => void | Promise<void>,
  code: string,
  message: string,
  none: string,
  nothing: string,
): Promise<void> {
  const before = engine.store.changes;
  await work();
  const count = engine.store.changes - before;
  if (count) engine.trace.did(code, `${message} (${count})`, { count });
  else engine.trace.why(none, nothing);
}

async function attempt(engine: Engine, what: string, work: () => Promise<void>): Promise<void> {
  try {
    await engine.trace.step(what, work);
    warn(engine, what, null);
  } catch (error) {
    const reason = (error as Error).message.slice(0, 300);
    warn(engine, what, reason, { step: what, reason }, 'step-failed');
  }
}
