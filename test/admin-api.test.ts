import { describe, expect, it } from 'vitest';
import { codeOf, SECRET, startService, type Service } from './harness.ts';

const STUDIO = '0192f000-0000-7000-8000-000000000001';
const ORIGIN = 'https://play.example.com';
const game = (revision: number, changes: object = {}) => ({
  studioId: STUDIO,
  enabled: true,
  origins: [ORIGIN],
  revision,
  ...changes,
});
const listed = (slug: string, revision: number, changes: object = {}) => ({ slug, ...game(revision, changes) });

// The vectors the HydraOne portal signs with.
const VECTOR_TIME = 1798761600;
const PUT_VECTOR = {
  path: '/v1/admin/games/demo-game',
  body: `{"studioId":"${STUDIO}","enabled":true,"origins":["${ORIGIN}"],"revision":1798761600000}`,
  signature: '4b965ac31638b92a2b4e647ff87566a175b1cefb05bbb5901d4e4e7ae81459ea',
};
const STATUS_VECTOR = {
  path: '/v1/admin/status',
  signature: '3431150dc26069afc155d7e32ea05d0899c5ec1bb14ec655c72d10e2b6be66a2',
};

const signed = (signature: string) => ({
  'x-hydraone-source': 'control-plane',
  'x-hydraone-key-id': 'control-plane-test',
  'x-hydraone-timestamp': String(VECTOR_TIME),
  'x-hydraone-signature': signature,
  'content-type': 'application/json',
});

describe('signature', () => {
  it('accepts the two published vectors', async () => {
    expect(SECRET).toBe('test-secret-do-not-use');
    const service = await startService({ time: VECTOR_TIME * 1000 });
    const put = await service.send(PUT_VECTOR.path, {
      method: 'PUT',
      body: PUT_VECTOR.body,
      headers: signed(PUT_VECTOR.signature),
    });
    expect(put).toMatchObject({ status: 200 });
    expect(service.registry!.get('demo-game')).toMatchObject({ enabled: true, revision: 1798761600000 });
    const status = await service.send(STATUS_VECTOR.path, { headers: signed(STATUS_VECTOR.signature) });
    expect(status.status).toBe(200);
  });

  it('refuses anything that is not what was signed', async () => {
    const service = await startService({ time: VECTOR_TIME * 1000 });
    const put = (path: string, body: string, headers = signed(PUT_VECTOR.signature), method = 'PUT') =>
      service.send(path, { method, body, headers });
    const refused = [
      put(PUT_VECTOR.path, PUT_VECTOR.body.replace('true', 'false')),
      put(PUT_VECTOR.path, `${PUT_VECTOR.body}\n`),
      put('/v1/admin/games/other-game', PUT_VECTOR.body),
      put(`${PUT_VECTOR.path}?x=1`, PUT_VECTOR.body),
      put(PUT_VECTOR.path, PUT_VECTOR.body, signed(PUT_VECTOR.signature), 'POST'),
      put(PUT_VECTOR.path, PUT_VECTOR.body, { ...signed(PUT_VECTOR.signature), 'x-hydraone-source': 'deposit-system' }),
      put(PUT_VECTOR.path, PUT_VECTOR.body, { ...signed(PUT_VECTOR.signature), 'x-hydraone-key-id': 'other' }),
      put(PUT_VECTOR.path, PUT_VECTOR.body, { ...signed(PUT_VECTOR.signature), 'x-hydraone-signature': 'zz' }),
      service.send(STATUS_VECTOR.path),
      service.send('/v1/admin/nothing'),
    ];
    for (const answer of await Promise.all(refused)) {
      expect([answer.status, codeOf(answer)]).toEqual([401, 'UNAUTHORIZED']);
    }
    expect(service.registry!.get('demo-game')).toBeNull();
    expect(service.core.calls).toEqual([]);
  });

  it('allows 300 seconds of difference and no more, either way', async () => {
    const service = await startService();
    const now = Math.floor(service.clock.time / 1000);
    service.clock.time = now * 1000;
    const statusAt = async (timestamp: number) =>
      (await service.admin('GET', '/v1/admin/status', undefined, { timestamp })).status;
    expect(await statusAt(now - 300)).toBe(200);
    expect(await statusAt(now + 300)).toBe(200);
    expect(await statusAt(now - 301)).toBe(401);
    expect(await statusAt(now + 301)).toBe(401);
  });

  it('answers 404 to the whole group without a key', async () => {
    const service = await startService({ connected: false });
    for (const [method, path] of [
      ['GET', '/v1/admin/status'],
      ['PUT', '/v1/admin/games'],
      ['GET', '/v1/admin/games/demo-game/stats'],
    ] as const) {
      const answer = await service.admin(method, path, method === 'PUT' ? { games: [] } : undefined);
      expect([answer.status, codeOf(answer)]).toEqual([404, 'NOT_FOUND']);
    }
  });
});

