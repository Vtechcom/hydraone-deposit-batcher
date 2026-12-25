// The transactions a player signs. The game page reads each one before signing it: they do
// nothing beyond what is shown to the player.

import type { DepositOrder, WithdrawOrder } from '../../ports.ts';
import { action, depositDatum, withdrawDatum, type BatcherScript } from '../contract.ts';
import { minAda, type OutputSpec, type ProtocolParams, type Utxo } from '../ledger.ts';
import { build, NotEnoughFunds, selectCollateral, TxTooLarge, type BuiltTx } from './build.ts';
import { heldTokens, tokenOutputs, tokenOutputsSize } from './tokens.ts';

/** What the wallet keeps after a deposit: collateral to take it back with (spec §7.1). */
export const KEPT_FOR_COLLATERAL = 2_000_000n;

/** The least bytes an input takes: more of them than this allows cannot be in one transaction. */
const INPUT_BYTES = 36;
/** A deposit without its inputs and token outputs, about: for the figures told to a player. */
const ORDER_BYTES = 400;

const lovelaceOf = (list: readonly { lovelace: bigint }[]): bigint => list.reduce((s, x) => s + x.lovelace, 0n);
const largestFirst = (a: Utxo, b: Utxo): number => (a.lovelace > b.lovelace ? -1 : a.lovelace < b.lovelace ? 1 : 0);
/** Fewest assets for the most ADA first. */
const fewestAssetsFirst = (a: Utxo, b: Utxo): number => {
  const [x, y] = [a.lovelace * BigInt(b.assets!.size), b.lovelace * BigInt(a.assets!.size)];
  return x > y ? -1 : x < y ? 1 : 0;
};

/**
 * The player's order at the script. It spends ADA-only UTxOs, those with tokens only when these
 * do not suffice; every token comes back to the player, and 2 ADA or more stays in an output of
 * ADA alone. `funds` holds no UTxO with a datum or a reference script.
 */
export function buildDepositOrder(input: {
  script: BatcherScript;
  params: ProtocolParams;
  order: DepositOrder;
  /** Amount and fee. */
  total: bigint;
  funds: Utxo[];
  validTo: number;
}): BuiltTx {
  const { params, total, funds } = input;
  const address = input.order.recipient;
  const paid: OutputSpec = { address: input.script.address, lovelace: total, datum: depositDatum(input.order) };

  /** Takes UTxOs in this order until the transaction can be made of them. */
  const attempt = (order: readonly Utxo[]): BuiltTx | 'short' | 'pieces' => {
    const least = total + KEPT_FOR_COLLATERAL + BigInt(params.minFeeB);
    let have = 0n;
    for (let count = 1; count <= order.length; count++) {
      if (count * INPUT_BYTES > params.maxTxSize) return 'pieces';
      have += order[count - 1]!.lovelace;
      if (have < least) continue;
      const inputs = order.slice(0, count);
      const tokens = tokenOutputs(heldTokens(inputs), address, params);
      // Stops here too, not only at a built transaction: a wallet full of tokens costs no more.
      if (count * INPUT_BYTES + tokenOutputsSize(tokens) > params.maxTxSize) return 'pieces';
      const locked = lovelaceOf(tokens);
      if (have < least + locked) continue;
      try {
        const tx = build({
          inputs,
          outputs: [paid, ...tokens],
          change: address,
          signatures: 1,
          validTo: input.validTo,
          params,
        });
        if (have - total - locked - tx.fee >= KEPT_FOR_COLLATERAL) return tx;
      } catch (error) {
        if (error instanceof TxTooLarge) return 'pieces';
        if (!(error instanceof NotEnoughFunds)) throw error;
      }
    }
    return 'short';
  };

  const plain = funds.filter((u) => !u.hasAssets).sort(largestFirst);
  const withTokens = funds.filter((u) => u.hasAssets).sort(fewestAssetsFirst);
  let result = attempt([...plain, ...withTokens]);
  // Fewer inputs may fit where small pieces did not: one large UTxO, tokens or not.
  if (result === 'pieces' && withTokens.length) result = attempt([...funds].sort(largestFirst));
  if (typeof result !== 'string') return result;

  const tokens = tokenOutputs(heldTokens(funds), address, params);
  const size = Math.min(params.maxTxSize, ORDER_BYTES + INPUT_BYTES * funds.length + tokenOutputsSize(tokens));
  throw new DepositShort(result, {
    have: lovelaceOf(funds),
    count: funds.length,
    total,
    fee: input.order.fee,
    networkFee: BigInt(params.minFeeA * size + params.minFeeB),
    locked: lovelaceOf(tokens),
  });
}

const ada = (lovelace: bigint) => `${Number(lovelace) / 1e6} ADA`;

/** Why a deposit cannot be made of a wallet, in words for its player. */
export class DepositShort extends NotEnoughFunds {
  constructor(
    reason: 'short' | 'pieces',
    figures: { have: bigint; count: number; total: bigint; fee: bigint; networkFee: bigint; locked: bigint },
  ) {
    const { have, count, total, fee, networkFee, locked } = figures;
    const needed = total + networkFee + KEPT_FOR_COLLATERAL + locked;
    const parts =
      `${ada(total - fee)} to deposit, ${ada(fee)} fee, about ${ada(networkFee)} network fee, ` +
      `${ada(KEPT_FOR_COLLATERAL)} that stays with you` +
      (locked ? ` and ${ada(locked)} that stays with your tokens` : '');
    super(
      reason === 'pieces' && have >= needed
        ? `Your wallet has ${ada(have)}, but in ${count} pieces, too many for one transaction. ` +
            `This deposit needs about ${ada(needed)}: ${parts}. ` +
            'Deposit less, or send your ADA to your own address in fewer, larger pieces first.'
        : `Your wallet has ${ada(have)} that can be used, and this deposit needs about ${ada(needed)}: ${parts}.`,
    );
    this.name = 'DepositShort';
  }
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
    inHead: true,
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
    inHead: input.inHead,
  });
}
