// The operator takes the fees out of the pots (spec §4.2). Built and signed on the
// operator's machine: the server never holds this key.

import { action, type BatcherScript } from '../contract.ts';
import { refOf, type ProtocolParams, type Utxo } from '../ledger.ts';
import { build, selectCollateral, selectFunds, type BuiltTx } from './build.ts';

export function buildCollect(input: {
  script: BatcherScript;
  referenceScript?: Utxo;
  params: ProtocolParams;
  pots: Utxo[];
  operator: { keyHash: string; address: string };
  /** The operator's ADA-only UTxOs: they pay the network fee and serve as collateral. */
  funds: Utxo[];
  destination: string;
  validTo: number;
}): BuiltTx & { collected: bigint } {
  const collected = input.pots.reduce((s, u) => s + u.lovelace, 0n);
  if (!input.pots.length) throw new Error('there are no fees to collect');
  const funds = selectFunds(input.funds, 1_000_000n, 1_000_000n);
  const pots = new Set(input.pots.map(refOf));
  const tx = build({
    inputs: [...input.pots, ...funds].map((u) => (pots.has(refOf(u)) ? { ...u, redeemer: action.collectFees } : u)),
    outputs: [{ address: input.destination, lovelace: collected }],
    change: input.operator.address,
    ...(input.referenceScript ? { referenceInputs: [input.referenceScript] } : { scripts: [input.script.cbor] }),
    collateral: selectCollateral(input.funds, funds),
    collateralReturn: input.operator.address,
    requiredSigners: [input.operator.keyHash],
    signatures: 1,
    validTo: input.validTo,
    params: input.params,
  });
  return { ...tx, collected };
}
