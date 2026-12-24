// Puts the service together: configuration, games registry, core, HTTP server, webhook sender.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, loadConfig, redactor, startNotices, type Config } from './config.ts';
import { createGameGate, openGameRegistry } from './games/registry.ts';
import { createDevelopmentStubCore } from './http/development-stub-core.ts';
import { createApiServer } from './http/server.ts';
import type { BatcherCore, GameGate } from './ports.ts';
import { openDeliveryFailures } from './webhook/failures.ts';
import { createWebhookSender } from './webhook/sender.ts';

/** Compose gives the process 30 seconds after SIGTERM; it leaves before that. */
const SHUTDOWN_MS = 25_000;
/** How long requests under way may take once no new ones are accepted. */
const DRAIN_MS = 10_000;

/** The one place the batching core is plugged in. It is not merged yet. */
function createCore(config: Config, gate: GameGate): BatcherCore {
  const core = createDevelopmentStubCore(config, gate);
  console.warn('DEVELOPMENT STUB in place of the batching core: no transaction is built or sent.');
  return core;
}

let redact = (text: string) => text;
const describe = (error: unknown) => redact(error instanceof Error ? (error.stack ?? error.message) : String(error));

function fail(error: unknown): never {
  // A configuration error says all there is to say in its message.
  console.error(error instanceof ConfigError ? error.message : describe(error));
  process.exit(1);
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  redact = redactor(config);
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  for (const notice of startNotices(config)) console.warn(notice);

  mkdirSync(config.dataDir, { recursive: true });
  const registry = config.controlPlane ? openGameRegistry(join(config.dataDir, 'games.db')) : null;
  const failures = config.webhook ? openDeliveryFailures(join(config.dataDir, 'webhook.db')) : null;
  const core = createCore(config, createGameGate(registry));
  const server = createApiServer({
    core,
    config,
    registry,
    logError: (error) => console.error(describe(error)),
    warnings: () => failures?.warnings() ?? [],
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, resolve);
  });
  console.log(`Deposit batcher listening on port ${config.port}.`);

  const webhook =
    config.webhook && failures
      ? createWebhookSender({
          outbox: core,
          failures,
          target: config.webhook,
          log: (message) => console.warn(redact(message)),
          isActive: () => core.isActive(),
        })
      : null;

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('Stopping.');
    setTimeout(() => fail(new Error('Did not stop in time.')), SHUTDOWN_MS).unref();
    const drained = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeIdleConnections();
    setTimeout(() => server.closeAllConnections(), DRAIN_MS).unref();
    await Promise.all([drained, webhook?.stop()]);
    await core.stop();
    registry?.close();
    failures?.close();
    process.exit(0);
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void shutdown().catch(fail));

  // After the server listens, so that `/healthz` answers while the core connects.
  core.start().catch(fail);
  webhook?.start();
}

main().catch(fail);
