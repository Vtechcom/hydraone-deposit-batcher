// A stand-in for the service while working on the console: the built page under the same
// content security policy, and the API of the console with data that moves. Not in the image.
//
//   pnpm build && node test/console-mock.ts        http://127.0.0.1:8787/admin/
//
// The password is `mock-password-123456`. A head address with "bad" in it does not connect;
// one with "other" in it connects and is refused while batches are open.

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import type {
  Batch,
  BatchKind,
  BatchRow,
  Change,
  Cycle,
  CycleRow,
  Outcome,
  Setting,
  SettingGroup,
  Step,
  Text,
} from '../src/console-ui/types.ts';

const PORT = Number(process.env['MOCK_PORT'] ?? 8787);
const PASSWORD = 'mock-password-123456';
const DIST = join(import.meta.dirname, '..', 'dist', 'console');
const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

const hex = (bytes: number) => randomBytes(bytes).toString('hex');
const text = (code: string, message: string, params: Text['params'] = {}): Text => ({ code, params, message });
const address = () => `addr_test1q${randomBytes(40).toString('base64url').toLowerCase().replace(/[-_]/g, 'q').slice(0, 50)}`;

let startedAt = Date.now() - 26 * 3600_000;
let downUntil = 0;

// ---- batches --------------------------------------------------------------------------------

function batch(
  id: number,
  kind: BatchKind,
  state: BatchRow['state'],
  phase: Text,
  minutesAgo: number,
  orders: number,
  amount: string,
  marks: [number, string, string][],
): Batch {
  const createdAt = Date.now() - minutesAgo * 60_000;
  const txId = hex(32);
  return {
    id,
    txId,
    kind,
    state,
    phase,
    createdAt,
    closedAt: state === 'open' ? null : createdAt + (marks.at(-1)?.[0] ?? 200) * 1000,
    orders,
    amount,
    events: marks.map(([seconds, code, message], i) => ({
      at: createdAt + seconds * 1000,
      text: text(code, message),
      cycleId: i === 0 ? 4090 + id : null,
    })),
    transfers: Array.from({ length: orders }, (_, i) => ({
      ref: `${hex(32)}#${i % 2}`,
      address: address(),
      amount: String(BigInt(amount) / BigInt(orders || 1)),
      fee: kind === 'deposit' ? '1500000' : '0',
      game: i % 3 === 2 ? null : 'sky-racer',
      status: state === 'done' ? 'done' : state === 'failed' ? 'returned' : 'batched',
    })),
  };
}

const sent: [number, string, string] = [0, 'batch-sent', 'Sent to the chain'];
const block: [number, string, string] = [41, 'batch-in-block', 'In a block'];
const settled: [number, string, string] = [118, 'batch-confirmed', 'Deep enough to be settled'];
const took: [number, string, string] = [204, 'batch-head-took', 'The head took it'];
const done: [number, string, string] = [206, 'batch-done', 'Done'];
const finished = () => text('batch-done', 'Done');
const expired = 'Given up: it can no longer reach the chain';
const batches: Batch[] = [
  batch(12, 'deposit', 'open', text('batch-in-block', 'In a block'), 2, 4, '86000000', [sent, block]),
  batch(11, 'withdraw-l1', 'done', finished(), 14, 2, '21500000', [sent, block, settled]),
  batch(10, 'deposit', 'done', finished(), 31, 7, '240000000', [sent, block, settled, took, done]),
  batch(9, 'withdraw-head', 'done', finished(), 55, 3, '12750000', [[0, 'batch-sent', 'Sent to the head'], [32, 'batch-done', 'Paid out on L1']]),
  batch(8, 'recover', 'done', finished(), 130, 1, '5000000', [sent, block, settled]),
  batch(7, 'deposit', 'failed', text('batch-failed', expired), 190, 1, '3000000', [sent, [190, 'batch-failed', expired]]),
  batch(6, 'fee-refund', 'done', finished(), 200, 1, '1500000', [sent, block, settled]),
  batch(5, 'collateral', 'done', finished(), 1500, 0, '3000000', [sent, block, settled]),
  batch(4, 'reference', 'done', finished(), 1520, 0, '16000000', [sent, block]),
];
const rowOf = ({ events: _events, transfers: _transfers, ...row }: Batch): BatchRow => row;
const openBatches = () => batches.filter((b) => b.state === 'open').map(rowOf);

