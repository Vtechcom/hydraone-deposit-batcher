// What one pass of the loop works with: its dependencies, what it read of the world, and the
// two things every part does, sending a stored transaction and picking the wallet's money.

import type { OperatorWarning } from '../../ports.ts';
import { ChainUnavailable, SubmitRejected, type ChainApi, type TxOnChain } from '../chain/api.ts';
import type { BatcherScript } from '../contract.ts';
import type { HeadApi, HeadState, PaidOutput } from '../head/api.ts';
import { headCharges } from '../head/fees.ts';
import type { Signer } from '../keys.ts';
import type { Params, Trace } from '../record.ts';
import { ScriptFailed } from '../evaluate.ts';
import { C, isSpendableFunds, msToSlot, refOf, type ProtocolParams, type Utxo } from '../ledger.ts';
import type { Job, Store } from '../store.ts';
import { TxTooLarge } from '../tx/build.ts';
import { refundOutputs } from '../tx/recover.ts';
import type { FeeWallet } from '../tx/batch.ts';

export type Log = (level: 'info' | 'warn' | 'error', event: string, fields?: Record<string, string | number>) => void;

export interface EngineSettings {
  operator: string;
  depositFee: bigint;
  /** Below this much spendable ADA no new deposit is taken or batched. */
  pauseBelow: bigint;
  warnBelow: bigint;
  /** The same for the node's own wallet, which pays increments and decrements. */
  nodeWalletPauseBelow: bigint;
  nodeWalletWarnBelow: bigint;
  withdrawalsPerDay: number;
  /** What the service puts into the head as its own collateral; 0 leaves that to the operator. */
  headCollateral: bigint;
  /** Decommits the head may make at once, and how long until it may make one more. */
  withdrawalBurst: number;
  withdrawalRefillMs: number;
  /** A deposit the head has not taken this long after its activation is stalled. */
  depositStallMs: number;
  /** From the upper bound of a batch to the deadline of its deposit; `min_lock` if more. */
  depositWindowMs: number;
  /** Blocks on top of a transaction before its job is closed: a rollback can still undo it. */
  confirmationBlocks: number;
  /** Overrides where the reference script is looked for. */
  scriptReference?: string;
}

export interface HeadEvents {
  finalized: Set<string>;
  /** When the node first said each deposit is active. */
  activated: Map<string, number>;
  expired: Set<string>;
  /** What the node said each decrement paid on L1, and when. */
  decommitted: { at: number; outputs: PaidOutput[] }[];
  /** Refusals by transaction id. */
  refused: Map<string, string>;
}

export interface Engine {
  chain: ChainApi;
  head: HeadApi;
  store: Store;
  script: BatcherScript;
  batcher: Signer;
  settings: EngineSettings;
  now: () => number;
  log: Log;
  /** What the cycles say of themselves. */
  trace: Trace;
  holder: string;
  events: HeadEvents;
  /** Orders that made a batch fail, and until when they are left out. */
  broken: Map<string, number>;
  /** Set while the process stops: nothing more is sent. */
  stopping: boolean;
  /** The head's ledger parameters and when they were read. */
  headParams: { at: number; value: ProtocolParams } | null;
  /** What was read of L1 and when: when nothing is going on it is not read every pass. */
  read: {
    script: { at: number; value: Utxo[] } | null;
    wallet: { at: number; value: Utxo[] } | null;
    nodeWallet: { at: number; keyHash: string; lovelace: bigint } | null;
    reference: { at: number; value: Utxo | null } | null;
  };
  /** A player just sent something: read it all at the next pass. */
  stale: boolean;
  /** When an unconfirmed player transaction was last sent again. */
  resent: Map<string, number>;
  warnings: Map<string, OperatorWarning>;
}

export interface World {
  params: ProtocolParams;
  tipSlot: number;
  head: HeadState;
  /** UTxOs at the batcher script on L1. */
  script: Utxo[];
  wallet: Utxo[];
  /** The confirmed snapshot; null while the head is not open. */
  snapshot: Utxo[] | null;
  pendingDeposits: string[] | null;
  /** The head's ledger parameters; null while it is not open. */
  headParams: ProtocolParams | null;
}

/**
 * How long after the upper bound of a batch the head has to take it. Long by default, so
 * that small deposits of strangers or a node that is down for a while do not push the
 * batch past it.
 */
export const depositWindow = (script: BatcherScript, windowMs: number): number => Math.max(script.minLockMs, windowMs);

/**
 * Why the node's settings cannot be served, or null. The head must be able to take a
 * deposit within `min_lock`, and the deadline asked for must be one the contract accepts.
 */
export function depositTiming(script: BatcherScript, head: HeadState, windowMs: number): string | null {
  const { depositPeriodMs: period, depositActivationMs: activation } = head;
  if (period === null || activation === null) return 'the node has not said what its deposit period is';
  const seconds = (ms: number) => `${ms / 1000} s`;
  if (activation + period >= script.minLockMs) {
    return `the node's deposit activation (${seconds(activation)}) and period (${seconds(period)}) must add up to less than min_lock (${seconds(script.minLockMs)})`;
  }
  // The bounds of a batch are about two minutes apart.
  if (depositWindow(script, windowMs) > script.maxLockMs - 180_000) {
    return `max_lock (${seconds(script.maxLockMs)}) is too short for the deadline this service sets`;
  }
  return null;
}

