// What the core needs from layer 1.

import type { ProtocolParams, Utxo } from '../ledger.ts';

export interface TxOutputOnChain extends Utxo {
  /** The transaction that spent it, or null while it is unspent. */
  consumedBy: string | null;
}

export interface TxOnChain {
  /** Bech32 addresses of the spent inputs, collateral and reference inputs left out. */
  inputs: { address: string; txHash: string; index: number }[];
  outputs: TxOutputOnChain[];
}

export interface ChainApi {
  params(): Promise<ProtocolParams>;
  /** The latest block. */
  tip(): Promise<{ slot: number }>;
  utxos(address: string): Promise<Utxo[]>;
  /** Null while the transaction is in no block. */
  transaction(txHash: string): Promise<TxOnChain | null>;
  /** Blocks on top of the one holding the transaction, and that block's time; null if in none. */
  inclusion(txHash: string): Promise<{ depth: number; time: number } | null>;
  /** Transactions that touched an address, newest first, at most `limit`. */
  addressTransactions(address: string, limit: number): Promise<string[]>;
  /** The metadata under `label`, or null. Byte strings read as `0x…`. */
  metadata(txHash: string, label: number): Promise<unknown>;
  /** A script by hash, single-CBOR hex. */
  script(hash: string): Promise<string>;
  /** Sends these bytes. Sending the same ones again is harmless. */
  submit(txCbor: string): Promise<void>;
}

/** The provider could not be reached; nothing is known about the outcome. */
export class ChainUnavailable extends Error {
  constructor(message = 'the chain API cannot be reached') {
    super(message);
    this.name = 'ChainUnavailable';
  }
}

/** The provider answered that the ledger does not take the transaction. */
export class SubmitRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubmitRejected';
  }
}
