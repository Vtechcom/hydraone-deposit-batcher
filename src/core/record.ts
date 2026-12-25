// What the loop says of itself: every cycle, its steps, why one did nothing, and what happens to
// a batch. The core only knows the `Recorder` it tells this to; history.ts keeps it in SQLite.

import type { Step, Text } from '../console/contract.ts';

export interface CycleTrace {
  startedAt: number;
  durationMs: number | null;
  steps: Step[];
  /** What the steps did, empty while the cycle is idle. */
  did: Text[];
}

export interface Recorder {
  /** A cycle begins. The object is filled in while it runs. */
  started(cycle: CycleTrace): void;
  finished(cycle: CycleTrace): void;
  /** Something happened to a batch. */
  batch(txId: string, at: number, text: Text): void;
}

export type Params = Text['params'];

/** A signed transaction is far longer than any hash or reference; none is kept or shown. */
export const cutHex = (value: string): string => value.replace(/[0-9a-fA-F]{120,}/g, '[hex]');

export const text = (code: string, message: string, params: Params = {}): Text => ({ code, params, message });

/**
 * The recorder of one engine. A failure to record never reaches the loop: it is said once in the
 * log, and again only after a whole cycle was recorded in between.
 */
export class Trace {
  readonly #recorder: Recorder | null;
  readonly #now: () => number;
  readonly #failed: (reason: string) => void;
  #cycle: CycleTrace | null = null;
  #step: Step | null = null;
  #failing = false;

  constructor(recorder: Recorder | null, now: () => number, failed: (reason: string) => void) {
    this.#recorder = recorder;
    this.#now = now;
    this.#failed = failed;
  }

  #safe(record: (recorder: Recorder) => void): boolean {
    if (!this.#recorder) return false;
    try {
      record(this.#recorder);
      return true;
    } catch (error) {
      if (!this.#failing) this.#failed((error as Error).message.slice(0, 300));
      this.#failing = true;
      return false;
    }
  }

  begin(): void {
    const cycle: CycleTrace = { startedAt: this.#now(), durationMs: null, steps: [], did: [] };
    this.#cycle = cycle;
    this.#safe((r) => r.started(cycle));
  }

  end(): void {
    const cycle = this.#cycle;
    if (!cycle) return;
    this.#cycle = null;
    cycle.durationMs = this.#now() - cycle.startedAt;
    if (this.#safe((r) => r.finished(cycle))) this.#failing = false;
  }

  /** Runs one step. What it throws is noted and thrown on. */
  async step<T>(name: string, work: () => T | Promise<T>): Promise<T> {
    const step: Step = { name, startedAt: this.#now(), durationMs: null, outcome: 'running', notes: [], txIds: [] };
    this.#cycle?.steps.push(step);
    this.#step = step;
    try {
      return await work();
    } catch (error) {
      this.fail('error', (error as Error).message.slice(0, 300), { reason: (error as Error).message.slice(0, 300) });
      throw error;
    } finally {
      step.durationMs = this.#now() - step.startedAt;
      if (step.outcome === 'running') step.outcome = 'nothing';
      if (step.outcome === 'nothing' && !step.notes.length) this.why('nothing-to-do', 'there was nothing to do');
      this.#step = null;
    }
  }

  skip(name: string, code: string, message: string, params: Params = {}): void {
    const at = this.#now();
    const notes = [text(code, message, params)];
    this.#cycle?.steps.push({ name, startedAt: at, durationMs: 0, outcome: 'skipped', notes, txIds: [] });
  }

  /** What the step found: why it does nothing, or what it waits for. */
  why(code: string, message: string, params: Params = {}): void {
    this.#step?.notes.push(text(code, message, params));
  }

  /** What the step did. */
  did(code: string, message: string, params: Params = {}, txId?: string): void {
    const step = this.#step;
    if (!step) return;
    const note = text(code, message, params);
    step.notes.push(note);
    this.#cycle?.did.push(note);
    if (step.outcome !== 'failed') step.outcome = 'did';
    if (txId !== undefined && !step.txIds.includes(txId)) step.txIds.push(txId);
  }

  fail(code: string, message: string, params: Params = {}): void {
    if (!this.#step) return;
    this.#step.notes.push(text(code, message, params));
    this.#step.outcome = 'failed';
  }

  /** A milestone of a batch, also one reached outside a cycle. */
  batch(txId: string, code: string, message: string, params: Params = {}): void {
    this.#safe((r) => r.batch(txId, this.#now(), text(code, message, params)));
  }
}
