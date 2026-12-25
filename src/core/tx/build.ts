// A transaction builder on explicit inputs and outputs: script inputs spent with an inline
// or a referenced script, execution units computed here, the fee and the limits taken from
// the chain's parameters.

import { costModels, evaluate, type ExUnits } from '../evaluate.ts';
import {
  bigNum,
  C,
  minAda,
  plutusData,
  plutusScript,
  refOf,
  sortInputs,
  txInput,
  txOutput,
  type OutputSpec,
  type ProtocolParams,
  type Utxo,
} from '../ledger.ts';
import type { PlutusValue } from '../plutus.ts';

export type Input = Utxo & { redeemer?: PlutusValue };

export interface TxSpec {
  inputs: Input[];
  outputs: OutputSpec[];
  /** Null: the transaction must balance exactly. */
  change: string | null;
  referenceInputs?: Utxo[];
  /** Scripts carried in the witnesses, single-CBOR hex. */
  scripts?: string[];
  collateral?: Utxo[];
  collateralReturn?: string;
  requiredSigners?: string[];
  /** How many key witnesses the finished transaction will carry; they are paid for by size. */
  signatures: number;
  /** Slots. */
  validFrom?: number;
  validTo?: number;
  /** Transaction metadata: label to a list of byte strings and integers. */
  metadata?: { label: number; entries: (Uint8Array | number)[][] };
  params: ProtocolParams;
  /** A transaction of a head: its fee is 0 whatever the parameters say (head/fees.ts). */
  inHead?: boolean;
}

export interface BuiltTx {
  /** Unsigned. */
  cbor: string;
  txId: string;
  fee: bigint;
  size: number;
  units: ExUnits;
}

/** The transaction does not fit the ledger's limits: fewer orders may. */
export class TxTooLarge extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TxTooLarge';
  }
}

export class NotEnoughFunds extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotEnoughFunds';
  }
}

/** Bytes a key witness adds, with the set's own framing counted once. */
const WITNESS_BYTES = 102;
const WITNESS_SET_BYTES = 8;

const inputSet = (list: readonly Utxo[]) => {
  const set = C.TransactionInputs.new();
  for (const u of list) set.add(txInput(u));
  return set;
};

function auxiliary(metadata: NonNullable<TxSpec['metadata']>) {
  const list = C.MetadataList.new();
  for (const entry of metadata.entries) {
    const item = C.MetadataList.new();
    for (const v of entry) {
      item.add(
        typeof v === 'number' ? C.TransactionMetadatum.new_int(C.Int.new_i32(v)) : C.TransactionMetadatum.new_bytes(v),
      );
    }
    list.add(C.TransactionMetadatum.new_list(item));
  }
  const general = C.GeneralTransactionMetadata.new();
  general.insert(bigNum(metadata.label), C.TransactionMetadatum.new_list(list));
  const data = C.AuxiliaryData.new();
  data.set_metadata(general);
  return data;
}

interface Draft {
  cbor: string;
  txId: string;
}

function assemble(spec: TxSpec, inputs: Input[], fee: bigint, change: bigint, units: Map<number, ExUnits>): Draft {
  const outputs = C.TransactionOutputs.new();
  for (const o of spec.outputs) outputs.add(txOutput(o));
  if (change > 0n) outputs.add(txOutput({ address: spec.change!, lovelace: change }));
  const body = C.TransactionBody.new_tx_body(inputSet(inputs), outputs, bigNum(fee));
  if (spec.validFrom !== undefined) body.set_validity_start_interval_bignum(bigNum(spec.validFrom));
  if (spec.validTo !== undefined) body.set_ttl(bigNum(spec.validTo));
  if (spec.referenceInputs?.length) body.set_reference_inputs(inputSet(spec.referenceInputs));
  if (spec.requiredSigners?.length) {
    const hashes = C.Ed25519KeyHashes.new();
    for (const h of spec.requiredSigners) hashes.add(C.Ed25519KeyHash.from_hex(h));
    body.set_required_signers(hashes);
  }
  const witnesses = C.TransactionWitnessSet.new();
  const redeemers = C.Redeemers.new();
  inputs.forEach((u, i) => {
    if (u.redeemer === undefined) return;
    const x = units.get(i) ?? { mem: 0, steps: 0 };
    const budget = C.ExUnits.new(bigNum(x.mem), bigNum(x.steps));
    redeemers.add(C.Redeemer.new(C.RedeemerTag.new_spend(), bigNum(i), plutusData(u.redeemer), budget));
  });
  if (redeemers.len() > 0) {
    body.set_script_data_hash(C.hash_script_data(redeemers, costModels(spec.params)));
    witnesses.set_redeemers(redeemers);
    if (spec.collateral?.length) body.set_collateral(inputSet(spec.collateral));
    if (spec.collateralReturn && fee > 0n) {
      const total = (fee * BigInt(spec.params.collateralPercent) + 99n) / 100n;
      const held = (spec.collateral ?? []).reduce((s, u) => s + u.lovelace, 0n);
      body.set_total_collateral(bigNum(total));
      body.set_collateral_return(txOutput({ address: spec.collateralReturn, lovelace: held - total }));
    }
  }
  if (spec.scripts?.length) {
    const scripts = C.PlutusScripts.new();
    for (const s of spec.scripts) scripts.add(plutusScript(s));
    witnesses.set_plutus_scripts(scripts);
  }
  const data = spec.metadata ? auxiliary(spec.metadata) : undefined;
  if (data) body.set_auxiliary_data_hash(C.hash_auxiliary_data(data));
  const tx = C.Transaction.new(body, witnesses, data);
  const cbor = tx.to_hex();
  return { cbor, txId: C.FixedTransaction.from_hex(cbor).transaction_hash().to_hex() };
}

