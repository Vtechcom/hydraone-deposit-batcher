// The record of the cycles and of what happened to each batch, in the batcher's own database,
// and what the console reads of it. No key, token or signed transaction is written here: every
// text passes the redactor, and a long run of hex is cut out.

import type { Batch, BatchKind, BatchRow, Cycle, CycleRow, Step, Text } from '../console/contract.ts';
import type { HistoryReader, Page, BatchQuery, CycleFilter } from '../ports.ts';
import { C } from './ledger.ts';
import { cutHex, text, type CycleTrace, type Recorder } from './record.ts';
import type { Job, JobOrder, ListedJob, Store } from './store.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cycles (
  id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL, duration_ms INTEGER, outcome TEXT NOT NULL,
  worked INTEGER NOT NULL, repeated INTEGER NOT NULL, last_at INTEGER NOT NULL, did TEXT NOT NULL,
  signature TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS cycles_outcome ON cycles (outcome, id);
CREATE INDEX IF NOT EXISTS cycles_last ON cycles (last_at);
CREATE TABLE IF NOT EXISTS cycle_steps (
  cycle_id INTEGER NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL, started_at INTEGER NOT NULL,
  duration_ms INTEGER, outcome TEXT NOT NULL, notes TEXT NOT NULL, tx_ids TEXT NOT NULL,
  PRIMARY KEY (cycle_id, position));
CREATE TABLE IF NOT EXISTS job_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, tx_id TEXT NOT NULL, at INTEGER NOT NULL, code TEXT NOT NULL,
  params TEXT NOT NULL, message TEXT NOT NULL, cycle_id INTEGER);
