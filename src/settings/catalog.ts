// The settings the console shows, which of them it can change, and what the service uses of each.
// Anything not here, or marked `never`, can only be changed with the environment variable.

import type { Setting, SettingGroup } from '../console/contract.ts';
import { AMOUNTS, defaultWarnBelow, INTEGERS, webOrigin, type Config } from '../config.ts';
import { loadSigner } from '../core/keys.ts';
import { defaultPauseBelow, MAX_FEE } from '../core/settings.ts';

export interface Definition {
  name: string;
  group: SettingGroup['id'];
  type: Setting['type'];
  applies: Setting['applies'];
  /** What the service uses of it now; null when unset. */
  read(config: Config): string | null;
  /** What it is when neither stored nor set. */
  fallback?(config: Config): string | null;
  min?: string;
  max?: string;
}

/** A secret, or an address that may carry one: encrypted where it is stored. */
export const isSealed = (definition: Definition): boolean => definition.type === 'secret' || definition.type === 'url';

/**
 * Each address whose secret is sent to it. Such a secret goes only to the address it was given
 * with, or to that of the environment.
 */
export const SENT_TO: readonly (readonly [address: string, secret: string])[] = [
  ['HYDRA_NODE_URL', 'HYDRA_NODE_TOKEN'],
  ['L1_API_URL', 'L1_API_KEY'],
];

/**
 * Addresses the console may only point at the origin of the same variable in the environment, or
 * at one of `CONSOLE_ALLOWED_ORIGINS`: whoever holds the console must not have the service believe,
 * or send to, a host of their own.
 */
export const ORIGIN_BOUND: readonly string[] = ['HYDRA_NODE_URL', 'L1_API_URL', 'HYDRAONE_WEBHOOK_URL'];

export function allowedOrigins(env: Record<string, string | undefined>, name: string, listed: readonly string[]): string[] {
  const own = webOrigin(env[name]?.trim() ?? '');
  return [...new Set([...(own === null ? [] : [own]), ...listed])];
}

/** Where a secret goes to: the origin, the path and the query. */
export function addressKey(value: string | null | undefined): string | null {
  const text = value?.trim();
  if (!text) return null;
  const origin = webOrigin(text);
  if (origin === null) return null;
  const { pathname, search } = new URL(text);
  return `${origin}${pathname.replace(/\/+$/, '')}${search}`;
}

/** Variables of which all of a group are there or none. */
export const GROUPS: readonly (readonly string[])[] = [
  ['CONTROL_PLANE_KEY_ID', 'CONTROL_PLANE_SECRET'],
  ['HYDRAONE_WEBHOOK_URL', 'HYDRAONE_WEBHOOK_KEY_ID', 'HYDRAONE_WEBHOOK_SECRET'],
];

type Read = (config: Config) => string | number | bigint | null | undefined;
const text = (read: Read) => (config: Config) => {
  const value = read(config);
  return value === null || value === undefined ? null : String(value);
};

const integer = (
  name: keyof typeof INTEGERS,
  group: Definition['group'],
  type: 'integer' | 'seconds',
  read: Read,
): Definition => {
  const { fallback, min, max } = INTEGERS[name];
  return {
    name,
    group,
    type,
    applies: 'live',
    read: text(read),
    fallback: () => String(fallback),
    min: String(min),
    max: String(max),
  };
};

const lovelace = (name: string, read: Read, fallback: (config: Config) => bigint, min = 0n): Definition => ({
  name,
  group: name === 'HEAD_COLLATERAL_LOVELACE' ? 'pace' : 'limits',
  type: 'lovelace',
  applies: 'live',
  read: text(read),
  fallback: (config) => String(fallback(config)),
  min: String(min),
});

const amount = (name: keyof typeof AMOUNTS, read: Read): Definition =>
  lovelace(name, read, () => AMOUNTS[name].fallback, AMOUNTS[name].min);

const connection = (name: string, type: 'url' | 'text' | 'secret', read: Read): Definition => ({
  name,
  group: 'connection',
  type,
  applies: 'restart',
  read: text(read),
});