// ---- cycles ---------------------------------------------------------------------------------

const waiting = () => batches[0]!.txId;
const STEPS: [string, number, () => Text][] = [
  ['read-world', 350, () => text('world-read', 'the head is Open; 6 outputs at the script', { status: 'Open', count: 6 })],
  ['discover', 180, () => text('no-new-orders', 'no new order')],
  ['read-money', 620, () => text('money-read', 'read the fee wallet')],
  ['reference-publish', 20, () => text('reference-present', 'the validator is published')],
  ['follow-deposits', 900, () => text('deposit-waits-head', `${waiting()} waits for the head`, { txId: waiting() })],
  ['follow-withdrawals', 240, () => text('no-withdrawal-batches', 'no withdrawal batch is on its way')],
  ['follow-players', 150, () => text('no-transfer-changes', 'no order of a player changed')],
  ['fee-refunds', 15, () => text('no-fee-owed', 'no fee is owed to anybody')],
  ['withdraw-head', 300, () => text('no-withdrawals', 'no withdrawal from the head: no order is waiting')],
  ['withdraw-l1', 210, () => text('no-withdrawals', 'no withdrawal on L1: no order is waiting')],
  ['collateral', 25, () => text('collateral-present', 'the head holds the collateral')],
  [
    'deposit',
    480,
    () => text('deposit-batch-open', `no deposit batch: ${waiting()} is not finished`, { txId: waiting() }),
  ],
];
const made = () =>
  text('deposit-batch', 'made a deposit batch of 4 orders', { orders: 4, amount: '86000000' });
const tooBig = () =>
  text('error', 'the script failed to evaluate: the execution budget was exceeded', {
    reason: 'the script failed to evaluate: the execution budget was exceeded',
  });
const CYCLE_MS = 3300;
const PERIOD_MS = 11_000;

interface Plan {
  work?: string;
  fails?: boolean;
}

function stepsOf(startedAt: number, plan: Plan, elapsed: number): Step[] {
  const scale = CYCLE_MS / STEPS.reduce((sum, [, ms]) => sum + ms, 0);
  let offset = 0;
  const steps: Step[] = [];
  for (const [name, weight, why] of STEPS) {
    const ms = Math.round(weight * scale);
    if (offset >= elapsed) break;
    const running = offset + ms > elapsed;
    const failed = plan.fails && name === 'withdraw-l1';
    const did = plan.work === name;
    steps.push({
      name,
      startedAt: startedAt + offset,
      durationMs: running ? null : ms,
      outcome: running ? 'running' : failed ? 'failed' : did ? 'did' : 'nothing',
      notes: running ? [] : [failed ? tooBig() : did ? made() : why()],
      txIds: did && !running ? [batches[0]!.txId] : [],
    });
    offset += ms;
  }
  return steps;
}

const rows: CycleRow[] = [];
const plans = new Map<number, Plan>();
let nextId = 3900;

function record(startedAt: number, plan: Plan): void {
  const id = nextId++;
  plans.set(id, plan);
  const outcome: Outcome = plan.fails ? 'failed' : plan.work ? 'worked' : 'idle';
  const previous = rows[0];
  if (outcome === 'idle' && previous?.outcome === 'idle') {
    previous.repeated += 1;
    previous.lastAt = startedAt;
    return;
  }
  const did = plan.work ? [made()] : [];
  rows.unshift({ id, startedAt, durationMs: CYCLE_MS, outcome, repeated: 1, lastAt: startedAt, did });
}

for (let i = 260; i >= 1; i--) {
  record(Date.now() - i * PERIOD_MS - 2000, i % 41 === 7 ? { fails: true } : i % 4 === 0 ? { work: i % 8 ? 'deposit' : 'withdraw-head' } : {});
}