describe('revisions', () => {
  const put = (service: Service, revision: number, changes: object = {}) =>
    service.admin('PUT', '/v1/admin/games/demo-game', game(revision, changes));
  const putAll = (service: Service, games: object[]) => service.admin('PUT', '/v1/admin/games', { games });

  it('ignores an older revision for one game and in the full list', async () => {
    const service = await startService();
    await put(service, 10);
    expect((await put(service, 9, { enabled: false, origins: [] })).status).toBe(200);
    expect((await putAll(service, [listed('demo-game', 9, { enabled: false, origins: [] })])).status).toBe(200);
    expect(service.registry!.get('demo-game')).toMatchObject({ enabled: true, revision: 10 });
  });

  it('takes an equal revision: the portal is the source of truth', async () => {
    const service = await startService();
    await put(service, 10);
    await put(service, 10, { enabled: false, origins: [] });
    expect(service.registry!.get('demo-game')).toMatchObject({ enabled: false, revision: 10 });
  });

  it('switches off a game missing from the full list, and on again when a list names it again', async () => {
    const service = await startService();
    await putAll(service, [listed('demo-game', 10), listed('other-game', 10)]);
    service.clock.time += 1000;
    await putAll(service, [listed('other-game', 10)]);
    expect(service.registry!.get('demo-game')).toEqual({ studioId: STUDIO, enabled: false, origins: [], revision: 10 });
    service.clock.time += 1000;
    await putAll(service, [listed('demo-game', 10), listed('other-game', 10)]);
    expect(service.registry!.get('demo-game')).toMatchObject({ enabled: true, origins: [ORIGIN] });
  });

  it('applies a signed request once: a replay brings nothing back', async () => {
    const service = await startService();
    const first = { games: [listed('demo-game', 10)] };
    const captured = Math.floor(service.clock.time / 1000);
    await service.admin('PUT', '/v1/admin/games', first, { timestamp: captured });
    await putAll(service, []);
    const replay = await service.admin('PUT', '/v1/admin/games', first, { timestamp: captured });
    expect(replay.status).toBe(200);
    expect(service.registry!.get('demo-game')).toMatchObject({ enabled: false });
  });

  it('refuses a malformed list as a whole', async () => {
    const service = await startService();
    await put(service, 1);
    for (const games of [
      [listed('demo-game', 2), listed('demo-game', 3)],
      [listed('demo-game', 2, { origins: ['https://play.example.com/path'] })],
      [listed('demo-game', 2, { origins: ['null'] })],
      [listed('demo-game', 2, { revision: '2' })],
      [listed('demo-game', 2, { enabled: undefined })],
    ]) {
      const answer = await putAll(service, games);
      expect([answer.status, codeOf(answer)]).toEqual([400, 'BAD_REQUEST']);
    }
    expect(service.registry!.get('demo-game')).toMatchObject({ revision: 1 });
  });
});

describe('fields this batcher does not know', () => {
  it('are ignored, so that the portal can add one', async () => {
    const service = await startService();
    const one = await service.admin('PUT', '/v1/admin/games/demo-game', game(1, { added: 'later' }));
    expect(one.status).toBe(200);
    const all = await service.admin('PUT', '/v1/admin/games', {
      games: [listed('demo-game', 2, { added: { later: true } })],
      generatedAt: 1,
    });
    expect(all.status).toBe(200);
    expect(service.registry!.get('demo-game')).toEqual({
      studioId: STUDIO,
      enabled: true,
      origins: [ORIGIN],
      revision: 2,
    });
  });
});

describe('answers', () => {
  it('gives stats and status as the portal reads them', async () => {
    const service = await startService();
    expect((await service.admin('GET', '/v1/admin/games/demo-game/stats')).body).toEqual({
      deposits: { count: 3, totalLovelace: '15000000' },
      withdrawals: { count: 1, totalLovelace: '2000000' },
      pending: 1,
      returned: 0,
    });
    expect((await service.admin('GET', '/v1/admin/status')).body).toEqual({
      headStatus: 'Open',
      feeWalletLovelace: '200000000',
      feeFundLovelace: null,
      runningBatch: { kind: 'deposit', txId: 'ab'.repeat(32), orders: 2, since: '2027-01-01T00:00:00.000Z' },
      warnings: ['LOW_FEE_WALLET: The fee wallet is low.'],
    });
  });

  it('adds the warnings of this side to the core’s', async () => {
    const service = await startService({
      warnings: () => [{ code: 'WEBHOOK_DELIVERY', message: 'One event was given up.' }],
    });
    expect((await service.admin('GET', '/v1/admin/status')).body).toMatchObject({
      warnings: ['LOW_FEE_WALLET: The fee wallet is low.', 'WEBHOOK_DELIVERY: One event was given up.'],
    });
  });

  it('serves nothing while another process holds the lease', async () => {
    const service = await startService();
    service.core.active = false;
    const answer = await service.admin('PUT', '/v1/admin/games/demo-game', game(1));
    expect(answer.status).toBe(503);
    expect(service.registry!.get('demo-game')).toBeNull();
  });
});
