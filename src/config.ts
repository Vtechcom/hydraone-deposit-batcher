// Every setting of the service, read once at start (spec §6.1, §9.4). A wrong or missing
// setting stops the process with its name. A value never appears in an error.

import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { loadSigner } from './core/keys.ts';
import { MIN_DEPOSIT } from './core/select.ts';
import { defaultPauseBelow, type CoreConfig } from './core/settings.ts';

export interface Config {
  port: number;
  dataDir: string;
  network: 'preprod';
  hydra: { url: string; token: string };
  l1: { url: string; apiKey: string; requestsPerSecond: number };
  batcherSigningKey: string;
  operatorKeyHash: string;
  depositFeeLovelace: bigint;
  /** The largest deposit. */
  maxDeposit: bigint;
  /** Below this much in the fee wallet no new deposit is taken. */
  pauseBelow: bigint;
  /** Below this much the operator is warned. */
  warnBelow: bigint;
  /** The same for the node's own wallet, which pays increments and decrements. */
  nodeWalletPauseBelow: bigint;
  nodeWalletWarnBelow: bigint;
  /** Withdrawals of one owner in 24 hours. */
  withdrawalsPerDay: number;
  /** The batcher's own collateral, which the service puts into the head; 0 turns that off. */
  headCollateral: bigint;
  /** Decommits the head may make at once, and how long until it may make one more. */
  withdrawalBatchesBurst: number;
  withdrawalBatchRefillSeconds: number;
  /** A deposit batch the head has not taken this long after its activation is stalled. */
  depositStallSeconds: number;
  /** From the upper bound of a batch to the deadline of its deposit. */
  depositWindowSeconds: number;
  /** Blocks on top of a transaction before it is taken for settled. */
  confirmationBlocks: number;
  /** `txHash#index` of the reference script; null lets the core find or publish its own. */
  scriptReference: string | null;
  /** The compiled validator and its parameters. */
  blueprintPath: string;
  contractParamsPath: string;
  /** Set when this batcher is connected to HydraOne: admin API and per-game deposits. */
  controlPlane: { keyId: string; secret: string } | null;
  webhook: { url: string; keyId: string; secret: string } | null;
  /** Lower case name of the header a proxy in front puts the client address in. */
  trustedProxyHeader: string | null;
  rateLimit: { ipPerMinute: number; addressPerMinute: number };
  /** Swagger at /docs. */
  docs: boolean;
}

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`Configuration error: ${problems.join('; ')}`);
    this.name = 'ConfigError';
  }
}

export type ReadSecretFile = (path: string) => string;
type Env = Record<string, string | undefined>;

/** The forms of a signing key are those `loadSigner` takes; this checks by loading. */
const keyProblem = (text: string, name: string): string | null => {
  try {
    loadSigner(text, name);
    return null;
  } catch (error) {
    return (error as Error).message;
  }
};

/** The key itself, also when it came as the JSON key file of cardano-cli. */
function keyText(text: string): string {
  const value = text.trim();
  if (!value.startsWith('{')) return value;
  try {
    return String((JSON.parse(value) as { cborHex?: unknown }).cborHex);
  } catch {
    return value;
  }
}

