// Every setting of the service and the check of it (spec §6.1, §9.4). A wrong or missing setting
// stops the start with its name. A value never appears in an error. The console's stored values
// are checked by the same code, put on top of the environment (settings/resolve.ts).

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
  /** The console at /admin; null leaves it off. */
  admin: { password: string } | null;
  /** Every value stored on the console is left out. */
  ignoreStored: boolean;
  /** Origins the console may point at beside those of the environment. */
  consoleOrigins: string[];
}

/** The origin of an address, with `ws` and `wss` counted as `http` and `https`; null when it has none. */
export function webOrigin(value: string): string | null {
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  const protocol = url.protocol === 'ws:' ? 'http:' : url.protocol === 'wss:' ? 'https:' : url.protocol;
  return protocol === 'http:' || protocol === 'https:' ? `${protocol}//${url.host}` : null;
}

/** `CONSOLE_ALLOWED_ORIGINS`: origins separated by commas, with TLS unless they are of this machine. */
export function parseAllowedOrigins(text: string | undefined): { origins: string[]; wrong: boolean } {
  const origins: string[] = [];
  let wrong = false;
  for (const entry of (text ?? '').split(',').map((part) => part.trim())) {
    if (!entry) continue;
    const origin = webOrigin(entry);
    const url = origin === null ? null : new URL(entry);
    const bare = url !== null && url.pathname === '/' && !url.search && !url.hash && !url.username && !url.password;
    if (bare && (origin!.startsWith('https:') || isLoopback(url.hostname))) origins.push(origin!);
    else wrong = true;
  }
  return { origins, wrong };
}

/** The numbers with a default: what `loadConfig` takes, and what the console shows. */
export const INTEGERS = {
  PORT: { fallback: 3000, min: 1, max: 65535 },
  L1_REQUESTS_PER_SECOND: { fallback: 4, min: 1, max: 1000 },
  WITHDRAWALS_PER_DAY: { fallback: 10, min: 1, max: 100_000 },
  WITHDRAWAL_BATCHES_BURST: { fallback: 6, min: 1, max: 1000 },
  WITHDRAWAL_BATCH_REFILL_SECONDS: { fallback: 300, min: 1, max: 86_400 },
  DEPOSIT_STALL_SECONDS: { fallback: 600, min: 60, max: 86_400 },
  DEPOSIT_WINDOW_SECONDS: { fallback: 3600, min: 60, max: 7000 },
  CONFIRMATION_BLOCKS: { fallback: 3, min: 0, max: 1000 },
  RATE_LIMIT_IP_PER_MINUTE: { fallback: 300, min: 1, max: 100_000 },
  RATE_LIMIT_ADDRESS_PER_MINUTE: { fallback: 10, min: 1, max: 100_000 },
} as const;

export const AMOUNTS = {
  MAX_DEPOSIT_LOVELACE: { fallback: 500_000_000n, min: 3_000_000n },
  NODE_WALLET_PAUSE_BELOW_LOVELACE: { fallback: 10_000_000n, min: 0n },
  NODE_WALLET_WARN_BELOW_LOVELACE: { fallback: 30_000_000n, min: 0n },
  HEAD_COLLATERAL_LOVELACE: { fallback: 3_000_000n, min: 0n },
} as const;

export const defaultWarnBelow = (pauseBelow: bigint): bigint => (pauseBelow * 3n) / 2n;

export class ConfigError extends Error {
  /** Each starts with the name of the variable it is about. */
  readonly problems: string[];

