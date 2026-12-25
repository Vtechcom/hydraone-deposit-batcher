// Who may use the console (spec §5): one password, a session of twelve hours, and a lock on an
// address that guesses. Both live in the memory of the process, so that they hold over a restart
// of the application for new settings, and end with the process, as when the password changes.
// Which addresses signed in before is kept in the database, so that a flood of guesses from
// elsewhere cannot lock the operator out.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './respond.ts';

export const SESSION_MS = 12 * 60 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const LOCK_MS = 15 * 60 * 1000;
/** Wrong passwords of one address in the window that lock it. */
const TRIES = 5;
/** And of all addresses together, for those that never signed in. */
const TRIES_OF_ALL = 1000;
const KNOWN_MS = 90 * 24 * 60 * 60 * 1000;
const KNOWN_ADDRESSES = 1000;
const MAX_SESSIONS = 100;
const MAX_ADDRESSES = 10_000;

const digest = (value: string) => createHash('sha256').update(value).digest();

/** The addresses that signed in before. */
export interface KnownClients {
  has(client: string): boolean;
  add(client: string): void;
}

/**
 * Kept as a keyed hash, so that the database names no address. A database that fails only takes
 * the exemption away: it never keeps anybody from signing in.
 */
export function knownClients(
  database: { knows(hash: string, since: number): boolean; remember(hash: string, since: number, keep: number): void },
  key: Buffer,
  now: () => number = Date.now,
): KnownClients {
  const hash = (client: string) => createHmac('sha256', key).update(client).digest('base64url');
  return {
    has(client) {
      try {
        return database.knows(hash(client), now() - KNOWN_MS);
      } catch {
        return false;
      }
    },
    add(client) {
      try {
        database.remember(hash(client), now() - KNOWN_MS, KNOWN_ADDRESSES);
      } catch (error) {
        console.warn(`The address that signed in could not be remembered: ${(error as Error).message}`);
      }
    },
  };
}

export interface ConsoleAuth {
  /** The token of a new session; throws `WRONG_PASSWORD` or `LOCKED`. */
  login(given: string, password: string, client: string): { token: string; expiresAt: number };
  /** When the session of this token ends, or null. */
  session(token: string): number | null;
  logout(token: string): void;
}

const locked = (ms: number) => {
  const retryAfterSeconds = Math.max(1, Math.ceil(ms / 1000));
  return new HttpError(
    429,
    'LOCKED',
    'Too many wrong passwords. Try again later.',
    { 'retry-after': String(retryAfterSeconds) },
    { retryAfterSeconds },
  );
};

export function createConsoleAuth(now: () => number = Date.now, known: KnownClients | null = null): ConsoleAuth {
  const sessions = new Map<string, number>();
  const failures = new Map<string, { at: number[]; lockedUntil: number }>();
  let all: number[] = [];

  const recent = (times: number[], time: number) => times.filter((at) => at > time - WINDOW_MS);
  const key = (token: string) => digest(token).toString('base64');

  return {
    login(given, password, client) {
      const time = now();
      const mine = failures.get(client);
      if (mine && mine.lockedUntil > time) throw locked(mine.lockedUntil - time);
      all = recent(all, time);
      if (all.length >= TRIES_OF_ALL && !known?.has(client)) throw locked(all[0]! + WINDOW_MS - time);

      // Digests, so that neither the length nor the place of the first difference takes time.
      if (!timingSafeEqual(digest(given), digest(password))) {
        all.push(time);
        const at = [...recent(mine?.at ?? [], time), time];
        const lockedUntil = at.length >= TRIES ? time + LOCK_MS : 0;
        if (!mine && failures.size >= MAX_ADDRESSES) failures.delete(failures.keys().next().value!);
        failures.set(client, { at: lockedUntil ? [] : at, lockedUntil });
        if (lockedUntil) throw locked(LOCK_MS);
        throw new HttpError(401, 'WRONG_PASSWORD', 'The password is not right.');
      }

      failures.delete(client);
      known?.add(client);
      for (const [hash, expiresAt] of sessions) if (expiresAt <= time) sessions.delete(hash);
      if (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value!);
      const token = randomBytes(32).toString('base64url');
      const expiresAt = time + SESSION_MS;
      sessions.set(key(token), expiresAt);
      return { token, expiresAt };
    },
    session(token) {
      const expiresAt = sessions.get(key(token));
      return expiresAt !== undefined && expiresAt > now() ? expiresAt : null;
    },
    logout(token) {
      sessions.delete(key(token));
    },
  };
}