/** Reads variables and collects what is wrong with them, by name. */
function reader(env: Env, readSecretFile: ReadSecretFile) {
  const problems: string[] = [];

  // An empty variable counts as unset: compose passes `${NAME:-}` as an empty string.
  const optional = (name: string): string | undefined => env[name]?.trim() || undefined;

  const required = (name: string): string => {
    const value = optional(name);
    if (value === undefined) problems.push(`${name} is missing`);
    return value ?? '';
  };

  /** From `NAME`, or from the file `NAME_FILE` points at. */
  const secret = (name: string): string | undefined => {
    const direct = optional(name);
    const file = optional(`${name}_FILE`);
    if (file === undefined) return direct;
    if (direct !== undefined) {
      problems.push(`${name} and ${name}_FILE are both set; set one`);
      return direct;
    }
    try {
      const value = readSecretFile(file).trim();
      if (value) return value;
      problems.push(`${name}_FILE points at an empty file`);
    } catch {
      problems.push(`${name}_FILE cannot be read`);
    }
    return '';
  };

  const requiredSecret = (name: string): string => {
    const value = secret(name);
    if (value === undefined) problems.push(`${name} is missing (or ${name}_FILE)`);
    return value ?? '';
  };

  const signingKey = (name: string): string => {
    const value = requiredSecret(name);
    const problem = value ? keyProblem(value, name) : null;
    if (problem) problems.push(problem);
    return value;
  };

  const matching = (name: string, value: string, pattern: RegExp, expected: string): string => {
    if (value && !pattern.test(value)) problems.push(`${name} must be ${expected}`);
    return value;
  };

  const url = (name: string, value: string, schemes: string[]): string => {
    if (!value) return value;
    const parsed = URL.canParse(value) ? new URL(value) : null;
    if (!parsed || !schemes.includes(parsed.protocol)) {
      problems.push(`${name} must be a URL starting with ${schemes.map((s) => `${s}//`).join(' or ')}`);
    }
    return value;
  };

  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const value = optional(name);
    if (value === undefined) return fallback;
    const number = /^\d{1,9}$/.test(value) ? Number(value) : NaN;
    if (number >= min && number <= max) return number;
    problems.push(`${name} must be a whole number from ${min} to ${max}`);
    return fallback;
  };

  const lovelace = (name: string, fallback: bigint, min = 0n): bigint => {
    const value = optional(name);
    if (value === undefined) return fallback;
    const amount = /^(0|[1-9]\d{0,17})$/.test(value) ? BigInt(value) : -1n;
    if (amount >= min) return amount;
    problems.push(`${name} must be a whole number of lovelace, at least ${min}`);
    return fallback;
  };

  // ---- what the service and the operator's command both need

  const network = (): 'preprod' => {
    const value = required('CARDANO_NETWORK');
    if (value && value !== 'preprod') problems.push('CARDANO_NETWORK must be preprod');
    return 'preprod';
  };

  const l1 = () => ({
    url: url('L1_API_URL', required('L1_API_URL'), ['http:', 'https:']),
    apiKey: requiredSecret('L1_API_KEY'),
    requestsPerSecond: integer('L1_REQUESTS_PER_SECOND', 4, 1, 1000),
  });

  /** The compiled validator and the parameters it is deployed with. */
  const contract = () => ({
    blueprintPath: optional('BATCHER_BLUEPRINT') ?? 'contracts/plutus.json',
    contractParamsPath: optional('BATCHER_PARAMS') ?? 'contracts/preprod.json',
  });

  const check = <T>(config: T): T => {
    if (problems.length > 0) throw new ConfigError(problems);
    return config;
  };

  return {
    problems,
    optional,
    required,
    requiredSecret,
    signingKey,
    matching,
    url,
    integer,
    lovelace,
    network,
    l1,
    contract,
    check,
  };
}

const readFile: ReadSecretFile = (path) => readFileSync(path, 'utf8');

