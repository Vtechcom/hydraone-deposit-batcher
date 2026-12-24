// The batcher validator as the service knows it: its parameters, its datum and redeemers,
// and the datum of the Hydra deposit it builds.

import { uplc } from 'scalus';

import type { DepositOrder, FeePotOrder, Order, WithdrawOrder } from '../ports.ts';
import { addressData, addressFromData, enterpriseAddress, parseWalletAddress, type WalletAddress } from './address.ts';
import { scriptHashOf } from './ledger.ts';
import { asConstr, constr, decodeData, encodeData, encodeDataHex, fromHex, toHex, type PlutusValue } from './plutus.ts';

/** The parameters the validator is deployed with, as `contracts/preprod.json` gives them. */
export interface ContractParams {
  /** Script hash of the Hydra deposit validator of the node's version. */
  hydra_deposit: string;
  /** Milliseconds. */
  min_lock: number;
  max_lock: number;
  /** If given, the applied validator must have this hash. */
  script_hash?: string;
}

export interface BatcherScript {
  /** Single-CBOR Plutus V3, hex. */
  cbor: string;
  hash: string;
  address: string;
  size: number;
  hydraDepositHash: string;
  minLockMs: number;
  maxLockMs: number;
}

export interface Blueprint {
  validators: { title: string; compiledCode: string; parameters?: { title: string }[] }[];
}

/** Applies the parameters to the compiled validator, matching them by title. */
export function loadBatcherScript(blueprint: Blueprint, params: ContractParams): BatcherScript {
  const { hydra_deposit: hydraDepositHash, min_lock: minLockMs, max_lock: maxLockMs } = params;
  if (!/^[0-9a-f]{56}$/.test(String(hydraDepositHash))) throw new Error('hydra_deposit is not a script hash');
  if (!Number.isSafeInteger(minLockMs) || !Number.isSafeInteger(maxLockMs) || minLockMs <= 0 || maxLockMs <= minLockMs) {
    throw new Error('min_lock and max_lock must be milliseconds, max_lock the larger');
  }
  const validator = blueprint.validators.find((v) => v.title === 'batcher.batcher.spend');
  if (!validator) throw new Error('the blueprint has no validator batcher.batcher.spend');
  const values: Record<string, PlutusValue> = {
    hydra_deposit: fromHex(hydraDepositHash),
    min_lock: BigInt(minLockMs),
    max_lock: BigInt(maxLockMs),
  };
  const titles = (validator.parameters ?? []).map((p) => p.title);
  const unknown = titles.filter((t) => !(t in values));
  const missing = Object.keys(values).filter((t) => !titles.includes(t));
  if (unknown.length || missing.length || titles.length !== 3) {
    throw new Error(
      `the validator's parameters do not fit this service: missing [${missing.join(', ')}], unknown [${unknown.join(', ')}]`,
    );
  }
  const args = titles.map((t) => toHex(encodeData(values[t]!)));
  const applied = uplc.applyArgs(uplc.decodeToFlat(validator.compiledCode), args);
  const cbor = toHex(wrapBytes(applied));
  const hash = scriptHashOf(cbor);
  if (params.script_hash && params.script_hash !== hash) {
    throw new Error('the blueprint and the parameters file do not belong together: the script hash differs');
  }
  return {
    cbor,
    hash,
    address: enterpriseAddress(hash, true),
    size: cbor.length / 2,
    hydraDepositHash,
    minLockMs,
    maxLockMs,
  };
}

/** A CBOR byte string of definite length. */
function wrapBytes(bytes: Uint8Array): Uint8Array {
  const n = bytes.length;
  const head = n < 24 ? [0x40 | n] : n < 0x100 ? [0x58, n] : n < 0x10000 ? [0x59, n >> 8, n & 0xff] : null;
  if (!head) throw new Error('script too large');
  return Uint8Array.from([...head, ...bytes]);
}

// ---- datum ------------------------------------------------------------------------------

export function depositDatum(o: DepositOrder): PlutusValue {
  return constr(
    0,
    fromHex(o.owner),
    addressData(parseWalletAddress(o.recipient)),
    fromHex(o.headId),
    fromHex(o.batcher),
    fromHex(o.operator),
    o.fee,
    BigInt(o.refundAfter),
  );
}

export const withdrawDatum = (o: WithdrawOrder): PlutusValue =>
  constr(1, fromHex(o.owner), addressData(parseWalletAddress(o.recipient)), fromHex(o.batcher));

export const feesDatum = (o: FeePotOrder): PlutusValue => constr(2, fromHex(o.batcher), fromHex(o.operator));

const hash28 = (v: PlutusValue | undefined): string | null =>
  v instanceof Uint8Array && v.length === 28 ? toHex(v) : null;

