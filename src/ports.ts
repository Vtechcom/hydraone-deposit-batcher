// The boundary between the two halves of the service.
//
// The core (chain, head, transactions, batching, database) implements `BatcherCore`.
// The HTTP side (public API, admin API, webhooks, the games registry) calls it, and
// implements `GameGate`.
//
// Lovelace is a bigint here and a decimal string in JSON. Times are milliseconds since
// the Unix epoch. Hashes are lower case hex.

import type { Batch, BatchKind, BatchRow, Cycle, CycleRow, OpenOrder, Text } from './console/contract.ts';

export type Lovelace = bigint;
/** 64 hex characters. */
export type TxId = string;
/** `txHash#index`. */
export type OutRef = string;
/** A key hash: 56 hex characters. */
export type KeyHash = string;

// ---- orders (spec §4.1): what sits at the batcher script --------------------------------

/** On L1: waiting to be moved into the head. */
export interface DepositOrder {
  kind: 'deposit';
  owner: KeyHash;
  /** Bech32. Receives the money in the head. */
  recipient: string;
  headId: string;
  batcher: KeyHash;
  operator: KeyHash;
  fee: Lovelace;
  /** The owner may take the money back after this time. */
  refundAfter: number;
}

/** In the head: waiting to be paid out on L1. */
export interface WithdrawOrder {
  kind: 'withdraw';
  owner: KeyHash;
  recipient: string;
  batcher: KeyHash;
}

/** On L1: the fees one batcher collected, waiting for its operator. */
export interface FeePotOrder {
  kind: 'fees';
  batcher: KeyHash;
  operator: KeyHash;
}

export type Order = DepositOrder | WithdrawOrder | FeePotOrder;

// ---- transfers (spec §7.2, §7.3): one deposit or withdrawal of one player ---------------

export type TransferKind = 'deposit' | 'withdrawal';

/**
 * created → submitted → waiting → batched → done
 * created, submitted → expired (the player's transaction can no longer reach the chain)
 * waiting → refundable (past `refundAfter`) → refunded
 * batched → returned (the head did not take it; it went back to the wallet)
 */
export type DepositStatus =
  | 'created'
  | 'submitted'
  | 'waiting'
  | 'batched'
  | 'done'
  | 'expired'
  | 'refundable'
  | 'refunded'
  | 'returned';

/**
 * created → submitted → waiting → batched → done
 * created, submitted → expired
 * waiting → cancelled (the player took the order back)
 */
export type WithdrawalStatus = 'created' | 'submitted' | 'waiting' | 'batched' | 'done' | 'expired' | 'cancelled';

export type TransferStatus = DepositStatus | WithdrawalStatus;

interface TransferBase {
  /** The player's own transaction: on L1 for a deposit, in the head for a withdrawal. */
  txId: TxId;
  /** What reaches the head (deposit, without the fee), or what leaves it (withdrawal). */
  amount: Lovelace;
  /** The deposit fee; 0 for a withdrawal. */
  fee: Lovelace;
  /** The order at the script, once the player's transaction was seen there. */
  ref: OutRef | null;
  /** The player's wallet, bech32. */
  address: string;
  /** The game slug the transfer was built for, if any. */
  game: string | null;
  createdAt: number;
  updatedAt: number;
}

export type Transfer = TransferBase &
  ({ kind: 'deposit'; status: DepositStatus } | { kind: 'withdrawal'; status: WithdrawalStatus });

// ---- operations the public API needs (spec §7.1) ----------------------------------------

export interface BatcherInfo {
  network: 'preprod';
  headId: string;
  scriptAddress: string;
  batcher: KeyHash;
  operator: KeyHash;
  depositFee: Lovelace;
  minDeposit: Lovelace;
  maxDeposit: Lovelace;
  minWithdrawal: Lovelace;
  /** Estimates that follow the queue. */
  depositWaitSeconds: number;
  withdrawalWaitSeconds: number;
  /** New deposits are refused; withdrawals and refunds go on. */
  paused: boolean;
}

