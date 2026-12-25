import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { TransferEvent } from '../src/ports.ts';
import { openDeliveryFailures } from '../src/webhook/failures.ts';
import { createWebhookSender, eventId, RETRY_DELAYS, uuidV5 } from '../src/webhook/sender.ts';
import { ADDRESS, createFakeCore, TX } from './fake-core.ts';

const target = {
  url: 'https://api.example.com/v1/webhooks/deposit-system',
  keyId: 'batcher',
  secret: 'webhook-secret-for-tests',
};

const event = (id: number, changes: Partial<TransferEvent> = {}): TransferEvent => ({
  id,
  type: 'bridge.deposited',
  txHash: TX,
  address: ADDRESS,
  amountLovelace: 5_000_000n,
  game: 'demo-game',
  occurredAt: Date.UTC(2027, 0, 1),
  attempts: 0,
  ...changes,
});

function setup(answers: (number | Error)[]) {
  const clock = { time: Date.UTC(2027, 0, 1, 0, 1) };
  const core = createFakeCore(undefined, () => clock.time);
  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  const logs: string[] = [];
  const failures = openDeliveryFailures(':memory:', () => clock.time);
  let active = true;
  const sender = createWebhookSender({
    outbox: core,
    failures,
    target,
    log: (message) => logs.push(message),
    isActive: () => active,
    now: () => clock.time,
    fetch: async (url, init) => {
      sent.push({ url: url as string, headers: init!.headers as Record<string, string>, body: init!.body as string });
      const answer = answers.shift() ?? 202;
      if (answer instanceof Error) throw answer;
      return new Response('{}', { status: answer });
    },
  });
  const add = (value: TransferEvent) => core.events.push({ ...value, retryAt: 0, delivered: false });
  return { clock, core, sender, sent, logs, failures, add, standBy: () => (active = false) };
}

