// What the core needs from the head's node.

import type { HeadStatus } from '../../ports.ts';
import type { ProtocolParams, Utxo } from '../ledger.ts';

export interface HeadState {
  /** `Unreachable` while there is no connection to the node. */
  status: HeadStatus;
  headId: string | null;
  synced: boolean;
  /** From the node's own settings; null until it said. */
  depositPeriodMs: number | null;
  depositActivationMs: number | null;
  /** The key hash of the node's Cardano key, whose wallet pays increments and decrements. */
  nodeKeyHash: string | null;
}

export type HeadEvent =
  | { tag: 'DepositActivated'; depositTxId: string }
  | { tag: 'DepositExpired'; depositTxId: string }
  | { tag: 'CommitFinalized'; depositTxId: string }
  /** `txIds`: the transactions in the head whose outputs the node says are now on L1. */
  | { tag: 'DecommitFinalized'; txIds: string[] }
  | { tag: 'DecommitInvalid'; txId: string; reason: string }
  /** Anything else that may change what there is to do. */
  | { tag: 'Changed' };

export type HeadAnswer = { ok: true } | { ok: false; reason: string };

export interface HeadApi {
  start(listener: (event: HeadEvent) => void): void;
  stop(): void;
  state(): HeadState;
  /** The UTxOs of the latest confirmed snapshot. */
  utxos(): Promise<Utxo[]>;
  /** The head's ledger parameters. */
  params(): Promise<ProtocolParams>;
  /** Ids of the deposits the node has seen and not yet taken or recovered. */
  pendingDeposits(): Promise<string[]>;
  submit(txCbor: string): Promise<HeadAnswer>;
  decommit(txCbor: string): Promise<HeadAnswer>;
}

export class HeadUnavailable extends Error {
  constructor(message = 'the head cannot be reached') {
    super(message);
    this.name = 'HeadUnavailable';
  }
}