export function loadConfig(env: Env, readSecretFile: ReadSecretFile = readFile): Config {
  const read = reader(env, readSecretFile);
  const { problems, optional, required, requiredSecret, matching, url, integer, lovelace } = read;

  const network = read.network();
  const hydra = {
    url: url('HYDRA_NODE_URL', required('HYDRA_NODE_URL'), ['ws:', 'wss:', 'http:', 'https:']),
    token: requiredSecret('HYDRA_NODE_TOKEN'),
  };
  const l1 = read.l1();
  const batcherSigningKey = read.signingKey('BATCHER_SIGNING_KEY');
  const operatorKeyHash = matching(
    'OPERATOR_KEY_HASH',
    required('OPERATOR_KEY_HASH'),
    /^[0-9a-f]{56}$/,
    'a key hash: 56 lower case hex characters',
  );
  if (operatorKeyHash && batcherSigningKey && !keyProblem(batcherSigningKey, 'BATCHER_SIGNING_KEY')) {
    if (loadSigner(batcherSigningKey, 'BATCHER_SIGNING_KEY').keyHash === operatorKeyHash) {
      problems.push('OPERATOR_KEY_HASH is the batcher key: the operator key must not be on the server');
    }
  }
  const fee = matching(
    'DEPOSIT_FEE_LOVELACE',
    required('DEPOSIT_FEE_LOVELACE'),
    /^(0|[1-9]\d{0,11})$/,
    'a whole number of lovelace',
  );

  // The level that pauses covers 10 ADA and the fees of a full batch, which may all have to be
  // given back (spec §6).
  const depositFeeLovelace = /^\d+$/.test(fee) ? BigInt(fee) : 0n;
  const pauseBelow = lovelace('PAUSE_BELOW_LOVELACE', defaultPauseBelow(depositFeeLovelace));
  const warnBelow = lovelace('WARN_BELOW_LOVELACE', (pauseBelow * 3n) / 2n);
  const reference = matching(
    'SCRIPT_REFERENCE',
    optional('SCRIPT_REFERENCE') ?? '',
    /^[0-9a-f]{64}#(0|[1-9]\d{0,4})$/,
    'txHash#index',
  );

  // Less than the smallest deposit would be an order no batch takes.
  const headCollateral = lovelace('HEAD_COLLATERAL_LOVELACE', 3_000_000n);
  if (headCollateral !== 0n && headCollateral < MIN_DEPOSIT) {
    problems.push(`HEAD_COLLATERAL_LOVELACE must be 0 or at least ${MIN_DEPOSIT}`);
  }

  /** A group of settings is either absent or complete. */
  const group = <T>(names: string[], build: () => T): T | null =>
    names.some((name) => optional(name) ?? optional(`${name}_FILE`)) ? build() : null;

  const sharedSecret = (name: string): string => {
    const value = requiredSecret(name);
    if (value && value.length < 16) problems.push(`${name} must have at least 16 characters`);
    return value;
  };
  const keyId = (name: string): string =>
    matching(name, required(name), /^[A-Za-z0-9._-]{1,64}$/, '1 to 64 letters, digits, ".", "_" or "-"');

  const controlPlane = group(['CONTROL_PLANE_KEY_ID', 'CONTROL_PLANE_SECRET'], () => ({
    keyId: keyId('CONTROL_PLANE_KEY_ID'),
    secret: sharedSecret('CONTROL_PLANE_SECRET'),
  }));

  const webhook = group(['HYDRAONE_WEBHOOK_URL', 'HYDRAONE_WEBHOOK_KEY_ID', 'HYDRAONE_WEBHOOK_SECRET'], () => {
    const target = url('HYDRAONE_WEBHOOK_URL', required('HYDRAONE_WEBHOOK_URL'), ['http:', 'https:']);
    // Events name players and amounts: over plain HTTP only to this machine.
    if (URL.canParse(target)) {
      const { protocol, hostname } = new URL(target);
      if (protocol === 'http:' && !isLoopback(hostname)) {
        problems.push('HYDRAONE_WEBHOOK_URL must use https://');
      }
    }
    return { url: target, keyId: keyId('HYDRAONE_WEBHOOK_KEY_ID'), secret: sharedSecret('HYDRAONE_WEBHOOK_SECRET') };
  });

  // `none`, and not an empty value, to trust nothing: compose fills an empty one with its default.
  const header = optional('TRUSTED_PROXY_HEADER')?.toLowerCase();
  const proxyHeader = header === undefined || header === 'none' ? null : header;
  if (proxyHeader !== null && !/^[a-z0-9-]{1,64}$/.test(proxyHeader)) {
    problems.push('TRUSTED_PROXY_HEADER must be a header name');
  }

  // Off in production unless asked for.
  const docs = matching('SWAGGER_ENABLED', optional('SWAGGER_ENABLED') ?? '', /^(true|false)$/, 'true or false');

  return read.check({
    port: integer('PORT', 3000, 1, 65535),
    docs: docs ? docs === 'true' : optional('NODE_ENV') !== 'production',
    dataDir: optional('DATA_DIR') ?? './data',
    network,
    hydra,
    l1,
    batcherSigningKey,
    operatorKeyHash,
    depositFeeLovelace,
    maxDeposit: lovelace('MAX_DEPOSIT_LOVELACE', 500_000_000n, 3_000_000n),
    pauseBelow,
    warnBelow,
    nodeWalletPauseBelow: lovelace('NODE_WALLET_PAUSE_BELOW_LOVELACE', 10_000_000n),
    nodeWalletWarnBelow: lovelace('NODE_WALLET_WARN_BELOW_LOVELACE', 30_000_000n),
    withdrawalsPerDay: integer('WITHDRAWALS_PER_DAY', 10, 1, 100_000),
    headCollateral,
    withdrawalBatchesBurst: integer('WITHDRAWAL_BATCHES_BURST', 6, 1, 1000),
    withdrawalBatchRefillSeconds: integer('WITHDRAWAL_BATCH_REFILL_SECONDS', 300, 1, 86_400),
    depositStallSeconds: integer('DEPOSIT_STALL_SECONDS', 600, 60, 86_400),
    depositWindowSeconds: integer('DEPOSIT_WINDOW_SECONDS', 3600, 60, 7000),
    confirmationBlocks: integer('CONFIRMATION_BLOCKS', 3, 0, 1000),
    scriptReference: reference || null,
    ...read.contract(),
    controlPlane,
    webhook,
    trustedProxyHeader: proxyHeader,
    rateLimit: {
      ipPerMinute: integer('RATE_LIMIT_IP_PER_MINUTE', 300, 1, 100_000),
      addressPerMinute: integer('RATE_LIMIT_ADDRESS_PER_MINUTE', 10, 1, 100_000),
    },
  });
}

