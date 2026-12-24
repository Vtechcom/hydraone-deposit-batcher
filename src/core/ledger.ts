// The ledger as the service sees it: UTxOs, protocol parameters and preprod's slots.

import C from '@emurgo/cardano-serialization-lib-nodejs';

import { encodeData, fromHex, type PlutusValue } from './plutus.ts';

export { C };

export interface Utxo {
  txHash: string;
  index: number;
  /** Bech32. */
  address: string;
  lovelace: bigint;
  /** True if it holds anything besides ADA. */
  hasAssets: boolean;
  /** Inline datum, CBOR hex. */
  datum?: string;
  /** The reference script it carries: single-CBOR Plutus V3, hex. */
  refScript?: string;
  refScriptHash?: string;
}

export const refOf = (u: { txHash: string; index: number }): string => `${u.txHash}#${u.index}`;

export function parseRef(ref: string): { txHash: string; index: number } {
  const match = /^([0-9a-f]{64})#(\d{1,4})$/.exec(ref);
  if (!match) throw new Error(`not an output reference: ${ref.slice(0, 80)}`);
  return { txHash: match[1]!, index: Number(match[2]) };
}

export interface ProtocolParams {
  minFeeA: number;
  minFeeB: number;
  maxTxSize: number;
  maxTxExMem: number;
  maxTxExSteps: number;
  priceMem: number;
  priceStep: number;
  coinsPerUtxoByte: number;
  collateralPercent: number;
  maxCollateralInputs: number;
  costModelV3: number[];
  refScriptFeePerByte: number;
  protocolMajor: number;
}

export const PREPROD = { networkId: 0, zeroTime: 1655769600000, zeroSlot: 86400, slotLength: 1000 } as const;

export const slotToMs = (slot: number): number => PREPROD.zeroTime + (slot - PREPROD.zeroSlot) * PREPROD.slotLength;
/** The slot that is running at `ms`. */
export const msToSlot = (ms: number): number =>
  PREPROD.zeroSlot + Math.floor((ms - PREPROD.zeroTime) / PREPROD.slotLength);

export const bigNum = (n: bigint | number) => C.BigNum.from_str(String(n));

export const plutusData = (value: PlutusValue) => C.PlutusData.from_bytes(encodeData(value));

export const plutusScript = (singleCborHex: string) => C.PlutusScript.new_v3(fromHex(singleCborHex));

export const scriptHashOf = (singleCborHex: string): string => plutusScript(singleCborHex).hash().to_hex();

export interface OutputSpec {
  address: string;
  lovelace: bigint;
  datum?: PlutusValue;
  /** A datum already encoded. */
  datumHex?: string;
  refScript?: string;
}

export function txOutput(spec: OutputSpec) {
  const output = C.TransactionOutput.new(C.Address.from_bech32(spec.address), C.Value.new(bigNum(spec.lovelace)));
  if (spec.datum !== undefined) output.set_plutus_data(plutusData(spec.datum));
  if (spec.datumHex !== undefined) output.set_plutus_data(C.PlutusData.from_hex(spec.datumHex));
  if (spec.refScript !== undefined) output.set_script_ref(C.ScriptRef.new_plutus_script(plutusScript(spec.refScript)));
  return output;
}

export const txInput = (u: { txHash: string; index: number }) =>
  C.TransactionInput.new(C.TransactionHash.from_hex(u.txHash), u.index);

/** The smallest ADA the ledger accepts in this output. */
export function minAda(spec: Omit<OutputSpec, 'lovelace'>, coinsPerUtxoByte: number): bigint {
  const output = txOutput({ ...spec, lovelace: 1_000_000_000n });
  return BigInt(C.min_ada_for_output(output, C.DataCost.new_coins_per_byte(bigNum(coinsPerUtxoByte))).to_str());
}

/** Ledger order of inputs: by transaction id, then index. */
export const sortInputs = <T extends { txHash: string; index: number }>(list: readonly T[]): T[] =>
  [...list].sort((a, b) => (a.txHash === b.txHash ? a.index - b.index : a.txHash < b.txHash ? -1 : 1));

export const txIdOf = (txCbor: string): string => C.FixedTransaction.from_hex(txCbor).transaction_hash().to_hex();

/** Whether a UTxO may pay for things: ADA only, no datum, and never one holding a reference script. */
export const isSpendableFunds = (u: Utxo): boolean =>
  !u.hasAssets && u.datum === undefined && u.refScript === undefined && u.refScriptHash === undefined;
