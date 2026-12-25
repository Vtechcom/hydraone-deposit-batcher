// What the console's API answers, and the page reads. Types only: the page is built from this
// file too, so nothing here may import anything of the service.
//
// Lovelace and other big numbers are decimal strings, times are milliseconds since 1970, ids are
// numbers, `null` means unknown or none.

/**
 * A text for people. `code` is stable and `params` fills it in; the page translates the codes it
 * knows and shows `message`, which is English, for the others.
 */
export interface Text {
  code: string;
  params: Record<string, string | number>;
  message: string;
}

export interface Overview {
  now: number;
  version: string;
  active: boolean;
  startedAt: number;
  /** The host of the node only, no token. */
  head: { status: string; id: string | null; synced: boolean; url: string };
  depositsPaused: boolean;
  wallets: { fee: Wallet; node: Wallet; feePot: string | null };
  warnings: Text[];
  queue: { deposits: number; withdrawals: number; refunds: number };
  openBatches: BatchRow[];
  /** The one that is running, with its steps so far. */
  cycle: Cycle | null;
  lastCycle: CycleRow | null;
  /** Null while one runs. */
  nextCycleAt: number | null;
}

export interface Wallet {
  address: string | null;
  free: string | null;
  warnBelow: string;
  pauseBelow: string;
}

export type Outcome = 'idle' | 'worked' | 'failed' | 'running';

export interface CycleRow {
  id: number;
  startedAt: number;
  durationMs: number | null;
  outcome: Outcome;
  /** Cycles in a row that did nothing, idle or failed alike, are one row; 1 for the others. */
  repeated: number;
  /** Start of the last one of the row. */
  lastAt: number;
  /** What it did, empty when idle. */
  did: Text[];
}

export interface Cycle extends CycleRow {
  steps: Step[];
}

export interface Step {
  /** The engine's step: read-world, discover, read-money, reference-publish, follow-deposits, ... */
  name: string;
  startedAt: number;
  durationMs: number | null;
  outcome: 'nothing' | 'did' | 'failed' | 'running' | 'skipped';
  /** What was done, or why nothing was. */
  notes: Text[];
  txIds: string[];
}

export type BatchKind =
  | 'deposit'
  | 'withdraw-head'
  | 'withdraw-l1'
  | 'recover'
  | 'fee-refund'
  | 'reference'
  | 'collateral';

export interface BatchRow {
  id: number;
  txId: string;
  kind: BatchKind;
  state: 'open' | 'done' | 'failed';
  phase: Text;
  createdAt: number;
  closedAt: number | null;
  orders: number;
  amount: string;
}

export interface Batch extends BatchRow {
  events: { at: number; text: Text; cycleId: number | null }[];
  transfers: { ref: string; address: string; amount: string; fee: string; game: string | null; status: string }[];
}

export interface SettingGroup {
  id: 'limits' | 'pace' | 'connection' | 'readonly';
  settings: Setting[];
}

export interface Setting {
  /** The name of the environment variable. */
  name: string;
  type: 'lovelace' | 'integer' | 'seconds' | 'url' | 'text' | 'secret';
  /** In use now; always null for a secret. */
  value: string | null;
  isSet: boolean;
  source: 'stored' | 'environment' | 'default';
  /** What "back to the environment" gives; null for a secret. */
  environment: string | null;
  default: string | null;
  min: string | null;
  max: string | null;
  changedAt: number | null;
  applies: 'live' | 'restart' | 'never';
  /** For an address the console may only point at some origins: those. */
  origins?: string[];
  /**
   * A saved value is there and not in use, left out by the start or by SETTINGS_FROM_ENV.
   * Saving null removes it.
   */
  leftOut?: boolean;
}

/** A player's order that no batch holds yet, and why another head is refused. */
export interface OpenOrder {
  txId: string;
  kind: 'deposit' | 'withdrawal';
  status: string;
  amount: string;
  address: string;
  createdAt: number;
}

export interface Change {
  id: number;
  at: number;
  name: string;
  from: string | null;
  to: string | null;
  secret: boolean;
}

/** One connection tried before the settings of the group are saved. */
export interface Check {
  ok: boolean;
  text: Text;
}
