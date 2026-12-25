// The stored settings and the history of their changes, in the batcher's database. Opened before
// the application is made, since what it is made from is read here.

import { DatabaseSync } from 'node:sqlite';
import type { Change } from '../console/contract.ts';

export interface StoredRow {
  name: string;
  /** Sealed when `encrypted`. */
  value: string;
  encrypted: boolean;
}

export type NewChange = Omit<Change, 'id' | 'at'>;

export interface SettingsDatabase {
  rows(): StoredRow[];
  /** A row per name to store, null to remove one, and what to keep in the history: all or nothing. */
  write(rows: ReadonlyMap<string, Omit<StoredRow, 'name'> | null>, changes: readonly NewChange[]): void;
  /** Newest first. */
  changes(before: number | undefined, limit: number): { items: Change[]; next: number | null };
  /** When each name was last changed. */
  changedAt(): Map<string, number>;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL, encrypted INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS setting_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, name TEXT NOT NULL, old TEXT, new TEXT,
  secret INTEGER NOT NULL);
`;

type Row = Record<string, string | number | bigint | null>;

export function openSettingsDatabase(path: string, now: () => number = Date.now): SettingsDatabase {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  db.exec(SCHEMA);
  return {
    rows: () =>
      (db.prepare('SELECT name, value, encrypted FROM settings').all() as Row[]).map((r) => ({
        name: r['name'] as string,
        value: r['value'] as string,
        encrypted: r['encrypted'] === 1,
      })),
    write(rows, changes) {
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const [name, row] of rows) {
          if (row === null) db.prepare('DELETE FROM settings WHERE name = ?').run(name);
          else {
            db.prepare('INSERT OR REPLACE INTO settings (name, value, encrypted) VALUES (?, ?, ?)').run(
              name,
              row.value,
              row.encrypted ? 1 : 0,
            );
          }
        }
        const at = now();
        const add = db.prepare('INSERT INTO setting_changes (at, name, old, new, secret) VALUES (?, ?, ?, ?, ?)');
        for (const c of changes) add.run(at, c.name, c.from, c.to, c.secret ? 1 : 0);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    changes(before, limit) {
      const rows = db
        .prepare('SELECT * FROM setting_changes WHERE id < ? ORDER BY id DESC LIMIT ?')
        .all(before ?? Number.MAX_SAFE_INTEGER, limit + 1) as Row[];
      const items = rows.slice(0, limit).map((r) => ({
        id: Number(r['id']),
        at: Number(r['at']),
        name: r['name'] as string,
        from: r['old'] as string | null,
        to: r['new'] as string | null,
        secret: r['secret'] === 1,
      }));
      return { items, next: rows.length > limit ? items.at(-1)!.id : null };
    },
    changedAt: () =>
      new Map(
        (db.prepare('SELECT name, MAX(at) AS at FROM setting_changes GROUP BY name').all() as Row[]).map((r) => [
          r['name'] as string,
          Number(r['at']),
        ]),
      ),
    close: () => db.close(),
  };
}
