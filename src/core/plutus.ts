// Plutus Data, encoded byte for byte the way `serialiseData` does it: the
// `preSerializedOutput` of a Hydra commit has to match that exactly.

export interface Constr {
  c: number;
  f: PlutusValue[];
}

export type PlutusValue = bigint | Uint8Array | PlutusValue[] | Map<PlutusValue, PlutusValue> | Constr;

export const constr = (c: number, ...f: PlutusValue[]): Constr => ({ c, f });

export const fromHex = (hex: string): Uint8Array => {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error('not hex');
  return Uint8Array.from(Buffer.from(hex, 'hex'));
};

export const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

function head(out: number[], major: number, n: bigint): void {
  if (n < 24n) {
    out.push((major << 5) | Number(n));
    return;
  }
  const size = n < 0x100n ? 1 : n < 0x10000n ? 2 : n < 0x100000000n ? 4 : 8;
  if (n >= 1n << 64n) throw new Error('integer too large');
  out.push((major << 5) | (24 + Math.log2(size)));
  for (let i = size - 1; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn));
}

function write(value: PlutusValue, out: number[]): void {
  if (typeof value === 'bigint') {
    if (value >= 0n) head(out, 0, value);
    else head(out, 1, -value - 1n);
  } else if (value instanceof Uint8Array) {
    if (value.length <= 64) {
      head(out, 2, BigInt(value.length));
      out.push(...value);
      return;
    }
    // Longer byte strings are written in chunks of 64, as the ledger requires.
    out.push(0x5f);
    for (let i = 0; i < value.length; i += 64) {
      const chunk = value.subarray(i, i + 64);
      head(out, 2, BigInt(chunk.length));
      out.push(...chunk);
    }
    out.push(0xff);
  } else if (Array.isArray(value)) {
    if (value.length === 0) {
      out.push(0x80);
      return;
    }
    out.push(0x9f);
    for (const item of value) write(item, out);
    out.push(0xff);
  } else if (value instanceof Map) {
    head(out, 5, BigInt(value.size));
    for (const [k, v] of value) {
      write(k, out);
      write(v, out);
    }
  } else {
    if (value.c > 6) throw new Error('constructor index not supported');
    head(out, 6, BigInt(121 + value.c));
    write(value.f, out);
  }
}

export function encodeData(value: PlutusValue): Uint8Array {
  const out: number[] = [];
  write(value, out);
  return Uint8Array.from(out);
}

export const encodeDataHex = (value: PlutusValue): string => toHex(encodeData(value));

const MAX_DEPTH = 32;

/** Reads Plutus Data. Anybody can put a datum at the script, so it refuses rather than guesses. */
export function decodeData(input: Uint8Array | string): PlutusValue {
  const bytes = typeof input === 'string' ? fromHex(input) : input;
  let at = 0;
  const fail = (): never => {
    throw new Error('not Plutus data');
  };
  const byte = (): number => bytes[at++] ?? fail();
  const take = (length: number): Uint8Array => {
    if (length > bytes.length - at) fail();
    at += length;
    return bytes.slice(at - length, at);
  };
  /** The number of a head, or null for an indefinite length. */
  const argument = (info: number): bigint | null => {
    if (info < 24) return BigInt(info);
    if (info === 31) return null;
    if (info > 27) fail();
    return take(1 << (info - 24)).reduce((n, b) => (n << 8n) | BigInt(b), 0n);
  };
  const atBreak = (): boolean => {
    if (bytes[at] !== 0xff) return false;
    at++;
    return true;
  };
  const byteString = (info: number): Uint8Array => {
    const length = argument(info);
    if (length !== null) return take(Number(length));
    const chunks: number[] = [];
    while (!atBreak()) {
      const first = byte();
      const size = first >> 5 === 2 ? argument(first & 31) : null;
      if (size === null) fail();
      chunks.push(...take(Number(size)));
    }
    return Uint8Array.from(chunks);
  };
  const items = (info: number, depth: number): PlutusValue[] => {
    const count = argument(info);
    const list: PlutusValue[] = [];
    if (count === null) {
      while (!atBreak()) list.push(item(depth));
    } else {
      if (count > BigInt(bytes.length - at)) fail();
      for (let i = 0n; i < count; i++) list.push(item(depth));
    }
    return list;
  };
  function item(depth: number): PlutusValue {
    if (depth > MAX_DEPTH) fail();
    const first = byte();
    const major = first >> 5;
    const info = first & 31;
    switch (major) {
      case 0:
        return argument(info) ?? fail();
      case 1:
        return -1n - (argument(info) ?? fail());
      case 2:
        return byteString(info);
      case 4:
        return items(info, depth + 1);
      case 5: {
        const count = argument(info);
        const map = new Map<PlutusValue, PlutusValue>();
        if (count === null) while (!atBreak()) map.set(item(depth + 1), item(depth + 1));
        else {
          if (count > BigInt(bytes.length - at)) fail();
          for (let i = 0n; i < count; i++) map.set(item(depth + 1), item(depth + 1));
        }
        return map;
      }
      case 6: {
        const tag = argument(info) ?? fail();
        if (tag >= 121n && tag <= 127n) {
          const content = item(depth + 1);
          return Array.isArray(content) ? { c: Number(tag - 121n), f: content } : fail();
        }
        return fail();
      }
      default:
        return fail();
    }
  }
  const value = item(0);
  if (at !== bytes.length) fail();
  return value;
}

export const asConstr = (value: PlutusValue | undefined, index: number, fields: number): PlutusValue[] | null => {
  if (value === undefined || typeof value !== 'object' || value instanceof Uint8Array) return null;
  if (Array.isArray(value) || value instanceof Map) return null;
  return value.c === index && value.f.length === fields ? value.f : null;
};
