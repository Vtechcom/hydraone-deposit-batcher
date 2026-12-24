// The copy of HydraOne's games this batcher keeps (spec §9.2, §9.3). The portal is the source of
// truth and sends changes and, now and then, the whole list; what is here can be lost and is
// filled again by the next full list.

import { DatabaseSync } from 'node:sqlite';
import type { GameGate } from '../ports.ts';

export interface GameRecord {
  studioId: string;
  enabled: boolean;
  origins: string[];
  revision: number;
}

export type ListedGame = GameRecord & { slug: string };

/** The signature of a signed admin request, remembered so that the request is applied once. */
export interface SeenSignature {
  signature: string;
  /** After this the timestamp alone refuses the request. */
  expiresAt: number;
}

export interface GameRegistry {
  get(slug: string): GameRecord | null;
  /** Creates or updates one game. A revision older than the stored one changes nothing. */
  put(game: ListedGame, seen?: SeenSignature): void;
  /** The whole list: the same revision rule per game, and a game not listed is switched off. */
  replace(games: ListedGame[], seen?: SeenSignature): void;
  /** Whether a request with this signature was applied already. */
  wasApplied(signature: string, now: number): boolean;
  /** Whether any enabled game is served from this origin. */
  hasEnabledOrigin(origin: string): boolean;
  close(): void;
}

interface Row {
  studio_id: string;
  enabled: number;
  origins: string;
  revision: number;
}

export function openGameRegistry(path: string): GameRegistry {
  const db = new DatabaseSync(path, { timeout: 5_000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS games (
      slug TEXT PRIMARY KEY,
      studio_id TEXT NOT NULL,
      enabled INTEGER NOT NULL,
      origins TEXT NOT NULL,
      revision INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS applied_requests (
      signature TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    ) STRICT;
  `);

  const select = db.prepare('SELECT studio_id, enabled, origins, revision FROM games WHERE slug = ?');
  // An equal revision applies: only an older one is ignored, and the portal is the source of truth.
  const upsert = db.prepare(`
    INSERT INTO games (slug, studio_id, enabled, origins, revision) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (slug) DO UPDATE SET
      studio_id = excluded.studio_id, enabled = excluded.enabled,
      origins = excluded.origins, revision = excluded.revision
    WHERE excluded.revision >= games.revision
  `);
  // The revision stays, so the next list that names the game again brings it back.
  const switchOffUnlisted = db.prepare(`
    UPDATE games SET enabled = 0, origins = '[]'
    WHERE slug NOT IN (SELECT value FROM json_each(?))
  `);
  const remember = db.prepare('INSERT OR REPLACE INTO applied_requests (signature, expires_at) VALUES (?, ?)');
  const forget = db.prepare('DELETE FROM applied_requests WHERE expires_at < ?');
  const applied = db.prepare('SELECT 1 FROM applied_requests WHERE signature = ? AND expires_at >= ?');
  const enabledOrigin = db.prepare(`
    SELECT 1 FROM games, json_each(games.origins) AS origin
    WHERE games.enabled = 1 AND origin.value = ? LIMIT 1
  `);

  const write = (game: ListedGame) =>
    upsert.run(game.slug, game.studioId, game.enabled ? 1 : 0, JSON.stringify(game.origins), game.revision);

  function transaction(seen: SeenSignature | undefined, change: () => void): void {
    db.exec('BEGIN IMMEDIATE');
    try {
      change();
      if (seen) {
        forget.run(Date.now());
        remember.run(seen.signature, seen.expiresAt);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  return {
    get(slug) {
      const row = select.get(slug) as Row | undefined;
      if (!row) return null;
      return {
        studioId: row.studio_id,
        enabled: row.enabled === 1,
        origins: JSON.parse(row.origins) as string[],
        revision: row.revision,
      };
    },
    put(game, seen) {
      transaction(seen, () => void write(game));
    },
    replace(games, seen) {
      transaction(seen, () => {
        switchOffUnlisted.run(JSON.stringify(games.map((game) => game.slug)));
        for (const game of games) write(game);
      });
    },
    wasApplied: (signature, now) => applied.get(signature, now) !== undefined,
    hasEnabledOrigin: (origin) => enabledOrigin.get(origin) !== undefined,
    close: () => db.close(),
  };
}

/**
 * With HydraOne connected, a deposit needs an enabled game and an origin of that game. A batcher
 * without the connection (`registry` is null) allows every request.
 */
export function createGameGate(registry: GameRegistry | null): GameGate {
  return {
    async mayDeposit({ game, origin }) {
      if (registry === null) return true;
      if (game === null || origin === null) return false;
      const record = registry.get(game);
      return record !== null && record.enabled && record.origins.includes(origin);
    },
  };
}