const readonly = (name: string, type: 'text' | 'integer', read: Read, fallback?: string): Definition => ({
  name,
  group: 'readonly',
  type,
  applies: 'never',
  read: text(read),
  ...(fallback !== undefined && { fallback: () => fallback }),
});

export const DEFINITIONS: readonly Definition[] = [
  {
    name: 'DEPOSIT_FEE_LOVELACE',
    group: 'limits',
    type: 'lovelace',
    applies: 'live',
    read: text((c) => c.depositFeeLovelace),
    min: '0',
    max: String(MAX_FEE),
  },
  amount('MAX_DEPOSIT_LOVELACE', (c) => c.maxDeposit),
  integer('WITHDRAWALS_PER_DAY', 'limits', 'integer', (c) => c.withdrawalsPerDay),
  lovelace('PAUSE_BELOW_LOVELACE', (c) => c.pauseBelow, (c) => defaultPauseBelow(c.depositFeeLovelace)),
  lovelace('WARN_BELOW_LOVELACE', (c) => c.warnBelow, (c) => defaultWarnBelow(c.pauseBelow)),
  amount('NODE_WALLET_PAUSE_BELOW_LOVELACE', (c) => c.nodeWalletPauseBelow),
  amount('NODE_WALLET_WARN_BELOW_LOVELACE', (c) => c.nodeWalletWarnBelow),

  integer('WITHDRAWAL_BATCHES_BURST', 'pace', 'integer', (c) => c.withdrawalBatchesBurst),
  integer('WITHDRAWAL_BATCH_REFILL_SECONDS', 'pace', 'seconds', (c) => c.withdrawalBatchRefillSeconds),
  integer('DEPOSIT_STALL_SECONDS', 'pace', 'seconds', (c) => c.depositStallSeconds),
  integer('DEPOSIT_WINDOW_SECONDS', 'pace', 'seconds', (c) => c.depositWindowSeconds),
  integer('CONFIRMATION_BLOCKS', 'pace', 'integer', (c) => c.confirmationBlocks),
  amount('HEAD_COLLATERAL_LOVELACE', (c) => c.headCollateral),
  integer('L1_REQUESTS_PER_SECOND', 'pace', 'integer', (c) => c.l1.requestsPerSecond),
  integer('RATE_LIMIT_IP_PER_MINUTE', 'pace', 'integer', (c) => c.rateLimit.ipPerMinute),
  integer('RATE_LIMIT_ADDRESS_PER_MINUTE', 'pace', 'integer', (c) => c.rateLimit.addressPerMinute),

  connection('HYDRA_NODE_URL', 'url', (c) => c.hydra.url),
  connection('HYDRA_NODE_TOKEN', 'secret', (c) => c.hydra.token),
  connection('L1_API_URL', 'url', (c) => c.l1.url),
  connection('L1_API_KEY', 'secret', (c) => c.l1.apiKey),
  connection('CONTROL_PLANE_KEY_ID', 'text', (c) => c.controlPlane?.keyId),
  connection('CONTROL_PLANE_SECRET', 'secret', (c) => c.controlPlane?.secret),
  connection('HYDRAONE_WEBHOOK_URL', 'url', (c) => c.webhook?.url),
  connection('HYDRAONE_WEBHOOK_KEY_ID', 'text', (c) => c.webhook?.keyId),
  connection('HYDRAONE_WEBHOOK_SECRET', 'secret', (c) => c.webhook?.secret),

  // Of the key only the address of its wallet.
  readonly('BATCHER_SIGNING_KEY', 'text', (c) => loadSigner(c.batcherSigningKey, 'BATCHER_SIGNING_KEY').address),
  readonly('OPERATOR_KEY_HASH', 'text', (c) => c.operatorKeyHash),
  readonly('CARDANO_NETWORK', 'text', (c) => c.network),
  readonly('TRUSTED_PROXY_HEADER', 'text', (c) => c.trustedProxyHeader),
  readonly('PORT', 'integer', (c) => c.port, String(INTEGERS.PORT.fallback)),
  readonly('DATA_DIR', 'text', (c) => c.dataDir, './data'),
];
