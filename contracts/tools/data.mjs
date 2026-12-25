// Plutus Data encoded the way `serialiseData` does it: lists of a constructor are indefinite,
// long byte strings are chunked. Sizes and minimum ADA depend on it.
// A value is: bigint, Uint8Array, array (list), Map, or { c, f } (constructor).

const head = (major, n) => {
  n = BigInt(n);
  if (n < 24n) return [(major << 5) | Number(n)];
  const size = n < 0x100n ? 1 : n < 0x10000n ? 2 : n < 0x100000000n ? 4 : 8;
  const out = [(major << 5) | { 1: 24, 2: 25, 4: 26, 8: 27 }[size]];
  for (let i = size - 1; i >= 0; i--) out.push(Number((n >> BigInt(8 * i)) & 0xffn));
  return out;
};

/** Integers beyond 64 bits are sent as bignums. */
function writeInt(value, out) {
  const [major, magnitude] = value >= 0n ? [0, value] : [1, -value - 1n];
  if (magnitude < 1n << 64n) return out.push(...head(major, magnitude));
  const hex = magnitude.toString(16);
  out.push(0xc2 + major);
  write(Buffer.from(hex.length % 2 ? `0${hex}` : hex, 'hex'), out);
}

function write(value, out) {
  if (typeof value === 'bigint') writeInt(value, out);
  else if (value instanceof Uint8Array) {
    if (value.length <= 64) out.push(...head(2, value.length), ...value);
    else {
      out.push(0x5f);
      for (let i = 0; i < value.length; i += 64) {
        const chunk = value.subarray(i, i + 64);
        out.push(...head(2, chunk.length), ...chunk);
      }
      out.push(0xff);
    }
  } else if (Array.isArray(value)) {
    if (value.length === 0) out.push(0x80);
    else {
      out.push(0x9f);
      for (const item of value) write(item, out);
      out.push(0xff);
    }
  } else if (value instanceof Map) {
    out.push(...head(5, value.size));
    for (const [k, v] of value) {
      write(k, out);
      write(v, out);
    }
  } else {
    out.push(...head(6, 121 + value.c));
    write(value.f, out);
  }
}

export const encode = (value) => {
  const out = [];
  write(value, out);
  return Buffer.from(out);
};

export const con = (c, ...f) => ({ c, f });
export const bytes = (hex) => Buffer.from(hex, 'hex');

/** `cardano/address.Address` of a key address, with its staking key when it has one. */
export const address = (payment, stake) => con(0, con(0, bytes(payment)), stake ? con(0, con(0, con(0, bytes(stake)))) : con(1));
export const outRef = (txHash, index) => con(0, bytes(txHash), BigInt(index));
/** The Plutus view of an ADA-only output without datum or script: what a commit records. */
export const payout = (to, lovelace) => con(0, to, new Map([[Buffer.alloc(0), new Map([[Buffer.alloc(0), BigInt(lovelace)]])]]), con(0), con(1));

export const order = {
  deposit: (o) => con(0, bytes(o.owner), o.recipient, bytes(o.headId), bytes(o.batcher), bytes(o.operator), BigInt(o.fee), BigInt(o.refundAfter)),
  withdraw: (o) => con(1, bytes(o.owner), o.recipient, bytes(o.batcher)),
  fees: (o) => con(2, bytes(o.batcher), bytes(o.operator)),
};

export const action = {
  batchDeposit: con(0),
  batchWithdraw: con(1),
  join: (leader) => con(2, BigInt(leader)),
};

export const hydraDeposit = (headId, deadline, commits) =>
  con(0, bytes(headId), BigInt(deadline), commits.map((c) => con(0, outRef(c.txHash, c.index), c.output)));
