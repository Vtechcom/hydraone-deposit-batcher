// The parts of the running service, and the order in which they are stopped.

import {
  Global,
  Inject,
  Injectable,
  Module,
  type BeforeApplicationShutdown,
  type DynamicModule,
  type OnApplicationShutdown,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { Server } from 'node:http';
import type { Config } from './config.ts';
import { CoreModule } from './core.module.ts';
import { GamesModule } from './games/games.module.ts';
import type { GameRegistry } from './games/registry.ts';
import type { BatcherCore } from './ports.ts';
import { BATCHER_CORE, CLOCK, CONFIG, DELIVERY_FAILURES, GAME_REGISTRY, LOG_ERROR } from './tokens.ts';
import type { DeliveryFailures } from './webhook/failures.ts';
import { WebhookModule } from './webhook/webhook.module.ts';

/** How long requests under way may take once no new ones are accepted. */
const DRAIN_MS = 10_000;

/** The configuration `loadConfig` gave; nothing else reads the environment. */
@Global()
@Module({})
class ConfigModule {
  static forRoot(config: Config, logError: (error: unknown) => void): DynamicModule {
    const providers = [
      { provide: CONFIG, useValue: config },
      { provide: CLOCK, useValue: Date.now },
      { provide: LOG_ERROR, useValue: logError },
    ];
    return { module: ConfigModule, providers, exports: providers };
  }
}

/** Requests are drained first, then the core saves its state, then the databases close. */
@Injectable()
class Shutdown implements BeforeApplicationShutdown, OnApplicationShutdown {
  private readonly http: HttpAdapterHost;
  private readonly core: BatcherCore;
  private readonly registry: GameRegistry | null;
  private readonly failures: DeliveryFailures | null;

  constructor(
    @Inject(HttpAdapterHost) http: HttpAdapterHost,
    @Inject(BATCHER_CORE) core: BatcherCore,
    @Inject(GAME_REGISTRY) registry: GameRegistry | null,
    @Inject(DELIVERY_FAILURES) failures: DeliveryFailures | null,
  ) {
    this.http = http;
    this.core = core;
    this.registry = registry;
    this.failures = failures;
  }

  beforeApplicationShutdown(): void {
    const server = this.http.httpAdapter.getHttpServer() as Server;
    setTimeout(() => server.closeAllConnections(), DRAIN_MS).unref();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.core.stop();
    this.registry?.close();
    this.failures?.close();
  }
}

@Global()
@Module({})
export class AppModule {
  static forRoot(config: Config, logError: (error: unknown) => void): DynamicModule {
    const configuration = ConfigModule.forRoot(config, logError);
    return {
      module: AppModule,
      imports: [configuration, GamesModule, CoreModule, WebhookModule],
      providers: [Shutdown],
      exports: [configuration, GamesModule, CoreModule, WebhookModule],
    };
  }
}
