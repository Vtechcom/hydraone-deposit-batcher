// The transactions a player signs. The game page reads each one before signing it: they do
// nothing beyond what is shown to the player.

import type { DepositOrder, WithdrawOrder } from '../../ports.ts';
import { action, depositDatum, withdrawDatum, type BatcherScript } from '../contract.ts';
import { minAda, type ProtocolParams, type Utxo } from '../ledger.ts';
import { build, NotEnoughFunds, selectCollateral, selectFunds, type BuiltTx } from './build.ts';

/** What the wallet keeps after a deposit: collateral to take it back with (spec §7.1). */
export const KEPT_FOR_COLLATERAL = 2_000_000n;

export function buildDepositOrder(input: {
  script: BatcherScript;
  params: ProtocolParams;
  order: DepositOrder;
  /** Amount and fee. */
  total: bigint;
  /** The wallet's ADA-only UTxOs. */
  funds: Utxo[];
  validTo: number;
}): BuiltTx {
  return build({
    // The margin over what is kept covers the network fee.
    inputs: selectFunds(input.funds, input.total, KEPT_FOR_COLLATERAL + 500_000n),
    outputs: [{ address: input.script.address, lovelace: input.total, datum: depositDatum(input.order) }],
    change: input.order.recipient,
    signatures: 1,
    validTo: input.validTo,
    params: input.params,
  });
}

export function buildWithdrawOrder(input: {
  script: BatcherScript;
  /** The head's ledger parameters. */
  params: ProtocolParams;
  order: WithdrawOrder;
  amount: bigint | 'all';
  /** The player's ADA-only UTxOs in the head. */
  coins: Utxo[];
  validTo: number;
}): BuiltTx & { amount: bigint } {
  const { coins, order } = input;
  const balance = coins.reduce((s, u) => s + u.lovelace, 0n);
  const amount = input.amount === 'all' ? balance : input.amount;
  if (amount > balance) throw new NotEnoughFunds(`${balance} lovelace in the head, ${amount} asked for`);
  const smallestChange = minAda({ address: order.recipient }, input.params.coinsPerUtxoByte);
  const sorted = [...coins].sort((a, b) => (a.lovelace > b.lovelace ? -1 : 1));
  const chosen: Utxo[] = [];
  let have = 0n;
  for (const u of sorted) {
    if (input.amount !== 'all' && (have === amount || have - amount >= smallestChange)) break;
    chosen.push(u);
    have += u.lovelace;
  }
  if (have !== amount && have - amount < smallestChange) {
    throw new NotEnoughFunds(`withdraw everything, or leave at least ${smallestChange} lovelace`);
  }
  const tx = build({
    inputs: chosen,
    outputs: [{ address: input.script.address, lovelace: amount, datum: withdrawDatum(order) }],
    change: order.recipient,
    signatures: 1,
    validTo: input.validTo,
    params: input.params,
    zeroFee: true,
  });
  return { ...tx, amount };
}

/** The owner takes an order back: on L1 after `refundAfter`, in the head at any time. */
export function buildRefund(input: {
  script: BatcherScript;
  params: ProtocolParams;
  order: Utxo;
  owner: string;
  /** Where everything goes, and whose UTxOs serve as collateral. */
  address: string;
  funds: Utxo[];
  /** The reference script on L1; without one the script goes into the transaction. */
  referenceScript?: Utxo;
  validFrom?: number;
  validTo: number;
  inHead: boolean;
}): BuiltTx {
  return build({
    inputs: [{ ...input.order, redeemer: action.refund }],
    outputs: [],
    change: input.address,
    ...(input.referenceScript ? { referenceInputs: [input.referenceScript] } : { scripts: [input.script.cbor] }),
    collateral: selectCollateral(input.funds, [], 1_500_000n),
    collateralReturn: input.address,
    requiredSigners: [input.owner],
    signatures: 1,
    ...(input.validFrom !== undefined && { validFrom: input.validFrom }),
    validTo: input.validTo,
    params: input.params,
    zeroFee: input.inHead,
  });
}
