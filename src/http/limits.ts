// Rate limits by client address and by wallet address (spec §7). Counters live in memory: one
// process serves one head, and a restart starting them again does no harm.

import type { IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import { HttpError } from './respond.ts';

const WINDOW_MS = 60_000;

export interface RateLimiter {
  /** Counts one request of `key`, and throws when the key has had its share of this minute. */
  take(key: string): void;
}

/** `perMinute` as a function when it may change while the limiter is in use. */
export function createRateLimiter(perMinute: number | (() => number), now: () => number): RateLimiter {
  const allowed = typeof perMinute === 'function' ? perMinute : () => perMinute;
  let window = 0;
  const counts = new Map<string, number>();
  return {
    take(key) {
      const time = now();
      const current = Math.floor(time / WINDOW_MS);
      if (current !== window) {
        window = current;
        counts.clear();
      }
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      if (count > allowed()) {
        const retryAfter = Math.ceil(((current + 1) * WINDOW_MS - time) / 1000);
        throw new HttpError(429, 'RATE_LIMITED', 'Too many requests. Wait a minute and try again.', {
          'retry-after': String(retryAfter),
        });
      }
    },
  };
}

/** One IPv4 address, or the /64 of an IPv6 address: a single host usually has all of a /64. */
function limitKey(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (mapped?.[1]) return mapped[1];
  if (isIP(address) !== 6) return address;
  const [head = '', tail] = address.toLowerCase().split('::');
  const first = head ? head.split(':') : [];
  const last = tail ? tail.split(':') : [];
  const groups = tail === undefined ? first : [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill('0'), ...last];
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * Who sent the request. With a trusted proxy header, the last entry of it: a proxy appends the
 * address it saw, and whatever stands before that came from the caller.
 */
export function clientAddress(request: IncomingMessage, trustedHeader: string | null): string {
  if (trustedHeader !== null) {
    const value = request.headers[trustedHeader];
    const last = (Array.isArray(value) ? value.join(',') : value)?.split(',').at(-1)?.trim();
    if (last && isIP(last)) return limitKey(last);
  }
  return limitKey(request.socket.remoteAddress ?? 'unknown');
}
