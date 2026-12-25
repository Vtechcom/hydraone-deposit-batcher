// Starts the service: configuration, then the application, then the core and the webhook.

import { mkdirSync } from 'node:fs';
import type { LoggerService } from '@nestjs/common';
import { AppModule } from './app.module.ts';
import { ConfigError, loadConfig, redactor, startNotices } from './config.ts';
import { createApp } from './http/server.ts';
import type { BatcherCore } from './ports.ts';
import { BATCHER_CORE } from './tokens.ts';
import { Webhook } from './webhook/webhook.module.ts';

/** Compose gives the process 30 seconds after SIGTERM; it leaves before that. */
const SHUTDOWN_MS = 25_000;

let redact = (text: string) => text;
const describe = (error: unknown) => redact(error instanceof Error ? (error.stack ?? error.message) : String(error));

function fail(error: unknown): never {
  // A configuration error says all there is to say in its message.
  console.error(error instanceof ConfigError ? error.message : describe(error));
  process.exit(1);
}

/** The framework's own messages: only what goes wrong, with no secret in it. */
const frameworkLog: LoggerService = {
  log: () => {},
  warn: (message: unknown) => console.warn(describe(message)),
  error: (message: unknown, stack?: unknown) =>
    console.error(typeof stack === 'string' ? redact(`${String(message)}\n${stack}`) : describe(message)),
};

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  redact = redactor(config);
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  for (const notice of startNotices(config)) console.warn(notice);

  mkdirSync(config.dataDir, { recursive: true });
  const app = await createApp(
    AppModule.forRoot(config, (error) => console.error(describe(error))),
    frameworkLog,
  );
  await app.listen(config.port);
  console.log(`Deposit batcher listening on port ${config.port}.`);

  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('Stopping.');
    setTimeout(() => fail(new Error('Did not stop in time.')), SHUTDOWN_MS).unref();
    await app.close();
    process.exit(0);
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void shutdown().catch(fail));

  // After the server listens, so that `/healthz` answers while the core connects.
  app.get<BatcherCore>(BATCHER_CORE, { strict: false }).start().catch(fail);
  app.get(Webhook, { strict: false }).start();
}

main().catch(fail);
