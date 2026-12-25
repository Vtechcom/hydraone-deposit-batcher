// Starts the service, and stops it when the container says so.

import { fileURLToPath } from 'node:url';
import type { LoggerService } from '@nestjs/common';
import { ConfigError, createRedactor } from './config.ts';
import { startHost } from './host.ts';

/** Compose gives the process 30 seconds after SIGTERM; it leaves before that. */
const SHUTDOWN_MS = 25_000;

const redactor = createRedactor();
const describe = (error: unknown) =>
  redactor.redact(error instanceof Error ? (error.stack ?? error.message) : String(error));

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
    console.error(typeof stack === 'string' ? redactor.redact(`${String(message)}\n${stack}`) : describe(message)),
};

async function main(): Promise<void> {
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  let stopping = false;
  let host: ReturnType<typeof startHost> | null = null;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    console.log('Stopping.');
    setTimeout(() => fail(new Error('Did not stop in time.')), SHUTDOWN_MS).unref();
    await (await host)?.stop();
    process.exit(0);
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void shutdown().catch(fail));

  // The page of the console, which the build puts beside this file.
  const pageDir = fileURLToPath(new URL('./console/', import.meta.url));
  host = startHost({ env: process.env, redactor, logger: frameworkLog, pageDir, fail });
  await host;
}

main().catch(fail);
