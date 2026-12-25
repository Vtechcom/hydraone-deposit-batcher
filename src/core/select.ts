// Which waiting orders go into the next batch (spec §6).

import type { DepositOrder, WithdrawOrder } from '../ports.ts';
import { ownsRecipient } from './address.ts';
import { minAda, refOf, type Utxo } from './ledger.ts';
import type { OrderUtxo } from './tx/batch.ts';

export const BATCH_SIZE = 20;
export const PER_OWNER = 3;
export const MIN_DEPOSIT = 3_000_000n;
export const MIN_WITHDRAWAL = 1_600_000n;
export const REFUND_AFTER_MS = 60 * 60 * 1000;
/** A deposit is batched only while its owner cannot take it back for this long. */
export const REFUND_MARGIN_MS = 10 * 60 * 1000;
export const WINDOW_MS = 24 * 60 * 60 * 1000;

const limited = <T extends { utxo: Utxo; order: { owner: string } }>(
  list: T[],
  allow: (o: T) => boolean = () => true,
  size = BATCH_SIZE,
): T[] => {
  const perOwner = new Map<string, number>();
  const chosen: T[] = [];
  for (const item of list) {
    if (chosen.length === size) break;
    const n = perOwner.get(item.order.owner) ?? 0;
    if (n >= PER_OWNER || !allow(item)) continue;
    perOwner.set(item.order.owner, n + 1);
    chosen.push(item);
  }
  return chosen;
};

export interface DepositRules {
  batcher: string;
  operator: string;
  headId: string;
  fee: bigint;
  now: number;
  /** References taken by a transaction in flight, or found to break a batch. */
  excluded: ReadonlySet<string>;
  /** The fee this service quoted for an order it built. */
  quoted?: (ref: string) => bigint | null;
  size?: number;
}

export const depositEligible = (o: OrderUtxo<DepositOrder>, rules: DepositRules): boolean =>
  !o.utxo.hasAssets &&
  o.utxo.refScriptHash === undefined &&
  !rules.excluded.has(refOf(o.utxo)) &&
  o.order.batcher === rules.batcher &&
  ownsRecipient(o.order) &&
  o.order.operator === rules.operator &&
  o.order.headId === rules.headId &&
  // The published fee, or one published before it was lowered; an order built here keeps its own.
  ((o.order.fee >= rules.fee && o.order.fee <= 2n * rules.fee) || rules.quoted?.(refOf(o.utxo)) === o.order.fee) &&
  o.utxo.lovelace - o.order.fee >= MIN_DEPOSIT &&
  o.order.refundAfter - rules.now >= REFUND_MARGIN_MS;

/** Oldest first: `refundAfter` follows the time of the order. */
export const selectDeposits = (
  orders: OrderUtxo<DepositOrder>[],
  rules: DepositRules,
): OrderUtxo<DepositOrder>[] =>
  limited(
    orders
      .filter((o) => depositEligible(o, rules))
      .sort((a, b) => a.order.refundAfter - b.order.refundAfter || refOf(a.utxo).localeCompare(refOf(b.utxo))),
    undefined,
    rules.size,
  );

export interface WithdrawalRules {
  batcher: string;
  coinsPerUtxoByte: number;
  excluded: ReadonlySet<string>;
  /** How many of this owner's orders may still be picked now; absent means no limit. */
  quota?: (owner: string) => number;
  /** True for an order that was counted before. */
  counted?: (ref: string) => boolean;
  /** When an order was first seen. */
  since?: (ref: string) => number;
  size?: number;
}

export const withdrawalEligible = (o: OrderUtxo<WithdrawOrder>, rules: WithdrawalRules): boolean =>
  !o.utxo.hasAssets &&
  o.utxo.refScriptHash === undefined &&
  !rules.excluded.has(refOf(o.utxo)) &&
  o.order.batcher === rules.batcher &&
  ownsRecipient(o.order) &&
  // A payout below the ledger's minimum would make the whole batch invalid on L1.
  o.utxo.lovelace >= minAda({ address: o.order.recipient }, rules.coinsPerUtxoByte);

/**
 * Owners with the fewest orders waiting come first, then the oldest order, so that one flood
 * does not push others back. Orders over the owner's daily limit wait, and do not take
 * anybody else's place.
 */
export function selectWithdrawals(
  orders: OrderUtxo<WithdrawOrder>[],
  rules: WithdrawalRules,
): OrderUtxo<WithdrawOrder>[] {
  const taken = new Map<string, number>();
  const eligible = orders.filter((o) => withdrawalEligible(o, rules));
  const waiting = new Map<string, number>();
  for (const o of eligible) waiting.set(o.order.owner, (waiting.get(o.order.owner) ?? 0) + 1);
  const since = (o: OrderUtxo<WithdrawOrder>) => rules.since?.(refOf(o.utxo)) ?? 0;
  return limited(
    eligible.sort(
      (a, b) =>
        waiting.get(a.order.owner)! - waiting.get(b.order.owner)! ||
        since(a) - since(b) ||
        refOf(a.utxo).localeCompare(refOf(b.utxo)),
    ),
    (o) => {
      if (!rules.quota || rules.counted?.(refOf(o.utxo))) return true;
      const n = taken.get(o.order.owner) ?? 0;
      if (n >= rules.quota(o.order.owner)) return false;
      taken.set(o.order.owner, n + 1);
      return true;
    },
    rules.size,
  );
}