  constructor(problems: string[]) {
    super(`Configuration error: ${problems.join('; ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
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

  const integer = (name: keyof typeof INTEGERS): number => {
    const { fallback, min, max } = INTEGERS[name];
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
    requestsPerSecond: integer('L1_REQUESTS_PER_SECOND'),
  });

  /** A group of amounts with a default. */
  const amount = (name: keyof typeof AMOUNTS): bigint => lovelace(name, AMOUNTS[name].fallback, AMOUNTS[name].min);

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
    secret,
    requiredSecret,
    signingKey,
    matching,
    url,
    integer,
    lovelace,
    amount,
    network,
    l1,
    contract,
    check,
  };
}

export const readFile: ReadSecretFile = (path) => readFileSync(path, 'utf8');

export function loadConfig(env: Env, readSecretFile: ReadSecretFile = readFile): Config {
  const read = reader(env, readSecretFile);
  const { problems, optional, required, requiredSecret, matching, url, integer, lovelace, amount } = read;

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
  const warnBelow = lovelace('WARN_BELOW_LOVELACE', defaultWarnBelow(pauseBelow));
  const reference = matching(
    'SCRIPT_REFERENCE',
    optional('SCRIPT_REFERENCE') ?? '',
    /^[0-9a-f]{64}#(0|[1-9]\d{0,4})$/,
    'txHash#index',
  );

  // Less than the smallest deposit would be an order no batch takes.
  const headCollateral = amount('HEAD_COLLATERAL_LOVELACE');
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

  // The console is off unless it has a password.
  const password = read.secret('ADMIN_PASSWORD');
  if (password !== undefined && password !== '' && password.length < 16) {
    problems.push('ADMIN_PASSWORD must have at least 16 characters');
  }
  const fromEnv = matching(
    'SETTINGS_FROM_ENV',
    optional('SETTINGS_FROM_ENV') ?? '',
    /^(true|false)$/,
    'true or false',
  );

  const allowed = parseAllowedOrigins(optional('CONSOLE_ALLOWED_ORIGINS'));
  if (allowed.wrong) {
    problems.push(
      'CONSOLE_ALLOWED_ORIGINS must list origins such as https://node.example.com, separated by commas: no path, and http:// or ws:// only for this machine',
    );
  }

  // Off in production unless asked for.
  const docs = matching('SWAGGER_ENABLED', optional('SWAGGER_ENABLED') ?? '', /^(true|false)$/, 'true or false');

  return read.check({
    admin: password ? { password } : null,
    ignoreStored: fromEnv === 'true',
    consoleOrigins: allowed.origins,
    port: integer('PORT'),
    docs: docs ? docs === 'true' : optional('NODE_ENV') !== 'production',
    dataDir: optional('DATA_DIR') ?? './data',
    network,
    hydra,
    l1,
    batcherSigningKey,
    operatorKeyHash,
    depositFeeLovelace,
    maxDeposit: amount('MAX_DEPOSIT_LOVELACE'),
    pauseBelow,
    warnBelow,
    nodeWalletPauseBelow: amount('NODE_WALLET_PAUSE_BELOW_LOVELACE'),
    nodeWalletWarnBelow: amount('NODE_WALLET_WARN_BELOW_LOVELACE'),
    withdrawalsPerDay: integer('WITHDRAWALS_PER_DAY'),
    headCollateral,
    withdrawalBatchesBurst: integer('WITHDRAWAL_BATCHES_BURST'),
    withdrawalBatchRefillSeconds: integer('WITHDRAWAL_BATCH_REFILL_SECONDS'),
    depositStallSeconds: integer('DEPOSIT_STALL_SECONDS'),
    depositWindowSeconds: integer('DEPOSIT_WINDOW_SECONDS'),
    confirmationBlocks: integer('CONFIRMATION_BLOCKS'),
    scriptReference: reference || null,
    ...read.contract(),
    controlPlane,
    webhook,
    trustedProxyHeader: proxyHeader,
    rateLimit: {
      ipPerMinute: integer('RATE_LIMIT_IP_PER_MINUTE'),
      addressPerMinute: integer('RATE_LIMIT_ADDRESS_PER_MINUTE'),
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

/**
 * The part of the configuration the core runs on. A view and not a copy: each value is read from
 * `config` when it is asked for, so that a setting changed while running takes hold.
 */
export function coreConfig(config: Config): CoreConfig {
  const batcher = loadSigner(config.batcherSigningKey, 'BATCHER_SIGNING_KEY');
  return {
    batcher,
    get nodeUrl() {
      return config.hydra.url;
    },
    get nodeToken() {
      return config.hydra.token;
    },
    get l1Url() {
      return config.l1.url;
    },
    get l1Key() {
      return config.l1.apiKey;
    },
    get l1RequestsPerSecond() {
      return config.l1.requestsPerSecond;
    },
    get operator() {
      return config.operatorKeyHash;
    },
    get depositFee() {
      return config.depositFeeLovelace;
    },
    get maxDeposit() {
      return config.maxDeposit;
    },
    get pauseBelow() {
      return config.pauseBelow;
    },
    get warnBelow() {
      return config.warnBelow;
    },
    get nodeWalletPauseBelow() {
      return config.nodeWalletPauseBelow;
    },
    get nodeWalletWarnBelow() {
      return config.nodeWalletWarnBelow;
    },
    get withdrawalsPerDay() {
      return config.withdrawalsPerDay;
    },
    get headCollateral() {
      return config.headCollateral;
    },
    get withdrawalBurst() {
      return config.withdrawalBatchesBurst;
    },
    get withdrawalRefillMs() {
      return config.withdrawalBatchRefillSeconds * 1000;
    },
    get depositStallMs() {
      return config.depositStallSeconds * 1000;
    },
    get depositWindowMs() {
      return config.depositWindowSeconds * 1000;
    },
    get confirmationBlocks() {
      return config.confirmationBlocks;
    },
    ...(config.scriptReference !== null && { scriptReference: config.scriptReference }),
    dataDir: config.dataDir,
    blueprintPath: config.blueprintPath,
    contractParamsPath: config.contractParamsPath,
  };
}

/** `hostname` as `URL` gives it. */
export const isLoopback = (hostname: string) =>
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

/** What of a configuration must not reach a log, an answer or the history. */
function secretsOf(config: Config): (string | undefined)[] {
  return [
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
    config.admin?.password,
  ];
}

export interface Redactor {
  redact: (text: string) => string;
  /** More to take out; what was learned before stays so. */
  learn: (config: Config) => void;
}

export function createRedactor(): Redactor {
  const known = new Set<string>();
  let secrets: string[] = [];
  const learnValues = (values: readonly (string | undefined)[]) => {
    for (const value of values) if (value !== undefined && value.length >= 6) known.add(value);
    // Longest first, so that a secret inside another does not leave the rest of it.
    secrets = [...known].sort((a, b) => b.length - a.length);
  };
  return {
    redact: (text) => secrets.reduce((out, value) => out.replaceAll(value, '[redacted]'), text),
    learn: (config) => learnValues(secretsOf(config)),
  };
}

/** Removes the secrets of the configuration from a text that goes to the log. */
export function redactor(config: Config): (text: string) => string {
  const { redact, learn } = createRedactor();
  learn(config);
  return redact;
}