/**
 * The head's ledger may not allow an output below L1's minimum: what it holds could then
 * not leave it, and would block the head's deposits and withdrawals.
 */
export const headMinAdaTooLow = (world: { params: ProtocolParams; headParams: ProtocolParams | null }): boolean =>
  world.headParams !== null && world.headParams.coinsPerUtxoByte < world.params.coinsPerUtxoByte;

/**
 * The head's parameters are known and ask for no fee. Only then is a transaction made in the
 * head: the node would refuse one without the fee, and none is ever paid (head/fees.ts).
 */
export const headIsFree = (world: { headParams: ProtocolParams | null }): boolean =>
  world.headParams !== null && headCharges(world.headParams).length === 0;

/** True when the node's wallet is known to be too low to take another deposit. */
export const nodeWalletLow = (engine: Engine): boolean =>
  engine.read.nodeWallet !== null && engine.read.nodeWallet.lovelace < engine.settings.nodeWalletPauseBelow;

/**
 * Something on L1 is under way or waiting to be: the chain is then read every pass, its
 * time and the fee wallet included.
 */
export function busyOnL1(engine: Engine, script: readonly Utxo[]): boolean {
  const { store } = engine;
  // A withdrawal whose payout is only searched for now and then does not count.
  if (store.openJobs().some((j) => !j.data.unproven) || store.debts().length || store.sentCancels().some((c) => !c.inHead)) return true;
  const atScript = new Set(script.map(refOf));
  return store
    .transfersByStatus('submitted', 'waiting', 'batched')
    .some((t) => t.kind === 'deposit' || atScript.has(t.ref));
}

/** Deep enough that a rollback is not expected to undo it. */
export async function confirmed(engine: Engine, txId: string): Promise<boolean> {
  const inclusion = await engine.chain.inclusion(txId);
  if (inclusion === null) return false;
  engine.trace.batch(txId, 'batch-in-block', 'In a block');
  if (inclusion.depth < engine.settings.confirmationBlocks) return false;
  engine.trace.batch(txId, 'batch-confirmed', 'Deep enough to be settled');
  return true;
}

/** How far the clock may run ahead of the latest block and still set a validity bound. */
const CLOCK_AHEAD_SLOTS = 120;

/** The slot validity bounds count from: the clock, but never far past the chain. */
export const nowSlot = (engine: Engine, world: World): number =>
  Math.max(world.tipSlot, Math.min(msToSlot(engine.now()), world.tipSlot + CLOCK_AHEAD_SLOTS));

export const RESEND_MS = 30_000;
/** How far past its upper bound a transaction must be, unseen, before it is given up. */
export const EXPIRY_MARGIN_SLOTS = 60;
export const LEASE_MS = 30_000;

/** `textCode` for the console, where one code stands for more than one sentence. */
export function warn(
  engine: Engine,
  code: string,
  message: string | null,
  params: Params = {},
  textCode?: string,
): void {
  if (message === null) {
    engine.warnings.delete(code);
    return;
  }
  if (engine.warnings.get(code)?.message !== message) engine.log('warn', code, { message });
  engine.warnings.set(code, { code, message, params, ...(textCode !== undefined && { textCode }) });
}

export const inputsOf = (cbor: string): string[] => {
  if (!cbor) return [];
  const inputs = C.Transaction.from_hex(cbor).body().inputs();
  return Array.from({ length: inputs.len() }, (_, i) => {
    const input = inputs.get(i);
    return `${input.transaction_id().to_hex()}#${input.index()}`;
  });
};

/** A provider may still list what a transaction that just landed has spent. */
const LAG_MS = 10 * 60 * 1000;

/** Everything a transaction in flight, or one that just landed, spends. */
export const inFlight = (engine: Engine): Set<string> =>
  new Set(
    [...engine.store.openJobs(), ...engine.store.doneJobs(engine.now() - LAG_MS)].flatMap((job) => inputsOf(job.cbor)),
  );

export function feeWallet(engine: Engine, world: World): FeeWallet {
  const busy = inFlight(engine);
  return {
    keyHash: engine.batcher.keyHash,
    address: engine.batcher.address,
    funds: world.wallet.filter((u) => isSpendableFunds(u) && !busy.has(refOf(u))),
  };
}

/** Fees that may still have to go back to players, as the outputs that would pay them. */
export function reservedLovelace(engine: Engine, params: ProtocolParams): bigint {
  const owed = [
    // The batcher's own order is owed to nobody else.
    ...engine.store
      .openJobs('deposit')
      .flatMap((job) => job.data.orders ?? [])
      .filter((o) => o.owner !== engine.batcher.keyHash),
    ...engine.store.debts().map((d) => ({ ref: d.ref, recipient: d.address, fee: String(d.fee) })),
  ];
  const refunds = owed.map((o) => ({ txHash: '00'.repeat(32), index: 0, address: o.recipient, fee: BigInt(o.fee) }));
  return refundOutputs(refunds, params).reduce((s, o) => s + o.lovelace, 0n);
}

