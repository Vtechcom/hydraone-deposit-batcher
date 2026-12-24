import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { TransferEvent } from '../src/ports.ts';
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
  let active = true;
  const sender = createWebhookSender({
    outbox: core,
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
  return { clock, core, sender, sent, logs, add, standBy: () => (active = false) };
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

  it('gives up on a final refusal, and after the last delay, within 24 hours', async () => {
    const refused = setup([401]);
    refused.add(event(1));
    await refused.sender.deliverPending();
    expect(refused.core.events[0]!.retryAt).toBeNull();

    const last = setup([500]);
    last.add(event(1, { attempts: RETRY_DELAYS.length }));
    await last.sender.deliverPending();
    expect(last.core.events[0]!.retryAt).toBeNull();
    expect(last.logs[0]).toContain('given up');

    expect(RETRY_DELAYS.reduce((sum, delay) => sum + delay, 0)).toBeLessThanOrEqual(24 * 3_600_000);
    expect([...RETRY_DELAYS].sort((a, b) => a - b)).toEqual(RETRY_DELAYS);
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
    core.events.push({ ...event(1), retryAt: 0, delivered: false });
    let posted = () => {};
    const waiting = new Promise<void>((resolve) => (posted = resolve));
    const sender = createWebhookSender({
      outbox: core,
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
  });
});
