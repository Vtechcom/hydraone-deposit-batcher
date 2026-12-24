// A deposit the head did not take goes back to the wallets it was for, and the fee each
// player paid goes back with it, out of the fee wallet (spec §4.2).

import { hydraRecover, type Commit } from '../contract.ts';
import { minAda, type OutputSpec, type ProtocolParams, type Utxo } from '../ledger.ts';
import { fromHex } from '../plutus.ts';
import { build, selectCollateral, selectFunds, type BuiltTx } from './build.ts';
import { FEE_REFUND_LABEL, type FeeWallet } from './batch.ts';

export interface FeeRefund {
  /** The order the fee was paid for. */
  txHash: string;
  index: number;
  address: string;
  fee: bigint;
}

/** The fee, raised to the smallest amount an output may hold. */
export function refundOutputs(refunds: FeeRefund[], params: ProtocolParams): OutputSpec[] {
  return refunds
    .filter((r) => r.fee > 0n)
    .map((r) => {
      const min = minAda({ address: r.address }, params.coinsPerUtxoByte);
      return { address: r.address, lovelace: r.fee > min ? r.fee : min };
    });
}

const marker = (refunds: FeeRefund[]) => ({
  label: FEE_REFUND_LABEL,
  entries: refunds.filter((r) => r.fee > 0n).map((r) => [fromHex(r.txHash), r.index]),
});

export function buildRecovery(input: {
  params: ProtocolParams;
  wallet: FeeWallet;
  /** The deposit's output at the Hydra script. */
  deposit: Utxo;
  commits: Commit[];
  /** The Hydra deposit validator, single-CBOR hex. */
  hydraScript: string;
  refunds: FeeRefund[];
  validFrom: number;
  validTo: number;
}): BuiltTx {
  const { wallet, params } = input;
  const back = input.commits.map((c) => ({ address: c.recipient.bech32, lovelace: c.lovelace }));
  const fees = refundOutputs(input.refunds, params);
  const owed = fees.reduce((s, o) => s + o.lovelace, 0n);
  // Little beyond the fees themselves: a nearly empty wallet must still recover.
  const funds = selectFunds(wallet.funds, owed + 1_000_000n, 1_000_000n);
  return build({
    inputs: [{ ...input.deposit, redeemer: hydraRecover(input.commits.length) }, ...funds],
    // The deposit validator checks the first outputs only, so the fees follow them.
    outputs: [...back, ...fees],
    change: wallet.address,
    scripts: [input.hydraScript],
    collateral: selectCollateral(wallet.funds, funds, 2_000_000n),
    collateralReturn: wallet.address,
    signatures: 1,
    validFrom: input.validFrom,
    validTo: input.validTo,
    ...(fees.length > 0 && { metadata: marker(input.refunds) }),
    params,
  });
}

/** For a deposit somebody else recovered first. */
export function buildFeeRefund(input: {
  params: ProtocolParams;
  wallet: FeeWallet;
  refunds: FeeRefund[];
  validTo: number;
}): BuiltTx {
  const outputs = refundOutputs(input.refunds, input.params);
  if (!outputs.length) throw new Error('nothing to give back');
  const owed = outputs.reduce((s, o) => s + o.lovelace, 0n);
  return build({
    inputs: selectFunds(input.wallet.funds, owed + 1_000_000n, 1_000_000n),
    outputs,
    change: input.wallet.address,
    signatures: 1,
    validTo: input.validTo,
    metadata: marker(input.refunds),
    params: input.params,
  });
}
