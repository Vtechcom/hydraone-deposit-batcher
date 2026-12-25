// The parts of the running service, and the order in which they are stopped. host.ts makes one
// of these from the configuration, and another one when the connection settings change.

import { Global, Inject, Injectable, Module, type DynamicModule, type OnApplicationShutdown } from '@nestjs/common';
import type { Config } from './config.ts';
import { ConsoleBackendModule, type HostParts } from './console.module.ts';
import { CoreModule } from './core.module.ts';
import { GamesModule } from './games/games.module.ts';
import type { GameRegistry } from './games/registry.ts';
import type { ConsoleCore } from './ports.ts';
import {
  BATCHER_CORE,
  CLOCK,
  CONFIG,
  DELIVERY_FAILURES,
  GAME_REGISTRY,
  HOST,
  LOG_ERROR,
  REDACT,
  SETTING_WARNINGS,
} from './tokens.ts';
import type { DeliveryFailures } from './webhook/failures.ts';
import { WebhookModule } from './webhook/webhook.module.ts';

/** What host.ts gives the application beside its configuration. */
export interface Platform {
  logError: (error: unknown) => void;
  /** Takes the secrets out of a text that goes to the log or the history. */
  redact: (text: string) => string;
  host: HostParts;
}

/** The configuration in use; nothing else reads the environment. */
@Global()
@Module({})
class ConfigModule {
  static forRoot(config: Config, { logError, redact, host }: Platform): DynamicModule {
    const providers = [
      { provide: CONFIG, useValue: config },
      { provide: CLOCK, useValue: Date.now },
      { provide: LOG_ERROR, useValue: logError },
      { provide: REDACT, useValue: redact },
      { provide: HOST, useValue: host },
      { provide: SETTING_WARNINGS, useValue: () => host.warnings },
    ];
    return { module: ConfigModule, providers, exports: providers };
  }
}

/** Requests are drained first (host.ts), then the core saves its state, then the databases close. */
@Injectable()
class Shutdown implements OnApplicationShutdown {
  private readonly core: ConsoleCore;
  private readonly registry: GameRegistry | null;
  private readonly failures: DeliveryFailures | null;

  constructor(
    @Inject(BATCHER_CORE) core: ConsoleCore,
    @Inject(GAME_REGISTRY) registry: GameRegistry | null,
    @Inject(DELIVERY_FAILURES) failures: DeliveryFailures | null,
  ) {
    this.core = core;
    this.registry = registry;
    this.failures = failures;
  }

  async onApplicationShutdown(): Promise<void> {
    await this.core.stop();
    this.core.close();
    this.registry?.close();
    this.failures?.close();
  }
}

@Global()
@Module({})
export class AppModule {
  static forRoot(config: Config, platform: Platform): DynamicModule {
    const configuration = ConfigModule.forRoot(config, platform);
    return {
      module: AppModule,
      imports: [configuration, GamesModule, CoreModule, WebhookModule, ConsoleBackendModule],
      providers: [Shutdown],
      exports: [configuration, GamesModule, CoreModule, WebhookModule, ConsoleBackendModule],
    };
  }
}
