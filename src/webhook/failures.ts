// The deliveries that did not succeed, kept for the operator: the outbox of the core only lists
// what is due, so what waits for a later try, or was given up, is counted here. In SQLite, so
// that a restart or a deploy does not hide a lost event.

import { DatabaseSync } from 'node:sqlite';
import type { OperatorWarning, TransferEvent } from '../ports.ts';

type Event = Pick<TransferEvent, 'type' | 'txHash'>;

export interface DeliveryFailures {
  record(event: Event, failure: { reason: string; givenUp: boolean; at: number }): void;
  /** The event was delivered after all. */
  clear(event: Event): void;
  /** Nothing while no event is waiting or given up. */
  warnings(): OperatorWarning[];
  close(): void;
}

export function openDeliveryFailures(path: string): DeliveryFailures {
  const db = new DatabaseSync(path, { timeout: 5_000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS failed_deliveries (
      type TEXT NOT NULL,
      tx_hash TEXT NOT NULL,
      reason TEXT NOT NULL,
      given_up INTEGER NOT NULL,
      failed_at INTEGER NOT NULL,
      PRIMARY KEY (type, tx_hash)
    ) STRICT;
  `);
  const upsert = db.prepare(`
    INSERT OR REPLACE INTO failed_deliveries (type, tx_hash, reason, given_up, failed_at) VALUES (?, ?, ?, ?, ?)
  `);
  const remove = db.prepare('DELETE FROM failed_deliveries WHERE type = ? AND tx_hash = ?');
  const count = db.prepare(`
    SELECT count(*) FILTER (WHERE given_up = 0) AS waiting, count(*) FILTER (WHERE given_up = 1) AS given_up
    FROM failed_deliveries
  `);
  const last = db.prepare(
    'SELECT type, tx_hash, reason, failed_at FROM failed_deliveries ORDER BY failed_at DESC LIMIT 1',
  );

  return {
    record({ type, txHash }, { reason, givenUp, at }) {
      upsert.run(type, txHash, reason, givenUp ? 1 : 0, at);
    },
    clear({ type, txHash }) {
      remove.run(type, txHash);
    },
    warnings() {
      const latest = last.get() as { type: string; tx_hash: string; reason: string; failed_at: number } | undefined;
      if (!latest) return [];
      const { waiting, given_up } = count.get() as { waiting: number; given_up: number };
      const when = new Date(latest.failed_at).toISOString();
      return [
        {
          code: 'WEBHOOK_DELIVERY',
          message:
            `Events not reported to HydraOne: ${waiting} waiting to be sent again, ${given_up} given up. ` +
            `Last failure: ${latest.reason}, ${latest.type} ${latest.tx_hash}, ${when}.`,
        },
      ];
    },
    close: () => db.close(),
  };
}