let running = { startedAt: Date.now(), recorded: false, plan: { work: 'deposit' } as Plan, count: 0 };

function advance(): { cycle: Cycle | null; nextCycleAt: number | null } {
  const now = Date.now();
  if (now - running.startedAt >= CYCLE_MS && !running.recorded) {
    record(running.startedAt, running.plan);
    running.recorded = true;
  }
  if (now - running.startedAt >= PERIOD_MS) {
    const count = running.count + 1;
    running = { startedAt: now, recorded: false, count, plan: count % 3 === 0 ? { work: 'deposit' } : {} };
  }
  const elapsed = Date.now() - running.startedAt;
  if (elapsed >= CYCLE_MS) return { cycle: null, nextCycleAt: running.startedAt + PERIOD_MS };
  return {
    cycle: {
      id: nextId,
      startedAt: running.startedAt,
      durationMs: null,
      outcome: 'running',
      repeated: 1,
      lastAt: running.startedAt,
      did: [],
      steps: stepsOf(running.startedAt, running.plan, elapsed),
    },
    nextCycleAt: null,
  };
}

function cycleById(id: number): Cycle | null {
  const current = advance().cycle;
  if (current?.id === id) return current;
  const row = rows.find((r) => r.id === id);
  return row ? { ...row, steps: stepsOf(row.startedAt, plans.get(id) ?? {}, Infinity) } : null;
}

// ---- settings -------------------------------------------------------------------------------

function setting(
  name: string,
  type: Setting['type'],
  applies: Setting['applies'],
  environment: string | null,
  extra: Partial<Setting> = {},
): Setting {
  return {
    name,
    type,
    value: type === 'secret' ? null : environment,
    isSet: true,
    source: 'environment',
    environment: type === 'secret' ? null : environment,
    default: null,
    min: null,
    max: null,
    changedAt: null,
    applies,
    ...extra,
  };
}
const stored = (value: string | null, hoursAgo: number): Partial<Setting> => ({
  value,
  source: 'stored',
  changedAt: Date.now() - hoursAgo * 3600_000,
});
const byDefault = (value: string): Partial<Setting> => ({ source: 'default', default: value, isSet: false });

