import type { Address, Credential } from '@emurgo/cardano-serialization-lib-nodejs';

import { BatcherError } from '../ports.ts';
import { C, PREPROD } from './ledger.ts';
import { asConstr, constr, fromHex, toHex, type PlutusValue } from './plutus.ts';

export interface WalletAddress {
  bech32: string;
  paymentKeyHash: string;
  stake: { script: boolean; hash: string } | null;
}

const credential = (cred: Credential) =>
  cred.kind() === C.CredKind.Script
    ? { script: true, hash: cred.to_scripthash()!.to_hex() }
    : { script: false, hash: cred.to_keyhash()!.to_hex() };

/**
 * A preprod address a key pays from, with no stake part or an ordinary one. Pointer and
 * script addresses are refused: a deposit to one could keep hydra-node from taking the batch.
 */
export function parseWalletAddress(bech32: string): WalletAddress {
  const refuse = () => new BatcherError('INVALID_ADDRESS', 'This is not a preprod wallet address that can be used here.');
  let address: Address;
  try {
    address = C.Address.from_bech32(bech32);
    if (address.network_id() !== PREPROD.networkId || address.to_bech32() !== bech32) throw refuse();
  } catch {
    throw refuse();
  }
  const base = C.BaseAddress.from_address(address);
  const enterprise = base ? undefined : C.EnterpriseAddress.from_address(address);
  const payment = (base ?? enterprise)?.payment_cred();
  if (!payment || payment.kind() !== C.CredKind.Key) throw refuse();
  return {
    bech32,
    paymentKeyHash: payment.to_keyhash()!.to_hex(),
    stake: base ? credential(base.stake_cred()) : null,
  };
}

const credentialData = (c: { script: boolean; hash: string }) => constr(c.script ? 1 : 0, fromHex(c.hash));

/** `cardano/address.Address`. */
export const addressData = (a: WalletAddress): PlutusValue =>
  constr(
    0,
    constr(0, fromHex(a.paymentKeyHash)),
    a.stake ? constr(0, constr(0, credentialData(a.stake))) : constr(1),
  );

function readCredential(data: PlutusValue | undefined): { script: boolean; hash: string } | null {
  for (const script of [false, true]) {
    const fields = asConstr(data, script ? 1 : 0, 1);
    const hash = fields?.[0];
    if (hash instanceof Uint8Array && hash.length === 28) return { script, hash: toHex(hash) };
  }
  return null;
}

/**
 * The service acts only on an order whose owner is the key that receives the money: the
 * owner field alone proves nothing about who wrote the order.
 */
export const ownsRecipient = (order: { owner: string; recipient: string }): boolean =>
  parseWalletAddress(order.recipient).paymentKeyHash === order.owner;

export function enterpriseAddress(hash: string, script = false): string {
  const cred = script
    ? C.Credential.from_scripthash(C.ScriptHash.from_hex(hash))
    : C.Credential.from_keyhash(C.Ed25519KeyHash.from_hex(hash));
  return C.EnterpriseAddress.new(PREPROD.networkId, cred).to_address().to_bech32();
}

export function walletBech32(payment: string, stake: WalletAddress['stake']): string {
  if (!stake) return enterpriseAddress(payment);
  const stakeCred = stake.script
    ? C.Credential.from_scripthash(C.ScriptHash.from_hex(stake.hash))
    : C.Credential.from_keyhash(C.Ed25519KeyHash.from_hex(stake.hash));
  const paymentCred = C.Credential.from_keyhash(C.Ed25519KeyHash.from_hex(payment));
  return C.BaseAddress.new(PREPROD.networkId, paymentCred, stakeCred).to_address().to_bech32();
}

/** The wallet address a datum names, or null for one this service does not pay. */
export function addressFromData(data: PlutusValue | undefined): WalletAddress | null {
  const fields = asConstr(data, 0, 2);
  if (!fields) return null;
  const payment = readCredential(fields[0]);
  if (!payment || payment.script) return null;
  let stake: WalletAddress['stake'] = null;
  if (!asConstr(fields[1], 1, 0)) {
    const inline = asConstr(asConstr(fields[1], 0, 1)?.[0], 0, 1);
    stake = inline ? readCredential(inline[0]) : null;
    if (!stake) return null;
  }
  return { bech32: walletBech32(payment.hash, stake), paymentKeyHash: payment.hash, stake };
}
