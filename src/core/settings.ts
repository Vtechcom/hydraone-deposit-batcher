// The core's settings from the environment (spec §6.1). A missing or wrong one stops the
// service at start and names the variable; its value is never repeated.

import { readFileSync } from 'node:fs';

import { loadBatcherScript, type BatcherScript, type Blueprint, type ContractParams } from './contract.ts';
import { defaultPauseBelow } from './engine/context.ts';
import { loadSigner, type Signer } from './keys.ts';
import { parseRef } from './ledger.ts';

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
  pauseBelow: bigint;
  warnBelow: bigint;
  withdrawalsPerDay: number;
  scriptReference?: string;
  dataDir: string;
  blueprintPath: string;
  contractParamsPath: string;
}

type Env = Record<string, string | undefined>;

export function required(env: Env, name: string): string {
  const value = env[name]?.trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const lovelace = (env: Env, name: string, fallback: bigint): bigint => {
  const value = env[name]?.trim();
  if (!value) return fallback;
  if (!/^\d{1,19}$/.test(value)) throw new Error(`${name} is not a number of lovelace`);
  return BigInt(value);
};

const count = (env: Env, name: string, fallback: number): number => {
  const value = env[name]?.trim();
  if (!value) return fallback;
  if (!/^\d{1,6}$/.test(value) || Number(value) < 1) throw new Error(`${name} is not a positive whole number`);
  return Number(value);
};

const url = (env: Env, name: string, protocols: string[]): string => {
  const value = required(env, name);
  if (!protocols.includes(URL.parse(value)?.protocol ?? '')) {
    throw new Error(`${name} is not a ${protocols.join(' or ')} URL`);
  }
  return value;
};

/** A secret given in the variable itself, or in the file the `_FILE` variable names. */
export function secret(env: Env, name: string): string {
  const direct = env[name]?.trim();
  if (direct) return direct;
  const file = env[`${name}_FILE`]?.trim();
  if (!file) throw new Error(`${name} is not set (or ${name}_FILE)`);
  let text: string;
  try {
    text = readFileSync(file, 'utf8').trim();
  } catch {
    throw new Error(`${name}_FILE cannot be read`);
  }
  if (!text) throw new Error(`${name}_FILE is empty`);
  return text;
}

export const signerFrom = (env: Env, name: string): Signer => loadSigner(secret(env, name), name);

/** The compiled validator and the parameters it is deployed with. */
export const contractPaths = (env: Env) => ({
  blueprintPath: env['BATCHER_BLUEPRINT']?.trim() || 'contracts/plutus.json',
  contractParamsPath: env['BATCHER_PARAMS']?.trim() || 'contracts/preprod.json',
});

export function loadContract(paths: { blueprintPath: string; contractParamsPath: string }): BatcherScript {
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as unknown;
  return loadBatcherScript(read(paths.blueprintPath) as Blueprint, read(paths.contractParamsPath) as ContractParams);
}

export function preprodOnly(env: Env): void {
  if (required(env, 'CARDANO_NETWORK') !== 'preprod') throw new Error('CARDANO_NETWORK must be preprod');
}

export function readCoreConfig(env: Env): CoreConfig {
  preprodOnly(env);
  const operator = required(env, 'OPERATOR_KEY_HASH').toLowerCase();
  if (!/^[0-9a-f]{56}$/.test(operator)) throw new Error('OPERATOR_KEY_HASH is not a key hash (56 hex characters)');
  const batcher = signerFrom(env, 'BATCHER_SIGNING_KEY');
  if (batcher.keyHash === operator) {
    throw new Error('OPERATOR_KEY_HASH is the batcher key: the operator key must not be on the server');
  }
  const depositFee = lovelace(env, 'DEPOSIT_FEE_LOVELACE', 1_500_000n);
  const pauseBelow = lovelace(env, 'PAUSE_BELOW_LOVELACE', defaultPauseBelow(depositFee));
  const scriptReference = env['SCRIPT_REFERENCE']?.trim();
  if (scriptReference) {
    try {
      parseRef(scriptReference);
    } catch {
      throw new Error('SCRIPT_REFERENCE is not txHash#index');
    }
  }
  return {
    nodeUrl: url(env, 'HYDRA_NODE_URL', ['http:', 'https:', 'ws:', 'wss:']),
    nodeToken: secret(env, 'HYDRA_NODE_TOKEN'),
    l1Url: url(env, 'L1_API_URL', ['http:', 'https:']),
    l1Key: secret(env, 'L1_API_KEY'),
    l1RequestsPerSecond: count(env, 'L1_REQUESTS_PER_SECOND', 4),
    batcher,
    operator,
    depositFee,
    maxDeposit: lovelace(env, 'MAX_DEPOSIT_LOVELACE', 500_000_000n),
    pauseBelow,
    warnBelow: lovelace(env, 'WARN_BELOW_LOVELACE', (pauseBelow * 3n) / 2n),
    withdrawalsPerDay: count(env, 'WITHDRAWALS_PER_DAY', 10),
    ...(scriptReference && { scriptReference }),
    dataDir: env['DATA_DIR']?.trim() || 'data',
    ...contractPaths(env),
  };
}
