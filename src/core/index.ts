// The core, assembled. The HTTP side calls `createBatcherCore` and then `start()`.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { BatcherCore, GameGate } from '../ports.ts';
import { createBlockfrost } from './chain/blockfrost.ts';
import type { Log } from './engine/context.ts';
import { createHeadClient } from './head/client.ts';
import { Service } from './service.ts';
import { loadContract, type CoreConfig } from './settings.ts';
import { Store } from './store.ts';

export { readCoreConfig, type CoreConfig } from './settings.ts';
export type { Log } from './engine/context.ts';

export function createBatcherCore(config: CoreConfig, gate: GameGate, log?: Log): BatcherCore {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  return new Service({
    chain: createBlockfrost({
      url: config.l1Url,
      key: config.l1Key,
      requestsPerSecond: config.l1RequestsPerSecond,
    }),
    head: createHeadClient({ url: config.nodeUrl, token: config.nodeToken }),
    store: new Store(join(config.dataDir, 'batcher.db')),
    script: loadContract(config),
    batcher: config.batcher,
    settings: config,
    gate,
    ...(log && { log }),
  });
}
