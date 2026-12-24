// The JSON of the APIs, field by field, so that nothing the core adds later leaves by accident.
// Lovelace is a decimal string; a time is an ISO 8601 string.

import type {
  BatcherInfo,
  BuiltDeposit,
  BuiltTransaction,
  GameStats,
  OperatorStatus,
  Transfer,
} from '../ports.ts';

const time = (millis: number) => new Date(millis).toISOString();

export const infoJson = (info: BatcherInfo) => ({
  network: info.network,
  headId: info.headId,
  scriptAddress: info.scriptAddress,
  batcher: info.batcher,
  operator: info.operator,
  depositFee: String(info.depositFee),
  minDeposit: String(info.minDeposit),
  maxDeposit: String(info.maxDeposit),
  minWithdrawal: String(info.minWithdrawal),
  depositWaitSeconds: info.depositWaitSeconds,
  withdrawalWaitSeconds: info.withdrawalWaitSeconds,
  paused: info.paused,
});

export const builtJson = (built: BuiltTransaction) => ({
  txCbor: built.txCbor,
  txId: built.txId,
  expiresAt: time(built.expiresAt),
});

export const depositJson = (built: BuiltDeposit) => ({
  ...builtJson(built),
  amount: String(built.amount),
  fee: String(built.fee),
  total: String(built.total),
});

export const transferJson = (transfer: Transfer) => ({
  txId: transfer.txId,
  kind: transfer.kind,
  status: transfer.status,
  amount: String(transfer.amount),
  fee: String(transfer.fee),
  ref: transfer.ref,
  address: transfer.address,
  createdAt: time(transfer.createdAt),
  updatedAt: time(transfer.updatedAt),
});

/** The shape the portal reads: counts are numbers, sums are strings. */
export const statsJson = (stats: GameStats) => ({
  deposits: { count: stats.deposits, totalLovelace: String(stats.depositedLovelace) },
  withdrawals: { count: stats.withdrawals, totalLovelace: String(stats.withdrawnLovelace) },
  pending: stats.pending,
  returned: stats.returned,
});

const optionalLovelace = (value: bigint | null) => (value === null ? null : String(value));

export const statusJson = (status: OperatorStatus) => ({
  headStatus: status.headStatus,
  feeWalletLovelace: optionalLovelace(status.feeWalletLovelace),
  feeFundLovelace: optionalLovelace(status.feeFundLovelace),
  runningBatch: status.runningBatch && {
    kind: status.runningBatch.kind,
    txId: status.runningBatch.txId,
    orders: status.runningBatch.orders,
    since: time(status.runningBatch.since),
  },
  // The portal shows these as a list of strings.
  warnings: status.warnings.map((warning) => `${warning.code}: ${warning.message}`),
});