/** Null for anything this service cannot act on, whoever wrote it. */
export function readOrder(datumHex: string | undefined): Order | null {
  if (datumHex === undefined) return null;
  let data: PlutusValue;
  try {
    data = decodeData(datumHex);
  } catch {
    return null;
  }
  const deposit = asConstr(data, 0, 7);
  if (deposit) {
    const [owner, recipient, headId, batcher, operator, fee, refundAfter] = deposit;
    const to = addressFromData(recipient);
    const keys = [hash28(owner), hash28(headId), hash28(batcher), hash28(operator)];
    if (!to || keys.includes(null) || typeof fee !== 'bigint' || typeof refundAfter !== 'bigint') return null;
    if (fee < 0n || refundAfter < 0n || refundAfter > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return {
      kind: 'deposit',
      owner: keys[0]!,
      recipient: to.bech32,
      headId: keys[1]!,
      batcher: keys[2]!,
      operator: keys[3]!,
      fee,
      refundAfter: Number(refundAfter),
    };
  }
  const withdraw = asConstr(data, 1, 3);
  if (withdraw) {
    const owner = hash28(withdraw[0]);
    const to = addressFromData(withdraw[1]);
    const batcher = hash28(withdraw[2]);
    return owner && to && batcher ? { kind: 'withdraw', owner, recipient: to.bech32, batcher } : null;
  }
  const fees = asConstr(data, 2, 2);
  if (fees) {
    const batcher = hash28(fees[0]);
    const operator = hash28(fees[1]);
    return batcher && operator ? { kind: 'fees', batcher, operator } : null;
  }
  return null;
}

// ---- redeemers --------------------------------------------------------------------------

export const action = {
  batchDeposit: constr(0),
  batchWithdraw: constr(1),
  join: (leader: number) => constr(2, BigInt(leader)),
  refund: constr(3),
  collectFees: constr(4),
};

/** `Recover` of the Hydra deposit validator: the first `n` outputs are the deposit's. */
export const hydraRecover = (n: number): PlutusValue => constr(1, BigInt(n));

// ---- the Hydra deposit ------------------------------------------------------------------

/** What a commit records: the output that appears in the head, or comes back to L1. */
export const payoutBytes = (recipient: WalletAddress, lovelace: bigint): Uint8Array =>
  encodeData(
    constr(
      0,
      addressData(recipient),
      new Map([[new Uint8Array(), new Map<PlutusValue, PlutusValue>([[new Uint8Array(), lovelace]])]]),
      constr(0),
      constr(1),
    ),
  );

export interface Commit {
  txHash: string;
  index: number;
  recipient: WalletAddress;
  lovelace: bigint;
}

export interface HydraDeposit {
  headId: string;
  deadline: number;
  commits: Commit[];
}

export const hydraDepositDatum = (d: HydraDeposit): PlutusValue =>
  constr(
    0,
    fromHex(d.headId),
    BigInt(d.deadline),
    d.commits.map((c) =>
      constr(0, constr(0, fromHex(c.txHash), BigInt(c.index)), payoutBytes(c.recipient, c.lovelace)),
    ),
  );

/**
 * The references a deposit says its outputs will have in the head. Hydra does not check
 * them against anything, so whoever deposits can name any reference.
 */
export function readDepositClaims(datumHex: string | undefined): string[] {
  if (datumHex === undefined) return [];
  try {
    const list = asConstr(decodeData(datumHex), 0, 3)?.[2];
    if (!Array.isArray(list)) return [];
    return list.flatMap((item) => {
      const ref = asConstr(asConstr(item, 0, 2)?.[0], 0, 2);
      return ref?.[0] instanceof Uint8Array && typeof ref[1] === 'bigint' ? [`${toHex(ref[0])}#${ref[1]}`] : [];
    });
  } catch {
    return [];
  }
}

/**
 * Reads the datum of a deposit at the Hydra script. Null unless every commit is a plain
 * ADA output to a wallet, which is all this service makes and all it can recover.
 */
export function readHydraDeposit(datumHex: string | undefined): HydraDeposit | null {
  if (datumHex === undefined) return null;
  try {
    const fields = asConstr(decodeData(datumHex), 0, 3);
    if (!fields) return null;
    const headId = hash28(fields[0]);
    const deadline = fields[1];
    const list = fields[2];
    if (!headId || typeof deadline !== 'bigint' || !Array.isArray(list)) return null;
    const commits: Commit[] = [];
    for (const item of list) {
      const commit = asConstr(item, 0, 2);
      const ref = asConstr(commit?.[0], 0, 2);
      const bytes = commit?.[1];
      if (!ref || !(ref[0] instanceof Uint8Array) || typeof ref[1] !== 'bigint' || !(bytes instanceof Uint8Array)) {
        return null;
      }
      const output = asConstr(decodeData(bytes), 0, 4);
      const recipient = addressFromData(output?.[0]);
      const value = output?.[1];
      const inner = value instanceof Map && value.size === 1 ? [...value.values()][0] : undefined;
      const lovelace = inner instanceof Map && inner.size === 1 ? [...inner.values()][0] : undefined;
      if (!recipient || typeof lovelace !== 'bigint') return null;
      // Anything this encoding does not reproduce (a datum, a script, a token) is not ours.
      if (encodeDataHex(bytes) !== encodeDataHex(payoutBytes(recipient, lovelace))) return null;
      commits.push({ txHash: toHex(ref[0]), index: Number(ref[1]), recipient, lovelace });
    }
    return { headId, deadline: Number(deadline), commits };
  } catch {
    return null;
  }
}