const groups: SettingGroup[] = [
  {
    id: 'limits',
    settings: [
      setting('DEPOSIT_FEE_LOVELACE', 'lovelace', 'live', '1500000', { ...stored('2000000', 5), min: '0', max: '10000000' }),
      setting('MAX_DEPOSIT_LOVELACE', 'lovelace', 'live', '500000000', { ...byDefault('500000000'), min: '3000000' }),
      setting('WITHDRAWALS_PER_DAY', 'integer', 'live', '10', { ...byDefault('10'), min: '1', max: '100000' }),
      setting('PAUSE_BELOW_LOVELACE', 'lovelace', 'live', '40000000', byDefault('40000000')),
      setting('WARN_BELOW_LOVELACE', 'lovelace', 'live', '60000000', byDefault('60000000')),
      setting('NODE_WALLET_PAUSE_BELOW_LOVELACE', 'lovelace', 'live', '10000000', byDefault('10000000')),
      setting('NODE_WALLET_WARN_BELOW_LOVELACE', 'lovelace', 'live', '30000000', byDefault('30000000')),
    ],
  },
  {
    id: 'pace',
    settings: [
      setting('WITHDRAWAL_BATCHES_BURST', 'integer', 'live', '6', { ...byDefault('6'), min: '1', max: '1000' }),
      setting('WITHDRAWAL_BATCH_REFILL_SECONDS', 'seconds', 'live', '300', { ...byDefault('300'), min: '1', max: '86400' }),
      setting('DEPOSIT_STALL_SECONDS', 'seconds', 'live', '600', { ...byDefault('600'), min: '60', max: '86400' }),
      setting('DEPOSIT_WINDOW_SECONDS', 'seconds', 'live', '3600', { ...byDefault('3600'), min: '60', max: '7000' }),
      setting('CONFIRMATION_BLOCKS', 'integer', 'live', '3', { ...byDefault('3'), min: '0', max: '1000' }),
      setting('HEAD_COLLATERAL_LOVELACE', 'lovelace', 'live', '3000000', byDefault('3000000')),
      setting('L1_REQUESTS_PER_SECOND', 'integer', 'live', '4', { ...byDefault('4'), min: '1', max: '1000' }),
      setting('RATE_LIMIT_IP_PER_MINUTE', 'integer', 'live', '300', { ...byDefault('300'), min: '1' }),
      setting('RATE_LIMIT_ADDRESS_PER_MINUTE', 'integer', 'live', '10', { ...byDefault('10'), min: '1' }),
    ],
  },
  {
    id: 'connection',
    settings: [
      setting('HYDRA_NODE_URL', 'url', 'restart', 'wss://head.example.com:4001'),
      setting('HYDRA_NODE_TOKEN', 'secret', 'restart', null, stored(null, 30)),
      setting('L1_API_URL', 'url', 'restart', 'https://***@l1.example.com/api/v0'),
      setting('L1_API_KEY', 'secret', 'restart', null),
      setting('CONTROL_PLANE_KEY_ID', 'text', 'restart', 'control-plane'),
      setting('CONTROL_PLANE_SECRET', 'secret', 'restart', null),
      setting('HYDRAONE_WEBHOOK_URL', 'url', 'restart', 'https://portal.example.com/webhooks/deposit-system'),
      setting('HYDRAONE_WEBHOOK_KEY_ID', 'text', 'restart', 'deposit-system'),
      setting('HYDRAONE_WEBHOOK_SECRET', 'secret', 'restart', null, { isSet: false, source: 'default' }),
    ],
  },
  {
    id: 'readonly',
    settings: [
      setting('BATCHER_SIGNING_KEY', 'text', 'never', 'addr_test1vq4p5mxq9n4c0r7v2m8u3w6z0k5j9h2g7f4d1s8a3l6e2t9y0c5'),
      setting('OPERATOR_KEY_HASH', 'text', 'never', 'ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34ef56ab12cd34'),
      setting('CARDANO_NETWORK', 'text', 'never', 'preprod'),
      setting('TRUSTED_PROXY_HEADER', 'text', 'never', 'x-forwarded-for'),
      setting('PORT', 'integer', 'never', '3000', byDefault('3000')),
      setting('DATA_DIR', 'text', 'never', '/data'),
    ],
  },
];

const changes: Change[] = [
  { id: 3, at: Date.now() - 5 * 3600_000, name: 'DEPOSIT_FEE_LOVELACE', from: null, to: '2000000', secret: false },
  { id: 2, at: Date.now() - 30 * 3600_000, name: 'HYDRA_NODE_TOKEN', from: null, to: null, secret: true },
  { id: 1, at: Date.now() - 50 * 3600_000, name: 'WITHDRAWALS_PER_DAY', from: '20', to: null, secret: false },
];

const all = () => groups.flatMap((g) => g.settings);

function apply(wanted: Record<string, string | null>): 'live' | 'restart' {
  let applied: 'live' | 'restart' = 'live';
  for (const [name, value] of Object.entries(wanted)) {
    const target = all().find((s) => s.name === name)!;
    const secret = target.type === 'secret';
    changes.unshift({
      id: changes.length + 1,
      at: Date.now(),
      name,
      from: secret || target.source !== 'stored' ? null : target.value,
      to: secret ? null : value,
      secret,
    });
    target.value = secret ? null : (value ?? target.environment ?? target.default);
    target.source = value === null ? 'environment' : 'stored';
    target.isSet = true;
    target.changedAt = Date.now();
    if (target.applies === 'restart') applied = 'restart';
  }
  return applied;
}

const checks = (wanted: Record<string, string | null>) => {
  const url = wanted['HYDRA_NODE_URL'] ?? '';
  return {
    head: url.includes('bad')
      ? { ok: false, text: text('head-failed', 'The node of the head cannot be used: no answer within 10 seconds', { reason: 'no answer within 10 seconds' }) }
      : { ok: true, text: text('head-ok', 'The node of the head answers: the head is Open.', { status: 'Open' }) },
    l1: { ok: true, text: text('l1-ok', 'The L1 API answers.') },
  };
};

