// The core, assembled. The HTTP side calls `createBatcherCore` and then `start()`.

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { ConsoleCore, GameGate } from '../ports.ts';
import { createBlockfrost } from './chain/blockfrost.ts';
import type { Log } from './engine/context.ts';
import { createHeadClient } from './head/client.ts';
import { History } from './history.ts';
import { Service } from './service.ts';
import { loadContract, type CoreConfig } from './settings.ts';
import { Store } from './store.ts';

export type { CoreConfig } from './settings.ts';
export type { Log } from './engine/context.ts';

/**
 * `config` may be a view over settings that change: it is read each time and never copied.
 * `redact` takes the secrets out of what the history keeps.
 */
export function createBatcherCore(
  config: CoreConfig,
  gate: GameGate,
  log?: Log,
  redact?: (text: string) => string,
): ConsoleCore {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const store = new Store(join(config.dataDir, 'batcher.db'));
  return new Service({
    chain: createBlockfrost({
      url: config.l1Url,
      key: config.l1Key,
      requestsPerSecond: () => config.l1RequestsPerSecond,
    }),
    head: createHeadClient({ url: config.nodeUrl, token: config.nodeToken }),
    store,
    history: new History(store, redact),
    script: loadContract(config),
    batcher: config.batcher,
    settings: config,
    gate,
    ...(log && { log }),
  });
}
