// Every setting of the service, read once at start (spec §6.1, §9.4). A wrong or missing
// setting stops the process with its name. A value never appears in an error.

import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';

export interface Config {
  port: number;
  dataDir: string;
  production: boolean;
  network: 'preprod';
  hydra: { url: string; token: string };
  l1: { url: string; apiKey: string };
  batcherSigningKey: string;
  operatorKeyHash: string;
  depositFeeLovelace: bigint;
  /** The largest deposit. */
  maxDeposit: bigint;
  /** Below this much in the fee wallet no new deposit is taken. */
  pauseBelow: bigint;
  /** Below this much the operator is warned. */
  warnBelow: bigint;
  /** Withdrawals of one owner in 24 hours. */
  withdrawalsPerDay: number;
  /** `txHash#index` of the reference script; null lets the core find or publish its own. */
  scriptReference: string | null;
  /** Set when this batcher is connected to HydraOne: admin API and per-game deposits. */
  controlPlane: { keyId: string; secret: string } | null;
  webhook: { url: string; keyId: string; secret: string } | null;
  /** Lower case name of the header a proxy in front puts the client address in. */
  trustedProxyHeader: string | null;
  rateLimit: { ipPerMinute: number; addressPerMinute: number };
}

export class ConfigError extends Error {
  constructor(problems: string[]) {
    super(`Configuration error: ${problems.join('; ')}`);
    this.name = 'ConfigError';
  }
}

export type ReadSecretFile = (path: string) => string;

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

/** The forms the core can load: bech32, or hex with or without the CBOR prefix of cardano-cli. */
const SIGNING_KEY = /^(?:(?:5820)?[0-9a-fA-F]{64}|5880[0-9a-fA-F]{256}|ed25519e?_sk1[02-9ac-hj-np-z]+)$/;

export function loadConfig(
  env: Record<string, string | undefined>,
  readSecretFile: ReadSecretFile = (path) => readFileSync(path, 'utf8'),
): Config {
  const problems: string[] = [];

  // An empty variable counts as unset: compose passes `${NAME:-}` as an empty string.
  const optional = (name: string): string | undefined => env[name] || undefined;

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

  const network = required('CARDANO_NETWORK');
  if (network && network !== 'preprod') problems.push('CARDANO_NETWORK must be preprod');

  const hydra = {
    url: url('HYDRA_NODE_URL', required('HYDRA_NODE_URL'), ['ws:', 'wss:', 'http:', 'https:']),
    token: requiredSecret('HYDRA_NODE_TOKEN'),
  };
  const l1 = {
    url: url('L1_API_URL', required('L1_API_URL'), ['http:', 'https:']),
    apiKey: requiredSecret('L1_API_KEY'),
  };
  const batcherSigningKey = requiredSecret('BATCHER_SIGNING_KEY');
  if (batcherSigningKey && !SIGNING_KEY.test(keyText(batcherSigningKey))) {
    problems.push('BATCHER_SIGNING_KEY must be a signing key: bech32, a cardano-cli key file, or hex');
  }
  const operatorKeyHash = matching(
    'OPERATOR_KEY_HASH',
    required('OPERATOR_KEY_HASH'),
    /^[0-9a-f]{56}$/,
    'a key hash: 56 lower case hex characters',
  );
  const fee = matching(
    'DEPOSIT_FEE_LOVELACE',
    required('DEPOSIT_FEE_LOVELACE'),
    /^(0|[1-9]\d{0,11})$/,
    'a whole number of lovelace',
  );

  // The defaults of the core (spec §6). The level that pauses covers 10 ADA and the fees of a
  // full batch of 20, which may all have to be given back.
  const depositFeeLovelace = /^\d+$/.test(fee) ? BigInt(fee) : 0n;
  const pauseBelow = lovelace('PAUSE_BELOW_LOVELACE', 10_000_000n + 20n * depositFeeLovelace);
  const warnBelow = lovelace('WARN_BELOW_LOVELACE', (pauseBelow * 3n) / 2n);
  const reference = matching(
    'SCRIPT_REFERENCE',
    optional('SCRIPT_REFERENCE') ?? '',
    /^[0-9a-f]{64}#(0|[1-9]\d{0,4})$/,
    'txHash#index',
  );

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

  const config: Config = {
    port: integer('PORT', 3000, 1, 65535),
    dataDir: optional('DATA_DIR') ?? './data',
    production: env['NODE_ENV'] === 'production',
    network: 'preprod',
    hydra,
    l1,
    batcherSigningKey,
    operatorKeyHash,
    depositFeeLovelace,
    maxDeposit: lovelace('MAX_DEPOSIT_LOVELACE', 500_000_000n, 3_000_000n),
    pauseBelow,
    warnBelow,
    withdrawalsPerDay: integer('WITHDRAWALS_PER_DAY', 10, 1, 100_000),
    scriptReference: reference || null,
    controlPlane,
    webhook,
    trustedProxyHeader: proxyHeader,
    rateLimit: {
      ipPerMinute: integer('RATE_LIMIT_IP_PER_MINUTE', 300, 1, 100_000),
      addressPerMinute: integer('RATE_LIMIT_ADDRESS_PER_MINUTE', 10, 1, 100_000),
    },
  };

  if (problems.length > 0) throw new ConfigError(problems);
  return config;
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
