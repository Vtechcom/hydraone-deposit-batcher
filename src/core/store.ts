// SQLite. A cache of what the chain and the head say, plus what they cannot say yet: the
// signed transactions that were sent and not yet seen. No key is ever stored here.

import { DatabaseSync } from 'node:sqlite';

import type { Transfer, TransferEvent, TransferKind, TransferStatus } from '../ports.ts';
import { msToSlot } from './ledger.ts';

export interface TransferRow {
  /** The order: `txHash#index`. */
  ref: string;
  txId: string;
  kind: TransferKind;
  status: TransferStatus;
  amount: bigint;
  fee: bigint;
  address: string;
  owner: string;
  game: string | null;
  /** The order was seen at the script. */
  seen: boolean;
  /** A withdrawal order that was seen in the head: only such a one is rewarded. */
  headSeen: boolean;
  createdAt: number;
  updatedAt: number;
  unsignedCbor: string | null;
  signedCbor: string | null;
  /** Slot after which the player's transaction is no longer accepted. */
  validTo: number | null;
}

export type JobKind =
  | 'deposit'
  | 'withdraw-head'
  | 'withdraw-l1'
  | 'recover'
  | 'fee-refund'
  | 'reference'
  /** The order that puts the batcher's collateral into the head, or takes a dead one back. */
  | 'collateral';

export interface JobOrder {
  ref: string;
  owner: string;
  recipient: string;
  amount: string;
  fee: string;
  /** Deposits: the name of the output in the head, `txHash#index`. */
  head?: string;
}

export interface JobData {
  orders?: JobOrder[];
  /** Deposit: POSIX ms. */
  deadline?: number;
  /** Deposit: the head it was made for. */
  headId?: string;
  /** Deposit: the node says it is active and takes it now. */
  activated?: boolean;
  /** Deposit: the head will no longer take it. */
  overdue?: boolean;
  /** Deposit: the head has not taken it in time. It is followed on; the next one runs. */
  stalled?: boolean;
  /** Collateral: the fee its order was placed with. */
  fee?: string;
  /** Recovery and fee refund: the deposit they are about, and the orders they give the fee back for. */
  depositTxId?: string;
  refunded?: string[];
  /** Head withdrawal: the node took the request. */
  accepted?: boolean;
  /** Head withdrawal: the node refused it, and may have shown it to its clients. */
  refused?: boolean;
  /** Head withdrawal: gone from the head and no payout found on L1; it no longer holds others back. */
  unproven?: boolean;
  /** Head withdrawal: when L1 was last searched for the payout. */
  searchedAt?: number;
}

export interface Job {
  txId: string;
  kind: JobKind;
  /** The signed transaction, stored before it is first sent. */
  cbor: string;
  status: 'open' | 'done' | 'failed';
  /** For a deposit: it is in a block. */
  onChain: boolean;
  validTo: number | null;
  createdAt: number;
  sentAt: number | null;
  data: JobData;
}

/** A player's own transaction that takes an order back. */
export interface Cancel {
  txId: string;
  ref: string;
  unsignedCbor: string;
  signedCbor: string | null;
  validTo: number;
  inHead: boolean;
  owner: string;
  status: 'built' | 'sent' | 'done' | 'failed';
}

