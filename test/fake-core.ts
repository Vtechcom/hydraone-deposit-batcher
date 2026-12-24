// A `BatcherCore` for tests: it records what it was asked and asks `GameGate` as the core does.

import {
  BatcherError,
  type BatcherCore,
  type GameGate,
  type Transfer,
  type TransferEvent,
} from '../src/ports.ts';

export const ADDRESS = `addr_test1${'q'.repeat(50)}`;
export const OTHER_ADDRESS = `addr_test1${'p'.repeat(50)}`;
export const TX = 'ab'.repeat(32);

export const TRANSFER: Transfer = {
  txId: TX,
  kind: 'deposit',
  status: 'waiting',
  amount: 5_000_000n,
  fee: 1_500_000n,
  ref: `${TX}#0`,
  address: ADDRESS,
  game: 'demo-game',
  createdAt: Date.UTC(2027, 0, 1),
  updatedAt: Date.UTC(2027, 0, 1, 0, 1),
};

export interface FakeCore extends BatcherCore {
  calls: [string, unknown][];
  active: boolean;
  /** Thrown by every operation while set. */
  failure: Error | null;
  events: (TransferEvent & { retryAt: number | null; delivered: boolean })[];
}

export function createFakeCore(gate: GameGate = { mayDeposit: async () => true }, now = () => Date.now()): FakeCore {
  const core: FakeCore = {
    calls: [],
    active: true,
    failure: null,
    events: [],
    async start() {},
    async stop() {},
    isActive: () => core.active,
    async info() {
      record('info', null);
      return {
        network: 'preprod',
        headId: 'head',
        scriptAddress: 'addr_test1script',
        batcher: '11'.repeat(28),
        operator: '22'.repeat(28),
        depositFee: 1_500_000n,
        minDeposit: 3_000_000n,
        maxDeposit: 1_000_000_000n,
        minWithdrawal: 1_500_000n,
        depositWaitSeconds: 300,
        withdrawalWaitSeconds: 60,
        paused: false,
      };
    },
    async buildDeposit(request) {
      record('buildDeposit', request);
      if (!(await gate.mayDeposit({ game: request.game ?? null, origin: request.origin ?? null }))) {
        throw new BatcherError('GAME_NOT_ENABLED', 'Deposits are not available for this game.');
      }
      return {
        txCbor: '84a0',
        txId: TX,
        expiresAt: Date.UTC(2027, 0, 1),
        amount: request.amount,
        fee: 1_500_000n,
        total: request.amount + 1_500_000n,
      };
    },
    async buildWithdrawal(request) {
      record('buildWithdrawal', request);
      return { txCbor: '84a0', txId: TX, expiresAt: Date.UTC(2027, 0, 1) };
    },
    async buildRefund(request) {
      record('buildRefund', request);
      return { txCbor: '84a0', txId: TX, expiresAt: Date.UTC(2027, 0, 1) };
    },
    async submit(request) {
      record('submit', request);
      return { txId: request.txId };
    },
    async transfer(txId) {
      record('transfer', txId);
      return txId === TX ? TRANSFER : null;
    },
    async transfers(address) {
      record('transfers', address);
      return [TRANSFER];
    },
    async gameStats(game) {
      record('gameStats', game);
      return {
        deposits: 3,
        withdrawals: 1,
        depositedLovelace: 15_000_000n,
        withdrawnLovelace: 2_000_000n,
        pending: 1,
        returned: 0,
      };
    },
    async operatorStatus() {
      record('operatorStatus', null);
      return {
        headStatus: 'Open',
        feeWalletLovelace: 200_000_000n,
        feeFundLovelace: null,
        runningBatch: { kind: 'deposit', txId: TX, orders: 2, since: Date.UTC(2027, 0, 1) },
        warnings: [{ code: 'LOW_FEE_WALLET', message: 'The fee wallet is low.' }],
      };
    },
    async pendingEvents(limit) {
      return core.events
        .filter((event) => !event.delivered && event.retryAt !== null && event.retryAt <= now())
        .slice(0, limit)
        .map((event) => ({ ...event }));
    },
    async markEventDelivered(id) {
      for (const event of core.events) if (event.id === id) event.delivered = true;
    },
    async markEventFailed(id, retryAt) {
      for (const event of core.events) {
        if (event.id === id) Object.assign(event, { retryAt, attempts: event.attempts + 1 });
      }
    },
  };

  function record(name: string, value: unknown): void {
    if (core.failure) throw core.failure;
    core.calls.push([name, value]);
  }

  return core;
}
