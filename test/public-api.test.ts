import { describe, expect, it } from 'vitest';
import { clientAddress } from '../src/http/limits.ts';
import { BatcherError } from '../src/ports.ts';
import { ADDRESS, OTHER_ADDRESS, TX } from './fake-core.ts';
import { codeOf, GAME_ORIGIN, startService, type Service } from './harness.ts';

const register = (service: Service, slug: string, origins: string[], enabled = true) =>
  service.registry!.put({ slug, studioId: 'studio', enabled, origins, revision: 1 });

const deposit = (game: string | undefined) => ({ address: ADDRESS, amount: '5000000', ...(game ? { game } : {}) });

const preflight = (service: Service, path: string, origin: string) =>
  service.send(path, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST' } });

const allowed = 'access-control-allow-origin';

describe('deposits by game and origin', () => {
  it('takes a deposit only for an enabled game from one of its own origins', async () => {
    const service = await startService();
    register(service, 'demo-game', [GAME_ORIGIN]);
    register(service, 'other-game', ['https://other.example.com']);
    register(service, 'off-game', [GAME_ORIGIN], false);

    const ok = await service.post('/v1/deposits', deposit('demo-game'), { origin: GAME_ORIGIN });
    expect(ok.status).toBe(200);
    expect(ok.headers[allowed]).toBe('*');
    expect(ok.body).toEqual({
      txCbor: '84a0',
      txId: TX,
      expiresAt: '2027-01-01T00:00:00.000Z',
      amount: '5000000',
      fee: '1500000',
      total: '6500000',
    });

    for (const [slug, origin] of [
      ['other-game', GAME_ORIGIN],
      ['off-game', GAME_ORIGIN],
      ['unknown-game', GAME_ORIGIN],
      [undefined, GAME_ORIGIN],
      ['demo-game', 'https://play.example.com.evil.test'],
      ['demo-game', 'null'],
      ['demo-game', undefined],
    ] as const) {
      const answer = await service.post('/v1/deposits', deposit(slug), origin ? { origin } : {});
      expect([slug, origin, answer.status, codeOf(answer)]).toEqual([slug, origin, 403, 'GAME_NOT_ENABLED']);
      // The page can read why it was refused.
      expect(answer.headers[allowed]).toBe('*');
    }
  });

  it('lets a page of any origin ask, also for a game that is switched off', async () => {
    const service = await startService();
    register(service, 'off-game', [], false);
    for (const origin of [GAME_ORIGIN, 'https://evil.test', 'null']) {
      const answer = await preflight(service, '/v1/deposits', origin);
      expect(answer.status).toBe(204);
      expect(answer.headers).toMatchObject({
        [allowed]: '*',
        'access-control-allow-headers': 'Content-Type',
        'access-control-allow-methods': 'POST',
      });
    }
  });

  it('allows every origin and game when not connected to HydraOne', async () => {
    const service = await startService({ connected: false });
    expect((await preflight(service, '/v1/deposits', 'http://localhost:5173')).headers[allowed]).toBe('*');
    const answer = await service.post('/v1/deposits', deposit(undefined), { origin: 'null' });
    expect(answer.status).toBe(200);
    expect(answer.headers[allowed]).toBe('*');
  });
});

describe('the money of players', () => {
  it('is never held back by the state of a game', async () => {
    const service = await startService();
    register(service, 'demo-game', [], false);
    const origin = { origin: 'https://anywhere.test' };
    const answers = await Promise.all([
      service.post('/v1/withdrawals', { address: ADDRESS, amount: 'all', game: 'demo-game' }, origin),
      service.post('/v1/withdrawals', { address: ADDRESS, amount: '2000000', game: 'gone-game' }),
      service.post('/v1/refunds', { ref: `${TX}#0` }, origin),
      service.post(`/v1/transactions/${TX}/submit`, { txCbor: '84a0' }, origin),
      service.send(`/v1/transfers/${TX}`, { headers: origin }),
      service.send(`/v1/transfers?address=${ADDRESS}`, { headers: origin }),
      service.send('/v1/info', { headers: origin }),
    ]);
    for (const answer of answers) {
      expect(answer.status).toBe(200);
      expect(answer.headers[allowed]).toBe('*');
    }
    expect(service.core.calls).toContainEqual(['buildWithdrawal', { address: ADDRESS, amount: 'all', game: 'demo-game' }]);
    expect(service.core.calls).toContainEqual(['buildRefund', { ref: `${TX}#0` }]);
    expect(service.core.calls).toContainEqual(['submit', { txId: TX, txCbor: '84a0' }]);
    for (const path of ['/v1/withdrawals', '/v1/refunds', `/v1/transactions/${TX}/submit`]) {
      expect((await preflight(service, path, 'https://anywhere.test')).headers[allowed]).toBe('*');
    }
  });

  it('answers a transfer with strings for lovelace and no more than the documented fields', async () => {
    const service = await startService();
    const transfer = {
      txId: TX,
      kind: 'deposit',
      status: 'waiting',
      amount: '5000000',
      fee: '1500000',
      ref: `${TX}#0`,
      address: ADDRESS,
      createdAt: '2027-01-01T00:00:00.000Z',
      updatedAt: '2027-01-01T00:01:00.000Z',
    };
    expect((await service.send(`/v1/transfers/${TX}`)).body).toEqual(transfer);
    expect((await service.send(`/v1/transfers?address=${ADDRESS}`)).body).toEqual({ transfers: [transfer] });
    expect((await service.send('/v1/info')).body).toMatchObject({ depositFee: '1500000', depositWaitSeconds: 300 });
    const unknown = await service.send(`/v1/transfers/${'cd'.repeat(32)}`);
    expect([unknown.status, codeOf(unknown)]).toEqual([404, 'NOT_FOUND']);
  });
});

describe('input', () => {
  it('is checked before it reaches the core', async () => {
    const service = await startService({ connected: false });
    const bad: [string, unknown, string][] = [
      ['/v1/deposits', { address: ADDRESS, amount: 5_000_000 }, 'BAD_REQUEST'],
      ['/v1/deposits', { address: ADDRESS, amount: '-1' }, 'BAD_REQUEST'],
      ['/v1/deposits', { address: ADDRESS, amount: 'all' }, 'BAD_REQUEST'],
      ['/v1/deposits', { address: ADDRESS, amount: '1'.repeat(40) }, 'BAD_REQUEST'],
      ['/v1/deposits', { address: 'addr1mainnet', amount: '5000000' }, 'INVALID_ADDRESS'],
      ['/v1/deposits', { address: ADDRESS, amount: '5000000', game: '../x' }, 'BAD_REQUEST'],
      ['/v1/withdrawals', { address: ADDRESS, amount: 'all', to: OTHER_ADDRESS }, 'BAD_REQUEST'],
      ['/v1/withdrawals', [ADDRESS], 'BAD_REQUEST'],
      ['/v1/refunds', { ref: TX }, 'BAD_REQUEST'],
      ['/v1/refunds', '{', 'BAD_REQUEST'],
      [`/v1/transactions/${TX}/submit`, { txCbor: 'xyz' }, 'BAD_REQUEST'],
      ['/v1/transactions/abc/submit', { txCbor: '84a0' }, 'BAD_REQUEST'],
    ];
    for (const [path, body, code] of bad) {
      const answer = await service.post(path, body);
      expect([path, answer.status, codeOf(answer)]).toEqual([path, 400, code]);
    }
    const plain = await service.send('/v1/refunds', { method: 'POST', body: '{}' });
    expect(plain.status).toBe(415);
    expect((await service.send('/v1/transfers?address=nope')).status).toBe(400);
    expect((await service.send(`/v1/transfers?address=${ADDRESS}&x=1`)).status).toBe(400);
    expect(service.core.calls).toEqual([]);
  });

  it('is limited in size', async () => {
    const service = await startService();
    const big = await service.post('/v1/refunds', { ref: 'a'.repeat(5_000) });
    expect([big.status, codeOf(big)]).toEqual([413, 'PAYLOAD_TOO_LARGE']);
    // Without a declared length the body is counted as it arrives.
    const chunked = await service.send('/v1/refunds', {
      method: 'POST',
      body: 'a'.repeat(5_000),
      headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked', 'content-length': '' },
    }).catch(() => null);
    if (chunked) expect(chunked.status).toBeGreaterThanOrEqual(400);
    // A signed transaction of the ledger's usual size fits.
    expect((await service.post(`/v1/transactions/${TX}/submit`, { txCbor: 'ab'.repeat(16_384) })).status).toBe(200);
    expect(service.core.calls.map(([name]) => name)).toEqual(['submit']);
  });
});

describe('errors', () => {
  it('pass the core’s code and message on', async () => {
    const service = await startService();
    service.core.failure = new BatcherError('NOT_REFUNDABLE', 'This deposit cannot be taken back yet.');
    const answer = await service.post('/v1/refunds', { ref: `${TX}#0` }, { origin: GAME_ORIGIN });
    expect(answer.status).toBe(409);
    expect(answer.body).toEqual({
      error: { code: 'NOT_REFUNDABLE', message: 'This deposit cannot be taken back yet.' },
    });
  });

  it('say nothing of an unknown failure', async () => {
    const service = await startService();
    service.core.failure = new Error('connect ECONNREFUSED wss://node.internal?token=hunter2');
    const answer = await service.send('/v1/info');
    expect(answer.status).toBe(500);
    expect(answer.body).toEqual({
      error: { code: 'INTERNAL', message: 'Something went wrong on the batcher. Try again later.' },
    });
    expect(service.errors).toEqual([service.core.failure]);
  });

  it('serve only /healthz while another process holds the lease', async () => {
    const service = await startService();
    service.core.active = false;
    expect((await service.send('/healthz')).body).toEqual({ status: 'ok', active: false });
    const answer = await service.post('/v1/withdrawals', { address: ADDRESS, amount: 'all' });
    expect([answer.status, codeOf(answer)]).toEqual([503, 'UNAVAILABLE']);
    service.core.active = true;
    expect((await service.send('/healthz')).body).toEqual({ status: 'ok', active: true });
  });
});

describe('rate limits', () => {
  const withdraw = (service: Service, address: string, headers = {}) =>
    service.post('/v1/withdrawals', { address, amount: 'all' }, headers);

  it('count each wallet address for one client, and a minute later start again', async () => {
    const service = await startService({ addressPerMinute: 2, time: 60_000 });
    expect((await withdraw(service, ADDRESS)).status).toBe(200);
    expect((await withdraw(service, ADDRESS)).status).toBe(200);
    const third = await withdraw(service, ADDRESS);
    expect([third.status, codeOf(third), third.headers['retry-after']]).toEqual([429, 'RATE_LIMITED', '60']);
    expect((await withdraw(service, OTHER_ADDRESS)).status).toBe(200);
    service.clock.time += 60_000;
    expect((await withdraw(service, ADDRESS)).status).toBe(200);
  });

  it('do not let somebody else use up a player’s withdrawals', async () => {
    const service = await startService({ addressPerMinute: 1, trustedProxyHeader: 'x-forwarded-for' });
    const from = (client: string) => withdraw(service, ADDRESS, { 'x-forwarded-for': client });
    expect((await from('198.51.100.9')).status).toBe(200);
    expect((await from('198.51.100.9')).status).toBe(429);
    expect((await from('203.0.113.1')).status).toBe(200);
  });

  it('keep deposits asked for in a name apart from that wallet’s withdrawals', async () => {
    const service = await startService({ connected: false, addressPerMinute: 1 });
    await service.post('/v1/deposits', deposit(undefined));
    expect((await service.post('/v1/deposits', deposit(undefined))).status).toBe(429);
    expect((await withdraw(service, ADDRESS)).status).toBe(200);
  });

  it('count each client, by the entry the trusted proxy appended', async () => {
    const service = await startService({ ipPerMinute: 1, trustedProxyHeader: 'x-forwarded-for' });
    const from = (value: string) => service.send('/v1/info', { headers: { 'x-forwarded-for': value } });
    expect((await from('203.0.113.1')).status).toBe(200);
    // What the caller wrote before the proxy's entry changes nothing.
    expect((await from('198.51.100.9, 203.0.113.1')).status).toBe(429);
    expect((await from('203.0.113.2')).status).toBe(200);
    expect((await service.send('/healthz')).status).toBe(200);
  });

  it('ignore the header when no proxy is trusted, and count an IPv6 /64 as one', () => {
    const request = (remoteAddress: string, headers = {}) =>
      ({ headers, socket: { remoteAddress } }) as unknown as Parameters<typeof clientAddress>[0];
    expect(clientAddress(request('::ffff:10.0.0.1', { 'x-forwarded-for': '203.0.113.1' }), null)).toBe('10.0.0.1');
    expect(clientAddress(request('2001:db8:1:2:aaaa::1'), null)).toBe(clientAddress(request('2001:db8:1:2::9'), null));
    expect(clientAddress(request('2001:db8:1:3::1'), null)).not.toBe(clientAddress(request('2001:db8:1:2::1'), null));
  });
});
