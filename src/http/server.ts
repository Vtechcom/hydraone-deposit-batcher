// The application on Express: what the router and the server are set to, and how it is made from
// the module that provides its parts.

import 'reflect-metadata';
import type { Server } from 'node:http';
import { Module, type DynamicModule, type LoggerService } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import express from 'express';
import type { Config } from '../config.ts';
import type { GameRegistry } from '../games/registry.ts';
import type { BatcherCore, OperatorWarning } from '../ports.ts';
import { BATCHER_CORE, CLOCK, CONFIG, CONSOLE, GAME_REGISTRY, LOG_ERROR, OPERATOR_WARNINGS } from '../tokens.ts';
import { ApiModule } from './api.module.ts';
import { consoleEdge, type ConsoleBackend } from './console-api.ts';
import { setupDocs } from './docs.ts';
import { edge } from './edge.ts';

export type HttpConfig = Pick<Config, 'controlPlane' | 'trustedProxyHeader' | 'rateLimit'> & { docs?: boolean };

@Module({})
class RootModule {}

/** `platform` is a global module that provides the tokens the API asks for. */
export async function createApp(
  platform: DynamicModule,
  logger: LoggerService | false = false,
): Promise<NestExpressApplication> {
  const instance = express();
  // Paths are matched to the letter. Set before the adapter, which creates the router.
  instance.set('case sensitive routing', true);
  instance.set('strict routing', true);
  instance.set('etag', false);
  instance.disable('x-powered-by');
  const adapter = new ExpressAdapter(instance);

  const app = await NestFactory.create<NestExpressApplication>(
    { module: RootModule, imports: [platform, ApiModule] },
    adapter,
    // No body parser: guards read the bytes. A failure to start is thrown to the caller.
    { bodyParser: false, logger, abortOnError: false },
  );
  app.use(edge(app.get<(error: unknown) => void>(LOG_ERROR, { strict: false })));
  const backend = app.get<ConsoleBackend | null>(CONSOLE, { strict: false });
  if (backend) app.use(consoleEdge(backend));
  if (app.get<HttpConfig>(CONFIG, { strict: false }).docs) setupDocs(app);

  const server = app.getHttpServer();
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  return app;
}

export interface ServerOptions {
  core: BatcherCore;
  config: HttpConfig;
  /** The games registry; used only with the portal's key configured. */
  registry: GameRegistry | null;
  logError: (error: unknown) => void;
  /** Added to the warnings of the operator status. */
  warnings?: () => OperatorWarning[];
  now?: () => number;
  console?: ConsoleBackend;
}

@Module({})
class GivenPartsModule {}

/** The API over parts that are already made, not yet listening: what the tests start. */
export async function createApiServer(options: ServerOptions): Promise<Server> {
  const { core, config, registry, logError, warnings = () => [], now = Date.now, console: backend = null } = options;
  const parts = [
    { provide: BATCHER_CORE, useValue: core },
    { provide: CONFIG, useValue: config },
    { provide: GAME_REGISTRY, useValue: registry },
    { provide: LOG_ERROR, useValue: logError },
    { provide: OPERATOR_WARNINGS, useValue: warnings },
    { provide: CLOCK, useValue: now },
    { provide: CONSOLE, useValue: backend },
  ];
  const app = await createApp({ module: GivenPartsModule, global: true, providers: parts, exports: parts });
  await app.init();
  return app.getHttpServer();
}