const sameUnits = (a: Map<number, ExUnits>, b: Map<number, ExUnits>) =>
  a.size === b.size && [...a].every(([i, x]) => b.get(i)?.mem === x.mem && b.get(i)?.steps === x.steps);

export function build(spec: TxSpec): BuiltTx {
  const p = spec.params;
  const inputs = sortInputs(spec.inputs);
  if (new Set(inputs.map(refOf)).size !== inputs.length) throw new Error('an input is listed twice');
  const referenced = spec.referenceInputs ?? [];
  const resolved = [...inputs, ...referenced, ...(spec.collateral ?? [])];
  const scripted = inputs.filter((u) => u.redeemer !== undefined).length;

  const total = inputs.reduce((s, u) => s + u.lovelace, 0n);
  const paid = spec.outputs.reduce((s, o) => s + o.lovelace, 0n);
  const changeFor = (fee: bigint): bigint => {
    const left = total - paid - fee;
    if (spec.change === null) {
      if (left !== 0n) throw new Error(`not balanced: ${left} lovelace left and no change address`);
      return 0n;
    }
    if (left < 0n) throw new NotEnoughFunds(`${-left} lovelace short`);
    if (left > 0n && left < minAda({ address: spec.change }, p.coinsPerUtxoByte)) {
      throw new NotEnoughFunds(`change of ${left} lovelace is below the minimum`);
    }
    return left;
  };

  // Reference scripts are charged by size, those of spent inputs included.
  const refBytes = [...inputs, ...referenced].reduce((s, u) => s + (u.refScript?.length ?? 0) / 2, 0);
  const refFee = refBytes
    ? BigInt(C.min_ref_script_fee(refBytes, C.UnitInterval.new(bigNum(p.refScriptFeePerByte), bigNum(1))).to_str())
    : 0n;
  const witnessBytes = spec.signatures * WITNESS_BYTES + (spec.signatures ? WITNESS_SET_BYTES : 0);

  let units = new Map<number, ExUnits>();
  let fee = spec.inHead ? 0n : 500_000n;
  let draft: Draft | undefined;
  for (let round = 0; round < 8; round++) {
    draft = assemble(spec, inputs, fee, changeFor(fee), units);
    const spent = scripted ? evaluate(draft.cbor, resolved, p) : units;
    if (spent.size !== scripted) throw new Error(`evaluated ${spent.size} of ${scripted} scripts`);
    const used = [...spent.values()].reduce((s, x) => ({ mem: s.mem + x.mem, steps: s.steps + x.steps }), {
      mem: 0,
      steps: 0,
    });
    const size = draft.cbor.length / 2 + witnessBytes;
    const needed = spec.inHead
      ? 0n
      : BigInt(p.minFeeA) * BigInt(size) +
        BigInt(p.minFeeB) +
        BigInt(Math.ceil(used.mem * p.priceMem + used.steps * p.priceStep)) +
        refFee;
    const settled = sameUnits(units, spent) && (spec.inHead || (fee >= needed && fee - needed <= 100n));
    if (settled) {
      if (size > p.maxTxSize) throw new TxTooLarge(`${size} bytes of ${p.maxTxSize}`);
      if (used.mem > p.maxTxExMem || used.steps > p.maxTxExSteps) {
        throw new TxTooLarge(`${used.mem} memory and ${used.steps} steps, over the limit of a transaction`);
      }
      for (const o of spec.outputs) {
        const min = minAda(o, p.coinsPerUtxoByte);
        if (o.lovelace < min) throw new Error(`an output of ${o.lovelace} lovelace is below the minimum of ${min}`);
      }
      return { ...draft, fee, size, units: used };
    }
    units = spent;
    // A few lovelace over the minimum cover how the ledger rounds.
    fee = spec.inHead ? 0n : needed + 20n;
  }
  throw new Error('the fee did not settle');
}

/**
 * The wallet's UTxOs to spend for `amount`, largest first. `keep` is what the change must
 * at least hold.
 */
export function selectFunds(funds: readonly Utxo[], amount: bigint, keep = 2_000_000n): Utxo[] {
  const sorted = [...funds].sort((a, b) => (a.lovelace > b.lovelace ? -1 : a.lovelace < b.lovelace ? 1 : 0));
  const chosen: Utxo[] = [];
  let have = 0n;
  for (const u of sorted) {
    chosen.push(u);
    have += u.lovelace;
    if (have >= amount + keep) return chosen;
  }
  throw new NotEnoughFunds(`${have} lovelace available, ${amount + keep} needed`);
}

/** Collateral for a script transaction: another UTxO if there is one, at most three. */
export function selectCollateral(funds: readonly Utxo[], spending: readonly Utxo[] = [], need = 3_000_000n): Utxo[] {
  const spent = new Set(spending.map(refOf));
  const byPreference = [...funds].sort((a, b) => {
    const rank = Number(spent.has(refOf(a))) - Number(spent.has(refOf(b)));
    return rank !== 0 ? rank : a.lovelace > b.lovelace ? -1 : 1;
  });
  const chosen: Utxo[] = [];
  let have = 0n;
  for (const u of byPreference.slice(0, 3)) {
    chosen.push(u);
    have += u.lovelace;
    if (have >= need) return chosen;
  }
  throw new NotEnoughFunds('no collateral available');
}
