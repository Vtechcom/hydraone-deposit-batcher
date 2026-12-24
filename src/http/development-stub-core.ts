// DEVELOPMENT STUB. NOT A BATCHER. It stands where the batching core belongs, so that the HTTP
// side and the deployment can be run before the core is there: it talks to no chain and no head,
// moves no money and builds no transaction. It refuses to start in production.

import type { Config } from '../config.ts';
import { BatcherError, type BatcherCore, type GameGate } from '../ports.ts';

export function createDevelopmentStubCore(
  config: Pick<Config, 'production' | 'operatorKeyHash' | 'depositFeeLovelace' | 'maxDeposit'>,
  gate: GameGate,
): BatcherCore {
  if (config.production) {
    throw new Error('This build has only the development stub as its core. It does not start with NODE_ENV=production.');
  }

  const nothing = (): never => {
    throw new BatcherError('UNAVAILABLE', 'This is a development stub. It builds and sends no transactions.');
  };
  let active = false;

  return {
    async start() {
      active = true;
    },
    async stop() {
      active = false;
    },
    isActive: () => active,
    info: async () => ({
      network: 'preprod',
      headId: 'development-stub',
      scriptAddress: 'development-stub',
      batcher: '0'.repeat(56),
      operator: config.operatorKeyHash,
      depositFee: config.depositFeeLovelace,
      minDeposit: 3_000_000n,
      maxDeposit: config.maxDeposit,
      minWithdrawal: 1_500_000n,
      depositWaitSeconds: 0,
      withdrawalWaitSeconds: 0,
      paused: true,
    }),
    async buildDeposit({ game, origin }) {
      if (!(await gate.mayDeposit({ game: game ?? null, origin: origin ?? null }))) {
        throw new BatcherError('GAME_NOT_ENABLED', 'Deposits are not available for this game.');
      }
      return nothing();
    },
    buildWithdrawal: async () => nothing(),
    buildRefund: async () => nothing(),
    submit: async () => nothing(),
    transfer: async () => null,
    transfers: async () => [],
    gameStats: async () => ({
      deposits: 0,
      withdrawals: 0,
      depositedLovelace: 0n,
      withdrawnLovelace: 0n,
      pending: 0,
      returned: 0,
    }),
    operatorStatus: async () => ({
      headStatus: 'Unreachable',
      feeWalletLovelace: null,
      feeFundLovelace: null,
      runningBatch: null,
      warnings: [{ code: 'DEVELOPMENT_STUB', message: 'No batching core is running.' }],
    }),
    pendingEvents: async () => [],
    markEventDelivered: async () => {},
    markEventFailed: async () => {},
  };
}
