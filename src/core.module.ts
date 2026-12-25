// The batching core behind its token. The core itself knows nothing of the framework.

import { Global, Module } from '@nestjs/common';
import { coreConfig, type Config } from './config.ts';
import { createBatcherCore } from './core/index.ts';
import type { GameGate } from './ports.ts';
import { BATCHER_CORE, CONFIG, GAME_GATE, REDACT } from './tokens.ts';

@Global()
@Module({
  providers: [
    {
      provide: BATCHER_CORE,
      inject: [CONFIG, GAME_GATE, REDACT],
      useFactory: (config: Config, gate: GameGate, redact: (text: string) => string) =>
        createBatcherCore(
          coreConfig(config),
          gate,
          (level, event, fields) =>
            console[level === 'info' ? 'log' : 'warn'](redact(JSON.stringify({ level, event, ...fields }))),
          redact,
        ),
    },
  ],
  exports: [BATCHER_CORE],
})
export class CoreModule {}
