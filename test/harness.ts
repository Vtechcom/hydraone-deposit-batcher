import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach } from 'vitest';
import type { Config } from '../src/config.ts';
import { createGameGate, openGameRegistry, type GameRegistry } from '../src/games/registry.ts';
import { signAdminRequest } from '../src/http/admin-api.ts';
import { createApiServer } from '../src/http/server.ts';
import type { OperatorWarning } from '../src/ports.ts';
import { createFakeCore, type FakeCore } from './fake-core.ts';

export const KEY_ID = 'control-plane-test';
export const SECRET = 'test-secret-do-not-use';
export const GAME_ORIGIN = 'https://play.example.com';

export interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: unknown;
}

export interface Send {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Buffer;
}

export interface Service {
  core: FakeCore;
  registry: GameRegistry | null;
  errors: unknown[];
  clock: { time: number };
  send(path: string, options?: Send): Promise<Answer>;
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<Answer>;
  /** A request of the HydraOne portal, signed. */
  admin(method: string, path: string, body?: unknown, options?: AdminOptions): Promise<Answer>;
  adminHeaders(method: string, path: string, body: string, timestamp?: number): Record<string, string>;
}

export interface AdminOptions {
  timestamp?: number;
}

const closers: (() => void)[] = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

export interface ServiceOptions {
  connected?: boolean;
  trustedProxyHeader?: string;
  ipPerMinute?: number;
  addressPerMinute?: number;
  time?: number;
  warnings?: () => OperatorWarning[];
}

export async function startService(options: ServiceOptions = {}): Promise<Service> {
  const { connected = true, ipPerMinute = 1000, addressPerMinute = 1000 } = options;
  const clock = { time: options.time ?? Date.now() };
  const config: Pick<Config, 'controlPlane' | 'trustedProxyHeader' | 'rateLimit'> = {
    controlPlane: connected ? { keyId: KEY_ID, secret: SECRET } : null,
    trustedProxyHeader: options.trustedProxyHeader ?? null,
    rateLimit: { ipPerMinute, addressPerMinute },
  };
  const registry = connected ? openGameRegistry(':memory:') : null;
  const core = createFakeCore(createGameGate(registry));
  const errors: unknown[] = [];
  const server = await createApiServer({
    core,
    config,
    registry,
    logError: (error) => errors.push(error),
    ...(options.warnings ? { warnings: options.warnings } : {}),
    now: () => clock.time,
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  closers.push(() => {
    server.closeAllConnections();
    server.close();
    registry?.close();
  });

  // `node:http` and not `fetch`: the tests set `Origin` and send paths byte for byte.
  const send = (path: string, { method = 'GET', headers = {}, body }: Send = {}) =>
    new Promise<Answer>((resolve, reject) => {
      const length: Record<string, string> =
        body === undefined ? {} : { 'content-length': String(Buffer.byteLength(body)) };
      const request = httpRequest(
        { host: '127.0.0.1', port, path, method, headers: { ...length, ...headers }, agent: false },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: text ? (JSON.parse(text) as unknown) : null,
            });
          });
        },
      );
      request.on('error', reject);
      request.end(body);
    });

  const adminHeaders = (method: string, path: string, body: string, timestamp = Math.floor(clock.time / 1000)) => ({
    'x-hydraone-source': 'control-plane',
    'x-hydraone-key-id': KEY_ID,
    'x-hydraone-timestamp': String(timestamp),
    'x-hydraone-signature': signAdminRequest(SECRET, String(timestamp), method, path, body).toString('hex'),
  });

  return {
    core,
    registry,
    errors,
    clock,
    send,
    adminHeaders,
    post: (path, body, headers = {}) =>
      send(path, {
        method: 'POST',
        body: typeof body === 'string' ? body : JSON.stringify(body),
        headers: { 'content-type': 'application/json', ...headers },
      }),
    admin(method, path, body, { timestamp } = {}) {
      const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
      return send(path, {
        method,
        ...(text ? { body: text } : {}),
        headers: {
          ...(text ? { 'content-type': 'application/json' } : {}),
          ...adminHeaders(method, path, text, timestamp),
        },
      });
    },
  };
}

export const codeOf = (answer: Answer) => (answer.body as { error?: { code?: string } })?.error?.code;