export const spendableLovelace = (world: World): bigint =>
  world.wallet.filter(isSpendableFunds).reduce((s, u) => s + u.lovelace, 0n);

export const holdsLease = (engine: Engine): boolean =>
  !engine.stopping && engine.store.lease(engine.holder, LEASE_MS);

/** A broken order is tried again later: the cause may have been something else. */
const BROKEN_MS = 10 * 60 * 1000;

export const brokenOrders = (engine: Engine): string[] =>
  [...engine.broken].filter(([, until]) => until > engine.now()).map(([ref]) => ref);

/**
 * Takes as many orders as fit the ledger's limits. If the contract refuses the batch, the
 * orders are tried one by one and those that fail alone are left out, so that one broken
 * order does not block the rest. If all fail, the fault is elsewhere and nothing is marked.
 */
export function buildWhatFits<O extends { utxo: Utxo }, T>(
  engine: Engine,
  orders: O[],
  attempt: (list: O[]) => T,
): { tx: T; used: O[] } | null {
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
      const failed: { ref: string; reason: string }[] = [];
      const good = list.filter((o) => {
        try {
          attempt([o]);
          return true;
        } catch (alone) {
          if (!(alone instanceof ScriptFailed)) throw alone;
          failed.push({ ref: refOf(o.utxo), reason: alone.message.slice(0, 300) });
          return false;
        }
      });
      if (!failed.length || (!good.length && list.length > 1)) throw error;
      for (const f of failed) {
        engine.broken.set(f.ref, engine.now() + BROKEN_MS);
        engine.log('error', 'order-breaks-batch', f);
      }
      list = good;
    }
  }
  return null;
}

/** Sends a stored batch transaction again or for the first time. Never anything else. */
export async function send(engine: Engine, job: Job): Promise<void> {
  if (!job.cbor || !holdsLease(engine)) return;
  const first = job.sentAt === null;
  job.sentAt = engine.now();
  engine.store.saveJob(job);
  try {
    await engine.chain.submit(job.cbor);
    engine.log('info', 'sent', { kind: job.kind, txId: job.txId });
    const params = { kind: job.kind, txId: job.txId };
    if (first) engine.trace.did('batch-sent', `sent the ${job.kind} transaction`, params, job.txId);
    else engine.trace.did('batch-resent', `sent the ${job.kind} transaction again`, params, job.txId);
    engine.trace.batch(job.txId, 'batch-sent', 'Sent to the chain');
  } catch (error) {
    // Refused may mean it is already in; unreachable says nothing. Both are settled by
    // looking at the chain, and by sending the same bytes again until it expires.
    if (!(error instanceof SubmitRejected) && !(error instanceof ChainUnavailable)) throw error;
    engine.log('warn', 'send-failed', { kind: job.kind, txId: job.txId, reason: error.message.slice(0, 300) });
    const params = { kind: job.kind, txId: job.txId, reason: error.message.slice(0, 300) };
    const message = `the ${job.kind} transaction was not taken; it is sent again: ${params.reason}`;
    if (first) engine.trace.fail('send-failed', message, params);
    else engine.trace.why('send-failed', message, params);
  }
}

/** Where a sent L1 transaction stands; resends it while it can still be included. */
export async function settle(
  engine: Engine,
  world: World,
  job: Job,
): Promise<{ state: 'onchain'; tx: TxOnChain } | { state: 'pending' | 'expired' }> {
  const tx = await engine.chain.transaction(job.txId);
  if (tx) {
    engine.trace.batch(job.txId, 'batch-in-block', 'In a block');
    return { state: 'onchain', tx };
  }
  if (job.validTo !== null && world.tipSlot > job.validTo + EXPIRY_MARGIN_SLOTS) return { state: 'expired' };
  if (job.sentAt === null || engine.now() - job.sentAt >= RESEND_MS) await send(engine, job);
  return { state: 'pending' };
}

export interface Ending {
  code: string;
  message: string;
}

const ENDINGS: Record<'done' | 'failed', Ending> = {
  done: { code: 'batch-done', message: 'Done' },
  failed: { code: 'batch-failed', message: 'Given up: it can no longer reach the chain' },
};

export function close(engine: Engine, job: Job, status: 'done' | 'failed', ending: Ending = ENDINGS[status]): void {
  job.status = status;
  engine.store.saveJob(job);
  engine.log('info', `job-${status}`, { kind: job.kind, txId: job.txId });
  const params = { kind: job.kind, txId: job.txId };
  engine.trace.did(`job-${status}`, `${job.kind} ${job.txId} is ${status === 'done' ? 'done' : 'given up'}`, params, job.txId);
  engine.trace.batch(job.txId, ending.code, ending.message);
}