/** A fee to give back for a deposit the head did not take. */
export interface FeeDebt {
  ref: string;
  depositTxId: string;
  address: string;
  fee: bigint;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK (id = 1), holder TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS transfers (
  ref TEXT PRIMARY KEY, tx_id TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, amount TEXT NOT NULL,
  fee TEXT NOT NULL, address TEXT NOT NULL, owner TEXT NOT NULL, game TEXT, seen INTEGER NOT NULL,
  head_seen INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, unsigned_cbor TEXT, signed_cbor TEXT, valid_to INTEGER);
CREATE INDEX IF NOT EXISTS transfers_tx ON transfers (tx_id);
CREATE INDEX IF NOT EXISTS transfers_address ON transfers (address, created_at);
CREATE INDEX IF NOT EXISTS transfers_status ON transfers (status);
CREATE TABLE IF NOT EXISTS jobs (
  tx_id TEXT PRIMARY KEY, kind TEXT NOT NULL, cbor TEXT NOT NULL, status TEXT NOT NULL, on_chain INTEGER NOT NULL,
  valid_to INTEGER, created_at INTEGER NOT NULL, sent_at INTEGER, data TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS cancels (
  tx_id TEXT PRIMARY KEY, ref TEXT NOT NULL, unsigned_cbor TEXT NOT NULL, signed_cbor TEXT, valid_to INTEGER NOT NULL,
  in_head INTEGER NOT NULL, owner TEXT NOT NULL, status TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS fee_debts (ref TEXT PRIMARY KEY, deposit_tx_id TEXT NOT NULL, address TEXT NOT NULL, fee TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS picks (ref TEXT PRIMARY KEY, owner TEXT NOT NULL, picked_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, tx_hash TEXT NOT NULL, address TEXT NOT NULL,
  amount TEXT NOT NULL, game TEXT, occurred_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER, delivered_at INTEGER, given_up INTEGER NOT NULL DEFAULT 0, UNIQUE (type, tx_hash));
`;

type Row = Record<string, string | number | bigint | null>;

const transferRow = (r: Row): TransferRow => ({
  ref: r['ref'] as string,
  txId: r['tx_id'] as string,
  kind: r['kind'] as TransferKind,
  status: r['status'] as TransferStatus,
  amount: BigInt(r['amount'] as string),
  fee: BigInt(r['fee'] as string),
  address: r['address'] as string,
  owner: r['owner'] as string,
  game: r['game'] as string | null,
  seen: r['seen'] === 1,
  headSeen: r['head_seen'] === 1,
  createdAt: Number(r['created_at']),
  updatedAt: Number(r['updated_at']),
  unsignedCbor: r['unsigned_cbor'] as string | null,
  signedCbor: r['signed_cbor'] as string | null,
  validTo: r['valid_to'] === null ? null : Number(r['valid_to']),
});

const jobRow = (r: Row): Job => ({
  txId: r['tx_id'] as string,
  kind: r['kind'] as JobKind,
  cbor: r['cbor'] as string,
  status: r['status'] as Job['status'],
  onChain: r['on_chain'] === 1,
  validTo: r['valid_to'] === null ? null : Number(r['valid_to']),
  createdAt: Number(r['created_at']),
  sentAt: r['sent_at'] === null ? null : Number(r['sent_at']),
  data: JSON.parse(r['data'] as string) as JobData,
});

export interface ListedJob {
  id: number;
  job: Job;
  /** Null while open, and for jobs closed before this was kept. */
  closedAt: number | null;
}

const listedJob = (r: Row): ListedJob => ({
  id: Number(r['id']),
  job: jobRow(r),
  closedAt: r['closed_at'] === null ? null : Number(r['closed_at']),
});

export const publicTransfer = (t: TransferRow): Transfer =>
  ({
    txId: t.txId,
    kind: t.kind,
    status: t.status,
    amount: t.amount,
    fee: t.fee,
    ref: t.seen ? t.ref : null,
    address: t.address,
    game: t.game,
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
  }) as Transfer;

export class Store {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  /** True when the database did not exist before: history has to be read from the chain. */
  readonly fresh: boolean;
  /** How often a transfer was added or changed: what a step that reads orders did. */
  changes = 0;

  constructor(path: string, now: () => number = Date.now) {
    this.#now = now;
    this.#db = new DatabaseSync(path);
    this.#db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    this.#db.exec(SCHEMA);
    this.#upgrade();
    this.fresh = this.meta('rebuilt_at') === null;
  }

  /** Columns added after the first release, for a database made before them. */
  #upgrade(): void {
    const jobs = this.#db.prepare('PRAGMA table_info(jobs)').all() as Row[];
    if (!jobs.some((column) => column['name'] === 'closed_at')) {
      this.#db.exec('ALTER TABLE jobs ADD COLUMN closed_at INTEGER');
    }
  }

  /** For what else is kept in this file: one connection, so that its writes join `atomic`. */
  get database(): DatabaseSync {
    return this.#db;
  }

  close(): void {
    this.#db.close();
  }

  #inside = false;

  /** All or nothing. Nested calls join the outer one. */
  atomic<T>(work: () => T): T {
    if (this.#inside) return work();
    this.#db.exec('BEGIN IMMEDIATE');
    this.#inside = true;
    try {
      const result = work();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    } finally {
      this.#inside = false;
    }
  }

  meta(key: string): string | null {
    const row = this.#db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as Row | undefined;
    return row ? (row['value'] as string) : null;
  }

  setMeta(key: string, value: string): void {
    this.#db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
  }

  // ---- lease -----------------------------------------------------------------------------

  /** Takes or renews the lease. False while another holder's is still running. */
  lease(holder: string, ttlMs: number): boolean {
    return this.atomic(() => {
      const now = this.#now();
      const row = this.#db.prepare('SELECT holder, expires_at FROM lease WHERE id = 1').get() as Row | undefined;
      if (row && row['holder'] !== holder && Number(row['expires_at']) > now) return false;
      this.#db.prepare('INSERT OR REPLACE INTO lease (id, holder, expires_at) VALUES (1, ?, ?)').run(holder, now + ttlMs);
      return true;
    });
  }

  release(holder: string): void {
    this.#db.prepare('DELETE FROM lease WHERE id = 1 AND holder = ?').run(holder);
  }

  // ---- transfers -------------------------------------------------------------------------

  insertTransfer(t: Omit<TransferRow, 'createdAt' | 'updatedAt' | 'headSeen'> & { headSeen?: boolean }): void {
    const now = this.#now();
    const added = this.#db
      .prepare(
        `INSERT OR IGNORE INTO transfers (ref, tx_id, kind, status, amount, fee, address, owner, game, seen,
           created_at, updated_at, unsigned_cbor, signed_cbor, valid_to, head_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.ref,
        t.txId,
        t.kind,
        t.status,
        String(t.amount),
        String(t.fee),
        t.address,
        t.owner,
        t.game,
        t.seen ? 1 : 0,
        now,
        now,
        t.unsignedCbor,
        t.signedCbor,
        t.validTo,
        t.headSeen ? 1 : 0,
      );
    this.changes += Number(added.changes);
  }

  seenInHead(ref: string): void {
    this.#db.prepare('UPDATE transfers SET head_seen = 1 WHERE ref = ?').run(ref);
  }

  /** `done` also leaves the event for the webhook, once per transaction and kind. */
  setStatus(ref: string, status: TransferStatus, patch: { seen?: boolean; signedCbor?: string | null } = {}): void {
    const t = this.transferByRef(ref);
    if (!t) return;
    const seen = patch.seen ?? t.seen;
    const signed = patch.signedCbor === undefined ? t.signedCbor : patch.signedCbor;
    if (t.status === status && t.seen === seen && t.signedCbor === signed) return;
    const now = this.#now();
    this.#db
      .prepare('UPDATE transfers SET status = ?, seen = ?, signed_cbor = ?, updated_at = ? WHERE ref = ?')
      .run(status, seen ? 1 : 0, signed, now, ref);
    this.changes++;
    // A withdrawal is rewarded only if its money was in the head: an order written
    // straight to L1 is paid back and reported to nobody.
    if (status === 'done' && (t.kind === 'deposit' || t.headSeen)) {
      this.#db
        .prepare(
          `INSERT OR IGNORE INTO events (type, tx_hash, address, amount, game, occurred_at) VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          t.kind === 'deposit' ? 'bridge.deposited' : 'bridge.withdrawn',
          t.txId,
          t.address,
          String(t.amount),
          t.game,
          now,
        );
    }
  }

  /** The order got a new reference: the head closed and fanned it out to L1. */
  moveTransfer(from: string, to: string): void {
    this.#db.prepare('UPDATE OR IGNORE transfers SET ref = ?, updated_at = ? WHERE ref = ?').run(to, this.#now(), from);
    this.changes++;
  }

  transferByRef(ref: string): TransferRow | null {
    const row = this.#db.prepare('SELECT * FROM transfers WHERE ref = ?').get(ref) as Row | undefined;
    return row ? transferRow(row) : null;
  }

  transferByTx(txId: string): TransferRow | null {
    const row = this.#db.prepare('SELECT * FROM transfers WHERE tx_id = ? ORDER BY ref LIMIT 1').get(txId) as
      | Row
      | undefined;
    return row ? transferRow(row) : null;
  }

  transfersByAddress(address: string, limit = 100): TransferRow[] {
    return (
      this.#db
        .prepare('SELECT * FROM transfers WHERE address = ? ORDER BY created_at DESC, ref DESC LIMIT ?')
        .all(address, limit) as Row[]
    ).map(transferRow);
  }

  transfersByStatus(...statuses: TransferStatus[]): TransferRow[] {
    return (
      this.#db
        .prepare(`SELECT * FROM transfers WHERE status IN (${statuses.map(() => '?').join(',')}) ORDER BY created_at`)
        .all(...statuses) as Row[]
    ).map(transferRow);
  }

  /** Drops what was built and never signed, a day after it stopped being valid. */
  prune(): void {
    const before = this.#now() - 24 * 60 * 60 * 1000;
    this.#db.prepare("DELETE FROM transfers WHERE status = 'expired' AND seen = 0 AND updated_at < ?").run(before);
    this.#db.prepare("DELETE FROM cancels WHERE status = 'built' AND valid_to < ?").run(msToSlot(before));
  }

  stats(game: string) {
    const rows = (this.#db.prepare('SELECT * FROM transfers WHERE game = ?').all(game) as Row[]).map(transferRow);
    const done = (kind: TransferKind) => rows.filter((t) => t.kind === kind && t.status === 'done');
    const sum = (list: TransferRow[]) => list.reduce((s, t) => s + t.amount, 0n);
    return {
      deposits: done('deposit').length,
      withdrawals: done('withdrawal').length,
      depositedLovelace: sum(done('deposit')),
      withdrawnLovelace: sum(done('withdrawal')),
      pending: rows.filter((t) => ['submitted', 'waiting', 'batched', 'refundable'].includes(t.status)).length,
      returned: rows.filter((t) => t.status === 'returned').length,
    };
  }

  // ---- jobs ------------------------------------------------------------------------------

  /**
   * Stores a signed transaction. Call before sending it. Work that failed and is built again
   * can come out byte for byte the same, and then starts over.
   */
  addJob(job: Pick<Job, 'txId' | 'kind' | 'cbor' | 'validTo' | 'data'>): Job {
    this.#db
      .prepare(
        `INSERT OR REPLACE INTO jobs (tx_id, kind, cbor, status, on_chain, valid_to, created_at, sent_at, data)
         VALUES (?, ?, ?, 'open', 0, ?, ?, NULL, ?)`,
      )
      .run(job.txId, job.kind, job.cbor, job.validTo, this.#now(), JSON.stringify(job.data));
    return this.job(job.txId)!;
  }

  saveJob(job: Job): void {
    const closedAt = job.status === 'open' ? null : this.#now();
    this.#db
      .prepare(
        `UPDATE jobs SET status = ?1, on_chain = ?2, sent_at = ?3, data = ?4,
           closed_at = CASE WHEN ?1 = 'open' THEN NULL ELSE COALESCE(closed_at, ?5) END WHERE tx_id = ?6`,
      )
      .run(job.status, job.onChain ? 1 : 0, job.sentAt, JSON.stringify(job.data), closedAt, job.txId);
  }

  /** Jobs with the newest first; `id` grows with every job added, `before` pages back. */
  listJobs(query: { kind?: JobKind; open?: boolean; before?: number; limit: number }): ListedJob[] {
    const where: string[] = [];
    const values: (string | number)[] = [];
    if (query.kind !== undefined) {
      where.push('kind = ?');
      values.push(query.kind);
    }
    if (query.open !== undefined) where.push(query.open ? "status = 'open'" : "status <> 'open'");
    if (query.before !== undefined) {
      where.push('rowid < ?');
      values.push(query.before);
    }
    const sql = `SELECT rowid AS id, * FROM jobs ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY rowid DESC LIMIT ?`;
    return (this.#db.prepare(sql).all(...values, query.limit) as Row[]).map(listedJob);
  }

  listedJob(txId: string): ListedJob | null {
    const row = this.#db.prepare('SELECT rowid AS id, * FROM jobs WHERE tx_id = ?').get(txId) as Row | undefined;
    return row ? listedJob(row) : null;
  }

  job(txId: string): Job | null {
    const row = this.#db.prepare('SELECT * FROM jobs WHERE tx_id = ?').get(txId) as Row | undefined;
    return row ? jobRow(row) : null;
  }

  openJobs(...kinds: JobKind[]): Job[] {
    const jobs = (this.#db.prepare("SELECT * FROM jobs WHERE status = 'open' ORDER BY created_at").all() as Row[]).map(
      jobRow,
    );
    return kinds.length ? jobs.filter((j) => kinds.includes(j.kind)) : jobs;
  }

  /** Jobs done that were created after `since`. */
  doneJobs(since: number): Job[] {
    return (this.#db.prepare("SELECT * FROM jobs WHERE status = 'done' AND created_at > ?").all(since) as Row[]).map(
      jobRow,
    );
  }

  // ---- cancels ---------------------------------------------------------------------------

  saveCancel(c: Cancel): void {
    this.#db
      .prepare('INSERT OR REPLACE INTO cancels VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.txId, c.ref, c.unsignedCbor, c.signedCbor, c.validTo, c.inHead ? 1 : 0, c.owner, c.status);
  }

  cancel(txId: string): Cancel | null {
    const row = this.#db.prepare('SELECT * FROM cancels WHERE tx_id = ?').get(txId) as Row | undefined;
    return row ? this.#cancelRow(row) : null;
  }

  sentCancels(): Cancel[] {
    return (this.#db.prepare("SELECT * FROM cancels WHERE status = 'sent'").all() as Row[]).map((r) => this.#cancelRow(r));
  }

  /** A refund of this order that was sent, whether or not it has arrived. */
  cancelOf(ref: string): Cancel | null {
    const row = this.#db.prepare("SELECT * FROM cancels WHERE ref = ? AND status IN ('sent', 'done')").get(ref) as
      | Row
      | undefined;
    return row ? this.#cancelRow(row) : null;
  }

  #cancelRow(r: Row): Cancel {
    return {
      txId: r['tx_id'] as string,
      ref: r['ref'] as string,
      unsignedCbor: r['unsigned_cbor'] as string,
      signedCbor: r['signed_cbor'] as string | null,
      validTo: Number(r['valid_to']),
      inHead: r['in_head'] === 1,
      owner: r['owner'] as string,
      status: r['status'] as Cancel['status'],
    };
  }

  // ---- fees owed -------------------------------------------------------------------------

  owe(debt: FeeDebt): void {
    this.#db
      .prepare('INSERT OR IGNORE INTO fee_debts VALUES (?, ?, ?, ?)')
      .run(debt.ref, debt.depositTxId, debt.address, String(debt.fee));
  }

  paid(refs: string[]): void {
    const statement = this.#db.prepare('DELETE FROM fee_debts WHERE ref = ?');
    for (const ref of refs) statement.run(ref);
  }

  debts(): FeeDebt[] {
    return (this.#db.prepare('SELECT * FROM fee_debts ORDER BY ref').all() as Row[]).map((r) => ({
      ref: r['ref'] as string,
      depositTxId: r['deposit_tx_id'] as string,
      address: r['address'] as string,
      fee: BigInt(r['fee'] as string),
    }));
  }

  // ---- withdrawal limit ------------------------------------------------------------------

  /** Records that the order was picked for a batch; an order counts once. */
  pick(ref: string, owner: string): void {
    this.#db.prepare('INSERT OR IGNORE INTO picks VALUES (?, ?, ?)').run(ref, owner, this.#now());
  }

  picked(ref: string): boolean {
    return this.#db.prepare('SELECT 1 FROM picks WHERE ref = ?').get(ref) !== undefined;
  }

  picksSince(owner: string, since: number): number {
    const row = this.#db.prepare('SELECT COUNT(*) AS n FROM picks WHERE owner = ? AND picked_at > ?').get(owner, since);
    return Number((row as Row)['n']);
  }

  // ---- events ----------------------------------------------------------------------------

  pendingEvents(limit: number): TransferEvent[] {
    return (
      this.#db
        .prepare(
          `SELECT * FROM events WHERE delivered_at IS NULL AND given_up = 0 AND (retry_at IS NULL OR retry_at <= ?)
           ORDER BY id LIMIT ?`,
        )
        .all(this.#now(), limit) as Row[]
    ).map((r) => ({
      id: Number(r['id']),
      type: r['type'] as TransferEvent['type'],
      txHash: r['tx_hash'] as string,
      address: r['address'] as string,
      amountLovelace: BigInt(r['amount'] as string),
      game: r['game'] as string | null,
      occurredAt: Number(r['occurred_at']),
      attempts: Number(r['attempts']),
    }));
  }

  eventDelivered(id: number): void {
    this.#db.prepare('UPDATE events SET delivered_at = ? WHERE id = ?').run(this.#now(), id);
  }

  eventFailed(id: number, retryAt: number | null): void {
    this.#db
      .prepare('UPDATE events SET attempts = attempts + 1, retry_at = ?, given_up = ? WHERE id = ?')
      .run(retryAt, retryAt === null ? 1 : 0, id);
  }
}
