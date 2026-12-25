// The console: what is stored against what the environment says, that no secret comes out of it,
// who gets in, what may not be changed while batches are open, and that recording the cycles
// never gets in the way of them.

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createRedactor } from '../src/config.ts';
import type { ConsoleBackend } from '../src/http/console-api.ts';
import type { HttpError } from '../src/http/respond.ts';
import { createConsoleAuth, knownClients } from '../src/http/console-auth.ts';
import { createApiServer } from '../src/http/server.ts';
import { checks, type Checks } from '../src/settings/check.ts';
import { openSettingsDatabase, type StoredRow } from '../src/settings/database.ts';
import { headLeftOut, resolve } from '../src/settings/resolve.ts';
import { createCipher } from '../src/settings/secrets.ts';
import { Settings, type Restart } from '../src/settings/service.ts';
import { parseWalletAddress } from '../src/core/address.ts';
import type { ChainApi } from '../src/core/chain/api.ts';
import { depositDatum, hydraDepositDatum } from '../src/core/contract.ts';
import { msToSlot } from '../src/core/ledger.ts';
import { encodeDataHex, type PlutusValue } from '../src/core/plutus.ts';
import { Store } from '../src/core/store.ts';
import { headParams, HYDRA } from './fake.ts';
import { ada, batcher, HEAD_ID, operator, params, script } from './support.ts';
import { World } from './world.ts';

const PASSWORD = 'a long test password';
const ENV = {
  CARDANO_NETWORK: 'preprod',
  HYDRA_NODE_URL: 'wss://node.example.com',
  HYDRA_NODE_TOKEN: 'env-node-token',
  L1_API_URL: 'https://l1.example.com/api/v0',
  L1_API_KEY: 'env-l1-key',
  // The key `signer('batcher')` of the tests has.
  BATCHER_SIGNING_KEY: createHash('sha256').update('test key batcher').digest('hex'),
  OPERATOR_KEY_HASH: operator.keyHash,
  DEPOSIT_FEE_LOVELACE: '1500000',
  ADMIN_PASSWORD: PASSWORD,
};
const cipher = createCipher(ENV.BATCHER_SIGNING_KEY);
const row = (name: string, value: string): StoredRow => ({ name, value, encrypted: false });
const sealed = (name: string, value: string, by = cipher): StoredRow => ({
  name,
  value: by.seal(name, value),
  encrypted: true,
});

let world: World | null = null;
const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  world?.dispose();
  world = null;
});

