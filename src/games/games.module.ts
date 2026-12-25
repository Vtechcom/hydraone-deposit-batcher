import { join } from 'node:path';
import { Global, Module } from '@nestjs/common';
import type { Config } from '../config.ts';
import { CONFIG, GAME_GATE, GAME_REGISTRY } from '../tokens.ts';
import { createGameGate, openGameRegistry, type GameRegistry } from './registry.ts';

/** The games registry and the `GameGate` over it; both allow everything without the HydraOne connection. */
@Global()
@Module({
  providers: [
    {
      provide: GAME_REGISTRY,
      inject: [CONFIG],
      useFactory: (config: Config) => (config.controlPlane ? openGameRegistry(join(config.dataDir, 'games.db')) : null),
    },
    {
      provide: GAME_GATE,
      inject: [GAME_REGISTRY],
      useFactory: (registry: GameRegistry | null) => createGameGate(registry),
    },
  ],
  exports: [GAME_REGISTRY, GAME_GATE],
})
export class GamesModule {}