// ---- the server -----------------------------------------------------------------------------

const sessions = new Set<string>();
let wrong = 0;
let lockedUntil = 0;

const send = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers });
  res.end(body === undefined ? '' : JSON.stringify(body));
};
const fail = (res: ServerResponse, status: number, code: string, message: string, extra: object = {}) =>
  send(res, status, { error: { code, message, ...extra } });

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>;
}

function paged<T extends { id: number }>(res: ServerResponse, items: T[], query: URLSearchParams): void {
  const before = Number(query.get('before') ?? Infinity);
  const limit = Number(query.get('limit') ?? 50);
  const older = items.filter((item) => item.id < before);
  const page = older.slice(0, limit);
  send(res, 200, { items: page, next: older.length > limit ? page.at(-1)!.id : null });
}

async function handleApi(req: IncomingMessage, res: ServerResponse, path: string, query: URLSearchParams): Promise<void> {
  if (req.method !== 'GET' && req.headers.origin !== `http://${req.headers.host}`) {
    return fail(res, 403, 'FORBIDDEN', 'Wrong origin.');
  }
  if (path === 'login') {
    const { password } = await body(req);
    if (Date.now() < lockedUntil) {
      return fail(res, 429, 'LOCKED', 'Locked.', { retryAfterSeconds: Math.ceil((lockedUntil - Date.now()) / 1000) });
    }
    if (password !== PASSWORD) {
      if (++wrong >= 5) lockedUntil = Date.now() + 60_000;
      return fail(res, 401, 'WRONG_PASSWORD', 'Wrong password.');
    }
    wrong = 0;
    const session = hex(16);
    sessions.add(session);
    res.writeHead(204, { 'set-cookie': `console=${session}; HttpOnly; SameSite=Strict; Path=/admin` });
    res.end();
    return;
  }
  const session = /(?:^|; )console=([0-9a-f]+)/.exec(req.headers.cookie ?? '')?.[1];
  if (!session || !sessions.has(session)) return fail(res, 401, 'UNAUTHORIZED', 'Sign in first.');

  if (path === 'logout') {
    sessions.delete(session);
    res.writeHead(204);
    res.end();
    return;
  }
  if (path === 'session') return send(res, 200, { expiresAt: Date.now() + 12 * 3600_000 });
  if (path === 'overview') {
    const { cycle, nextCycleAt } = advance();
    return send(res, 200, {
      now: Date.now(),
      version: '0.1.0',
      active: true,
      startedAt,
      head: { status: 'Open', id: '5ad1f3c0b2e94d7a8c6f1e0b9a8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b', synced: true, url: 'head.example.com:4001' },
      depositsPaused: false,
      wallets: {
        fee: { address: 'addr_test1vq4p5mxq9n4c0r7v2m8u3w6z0k5j9h2g7f4d1s8a3l6e2t9y0c5', free: '52340000', warnBelow: '60000000', pauseBelow: '40000000' },
        node: { address: 'addr_test1vz9m2k4j6h8g0f2d4s6a8q0w2e4r6t8y0u2i4o6p8l0k2j4h6', free: '184200000', warnBelow: '30000000', pauseBelow: '10000000' },
        feePot: '37500000',
      },
      warnings: [
        text('fee-wallet', 'the fee wallet has 52340000 lovelace free, under 60000000', { free: '52340000', warnBelow: '60000000' }),
        text('WEBHOOK_DELIVERY', 'Events not reported to HydraOne: 2 waiting to be sent again, 0 given up in the last 7 days. Last failure: HTTP 503, bridge.deposited.'),
      ],
      queue: { deposits: 3, withdrawals: 1, refunds: 0 },
      openBatches: openBatches(),
      cycle,
      lastCycle: rows[0] ?? null,
      nextCycleAt,
    });
  }
  if (path === 'cycles') {
    advance();
    const filter = query.get('filter');
    const wanted = rows.filter((r) => (filter === 'work' ? r.outcome !== 'idle' : filter === 'error' ? r.outcome === 'failed' : true));
    return paged(res, wanted, query);
  }
  if (path.startsWith('cycles/')) {
    const cycle = cycleById(Number(path.slice(7)));
    return cycle ? send(res, 200, cycle) : fail(res, 404, 'NOT_FOUND', 'Not found.');
  }
  if (path === 'batches') {
    const kind = query.get('kind');
    const state = query.get('state');
    const wanted = batches.filter(
      (b) => (!kind || b.kind === kind) && (!state || (state === 'open') === (b.state === 'open')),
    );
    return paged(res, wanted.map(rowOf), query);
  }
  if (path.startsWith('batches/')) {
    const found = batches.find((b) => b.txId === path.slice(8));
    return found ? send(res, 200, found) : fail(res, 404, 'NOT_FOUND', 'Not found.');
  }
  if (path === 'settings/changes') return paged(res, changes, query);
  if (path === 'settings' && req.method === 'GET') return send(res, 200, { groups, ignoresStored: false });
  if (path === 'settings/test') {
    const { changes: wanted } = (await body(req)) as { changes: Record<string, string | null> };
    await new Promise((resolve) => setTimeout(resolve, 700));
    return send(res, 200, checks(wanted));
  }
  if (path === 'settings') {
    const { changes: wanted } = (await body(req)) as { changes: Record<string, string | null> };
    const fee = wanted['DEPOSIT_FEE_LOVELACE'];
    const max = wanted['MAX_DEPOSIT_LOVELACE'];
    if (max && BigInt(max) < BigInt(fee ?? all()[0]!.value!) * 2n) {
      return fail(res, 400, 'INVALID', 'Invalid settings.', {
        fields: { MAX_DEPOSIT_LOVELACE: 'MAX_DEPOSIT_LOVELACE must be at least twice the fee.' },
      });
    }
    if (wanted['HYDRA_NODE_URL']?.includes('other')) {
      return fail(res, 409, 'BATCHES_OPEN', 'Batches are open.', { batches: openBatches() });
    }
    if (wanted['HYDRA_NODE_URL']?.includes('bad')) {
      return fail(res, 422, 'CANNOT_CONNECT', 'Cannot connect.', { checks: checks(wanted) });
    }
    const applied = apply(wanted);
    send(res, 200, { applied });
    if (applied === 'restart') {
      downUntil = Date.now() + 6000;
      startedAt = downUntil;
    }
    return;
  }
  fail(res, 404, 'NOT_FOUND', 'Not found.');
}

