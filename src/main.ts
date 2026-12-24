// Puts the service together: configuration, games registry, core, HTTP server, webhook sender.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, coreConfig, loadConfig, redactor, startNotices } from './config.ts';
import { createBatcherCore } from './core/index.ts';
import { createGameGate, openGameRegistry } from './games/registry.ts';
import { createApiServer } from './http/server.ts';
import { openDeliveryFailures } from './webhook/failures.ts';
import { createWebhookSender } from './webhook/sender.ts';

/** Compose gives the process 30 seconds after SIGTERM; it leaves before that. */
const SHUTDOWN_MS = 25_000;
/** How long requests under way may take once no new ones are accepted. */
const DRAIN_MS = 10_000;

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
  const core = createBatcherCore(coreConfig(config), createGameGate(registry), (level, event, fields) =>
    console[level === 'info' ? 'log' : 'warn'](redact(JSON.stringify({ level, event, ...fields }))),
  );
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