describe('webhook', () => {
  it('signs and words an event as the portal expects', async () => {
    const { sender, sent, add, core } = setup([202]);
    add(event(1));
    await sender.deliverPending();
    const [request] = sent;
    expect(request!.url).toBe(target.url);
    const timestamp = request!.headers['x-hydraone-timestamp']!;
    expect(request!.headers).toEqual({
      'content-type': 'application/json',
      'x-hydraone-source': 'deposit-system',
      'x-hydraone-key-id': 'batcher',
      'x-hydraone-timestamp': String(Date.UTC(2027, 0, 1, 0, 1) / 1000),
      'x-hydraone-signature': createHmac('sha256', target.secret).update(`${timestamp}.${request!.body}`).digest('hex'),
    });
    expect(JSON.parse(request!.body)).toEqual({
      event_id: eventId(event(1)),
      type: 'bridge.deposited',
      network: 'preprod',
      tx_hash: TX,
      user_address: ADDRESS,
      amount_lovelace: '5000000',
      status: 'confirmed',
      occurred_at: '2027-01-01T00:00:00.000Z',
    });
    expect(core.events[0]!.delivered).toBe(true);
  });

  it('derives event_id from type and tx_hash alone, as a UUIDv5', () => {
    // The example of RFC 9562 appendix A.4.
    expect(uuidV5('6ba7b810-9dad-11d1-80b4-00c04fd430c8', 'www.example.com')).toBe(
      '2ed6657d-e927-568b-95e1-2665a8aea6a2',
    );
    expect(eventId(event(1))).toBe(eventId(event(2, { attempts: 4, amountLovelace: 1n })));
    expect(eventId(event(1))).not.toBe(eventId(event(1, { type: 'bridge.withdrawn' })));
    expect(eventId(event(1))).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it('tries again after no answer, 429 and 5xx, later each time, and sends the same event', async () => {
    const { sender, sent, add, core, clock } = setup([new Error('refused'), 429, 503, 200]);
    add(event(1));
    const waits: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      await sender.deliverPending();
      await sender.deliverPending(); // Not due yet: nothing is sent.
      waits.push(core.events[0]!.retryAt! - clock.time);
      clock.time = core.events[0]!.retryAt!;
    }
    await sender.deliverPending(); // 200 `duplicate` is a success too.
    expect(waits).toEqual(RETRY_DELAYS.slice(0, 3));
    expect(sent).toHaveLength(4);
    expect(new Set(sent.map((request) => request.body)).size).toBe(1);
    expect(core.events[0]!.delivered).toBe(true);
  });

  it.each([401, 403, 404, 408, 425])('tries again after %i, which says nothing against the event', async (status) => {
    const { sender, add, core, clock } = setup([status]);
    add(event(1));
    await sender.deliverPending();
    expect(core.events[0]!.retryAt).toBe(clock.time + RETRY_DELAYS[0]!);
  });

  it.each([400, 409, 413, 422])('gives an event up at once on %i', async (status) => {
    const { sender, add, core } = setup([status]);
    add(event(1));
    await sender.deliverPending();
    expect(core.events[0]!.retryAt).toBeNull();
  });

  it('gives up after the last delay, within 24 hours', async () => {
    const { sender, add, core, logs } = setup([500]);
    add(event(1, { attempts: RETRY_DELAYS.length }));
    await sender.deliverPending();
    expect(core.events[0]!.retryAt).toBeNull();
    expect(logs[0]).toContain('given up');
    expect(RETRY_DELAYS.reduce((sum, delay) => sum + delay, 0)).toBeLessThanOrEqual(24 * 3_600_000);
    expect([...RETRY_DELAYS].sort((a, b) => a - b)).toEqual(RETRY_DELAYS);
  });

  it('tells the operator what waits, what was given up and the last failure', async () => {
    const { sender, add, failures, clock } = setup([401, 422, 200]);
    expect(failures.warnings()).toEqual([]);
    add(event(1));
    await sender.deliverPending();
    clock.time += 1;
    add(event(2, { txHash: 'cd'.repeat(32) }));
    await sender.deliverPending();
    expect(failures.warnings()).toEqual([
      {
        code: 'WEBHOOK_DELIVERY',
        params: {
          waiting: 1,
          givenUp: 1,
          reason: 'HTTP 422',
          type: 'bridge.deposited',
          txId: 'cd'.repeat(32),
          at: Date.parse('2027-01-01T00:01:00.001Z'),
        },
        message:
          'Events not reported to HydraOne: 1 waiting to be sent again, 1 given up in the last 7 days. ' +
          `Last failure: HTTP 422, bridge.deposited ${'cd'.repeat(32)}, 2027-01-01T00:01:00.001Z.`,
      },
    ]);
    // The waiting one gets through: only what was given up is left.
    clock.time += RETRY_DELAYS[0]!;
    await sender.deliverPending();
    expect(failures.warnings()[0]!.message).toContain('0 waiting to be sent again, 1 given up');
    // Given up more than seven days ago, it is no longer the operator's news.
    clock.time += 7 * 24 * 60 * 60 * 1000;
    expect(failures.warnings()).toEqual([]);
  });

  it('still tells it after a restart', () => {
    const directory = mkdtempSync(join(tmpdir(), 'batcher-webhook-'));
    const path = join(directory, 'webhook.db');
    const before = openDeliveryFailures(path);
    before.record(event(1), { reason: 'HTTP 422', givenUp: true, at: Date.now() });
    before.close();
    const after = openDeliveryFailures(path);
    expect(after.warnings()[0]!.message).toContain('1 given up');
    after.close();
    rmSync(directory, { recursive: true });
  });

  it('does not let one failing event hold back the others', async () => {
    const { sender, add, core } = setup([500, 202]);
    add(event(1));
    add(event(2, { txHash: 'cd'.repeat(32) }));
    await sender.deliverPending();
    expect(core.events.map((item) => item.delivered)).toEqual([false, true]);
  });

  it('sends nothing while another process holds the lease', async () => {
    const { sender, sent, add, standBy } = setup([]);
    add(event(1));
    standBy();
    await sender.deliverPending();
    expect(sent).toEqual([]);
  });

  it('on stop cuts off a delivery without counting it, and leaves the event pending', async () => {
    const core = createFakeCore();
    const failures = openDeliveryFailures(':memory:');
    core.events.push({ ...event(1), retryAt: 0, delivered: false });
    let posted = () => {};
    const waiting = new Promise<void>((resolve) => (posted = resolve));
    const sender = createWebhookSender({
      outbox: core,
      failures,
      target,
      log: () => {},
      isActive: () => true,
      pollMs: 1,
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(new Error('aborted')));
          posted();
        }),
    });
    sender.start();
    await waiting;
    await sender.stop();
    expect(core.events[0]).toMatchObject({ delivered: false, attempts: 0, retryAt: 0 });
    expect(failures.warnings()).toEqual([]);
  });
});
