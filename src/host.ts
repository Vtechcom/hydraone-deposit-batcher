// The process: one HTTP server that stays as long as the process does, and behind it the
// application, which is made again when the connection settings change. The restart does not
// depend on a restart policy of the container, and `/healthz` answers throughout, so that no
// health check takes it for dead. An application that cannot start with new settings is made
// again with those before.

import { mkdirSync, readFileSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import { join } from 'node:path';
import type { LoggerService } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { AppModule } from './app.module.ts';
import { createRedactor, startNotices, readFile, type Redactor } from './config.ts';
import type { Text } from './console/contract.ts';
import { loadSigner } from './core/keys.ts';
import { text } from './core/record.ts';
import { createConsoleAuth, knownClients } from './http/console-auth.ts';
import { JSON_HEADERS, sendError, sendJson, unavailable } from './http/respond.ts';
import { createApp } from './http/server.ts';
import type { ConsoleCore } from './ports.ts';
import { checks as networkChecks, type Checks } from './settings/check.ts';
import { openSettingsDatabase } from './settings/database.ts';
import { headLeftOut, resolve, type Env, type Resolved } from './settings/resolve.ts';
import { createCipher, type Cipher } from './settings/secrets.ts';
import type { Restart } from './settings/service.ts';
import { BATCHER_CORE } from './tokens.ts';
import { Webhook } from './webhook/webhook.module.ts';

/** How long requests under way may take once no new ones are accepted. */
const DRAIN_MS = 10_000;

export interface HostOptions {
  env: Env;
  redactor?: Redactor;
  logger?: LoggerService | false;
  /** Where the built page of the console is. */
  pageDir: string;
  checks?: Checks;
  /** Called when the service cannot be kept running. */
  fail: (error: unknown) => void;
}

export interface Host {
  server: Server;
  stop(): Promise<void>;
}

/** The application cannot start with what it was given, as opposed to a fault of the machine. */
class CoreDidNotStart extends Error {}

interface Generation {
  app: NestExpressApplication;
  webhook: Webhook;
  handler: RequestListener;
  /** Requests under way, and what to call when there is none. */
  busy: number;
  idle: (() => void) | null;
}

/**
 * What is made from the signing key: what seals the stored secrets, and the key the addresses
 * that signed in are hashed with. Null when there is no key that loads.
 */
function fromSigningKey(env: Env): { cipher: Cipher; clientsKey: Buffer } | null {
  try {
    const file = env['BATCHER_SIGNING_KEY_FILE']?.trim();
    const key = env['BATCHER_SIGNING_KEY']?.trim() || (file ? readFile(file).trim() : '');
    if (!key) return null;
    const clientsKey = loadSigner(key, 'BATCHER_SIGNING_KEY').derive('console known clients');
    return { cipher: createCipher(key), clientsKey };
  } catch {
    // `loadConfig` says what is wrong with it.
    return null;
  }
}

export async function startHost(options: HostOptions): Promise<Host> {
  const { env, pageDir, fail, logger = false, checks = networkChecks, redactor = createRedactor() } = options;
  const { redact } = redactor;
  const describe = (error: unknown) => redact(error instanceof Error ? (error.stack ?? error.message) : String(error));
  const logError = (error: unknown) => console.error(describe(error));
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  };

  const dataDir = env['DATA_DIR']?.trim() || './data';
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const database = openSettingsDatabase(join(dataDir, 'batcher.db'));
  const keys = fromSigningKey(env);
  const cipher = keys?.cipher ?? null;
  const auth = createConsoleAuth(Date.now, keys && knownClients(database, keys.clientsKey));

  let current: Generation | null = null;
  let stopping = false;
  /** One change of the application at a time. */
  let lifecycle: Promise<void> = Promise.resolve();

  const read = (): Resolved => resolve(env, database.rows(), cipher);
  const say = (warnings: Text[]) => {
    for (const warning of warnings) console.warn(redact(warning.message));
  };

  const requestRestart = (restart: Restart) => {
    // After the answer to whoever asked has been handed to the server.
    setImmediate(() => {
      lifecycle = lifecycle.then(() => again(restart)).catch(fail);
    });
  };

  async function boot(resolved: Resolved): Promise<Generation> {
    const { config, stored, warnings } = resolved;
    const held = headLeftOut(resolved, database.rows());
    if (held) {
      const message =
        'The saved address of the head is left out: deposits are paused until it is saved or removed on the console.';
      warnings.push(text('deposits-held', message, { name: 'HYDRA_NODE_URL' }));
    }
    redactor.learn(config);
    say(warnings);
    for (const notice of startNotices(config)) console.warn(notice);
    const app = await createApp(
      AppModule.forRoot(config, {
        logError,
        redact,
        host: {
          env,
          database,
          cipher: cipher!,
          stored,
          warnings,
          checks,
          learn: redactor.learn,
          restart: requestRestart,
          auth,
          pageDir,
          version,
          startedAt: Date.now(),
        },
      }),
      logger,
    );
    try {
      await app.init();
      const core = app.get<ConsoleCore>(BATCHER_CORE, { strict: false });
      // A standby was made from what was stored when it started; the holder of the lease may
      // have saved since.
      const madeFrom = JSON.stringify(database.rows());
      core.holdDeposits(held);
      core.onTakeover(() => {
        if (JSON.stringify(database.rows()) === madeFrom) return false;
        requestRestart({ names: [], undo: () => {} });
        return true;
      });
      try {
        await core.start();
      } catch (error) {
        throw new CoreDidNotStart(describe(error), { cause: error });
      }
      const webhook = app.get(Webhook, { strict: false });
      webhook.start();
      const handler = app.getHttpAdapter().getInstance() as RequestListener;
      return { app, webhook, handler, busy: 0, idle: null };
    } catch (error) {
      await app.close().catch(logError);
      throw error;
    }
  }

  /** No new request reaches it; those under way end, then the core saves its state. */
  async function retire(): Promise<void> {
    const old = current;
    if (!old) return;
    current = null;
    await old.webhook.stop();
    if (old.busy) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        new Promise<void>((done) => (old.idle = done)),
        new Promise<void>((done) => (timer = setTimeout(done, DRAIN_MS))),
      ]);
      clearTimeout(timer);
    }
    await old.app.close();
  }

  async function again(restart: Restart): Promise<void> {
    if (stopping) return;
    console.log('Restarting with the stored settings.');
    await retire();
    try {
      const resolved = read();
      const lost = restart.names.filter((name) => !resolved.stored.has(name));
      if (lost.length) throw new Error(`a new value of ${lost.join(', ')} would stop the start`);
      // Nothing newly saved, as when a standby takes over: there is nothing to go back to, so
      // what cannot start is left out as at the start of the process.
      current = restart.names.length ? await boot(resolved) : await first(resolved);
    } catch (error) {
      console.error(`The new settings cannot start the service; going back to those before. ${describe(error)}`);
      restart.undo();
      const resolved = read();
      const names = restart.names.join(', ');
      resolved.warnings.push(
        text(
          'settings-reverted',
          `The service could not start with the new ${names}. The values before are back.`,
          { names },
        ),
      );
      current = await boot(resolved);
    }
  }

  /** The first start. Stored values the core cannot start with are left out. */
  async function first(resolved: Resolved): Promise<Generation> {
    try {
      return await boot(resolved);
    } catch (error) {
      if (!(error instanceof CoreDidNotStart) || !resolved.stored.size) throw error;
      console.error(`The service cannot start with the stored settings. ${describe(error)}`);
      const without = resolve(env, [], cipher);
      without.warnings.push(
        text('setting-ignored', 'The service could not start with the stored settings; all of them are left out.', {
          name: [...resolved.stored.keys()].join(', '),
        }),
      );
      return boot(without);
    }
  }

  // Before anything listens: a wrong environment ends the process with what is wrong.
  const initial = read();

  const server = createServer((request, response) => {
    const generation = current;
    if (generation) {
      generation.busy++;
      response.once('close', () => {
        if (--generation.busy === 0) generation.idle?.();
      });
      generation.handler(request, response);
      return;
    }
    // Starting or restarting: alive, and serving nothing yet.
    const path = (request.url ?? '').split('?')[0]!;
    if (path === '/healthz') return sendJson(response, 200, { status: 'ok', active: false });
    if (path.startsWith('/v1/')) response.setHeader('access-control-allow-origin', '*');
    for (const [name, value] of Object.entries(JSON_HEADERS)) response.setHeader(name, value);
    sendError(response, unavailable(), logError);
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;

  await new Promise<void>((done, failed) => {
    server.once('error', failed);
    server.listen(initial.config.port, () => {
      server.off('error', failed);
      done();
    });
  });
  console.log(`Deposit batcher listening on port ${initial.config.port}.`);
  lifecycle = first(initial).then((generation) => {
    current = generation;
  });
  await lifecycle;

  return {
    server,
    async stop() {
      stopping = true;
      await lifecycle;
      const closed = new Promise<void>((done) => server.close(() => done()));
      server.closeIdleConnections();
      await retire();
      server.closeAllConnections();
      await closed;
      database.close();
    },
  };
}