createServer((req, res) => {
  void (async () => {
    // While it restarts, nothing answers.
    if (Date.now() < downUntil) return void req.socket.destroy();
    const { pathname, searchParams } = new URL(req.url ?? '/', 'http://mock');
    if (pathname.startsWith('/admin/api/')) {
      return handleApi(req, res, decodeURIComponent(pathname.slice('/admin/api/'.length)), searchParams);
    }
    const relative = pathname === '/admin' || pathname === '/admin/' ? 'index.html' : pathname.replace(/^\/admin\//, '');
    const file = normalize(join(DIST, relative));
    if (!file.startsWith(DIST) || !(relative === 'index.html' || relative.startsWith('assets/'))) return fail(res, 404, 'NOT_FOUND', 'Not found.');
    try {
      const content = await readFile(file);
      res.writeHead(200, {
        'content-type': TYPES[extname(file)] ?? 'application/octet-stream',
        'content-security-policy': CSP,
        'x-content-type-options': 'nosniff',
        'cache-control': 'no-store',
      });
      res.end(content);
    } catch {
      fail(res, 404, 'NOT_FOUND', 'Not found.');
    }
  })().catch((error: unknown) => {
    console.error(error);
    res.destroy();
  });
}).listen(PORT, '127.0.0.1', () => console.log(`Console mock on http://127.0.0.1:${PORT}/admin/ (password ${PASSWORD})`));
