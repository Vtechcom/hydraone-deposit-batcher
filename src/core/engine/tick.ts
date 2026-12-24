// One pass of the loop: read the world, carry what is in flight forward, then start what
// can be started. Every step leaves the store in a state the next pass can continue from.

import { ChainUnavailable } from '../chain/api.ts';
import { HeadUnavailable } from '../head/api.ts';
import { msToSlot, parseRef, type Utxo } from '../ledger.ts';
import { readDepositClaims, readOrder } from '../contract.ts';
import { buildReferenceScript } from '../tx/batch.ts';
import {
  close,
  depositTiming,
  feeWallet,
  holdsLease,
  reservedLovelace,
  send,
  settle,
  spendableLovelace,
  warn,
  type Engine,
  type World,
} from './context.ts';
import { followDeposits, giveFeesBack, rebuild, startDepositBatch } from './deposits.ts';
import { discover, followPlayers } from './players.ts';
import { followWithdrawals, startHeadWithdrawal, startL1Withdrawal } from './withdrawals.ts';

const PUBLISH_VALID_SLOTS = 180;

/** What the last pass saw, for the API. */
export interface Seen {
  spendable: bigint;
  reserved: bigint;
  feeFund: bigint;
  referenceScript: Utxo | null;
}

async function readWorld(engine: Engine): Promise<World> {
  const head = engine.head.state();
  const open = head.status === 'Open';
  const [params, tip, script, wallet] = [
    await engine.chain.params(),
    await engine.chain.tip(),
    await engine.chain.utxos(engine.script.address),
    await engine.chain.utxos(engine.batcher.address),
  ];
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
      warn(engine, 'head-api', error.message);
    }
  }
  const claimed = pendingDeposits && (await claims(engine, pendingDeposits));
  return { params, tipSlot: tip.slot, head, script, wallet, snapshot, pendingDeposits, claimed };
}

/** What the pending deposits of others name. Our own are known from their jobs. */
async function claims(engine: Engine, pending: string[]): Promise<Set<string> | null> {
  const all = new Set<string>();
  for (const id of pending) {
    if (engine.store.job(id)) continue;
    let named = engine.claims.get(id);
    if (!named) {
      const tx = await engine.chain.transaction(id);
      if (!tx) return null;
      named = readDepositClaims(tx.outputs[0]?.datum);
      engine.claims.set(id, named);
    }
    for (const ref of named) all.add(ref);
  }
  return all;
}

/**
 * The UTxO that holds the validator. Looked for at the fee wallet and published from it
 * once if it is not there; a configured reference replaces both.
 */
async function referenceScript(engine: Engine, world: World): Promise<Utxo | null> {
  const { hash, cbor } = engine.script;
  const override = engine.settings.scriptReference;
  if (override) {
    const { txHash, index } = parseRef(override);
    const output = (await engine.chain.transaction(txHash))?.outputs[index];
    const good = output && output.consumedBy === null && output.refScriptHash === hash;
    warn(engine, 'reference-script', good ? null : 'SCRIPT_REFERENCE does not hold the validator of this service');
    return good ? { ...output, refScript: cbor } : null;
  }
  const found = world.wallet.find((u) => u.refScriptHash === hash);
  const jobs = engine.store.openJobs('reference');
  if (found) {
    for (const job of jobs) close(engine, job, 'done');
    warn(engine, 'reference-script', null);
    return { ...found, refScript: cbor };
  }
  warn(engine, 'reference-script', 'the validator is not published yet; batches wait');
  for (const job of jobs) {
    // In a block and not listed yet: wait rather than publish a second copy.
    if ((await settle(engine, world, job)).state === 'expired') close(engine, job, 'failed');
  }
  if (jobs.length) return null;
  const wallet = feeWallet(engine, world);
  if (!wallet.funds.length) return null;
  const validTo = Math.max(world.tipSlot, msToSlot(engine.now())) + PUBLISH_VALID_SLOTS;
  const tx = buildReferenceScript({ script: engine.script, params: world.params, wallet, validTo });
  if (!holdsLease(engine)) return null;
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
  if (world.head.status === 'Open') warn(engine, 'deposit-timing', depositTiming(engine.script, world.head));
  const { head, settings } = { head: world.head, settings: engine.settings };
  warn(
    engine,
    'head',
    head.status === 'Unreachable'
      ? 'the head cannot be reached'
      : head.status !== 'Open'
        ? `the head is ${head.status}`
        : head.synced
          ? null
          : 'the node is not in sync with the chain',
  );
  const free = spendableLovelace(world) - reservedLovelace(engine, world.params);
  warn(
    engine,
    'fee-wallet',
    free < settings.pauseBelow
      ? `the fee wallet has ${free} lovelace free, under ${settings.pauseBelow}: deposits are paused`
      : free < settings.warnBelow
        ? `the fee wallet has ${free} lovelace free, under ${settings.warnBelow}`
        : null,
  );
  if (world.snapshot) {
    const held = world.snapshot.some((u) => u.address === engine.batcher.address && !u.hasAssets && !u.datum);
    warn(engine, 'head-collateral', held ? null : 'the batcher has no ADA in the head to put up as collateral');
  }
}

const feeFund = (engine: Engine, world: World): bigint =>
  world.script.reduce((sum, u) => {
    const order = readOrder(u.datum);
    return order?.kind === 'fees' && order.batcher === engine.batcher.keyHash ? sum + u.lovelace : sum;
  }, 0n);

/** Runs one pass. Null when another process holds the lease. */
export async function tick(engine: Engine): Promise<Seen | null> {
  if (!holdsLease(engine)) return null;
  try {
    const world = await readWorld(engine);
    // Each part on its own: a failing deposit must not hold back withdrawals or refunds.
    // An empty database learns what is in flight before it starts anything.
    if (engine.store.meta('rebuilt_at') === null) await attempt(engine, 'rebuild', () => rebuild(engine));
    const ready = engine.store.meta('rebuilt_at') !== null;
    survey(engine, world);
    let reference: Utxo | null = null;
    await attempt(engine, 'reference-publish', async () => {
      reference = await referenceScript(engine, world);
    });

    await attempt(engine, 'discover', async () => discover(engine, world));
    await attempt(engine, 'follow-deposits', () => followDeposits(engine, world));
    await attempt(engine, 'follow-withdrawals', () => followWithdrawals(engine, world));
    await attempt(engine, 'follow-players', () => followPlayers(engine, world));
    if (ready) {
      await attempt(engine, 'fee-refunds', () => giveFeesBack(engine, world));
      await attempt(engine, 'withdraw-head', () => startHeadWithdrawal(engine, world));
      const found = reference as Utxo | null;
      if (found) {
        await attempt(engine, 'withdraw-l1', () => startL1Withdrawal(engine, world, found));
        await attempt(engine, 'deposit', () => startDepositBatch(engine, world, found));
      }
    }
    engine.store.prune();
    warn(engine, 'chain', null);
    return {
      spendable: spendableLovelace(world),
      reserved: reservedLovelace(engine, world.params),
      feeFund: feeFund(engine, world),
      referenceScript: reference,
    };
  } catch (error) {
    if (!(error instanceof ChainUnavailable) && !(error instanceof HeadUnavailable)) throw error;
    warn(engine, error instanceof ChainUnavailable ? 'chain' : 'head-api', error.message);
    return null;
  }
}

async function attempt(engine: Engine, what: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
    warn(engine, what, null);
  } catch (error) {
    warn(engine, what, (error as Error).message.slice(0, 300));
  }
}