CREATE INDEX IF NOT EXISTS job_events_tx ON job_events (tx_id, id);
`;

const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
/** Cycles with work, and apart from them the folded idle rows. */
const KEEP_CYCLES = 20_000;
const PRUNE_EVERY_MS = 60_000;

type Row = Record<string, string | number | bigint | null>;

interface Last {
  id: number;
  signature: string;
  /** The outcome of a row that another cycle like it may be folded into; null for one that may not. */
  folds: 'idle' | 'failed' | null;
}

/** A cycle that did nothing, failed or not, says no more the hundredth time than the first. */
const folding = (outcome: string, worked: boolean): Last['folds'] =>
  !worked && (outcome === 'idle' || outcome === 'failed') ? outcome : null;

/** A wallet read and one taken from the last reading are the same reason to do nothing. */
const reason = (code: string): string => (code === 'money-cached' ? 'money-read' : code);

/** What the reasons of a cycle are, without their figures: equal ones are folded into one row. */
const signature = (steps: readonly Step[]): string =>
  steps.map((s) => `${s.name}:${s.outcome}:${s.notes.map((n) => reason(n.code)).join(',')}`).join('|');

const amountOf = (orders: readonly JobOrder[], field: 'amount' | 'fee' = 'amount'): bigint =>
  orders.reduce((sum, o) => sum + BigInt(o[field]), 0n);

/** What the first output of a stored transaction holds, for a job with no orders. */
function firstOutput(cbor: string): bigint {
  if (!cbor) return 0n;
  const outputs = C.Transaction.from_hex(cbor).body().outputs();
  return outputs.len() ? BigInt(outputs.get(0).amount().coin().to_str()) : 0n;
}

/** For a job no event was recorded of: what its own fields say. */
function phaseOf(job: Job): Text {
  if (job.status === 'done') return text('batch-done', 'Done');
  if (job.status === 'failed') return text('batch-failed', 'Given up: it can no longer reach the chain');
  if (job.data.overdue) return text('batch-overdue', 'The head will no longer take it');
  if (job.data.stalled) return text('batch-stalled', 'The head has not taken it in time');
  if (job.data.activated) return text('batch-head-active', 'The head is about to take it');
  if (job.onChain) return text('batch-in-block', 'In a block');
  return job.sentAt === null ? text('batch-built', 'Built and signed') : text('batch-sent', 'Sent');
}

export class History implements Recorder, HistoryReader {
  readonly #store: Store;
  readonly #redact: (value: string) => string;
  readonly #now: () => number;
  #current: { id: number; cycle: CycleTrace; events: number } | null = null;
  #nextId = 1;
  #last: Last | null = null;
  #prunedAt = 0;

  constructor(store: Store, redact: (value: string) => string = (value) => value, now: () => number = Date.now) {
    this.#store = store;
    this.#redact = redact;
    this.#now = now;
    store.database.exec(SCHEMA);
    this.reload();
    this.#prune();
  }

  /**
   * Where the next cycle goes, read from the database: another process may have written to it
   * since, one this process was standing by for.
   */
  reload(): void {
    const store = this.#store;
    const max = store.database
      .prepare(
        `SELECT MAX(COALESCE((SELECT MAX(id) FROM cycles), 0),
                    COALESCE((SELECT MAX(cycle_id) FROM job_events), 0)) AS id`,
      )
      .get() as Row;
    this.#nextId = Number(max['id']) + 1;
    const last = store.database
      .prepare('SELECT id, signature, outcome, worked FROM cycles ORDER BY id DESC LIMIT 1')
      .get() as Row | undefined;
    this.#last = last
      ? {
          id: Number(last['id']),
          signature: last['signature'] as string,
          folds: folding(last['outcome'] as string, last['worked'] === 1),
        }
      : null;
  }

  #clean = (value: string): string => cutHex(this.#redact(value));

  #cleanText = ({ code, params, message }: Text): Text => ({
    code,
    params: Object.fromEntries(
      Object.entries(params).map(([name, value]) => [name, typeof value === 'string' ? this.#clean(value) : value]),
    ),
    message: this.#clean(message),
  });

  #cleanStep = (step: Step): Step => ({ ...step, notes: step.notes.map(this.#cleanText), txIds: [...step.txIds] });

  // ---- what the loop tells ----------------------------------------------------------------

  started(cycle: CycleTrace): void {
    this.#current = { id: this.#nextId, cycle, events: 0 };
  }

  finished(cycle: CycleTrace): void {
    const current = this.#current;
    this.#current = null;
    if (!current || current.cycle !== cycle) return;
    const failed = cycle.steps.some((s) => s.outcome === 'failed');
    const worked = cycle.did.length > 0 || current.events > 0;
    const outcome = failed ? 'failed' : worked ? 'worked' : 'idle';
    const key = signature(cycle.steps);
    const db = this.#store.database;
    const folds = folding(outcome, worked);
    if (folds !== null && this.#last?.folds === folds && this.#last.signature === key) {
      // The only write of a cycle like the one before it that did nothing either.
      const folded = db
        .prepare('UPDATE cycles SET repeated = repeated + 1, last_at = ?, duration_ms = ? WHERE id = ?')
        .run(cycle.startedAt, cycle.durationMs, this.#last.id);
      if (Number(folded.changes) > 0) return;
    }
    this.#store.atomic(() => {
      db.prepare(
        `INSERT INTO cycles (id, started_at, duration_ms, outcome, worked, repeated, last_at, did, signature)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      ).run(
        current.id,
        cycle.startedAt,
        cycle.durationMs,
        outcome,
        worked ? 1 : 0,
        cycle.startedAt,
        JSON.stringify(cycle.did.map(this.#cleanText)),
        key,
      );
      const insert = db.prepare('INSERT INTO cycle_steps VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      cycle.steps.map(this.#cleanStep).forEach((s, position) => {
        const { name, startedAt, durationMs, notes, txIds } = s;
        insert.run(current.id, position, name, startedAt, durationMs, s.outcome, JSON.stringify(notes), JSON.stringify(txIds));
      });
    });
    this.#nextId = current.id + 1;
    this.#last = { id: current.id, signature: key, folds };
    if (this.#now() - this.#prunedAt >= PRUNE_EVERY_MS) this.#prune();
  }

  batch(txId: string, at: number, what: Text): void {
    if (!this.#store.job(txId)) return;
    const db = this.#store.database;
    // Once each, until a rollback or a reopening makes the milestones happen again.
    const known = db
      .prepare(
        `SELECT 1 FROM job_events WHERE tx_id = ?1 AND code = ?2 AND id > COALESCE(
           (SELECT MAX(id) FROM job_events WHERE tx_id = ?1 AND code IN ('batch-rolled-back', 'batch-reopened')), 0)`,
      )
      .get(txId, what.code);
    if (known) return;
    const { code, params, message } = this.#cleanText(what);
    db.prepare('INSERT INTO job_events (tx_id, at, code, params, message, cycle_id) VALUES (?, ?, ?, ?, ?, ?)').run(
      txId,
      at,
      code,
      JSON.stringify(params),
      message,
      this.#current?.id ?? null,
    );
    if (this.#current) this.#current.events++;
  }

  /** 14 days, and no more rows than the limit of each kind. */
  #prune(): void {
    this.#prunedAt = this.#now();
    const before = this.#now() - KEEP_MS;
    const db = this.#store.database;
    this.#store.atomic(() => {
      const drop = (where: string, value: number) => {
        db.prepare(`DELETE FROM cycle_steps WHERE cycle_id IN (SELECT id FROM cycles WHERE ${where})`).run(value);
        db.prepare(`DELETE FROM cycles WHERE ${where}`).run(value);
      };
      drop('last_at < ?', before);
      for (const kind of ["outcome <> 'idle'", "outcome = 'idle'"]) {
        const oldest = db
          .prepare(`SELECT id FROM cycles WHERE ${kind} ORDER BY id DESC LIMIT 1 OFFSET ?`)
          .get(KEEP_CYCLES) as Row | undefined;
        if (oldest) drop(`${kind} AND id <= ?`, Number(oldest['id']));
      }
      db.prepare('DELETE FROM job_events WHERE at < ?').run(before);
    });
  }

  // ---- what the console reads -------------------------------------------------------------

  running(): Cycle | null {
    if (!this.#current) return null;
    const { id, cycle } = this.#current;
    return {
      id,
      startedAt: cycle.startedAt,
      durationMs: null,
      outcome: 'running',
      repeated: 1,
      lastAt: cycle.startedAt,
      did: cycle.did.map(this.#cleanText),
      steps: cycle.steps.map(this.#cleanStep),
    };
  }

  #row(r: Row): CycleRow {
    return {
      id: Number(r['id']),
      startedAt: Number(r['started_at']),
      durationMs: r['duration_ms'] === null ? null : Number(r['duration_ms']),
      outcome: r['outcome'] as CycleRow['outcome'],
      repeated: Number(r['repeated']),
      lastAt: Number(r['last_at']),
      did: JSON.parse(r['did'] as string) as Text[],
    };
  }

  lastCycle(): CycleRow | null {
    const row = this.#store.database.prepare('SELECT * FROM cycles ORDER BY id DESC LIMIT 1').get() as Row | undefined;
    return row ? this.#row(row) : null;
  }

  cycles(filter: CycleFilter, before: number | undefined, limit: number): Page<CycleRow> {
    const where = [
      ...(filter === 'work' ? ['worked = 1'] : filter === 'error' ? ["outcome = 'failed'"] : []),
      ...(before !== undefined ? ['id < ?'] : []),
    ];
    const rows = this.#store.database
      .prepare(`SELECT * FROM cycles ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...(before !== undefined ? [before] : []), limit + 1) as Row[];
    const items = rows.slice(0, limit).map((r) => this.#row(r));
    return { items, next: rows.length > limit ? items.at(-1)!.id : null };
  }

  cycle(id: number): Cycle | null {
    const running = this.running();
    if (running?.id === id) return running;
    const db = this.#store.database;
    const row = db.prepare('SELECT * FROM cycles WHERE id = ?').get(id) as Row | undefined;
    if (!row) return null;
    const steps = (db.prepare('SELECT * FROM cycle_steps WHERE cycle_id = ? ORDER BY position').all(id) as Row[]).map(
      (s): Step => ({
        name: s['name'] as string,
        startedAt: Number(s['started_at']),
        durationMs: s['duration_ms'] === null ? null : Number(s['duration_ms']),
        outcome: s['outcome'] as Step['outcome'],
        notes: JSON.parse(s['notes'] as string) as Text[],
        txIds: JSON.parse(s['tx_ids'] as string) as string[],
      }),
    );
    return { ...this.#row(row), steps };
  }

  /** The orders a job is about: its own, those of the deposit it recovers, or those it pays a fee back to. */
  #orders(job: Job): { ref: string; address: string; amount: bigint; fee: bigint; game: string | null; status: string }[] {
    const own =
      job.kind === 'recover' && job.data.depositTxId ? this.#store.job(job.data.depositTxId)?.data.orders : job.data.orders;
    if (own) {
      return own.map((o) => {
        const transfer = this.#store.transferByRef(o.ref);
        return {
          ref: o.ref,
          address: o.recipient,
          amount: BigInt(o.amount),
          fee: BigInt(o.fee),
          game: transfer?.game ?? null,
          status: transfer?.status ?? job.status,
        };
      });
    }
    if (job.kind !== 'fee-refund') return [];
    return (job.data.refunded ?? []).flatMap((ref) => {
      const t = this.#store.transferByRef(ref);
      return t ? [{ ref, address: t.address, amount: t.amount, fee: t.fee, game: t.game, status: t.status }] : [];
    });
  }

  #batchRow({ id, job, closedAt }: ListedJob): BatchRow {
    const last = this.#store.database
      .prepare('SELECT code, params, message FROM job_events WHERE tx_id = ? ORDER BY id DESC LIMIT 1')
      .get(job.txId) as Row | undefined;
    const orders = this.#orders(job);
    let amount: bigint;
    if (job.data.orders) amount = amountOf(job.data.orders);
    else if (job.kind === 'fee-refund') amount = orders.reduce((s, o) => s + o.fee, 0n);
    else if (job.kind === 'recover') amount = orders.reduce((s, o) => s + o.amount, 0n);
    else amount = firstOutput(job.cbor);
    return {
      id,
      txId: job.txId,
      kind: job.kind satisfies BatchKind,
      state: job.status,
      phase: last
        ? text(last['code'] as string, last['message'] as string, JSON.parse(last['params'] as string) as Text['params'])
        : phaseOf(job),
      createdAt: job.createdAt,
      closedAt,
      orders: orders.length,
      amount: String(amount),
    };
  }

  batches({ kind, state, before, limit }: BatchQuery): Page<BatchRow> {
    const rows = this.#store.listJobs({
      ...(kind !== undefined && { kind }),
      ...(state !== undefined && { open: state === 'open' }),
      ...(before !== undefined && { before }),
      limit: limit + 1,
    });
    const items = rows.slice(0, limit).map((r) => this.#batchRow(r));
    return { items, next: rows.length > limit ? items.at(-1)!.id : null };
  }

  batchByTx(txId: string): Batch | null {
    const listed = this.#store.listedJob(txId);
    if (!listed) return null;
    const events = (
      this.#store.database.prepare('SELECT * FROM job_events WHERE tx_id = ? ORDER BY id').all(txId) as Row[]
    ).map((r) => ({
      at: Number(r['at']),
      text: text(r['code'] as string, r['message'] as string, JSON.parse(r['params'] as string) as Text['params']),
      cycleId: r['cycle_id'] === null ? null : Number(r['cycle_id']),
    }));
    return {
      ...this.#batchRow(listed),
      events,
      transfers: this.#orders(listed.job).map((o) => ({ ...o, amount: String(o.amount), fee: String(o.fee) })),
    };
  }
}
