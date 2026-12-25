// Reports finished transfers to HydraOne (spec §7.4, §9.4). The core keeps an event pending until
// it is marked delivered, so each arrives at least once; the portal drops a repeat by
// `type` and `tx_hash`.

import { createHash, createHmac } from 'node:crypto';
import type { Config } from '../config.ts';
import type { EventOutbox, TransferEvent } from '../ports.ts';
import type { DeliveryFailures } from './failures.ts';

/** Fixed for good: an `event_id` must come out the same after the database is rebuilt. */
const EVENT_NAMESPACE = '9b0c6a3e-5f1d-4c57-9a2e-7d8b1f4c2a61';

/** RFC 9562 version 5: SHA-1 of the namespace and the name. */
export function uuidV5(namespace: string, name: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(namespace.replaceAll('-', ''), 'hex'))
    .update(name)
    .digest()
    .subarray(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  return hash.toString('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}

export const eventId = (event: Pick<TransferEvent, 'type' | 'txHash'>): string =>
  uuidV5(EVENT_NAMESPACE, `${event.type}:${event.txHash}`);

/** The body of `deposit-webhook@1`. */
export const webhookBody = (event: TransferEvent): string =>
  JSON.stringify({
    event_id: eventId(event),
    type: event.type,
    network: 'preprod',
    tx_hash: event.txHash,
    user_address: event.address,
    amount_lovelace: String(event.amountLovelace),
    status: 'confirmed',
    occurred_at: new Date(event.occurredAt).toISOString(),
  });

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

/** The wait after the 1st, 2nd, … failure; about 22 hours in all, and then the event is given up. */
export const RETRY_DELAYS = [
  10 * SECOND,
  30 * SECOND,
  MINUTE,
  5 * MINUTE,
  15 * MINUTE,
  30 * MINUTE,
  HOUR,
  2 * HOUR,
  4 * HOUR,
  6 * HOUR,
  8 * HOUR,
];

/**
 * Answers that are tried again, like network errors and 5xx. A wrong secret or a drifting clock
 * (401, 403), a portal being deployed (404) and a passing condition (408, 425, 429) must not lose
 * an event. Any other answer is final: the event itself is refused.
 */
const RETRIED = new Set([401, 403, 404, 408, 425, 429]);

const BATCH = 20;
const POLL_MS = 5 * SECOND;
const TIMEOUT_MS = 10 * SECOND;

export interface WebhookOptions {
  outbox: EventOutbox;
  failures: DeliveryFailures;
  target: NonNullable<Config['webhook']>;
  log: (message: string) => void;
  /** Only the process that holds the lease sends. */
  isActive: () => boolean;
  now?: () => number;
  fetch?: typeof fetch;
  pollMs?: number;
}

export interface WebhookSender {
  /** One pass over the events that are due. */
  deliverPending(): Promise<void>;
  start(): void;
  /** Stops polling and aborts the delivery under way; that event stays pending. */
  stop(): Promise<void>;
}

export function createWebhookSender({
  outbox,
  failures,
  target,
  log,
  isActive,
  now = Date.now,
  fetch: send = fetch,
  pollMs = POLL_MS,
}: WebhookOptions): WebhookSender {
  const stopped = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  /** `delivered`, or whether trying again can help. */
  async function post(event: TransferEvent): Promise<'delivered' | { retry: boolean; reason: string }> {
    const body = webhookBody(event);
    const timestamp = String(Math.floor(now() / 1000));
    const signature = createHmac('sha256', target.secret).update(`${timestamp}.`).update(body).digest('hex');
    try {
      const response = await send(target.url, {
        method: 'POST',
        body,
        headers: {
          'content-type': 'application/json',
          'x-hydraone-source': 'deposit-system',
          'x-hydraone-key-id': target.keyId,
          'x-hydraone-timestamp': timestamp,
          'x-hydraone-signature': signature,
        },
        redirect: 'error',
        signal: AbortSignal.any([stopped.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      await response.body?.cancel();
      if (response.ok) return 'delivered';
      return { retry: RETRIED.has(response.status) || response.status >= 500, reason: `HTTP ${response.status}` };
    } catch {
      return { retry: true, reason: 'no answer' };
    }
  }

  async function deliver(event: TransferEvent): Promise<void> {
    const outcome = await post(event);
    if (outcome === 'delivered') {
      failures.clear(event); // First: an event delivered again does no harm, a count that stays does.
      return outbox.markEventDelivered(event.id);
    }
    if (stopped.signal.aborted) return; // Cut off by the shutdown: not counted as a failure.
    const delay = outcome.retry ? RETRY_DELAYS[event.attempts] : undefined;
    const what = `webhook ${event.type} ${event.txHash}: ${outcome.reason}`;
    log(delay === undefined ? `${what}, given up` : `${what}, trying again in ${delay / SECOND} s`);
    failures.record(event, { reason: outcome.reason, givenUp: delay === undefined, at: now() });
    await outbox.markEventFailed(event.id, delay === undefined ? null : now() + delay);
  }

  async function deliverPending(): Promise<void> {
    if (!isActive()) return;
    for (const event of await outbox.pendingEvents(BATCH)) {
      if (stopped.signal.aborted) return;
      await deliver(event);
    }
  }

  function schedule(): void {
    if (stopped.signal.aborted) return;
    timer = setTimeout(() => {
      running = deliverPending()
        .catch(() => log('webhook: the events could not be read or marked; trying again'))
        .finally(schedule);
    }, pollMs);
  }

  return {
    deliverPending,
    start: schedule,
    async stop() {
      stopped.abort();
      clearTimeout(timer);
      await running;
    },
  };
}