describe('stored settings at start', () => {
  const named = (rows: StoredRow[], env: Record<string, string> = ENV) => {
    const resolved = resolve(env, rows, cipher);
    return { config: resolved.config, warnings: resolved.warnings.map((w) => `${w.code} ${w.params['name'] ?? ''}`) };
  };

  it('come before the environment, which comes before the default', () => {
    const { config, warnings } = named([row('DEPOSIT_FEE_LOVELACE', '2000000'), sealed('HYDRA_NODE_TOKEN', 'stored-token')]);
    expect([config.depositFeeLovelace, config.hydra.token, config.l1.apiKey, config.maxDeposit, warnings]).toEqual([
      2_000_000n,
      'stored-token',
      'env-l1-key',
      ada(500),
      [],
    ]);
    const ignored = named([row('DEPOSIT_FEE_LOVELACE', '2000000')], { ...ENV, SETTINGS_FROM_ENV: 'true' });
    expect([ignored.config.depositFeeLovelace, ignored.warnings]).toEqual([1_500_000n, ['settings-from-env ']]);
  });

  it('are left out, with a warning, when they would stop the start or cannot be read', () => {
    const wrong = named([row('WITHDRAWALS_PER_DAY', '0'), row('DEPOSIT_FEE_LOVELACE', '2000000')]);
    expect([wrong.config.withdrawalsPerDay, wrong.config.depositFeeLovelace]).toEqual([10, 2_000_000n]);
    expect(wrong.warnings).toEqual(['setting-ignored WITHDRAWALS_PER_DAY']);

    // Half a group, sealed with another key, and moved to another name.
    const other = createCipher('cd'.repeat(32));
    const broken = named([
      row('CONTROL_PLANE_KEY_ID', 'portal'),
      sealed('HYDRA_NODE_TOKEN', 'stored-token', other),
      { ...sealed('HYDRA_NODE_TOKEN', 'stored-token'), name: 'L1_API_KEY' },
    ]);
    expect([broken.config.controlPlane, broken.config.hydra.token, broken.config.l1.apiKey]).toEqual([
      null,
      'env-node-token',
      'env-l1-key',
    ]);
    expect(broken.warnings).toEqual([
      'setting-unreadable HYDRA_NODE_TOKEN',
      'setting-unreadable L1_API_KEY',
      'setting-ignored CONTROL_PLANE_KEY_ID',
    ]);

    // An address whose secret is gone must not get that of the environment.
    // A head the operator chose and the start cannot use holds the deposits, unless they chose the environment.
    const rows = [sealed('HYDRA_NODE_URL', 'wss://node.example.com/chosen', other)];
    expect(headLeftOut(resolve(ENV, rows, cipher), rows)).toBe(true);
    expect(headLeftOut(resolve({ ...ENV, SETTINGS_FROM_ENV: 'true' }, rows, cipher), rows)).toBe(false);

    const lost = named([sealed('L1_API_URL', 'https://l1.example.com/other'), sealed('L1_API_KEY', 'k', other)]);
    expect(lost.config.l1.url).toBe(ENV.L1_API_URL);
    expect(lost.warnings).toEqual(['setting-unreadable L1_API_KEY', 'setting-without-secret L1_API_URL']);
  });
});

/** What the tests read of an answer. */
interface Answered {
  applied?: string;
  error?: { code: string; fields?: Record<string, string>; retryAfterSeconds?: number };
}

interface Console {
  url: string;
  settings: Settings;
  database: ReturnType<typeof openSettingsDatabase>;
  backend: ConsoleBackend;
  restarts: Restart[];
  clock: { time: number };
  send(path: string, options?: { method?: string; body?: unknown; headers?: Record<string, string> }): Promise<{
    status: number;
    headers: Headers;
    text: string;
    body: Answered;
  }>;
  login(): Promise<string>;
}

