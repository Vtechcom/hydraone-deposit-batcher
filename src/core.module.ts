// The batching core behind its token. The core itself knows nothing of the framework.

import { Global, Module } from '@nestjs/common';
import { coreConfig, redactor, type Config } from './config.ts';
import { createBatcherCore } from './core/index.ts';
import type { GameGate } from './ports.ts';
import { BATCHER_CORE, CONFIG, GAME_GATE } from './tokens.ts';

@Global()
@Module({
  providers: [
    {
      provide: BATCHER_CORE,
      inject: [CONFIG, GAME_GATE],
      useFactory: (config: Config, gate: GameGate) => {
        const redact = redactor(config);
        return createBatcherCore(coreConfig(config), gate, (level, event, fields) =>
          console[level === 'info' ? 'log' : 'warn'](redact(JSON.stringify({ level, event, ...fields }))),
        );
      },
    },
  ],
  exports: [BATCHER_CORE],
})
export class CoreModule {}