/** What `fees collect` needs on the operator's machine (spec §4.2). */
export function loadOperatorConfig(env: Env, readSecretFile: ReadSecretFile = readFile) {
  const read = reader(env, readSecretFile);
  read.network();
  return read.check({
    l1: read.l1(),
    operatorSigningKey: read.signingKey('OPERATOR_SIGNING_KEY'),
    ...read.contract(),
  });
}

/** The part of the configuration the core runs on. */
export function coreConfig(config: Config): CoreConfig {
  return {
    nodeUrl: config.hydra.url,
    nodeToken: config.hydra.token,
    l1Url: config.l1.url,
    l1Key: config.l1.apiKey,
    l1RequestsPerSecond: config.l1.requestsPerSecond,
    batcher: loadSigner(config.batcherSigningKey, 'BATCHER_SIGNING_KEY'),
    operator: config.operatorKeyHash,
    depositFee: config.depositFeeLovelace,
    maxDeposit: config.maxDeposit,
    pauseBelow: config.pauseBelow,
    warnBelow: config.warnBelow,
    nodeWalletPauseBelow: config.nodeWalletPauseBelow,
    nodeWalletWarnBelow: config.nodeWalletWarnBelow,
    withdrawalsPerDay: config.withdrawalsPerDay,
    headCollateral: config.headCollateral,
    withdrawalBurst: config.withdrawalBatchesBurst,
    withdrawalRefillMs: config.withdrawalBatchRefillSeconds * 1000,
    depositStallMs: config.depositStallSeconds * 1000,
    depositWindowMs: config.depositWindowSeconds * 1000,
    confirmationBlocks: config.confirmationBlocks,
    ...(config.scriptReference !== null && { scriptReference: config.scriptReference }),
    dataDir: config.dataDir,
    blueprintPath: config.blueprintPath,
    contractParamsPath: config.contractParamsPath,
  };
}

/** `hostname` as `URL` gives it. */
const isLoopback = (hostname: string) =>
  hostname === 'localhost' || hostname === '[::1]' || (isIP(hostname) === 4 && hostname.startsWith('127.'));

/** What is allowed but should be known, said once at start. Variable names only. */
export function startNotices(config: Config): string[] {
  const urls = [
    ['HYDRA_NODE_URL', config.hydra.url],
    ['L1_API_URL', config.l1.url],
  ] as const;
  return urls
    .filter(([, value]) => {
      const { protocol, hostname } = new URL(value);
      return (protocol === 'ws:' || protocol === 'http:') && !isLoopback(hostname);
    })
    .map(
      ([name]) =>
        `${name} has no TLS: its key and traffic cross the network in the clear. Use it only on a network you trust, such as one Docker network.`,
    );
}

/** Removes the secrets of the configuration from a text that goes to the log. */
export function redactor(config: Config): (text: string) => string {
  const secrets = [
    config.hydra.token,
    config.hydra.url,
    config.l1.apiKey,
    config.l1.url,
    config.batcherSigningKey,
    keyText(config.batcherSigningKey),
    keyText(config.batcherSigningKey).replace(/^58(20|80)/, ''),
    config.controlPlane?.secret,
    config.webhook?.secret,
    config.webhook?.url,
  ]
    .filter((value): value is string => value !== undefined && value.length >= 6)
    // Longest first, so that a secret inside another does not leave the rest of it.
    .sort((a, b) => b.length - a.length);
  return (text) => secrets.reduce((out, value) => out.replaceAll(value, '[redacted]'), text);
}