export interface DepositRequest {
  address: string;
  /** What reaches the head; the fee comes on top. */
  amount: Lovelace;
  game?: string;
  /** The `Origin` header of the request, handed to `GameGate`. */
  origin?: string;
}

export interface BuiltTransaction {
  /** Unsigned. */
  txCbor: string;
  txId: TxId;
  /** After this the transaction is no longer accepted. */
  expiresAt: number;
}

export interface BuiltDeposit extends BuiltTransaction {
  amount: Lovelace;
  fee: Lovelace;
  /** What the script holds: amount and fee. */
  total: Lovelace;
}

export interface WithdrawalRequest {
  address: string;
  amount: Lovelace | 'all';
  game?: string;
}

export interface RefundRequest {
  /** The order to take back. */
  ref: OutRef;
}

export interface SubmitRequest {
  /** The id the transaction was built with. */
  txId: TxId;
  /** The whole signed transaction. */
  txCbor: string;
}

export interface SubmitResult {
  txId: TxId;
}

// ---- errors -----------------------------------------------------------------------------

/** `code` and `message` go to the player as they are; `message` is plain English. */
export const ERROR_STATUS = {
  BAD_REQUEST: 400,
  INVALID_ADDRESS: 400,
  AMOUNT_TOO_SMALL: 400,
  AMOUNT_TOO_LARGE: 400,
  INSUFFICIENT_FUNDS: 409,
  GAME_NOT_ENABLED: 403,
  NOT_FOUND: 404,
  NOT_REFUNDABLE: 409,
  /** The submitted transaction is not the one that was built, or is not fully signed. */
  TX_MISMATCH: 400,
  /** The chain or the head refused the transaction. */
  TX_REJECTED: 409,
  WITHDRAWAL_LIMIT: 429,
  /** Deposits are paused. */
  PAUSED: 503,
  /** The chain or the head cannot be reached, or this process does not hold the lease. */
  UNAVAILABLE: 503,
} as const;

export type BatcherErrorCode = keyof typeof ERROR_STATUS;

export class BatcherError extends Error {
  readonly code: BatcherErrorCode;

  constructor(code: BatcherErrorCode, message: string) {
    super(message);
    this.name = 'BatcherError';
    this.code = code;
  }
}

// ---- events for the webhook (spec §7.4, §9.4) -------------------------------------------

/**
 * One finished transfer. It stays pending until it is marked delivered, so a sender sees
 * it at least once, also after a restart.
 */
export interface TransferEvent {
  /** Stable within this database, increasing. */
  id: number;
  type: 'bridge.deposited' | 'bridge.withdrawn';
  /** The player's own transaction, never the batch: the portal deduplicates on type and this. */
  txHash: TxId;
  address: string;
  /** What reached the head (without the fee), or what arrived on L1. */
  amountLovelace: Lovelace;
  game: string | null;
  occurredAt: number;
  /** Failed deliveries so far. */
  attempts: number;
}

export interface EventOutbox {
  /** Undelivered events whose retry time has come, oldest first. */
  pendingEvents(limit: number): Promise<TransferEvent[]>;
  markEventDelivered(id: number): Promise<void>;
  /** `retryAt`: not to be listed again before this time. `null` gives the event up. */
  markEventFailed(id: number, retryAt: number | null): Promise<void>;
}

// ---- operator status (spec §9.3) --------------------------------------------------------

export type HeadStatus = 'Idle' | 'Open' | 'Closed' | 'FanoutPossible' | 'Final' | 'Unreachable';

export interface RunningBatch {
  kind: TransferKind;
  /** The batch transaction. */
  txId: TxId;
  orders: number;
  since: number;
}

export interface OperatorWarning {
  code: string;
  message: string;
  /** What fills the message in, for the console to translate it. */
  params?: Text['params'];
  /** The console's code, where one `code` here stands for more than one sentence. */
  textCode?: string;
}

export interface OperatorStatus {
  headStatus: HeadStatus;
  /** ADA of the wallet that pays the batch fees; null until it was read. */
  feeWalletLovelace: Lovelace | null;
  /** ADA in the fee pot; null until it was read. */
  feeFundLovelace: Lovelace | null;
  runningBatch: RunningBatch | null;
  warnings: OperatorWarning[];
}

