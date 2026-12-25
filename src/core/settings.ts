// What the core is configured with, and the contract files it loads. The environment is read
// in src/config.ts only.

import { readFileSync } from 'node:fs';

import { loadBatcherScript, type BatcherScript, type Blueprint, type ContractParams } from './contract.ts';
import type { Signer } from './keys.ts';
import { BATCH_SIZE } from './select.ts';

export interface CoreConfig {
  nodeUrl: string;
  nodeToken: string;
  l1Url: string;
  l1Key: string;
  l1RequestsPerSecond: number;
  batcher: Signer;
  operator: string;
  depositFee: bigint;
  maxDeposit: bigint;
  /** Fee wallet: below this no deposit is taken, and below the other the operator is warned. */
  pauseBelow: bigint;
  warnBelow: bigint;
  /** The same for the node's own wallet, which pays increments and decrements. */
  nodeWalletPauseBelow: bigint;
  nodeWalletWarnBelow: bigint;
  withdrawalsPerDay: number;
  headCollateral: bigint;
  /** Decommits the head may make at once, and how long until it may make one more. */
  withdrawalBurst: number;
  withdrawalRefillMs: number;
  /** A deposit the head has not taken this long after its activation is stalled. */
  depositStallMs: number;
  /** From the upper bound of a batch to the deadline of its deposit. */
  depositWindowMs: number;
  /** Blocks on top of a transaction before its job is closed. */
  confirmationBlocks: number;
  scriptReference?: string;
  dataDir: string;
  blueprintPath: string;
  contractParamsPath: string;
}

/**
 * The most a deposit fee this service asks can be, but for a higher one the environment sets: the
 * console sets no more, and a fee read from the chain above it creates no debt.
 */
export const MAX_FEE = 10_000_000n;

/** 10 ADA and the fees of a full batch, which may all have to be given back. */
export const defaultPauseBelow = (fee: bigint): bigint => 10_000_000n + BigInt(BATCH_SIZE) * fee;

export function loadContract(paths: { blueprintPath: string; contractParamsPath: string }): BatcherScript {
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as unknown;
  return loadBatcherScript(read(paths.blueprintPath) as Blueprint, read(paths.contractParamsPath) as ContractParams);
}
