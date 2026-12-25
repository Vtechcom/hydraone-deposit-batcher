// How often withdrawals may be batched, for the whole head. The node's own wallet pays every
// decrement, and nothing on chain limits who may write an order: an owner is just a field of
// the datum. So the batches are counted, whoever the orders are from. A quiet head pays out
// at once; under a flood orders gather into full batches.
//
// A bucket holds up to `burst` batches and gets one back every refill period. It is kept in
// the store, so a restart does not fill it.

import type { Engine } from './context.ts';

/** `l1` is for orders already on L1, paid from the fee wallet: one batch per refill period. */
export type Bucket = 'decommit' | 'l1';

const burst = (engine: Engine, bucket: Bucket): number => (bucket === 'l1' ? 1 : engine.settings.withdrawalBurst);

/** Batches that may be made now, with the part of the next one already refilled. */
export function available(engine: Engine, bucket: Bucket): number {
  const full = burst(engine, bucket);
  const stored = engine.store.meta(`budget:${bucket}`);
  if (stored === null) return full;
  const { tokens, at } = JSON.parse(stored) as { tokens: number; at: number };
  const refilled = Math.max(0, engine.now() - at) / engine.settings.withdrawalRefillMs;
  return Math.min(full, tokens + refilled);
}

const keep = (engine: Engine, bucket: Bucket, tokens: number): void =>
  engine.store.setMeta(`budget:${bucket}`, JSON.stringify({ tokens, at: engine.now() }));

export const spend = (engine: Engine, bucket: Bucket): void => keep(engine, bucket, available(engine, bucket) - 1);

/** For a batch that turned out to cost nothing: refused, or never in a block. */
export const giveBack = (engine: Engine, bucket: Bucket): void =>
  keep(engine, bucket, Math.min(burst(engine, bucket), available(engine, bucket) + 1));

/** Milliseconds until `batches` of them may have been made. */
export const msUntil = (engine: Engine, bucket: Bucket, batches: number): number =>
  Math.max(0, batches - available(engine, bucket)) * engine.settings.withdrawalRefillMs;