/** Figures of one game (spec §9.2). */
export interface GameStats {
  deposits: number;
  withdrawals: number;
  depositedLovelace: Lovelace;
  withdrawnLovelace: Lovelace;
  /** Transfers still on their way. */
  pending: number;
  /** Deposits that had to be sent back. */
  returned: number;
}

// ---- what the core asks the HTTP side ---------------------------------------------------

/**
 * Whether a game may deposit now (spec §9.2). Asked for every new deposit, never for
 * withdrawals or refunds. A batcher a studio runs itself allows every request.
 */
export interface GameGate {
  mayDeposit(request: { game: string | null; origin: string | null }): Promise<boolean>;
}

// ---- the core ---------------------------------------------------------------------------

export interface BatcherCore extends EventOutbox {
  /** Takes the lease if it is free and runs the batching loop. */
  start(): Promise<void>;
  /** Stops taking new work, saves state and releases the lease. */
  stop(): Promise<void>;
  /** False while another process holds the lease: then only `/healthz` is served. */
  isActive(): boolean;

  info(): Promise<BatcherInfo>;
  buildDeposit(request: DepositRequest): Promise<BuiltDeposit>;
  buildWithdrawal(request: WithdrawalRequest): Promise<BuiltTransaction>;
  buildRefund(request: RefundRequest): Promise<BuiltTransaction>;
  /** Sending the same transaction again gives the same answer. */
  submit(request: SubmitRequest): Promise<SubmitResult>;
  transfer(txId: TxId): Promise<Transfer | null>;
  /** Newest first. */
  transfers(address: string): Promise<Transfer[]>;
  gameStats(game: string): Promise<GameStats>;
  operatorStatus(): Promise<OperatorStatus>;
}

// ---- what the console reads of the core ------------------------------------------------

export type CycleFilter = 'all' | 'work' | 'error';

export interface BatchQuery {
  kind?: BatchKind;
  state?: 'open' | 'closed';
  before?: number;
  limit: number;
}

/** Newest first; `next` is the `before` of the page after, or null. */
export interface Page<T> {
  items: T[];
  next: number | null;
}

export interface HistoryReader {
  /** The cycle that is running, with its steps so far. */
  running(): Cycle | null;
  lastCycle(): CycleRow | null;
  cycles(filter: CycleFilter, before: number | undefined, limit: number): Page<CycleRow>;
  cycle(id: number): Cycle | null;
  batches(query: BatchQuery): Page<BatchRow>;
  batchByTx(txId: string): Batch | null;
}

export interface WalletState {
  address: string | null;
  free: Lovelace | null;
  warnBelow: Lovelace;
  pauseBelow: Lovelace;
}

export interface CoreSnapshot {
  head: { status: HeadStatus; id: string | null; synced: boolean };
  /** The head last seen, also while the node cannot be reached or has none. */
  lastHeadId: string | null;
  depositsPaused: boolean;
  wallets: { fee: WalletState; node: WalletState; feePot: Lovelace | null };
  warnings: OperatorWarning[];
  queue: { deposits: number; withdrawals: number; refunds: number };
  /** Null while a cycle runs. */
  nextCycleAt: number | null;
}

export interface ConsoleCore extends BatcherCore {
  readonly history: HistoryReader;
  snapshot(): CoreSnapshot;
  /** What was made for the present head and is not finished: another head is refused over it. */
  blockingHeadChange(): { batches: BatchRow[]; orders: OpenOrder[] };
  /** Runs `work` between two cycles, never during one, and has the next one start soon. */
  betweenCycles<T>(work: () => T): Promise<T>;
  /** While held, no new deposit is taken. */
  holdDeposits(held: boolean): void;
  /** No further cycle starts: the service is about to be restarted. */
  halt(): void;
  /**
   * Asked when this process takes the lease after standing by, before its first cycle. True when
   * it is to be made again, since what it was made from has changed.
   */
  onTakeover(rebuild: () => boolean): void;
  /** Closes the database, once what is under way has ended. After `stop`. */
  close(): void;
}
