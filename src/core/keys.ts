// Signing keys. A key is held inside a closure and never appears in a message or a log.

import type { PrivateKey } from '@emurgo/cardano-serialization-lib-nodejs';
import { hkdfSync } from 'node:crypto';

import { enterpriseAddress } from './address.ts';
import { C } from './ledger.ts';

export interface Signer {
  keyHash: string;
  /** The key's enterprise address on preprod. */
  address: string;
  /** Adds this key's witness to a transaction. */
  sign(txCbor: string): string;
  /** A 256-bit key for another use, by HKDF from this one; `purpose` sets each use apart. */
  derive(purpose: string): Buffer;
}

function parse(text: string): PrivateKey {
  let value = text.trim();
  if (value.startsWith('{')) value = String((JSON.parse(value) as { cborHex?: unknown }).cborHex);
  if (value.startsWith('ed25519')) return C.PrivateKey.from_bech32(value);
  if (/^5820[0-9a-fA-F]{64}$/.test(value)) value = value.slice(4);
  // An extended key of cardano-cli: the secret, then the public key and the chain code.
  if (/^5880[0-9a-fA-F]{256}$/.test(value)) {
    return C.PrivateKey.from_extended_bytes(Buffer.from(value.slice(4, 132), 'hex'));
  }
  if (/^[0-9a-fA-F]{64}$/.test(value)) return C.PrivateKey.from_normal_bytes(Buffer.from(value, 'hex'));
  throw new Error('unknown format');
}

/** `name` says where the key came from; it is all an error tells. */
export function loadSigner(text: string, name: string): Signer {
  let key: PrivateKey;
  try {
    key = parse(text);
  } catch {
    // The parser's own message could quote the input.
    throw new Error(`${name} is not a signing key (bech32, a cardano-cli key file, or hex)`);
  }
  const keyHash = key.to_public().hash().to_hex();
  return {
    keyHash,
    address: enterpriseAddress(keyHash),
    sign(txCbor) {
      const tx = C.FixedTransaction.from_hex(txCbor);
      tx.sign_and_add_vkey_signature(key);
      return tx.to_hex();
    },
    derive(purpose) {
      return Buffer.from(hkdfSync('sha256', key.as_bytes(), 'hydraone-deposit-batcher', purpose, 32));
    },
  };
}