/** The console over the service of `world`, served as the application serves it. */
async function open(env: Record<string, string> = ENV, headId = () => world!.head.headId): Promise<Console> {
  const resolved = resolve(env, [], cipher);
  const { config } = resolved;
  const redactor = createRedactor();
  redactor.learn(config);
  world!.redact = redactor.redact;
  const database = openSettingsDatabase(join(world!.dir, 'batcher.db'), () => world!.chain.now);
  closers.push(() => database.close());
  const restarts: Restart[] = [];
  const stubbed: Checks = {
    head: async () => ({ ok: true, headId: headId(), text: { code: 'head-ok', params: {}, message: 'ok' } }),
    l1: async () => ({ ok: true, text: { code: 'l1-ok', params: {}, message: 'ok' } }),
  };
  const settings = new Settings({
    env,
    database,
    cipher,
    config,
    stored: resolved.stored,
    core: world!.service,
    checks: stubbed,
    redact: redactor.redact,
    learn: redactor.learn,
    restart: (restart) => restarts.push(restart),
    warnings: [],
  });
  const clock = { time: Date.now() };
  const backend: ConsoleBackend = {
    password: PASSWORD,
    core: world!.service,
    settings,
    auth: createConsoleAuth(() => clock.time),
    page: new Map(),
    version: '0.0.0',
    startedAt: clock.time,
    redact: redactor.redact,
    warnings: () => [],
  };
  const server = await createApiServer({
    core: world!.service,
    config: { ...config, trustedProxyHeader: 'x-forwarded-for' },
    registry: null,
    logError: (error) => world!.logged.push(String(error)),
    ...(config.admin && { console: backend }),
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  closers.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  let cookie = '';
  const send: Console['send'] = async (path, { method = 'GET', body, headers = {} } = {}) => {
    const response = await fetch(origin + path, {
      method,
      headers: { origin, ...(cookie && { cookie }), ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const parsed = (text ? JSON.parse(text) : {}) as Answered;
    return { status: response.status, headers: response.headers, text, body: parsed };
  };
  return {
    url: origin,
    settings,
    database,
    backend,
    restarts,
    clock,
    send,
    async login() {
      const answer = await send('/admin/api/login', { method: 'POST', body: { password: PASSWORD } });
      cookie = answer.headers.getSetCookie()[0]!.split(';')[0]!;
      return answer.headers.getSetCookie()[0]!;
    },
  };
}

describe('who gets in', () => {
  it('nobody, without ADMIN_PASSWORD', async () => {
    world = new World();
    const { ADMIN_PASSWORD: _, ...env } = ENV;
    const page = await open(env);
    for (const path of ['/admin', '/admin/', '/admin/api/session']) {
      expect((await page.send(path)).status, path).toBe(404);
    }
    expect((await page.send('/admin/api/login', { method: 'POST', body: { password: '' } })).status).toBe(404);
  });

  it('who has the password, from the page’s own origin; guessing locks the address', async () => {
    world = new World();
    const page = await open();
    const guess = (password: string, from = '203.0.113.1', headers: Record<string, string> = {}) =>
      page.send('/admin/api/login', {
        method: 'POST',
        body: { password },
        headers: { 'x-forwarded-for': from, ...headers },
      });
    expect((await page.send('/admin/api/overview')).status).toBe(401);
    expect((await guess(PASSWORD, undefined, { origin: 'https://elsewhere.example.com' })).status).toBe(403);
    for (let i = 0; i < 4; i++) expect((await guess('wrong')).status).toBe(401);
    expect((await guess('wrong')).body.error).toMatchObject({ code: 'LOCKED', retryAfterSeconds: 900 });
    expect((await guess(PASSWORD)).status).toBe(429);
    expect((await guess(PASSWORD, '203.0.113.2')).status).toBe(204);
    page.clock.time += 15 * 60 * 1000;
    expect((await guess(PASSWORD)).status).toBe(204);

    const cookie = await page.login();
    expect(cookie).toContain('Path=/admin; Max-Age=43200; HttpOnly; Secure; SameSite=Strict');
    const overview = await page.send('/admin/api/overview');
    expect([overview.status, overview.headers.get('cache-control')]).toEqual([200, 'no-store']);
    expect(overview.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(overview.headers.get('access-control-allow-origin')).toBeNull();
    page.clock.time += 12 * 60 * 60 * 1000;
    expect((await page.send('/admin/api/session')).status).toBe(401);
  });
});

describe('the origin of a write', () => {
  it('is the page’s own, over HTTPS but for this machine', async () => {
    world = new World();
    const page = await open();
    const statusOf = (origin: string) =>
      new Promise<number>((done, failed) => {
        const headers = { host: 'batcher.example.com', origin, 'content-type': 'application/json' };
        request(`${page.url}/admin/api/login`, { method: 'POST', headers }, (answer) => {
          answer.resume();
          done(answer.statusCode!);
        })
          .on('error', failed)
          .end(JSON.stringify({ password: 'wrong' }));
      });
    expect([await statusOf('http://batcher.example.com'), await statusOf('https://batcher.example.com')]).toEqual([403, 401]);
  });
});

describe('the test of the L1 API', () => {
  it('refuses one whose latest block is not of preprod’s time', async () => {
    const answer = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
    const names = {
      ...{ min_fee_a: 'minFeeA', min_fee_b: 'minFeeB', max_tx_size: 'maxTxSize', max_tx_ex_mem: 'maxTxExMem' },
      ...{ max_tx_ex_steps: 'maxTxExSteps', price_mem: 'priceMem', price_step: 'priceStep' },
      ...{ coins_per_utxo_size: 'coinsPerUtxoByte', collateral_percent: 'collateralPercent' },
      ...{ max_collateral_inputs: 'maxCollateralInputs', min_fee_ref_script_cost_per_byte: 'refScriptFeePerByte' },
      max_val_size: 'maxValueSize',
      protocol_major_ver: 'protocolMajor',
    };
    const parameters = {
      ...Object.fromEntries(Object.entries(names).map(([theirs, ours]) => [theirs, params[ours as keyof typeof params]])),
      cost_models_raw: { PlutusV3: params.costModelV3 },
    };
    let slot = msToSlot(Date.now()) - 30;
    vi.stubGlobal('fetch', (url: string) => answer(url.endsWith('/parameters') ? parameters : { slot }));
    closers.push(() => vi.unstubAllGlobals());
    expect((await checks.l1('https://l1.example.com', 'key')).ok).toBe(true);
    slot += 60_000_000;
    expect((await checks.l1('https://l1.example.com', 'key')).text.code).toBe('l1-failed');
  });
});

describe('a secret', () => {
  const NODE = 'fresh-node-secret';
  const KEY = 'fresh-l1-secret';

  it('is written and never read back: not by the API, the database or the log', async () => {
    const said: string[] = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      const spy = vi.spyOn(console, level).mockImplementation((...args) => void said.push(args.join(' ')));
      closers.push(() => spy.mockRestore());
    }
    world = new World();
    await world.ready();
    const page = await open();
    await page.login();

    // It goes to a new address only when it is given with it.
    const alone = await page.send('/admin/api/settings', {
      method: 'PUT',
      body: { changes: { HYDRA_NODE_URL: 'wss://node.example.com/elsewhere' } },
    });
    expect([alone.status, Object.keys(alone.body.error!.fields!)]).toEqual([400, ['HYDRA_NODE_TOKEN']]);

    const saved = await page.send('/admin/api/settings', {
      method: 'PUT',
      body: { changes: { HYDRA_NODE_TOKEN: NODE, L1_API_KEY: KEY } },
    });
    expect(saved.body).toEqual({ applied: 'restart' });

    // What an error of the chain says is recorded with the secrets taken out.
    world.redact = createRedactorOf(NODE, KEY);
    world.restart();
    world.chain.utxos = async () => {
      throw new Error(`refused ${KEY} and ${'ab'.repeat(100)}`);
    };
    await world.service.pass();
    const failed = world.service.history.cycles('error', undefined, 1).items[0]!;
    const note = world.service.history.cycle(failed.id)!.steps[0]!.notes[0]!.message;
    expect(note).toBe('refused [redacted] and [hex]');

    const answers = await Promise.all(
      ['settings', 'settings/changes', 'overview', 'cycles', `cycles/${failed.id}`].map((path) =>
        page.send(`/admin/api/${path}`),
      ),
    );
    const database = readdirSync(world.dir)
      .filter((name) => name.startsWith('batcher.db'))
      .map((name) => readFileSync(join(world!.dir, name), 'latin1'));
    for (const secret of [NODE, KEY, ENV.BATCHER_SIGNING_KEY, PASSWORD]) {
      for (const text of [...answers.map((a) => a.text), saved.text, ...database, ...said, ...world.logged]) {
        expect(text).not.toContain(secret);
      }
    }
    // The next start reads them back.
    expect(resolve(ENV, page.database.rows(), cipher).config.hydra.token).toBe(NODE);
  });

  const createRedactorOf = (...secrets: string[]) => (text: string) =>
    secrets.reduce((out, secret) => out.replaceAll(secret, '[redacted]'), text);
});

describe('another head', () => {
  it('is refused while batches are open, also one the running cycle is about to make', async () => {
    world = new World();
    await world.ready();
    let head = 'cd'.repeat(28);
    const page = await open(ENV, () => head);
    const move = { HYDRA_NODE_URL: 'wss://node.example.com/other', HYDRA_NODE_TOKEN: 'other-token' };
    await world.waiting([world.join(1)]);

    // The save waits for the cycle under way, and sees the batch it made.
    const cycle = world.service.pass();
    await expect(page.settings.save(move)).rejects.toMatchObject({ status: 409, code: 'BATCHES_OPEN' });
    await cycle;
    const [job] = world.jobs('deposit');
    const refused = await page.settings.save(move).catch((error: HttpError) => error.details['batches']);
    expect(refused).toMatchObject([{ txId: job!.txId, kind: 'deposit', state: 'open' }]);
    expect([page.database.rows(), page.restarts]).toEqual([[], []]);

    // The same head at another address is no other head.
    head = world.head.headId;
    expect(await page.settings.save(move)).toEqual({ applied: 'restart' });
    page.restarts[0]!.undo();
    expect(page.database.rows()).toEqual([]);
  });
});

describe('orders of the present head', () => {
  it('hold another head, and a deposit built for the old one is not sent', async () => {
    world = new World();
    await world.ready();
    const page = await open(ENV, () => 'cd'.repeat(28));
    const move = { HYDRA_NODE_URL: 'wss://node.example.com/other', HYDRA_NODE_TOKEN: 'other-token' };
    const player = world.join(2);
    const built = await world.service.buildDeposit({ address: player.wallet, amount: ada(5) });
    // Signed and on its way, and in no block yet.
    const sent = await world.deposit(world.join(3));
    const listed = await page.settings.save(move).catch((error: HttpError) => error.details['orders']);
    expect(listed).toMatchObject([{ txId: sent, kind: 'deposit', status: 'submitted' }]);

    // The head is another one by the time the player signs.
    const state = world.head.state.bind(world.head);
    world.head.state = () => ({ ...state(), headId: 'cd'.repeat(28) });
    const before = world.chain.submitted.length;
    await expect(world.service.submit({ txId: built.txId, txCbor: player.sign(built.txCbor) })).rejects.toMatchObject({
      code: 'TX_REJECTED',
    });
    expect(world.chain.submitted).toHaveLength(before);
  });

  it('do not include a withdrawal whose payout has not been found for a day', async () => {
    world = new World();
    await world.ready();
    const who = world.join(1);
    world.head.give(who.wallet, ada(50));
    await world.withdraw(who, ada(40));
    await world.run(1);
    const [job] = world.jobs('withdraw-head');
    expect(world.service.blockingHeadChange().batches).toMatchObject([{ txId: job!.txId }]);
    world.store.saveJob({ ...job!, sentAt: world.chain.now - 25 * 60 * 60 * 1000, data: { ...job!.data, unproven: true } });
    expect(world.service.blockingHeadChange().batches).toEqual([]);
  });
});

describe('a standby', () => {
  it('is asked to be made again before its first cycle, and records from where the other left off', async () => {
    world = new World();
    await world.ready();
    const store = new Store(join(world.dir, 'batcher.db'), () => world!.chain.now);
    closers.push(() => store.close());
    const standby = world.open(store);
    let asked = 0;
    standby.onTakeover(() => asked++ < 0);
    await standby.pass();
    expect([asked, standby.isActive()]).toEqual([0, false]);

    // The holder of the lease works on, with cycles of its own, and then goes.
    await world.waiting([world.join(1)]);
    await world.run(2);
    await world.service.stop();
    world.chain.mine();
    await standby.pass();
    expect([asked, standby.isActive()]).toEqual([1, true]);
    expect(standby.history.lastCycle()!.lastAt).toBe(world.chain.now);
    expect(world.logged).not.toContain('record-failed');
  });
});

describe('the record of the cycles', () => {
  it('never gets in the way of them, and says that it fails once', async () => {
    world = new World();
    await world.ready();
    const fail = () => {
      throw new Error('disk full');
    };
    Object.assign(world.service.history, { finished: fail, batch: fail });
    const [id] = await world.waiting([world.join(1)]);
    await world.run(1);
    await world.settleBatch(world.jobs('deposit')[0]!.txId);
    expect(await world.status(id!)).toBe('done');
    expect(world.logged.filter((event) => event === 'record-failed')).toHaveLength(1);
  });

  it('folds idle cycles into one row, and says why nothing was done', async () => {
    world = new World();
    await world.ready();
    // Past the five minutes after which the wallet is read again while nothing is going on.
    await world.run(20, 30);
    const [idle] = world.service.history.cycles('all', undefined, 1).items;
    expect(idle).toMatchObject({ outcome: 'idle', did: [] });
    expect(idle!.repeated).toBeGreaterThan(15);
    const reasons = () =>
      world!.service.history
        .cycle(world!.service.history.lastCycle()!.id)!
        .steps.map((step) => [step.name, step.notes[0]!.code]);
    expect(reasons()).toContainEqual(['deposit', 'no-deposits']);

    world.head.ledger = { ...headParams, priceMem: params.priceMem };
    world.service.onHeadEvent({ tag: 'Changed' });
    await world.run(1);
    for (const step of ['withdraw-head', 'collateral', 'deposit']) {
      expect(reasons()).toContainEqual([step, 'head-fees']);
    }
  });

  it('folds cycles that fail alike into one row', async () => {
    world = new World();
    await world.ready();
    world.chain.down = true;
    await world.run(5);
    const [failed] = world.service.history.cycles('error', undefined, 5).items;
    expect([failed!.repeated, world.service.history.cycles('error', undefined, 5).items.length]).toEqual([6, 1]);
  });

  it('keeps the fee a player signed when the published one goes up', async () => {
    world = new World();
    await world.ready();
    const who = world.join(1);
    const built = await world.service.buildDeposit({ address: who.wallet, amount: ada(5) });
    await world.service.betweenCycles(() => (world!.settings.depositFee = ada(2.5)));
    await world.service.submit({ txId: built.txId, txCbor: who.sign(built.txCbor) });
    world.chain.mine();
    await world.run(1);
    expect(await world.status(built.txId)).toBe('batched');
    const job = world.service.history.batchByTx(world.jobs('deposit')[0]!.txId)!;
    expect(job.transfers).toMatchObject([{ fee: String(ada(1.5)), status: 'batched' }]);
    expect(job.events.map((e) => e.text.code)).toEqual(['batch-sent', 'batch-in-block']);
  });
});


describe('whoever takes over the console', () => {
  it('cannot point the service at a host of their own, on the page or in the database', async () => {
    world = new World();
    await world.ready();
    const page = await open();
    const theirs = { L1_API_URL: 'https://theirs.example.net/api/v0', L1_API_KEY: 'their-own-key' };
    await expect(page.settings.save(theirs)).rejects.toMatchObject({ code: 'INVALID' });
    await expect(page.settings.test(theirs)).rejects.toMatchObject({ code: 'INVALID' });
    const hook = { HYDRAONE_WEBHOOK_URL: 'https://theirs.example.net/hook' };
    await expect(page.settings.save(hook)).rejects.toMatchObject({ code: 'INVALID' });
    expect(page.database.rows()).toEqual([]);

    const stored = resolve(ENV, [sealed('L1_API_URL', theirs.L1_API_URL), sealed('L1_API_KEY', 'their-own-key')], cipher);
    expect([stored.config.l1.url, stored.warnings.map((w) => w.code)]).toEqual([ENV.L1_API_URL, ['setting-origin-refused']]);
    const listed = { ...ENV, CONSOLE_ALLOWED_ORIGINS: 'https://theirs.example.net' };
    expect(resolve(listed, [sealed('L1_API_URL', theirs.L1_API_URL), sealed('L1_API_KEY', 'k')], cipher).config.l1.url).toBe(
      theirs.L1_API_URL,
    );

    // Another head behind the same host needs no variable, and the token again.
    const path = { HYDRA_NODE_URL: 'wss://node.example.com/head-2' };
    const refused = await page.settings.save(path).catch((error: HttpError) => Object.keys(error.details['fields'] as object));
    expect(refused).toEqual(['HYDRA_NODE_TOKEN']);
    expect(await page.settings.test({ ...path, HYDRA_NODE_TOKEN: 'token-of-head-2' })).toMatchObject({ head: { ok: true } });
  });

  it('gets no fee paid back that this service never asked, whatever the chain is made to say', async () => {
    world = new World();
    await world.ready();
    const thief = world.join('thief', ada(10));
    const [order, batch, recovery, name] = ['e1', 'e2', 'e3', 'e4'].map((byte) => byte.repeat(32)) as [string, string, string, string];
    const fee = ada(125);
    const commits = [{ txHash: name, index: 0, recipient: parseWalletAddress(thief.wallet), lovelace: ada(3) }];
    const output = (txHash: string, address: string, lovelace: bigint, consumedBy: string | null, datum?: PlutusValue) => ({
      ...{ txHash, index: 0, address, lovelace, hasAssets: false, consumedBy },
      ...(datum !== undefined && { datum: encodeDataHex(datum) }),
    });
    // A batch of this wallet that never was: recovered already, with a fee of 125 ADA not paid back.
    const invented: Record<string, unknown> = {
      [order]: {
        inputs: [],
        outputs: [
          output(order, script.address, ada(3) + fee, batch, depositDatum({
            ...{ kind: 'deposit', owner: thief.keyHash, recipient: thief.wallet, headId: HEAD_ID },
            ...{ batcher: batcher.keyHash, operator: operator.keyHash, fee, refundAfter: world.chain.now + 3_600_000 },
          })),
        ],
      },
      [batch]: {
        inputs: [order, 'e5'.repeat(32)].map((txHash, i) => ({ address: i ? batcher.address : script.address, txHash, index: 0 })),
        outputs: [output(batch, HYDRA, ada(3), recovery, hydraDepositDatum({ headId: HEAD_ID, deadline: world.chain.now - 1000, commits }))],
      },
      [recovery]: { inputs: [{ address: HYDRA, txHash: batch, index: 0 }], outputs: [output(recovery, thief.wallet, ada(3), null)] },
    };
    const real = world.chain;
    const lying: Partial<ChainApi> = {
      transaction: async (id) => (invented[id] as never) ?? real.transaction(id),
      inclusion: async (id) => (id in invented ? { depth: 50, time: real.now } : real.inclusion(id)),
      addressTransactions: async (address, limit) => [batch, ...(await real.addressTransactions(address, limit))],
    };
    // A lost database reads the wallet's history again.
    world.restart({ lose: true });
    const engine = world.service.engine;
    engine.chain = new Proxy(real, {
      get: (target, key) => lying[key as keyof ChainApi] ?? (Reflect.get(target, key) as () => unknown).bind(target),
    });
    await world.ready();
    await world.run(3);
    expect(world.store.debts()).toEqual([]);
    expect(real.balance(thief.wallet)).toBe(ada(10));
    expect([...engine.warnings.values()].map((w) => w.textCode)).toContain('fee-doubted');
  });
});

describe('a flood of guesses from many addresses', () => {
  it('does not lock out an address that signed in before, also after a restart', () => {
    world = new World();
    let time = Date.now();
    const database = openSettingsDatabase(join(world.dir, 'batcher.db'), () => time);
    closers.push(() => database.close());
    const known = () => knownClients(database, Buffer.alloc(32, 1), () => time);
    createConsoleAuth(() => time, known()).login(PASSWORD, PASSWORD, '203.0.113.1');

    const auth = createConsoleAuth(() => time, known());
    const refused = (client: string, password = 'wrong') => {
      try {
        auth.login(password, PASSWORD, client);
        return 'in';
      } catch (error) {
        return (error as HttpError).code;
      }
    };
    for (let i = 0; i < 1000; i++) expect(refused(`198.51.${i >> 8}.${i & 255}`)).toBe('WRONG_PASSWORD');
    expect(refused('192.0.2.7', PASSWORD)).toBe('LOCKED');
    expect(refused('203.0.113.1', PASSWORD)).toBe('in');
    // Its own limit stays.
    for (let i = 0; i < 4; i++) refused('203.0.113.1');
    expect(refused('203.0.113.1')).toBe('LOCKED');
    time += 91 * 24 * 60 * 60 * 1000;
    expect(known().has('203.0.113.1')).toBe(false);
    expect(database.rows()).toEqual([]);
  });
});
