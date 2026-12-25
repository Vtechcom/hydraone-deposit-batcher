// What the service is configured with: the stored values on top of the environment, checked by
// the code that checks the environment. A stored value that would stop the start is left out
// with a warning, so that no save on the console keeps the service down.

import type { Text } from '../console/contract.ts';
import {
  ConfigError,
  loadConfig,
  parseAllowedOrigins,
  readFile,
  webOrigin,
  type Config,
  type ReadSecretFile,
} from '../config.ts';
import { text } from '../core/record.ts';
import { addressKey, allowedOrigins, GROUPS, isSealed, DEFINITIONS, ORIGIN_BOUND, SENT_TO } from './catalog.ts';
import type { StoredRow } from './database.ts';
import type { Cipher } from './secrets.ts';

export type Env = Record<string, string | undefined>;
export type Values = ReadonlyMap<string, string>;

export interface Resolved {
  config: Config;
  /** The stored values in use. */
  stored: Values;
  warnings: Text[];
}

/** The environment with the values on top. A value replaces the file that had it, too. */
export function effectiveEnv(env: Env, values: Values): Env {
  const out: Env = { ...env };
  for (const [name, value] of values) {
    delete out[`${name}_FILE`];
    out[name] = value;
  }
  return out;
}

/**
 * Addresses of `values` that would be sent a secret of the environment: an address other than the
 * environment's is used only with a secret stored for it.
 */
export function addressesWithoutSecret(env: Env, values: Values): { address: string; secret: string }[] {
  return SENT_TO.flatMap(([address, secret]) => {
    const value = values.get(address);
    if (value === undefined || values.has(secret) || addressKey(value) === addressKey(env[address])) return [];
    return [{ address, secret }];
  });
}

/**
 * Whether a saved address of the head is there and not in use: the service then talks to another
 * head than the operator chose, and takes no new deposit until that address is saved or removed.
 * Not so with SETTINGS_FROM_ENV, which is the operator's own choice.
 */
export const headLeftOut = ({ config, stored }: Resolved, rows: readonly StoredRow[]): boolean =>
  !config.ignoreStored && !stored.has('HYDRA_NODE_URL') && rows.some((row) => row.name === 'HYDRA_NODE_URL');

export function openRows(rows: readonly StoredRow[], cipher: Cipher | null): { values: Map<string, string>; warnings: Text[] } {
  const values = new Map<string, string>();
  const warnings: Text[] = [];
  for (const row of rows) {
    const known = DEFINITIONS.find((d) => d.name === row.name && d.applies !== 'never');
    if (!known) continue;
    // What should be sealed and is not was not written by this service.
    const value = row.encrypted ? (cipher?.open(row.name, row.value) ?? null) : isSealed(known) ? null : row.value;
    if (value !== null) values.set(row.name, value);
    else {
      const message = `The stored value of ${row.name} cannot be read and counts as not stored. Was the signing key changed?`;
      warnings.push(text('setting-unreadable', message, { name: row.name }));
    }
  }
  return { values, warnings };
}

export function resolve(
  env: Env,
  rows: readonly StoredRow[],
  cipher: Cipher | null,
  readSecretFile: ReadSecretFile = readFile,
): Resolved {
  if (env['SETTINGS_FROM_ENV']?.trim() === 'true') {
    const config = loadConfig(env, readSecretFile);
    const warnings = rows.length
      ? [text('settings-from-env', 'SETTINGS_FROM_ENV is set: every stored setting is left out.')]
      : [];
    return { config, stored: new Map(), warnings };
  }

  const { values, warnings } = openRows(rows, cipher);
  const ignore = (name: string) => {
    if (!values.delete(name)) return;
    const message = `The stored value of ${name} would stop the start and is left out.`;
    warnings.push(text('setting-ignored', message, { name }));
  };
  const listed = parseAllowedOrigins(env['CONSOLE_ALLOWED_ORIGINS']).origins;
  for (const name of ORIGIN_BOUND) {
    const value = values.get(name);
    if (value === undefined || allowedOrigins(env, name, listed).includes(webOrigin(value) ?? '')) continue;
    values.delete(name);
    const message = `The stored ${name} is left out: its origin is neither that of the environment nor in CONSOLE_ALLOWED_ORIGINS.`;
    warnings.push(text('setting-origin-refused', message, { name }));
  }
  for (;;) {
    for (const { address, secret } of addressesWithoutSecret(env, values)) {
      values.delete(address);
      const message = `The stored ${address} is left out: there is no stored ${secret} for it, and that of the environment is only sent to its own address.`;
      warnings.push(text('setting-without-secret', message, { name: address, secret }));
    }
    try {
      return { config: loadConfig(effectiveEnv(env, values), readSecretFile), stored: values, warnings };
    } catch (error) {
      if (!(error instanceof ConfigError) || !values.size) throw error;
      const named = error.problems.map((problem) => /^[A-Z0-9_]+/.exec(problem)?.[0] ?? '');
      const suspects = named.flatMap((name) => GROUPS.find((group) => group.includes(name)) ?? [name]);
      const bad = [...values.keys()].filter((name) => suspects.includes(name));
      // Nothing stored is named: then none of it can be trusted to start with.
      for (const name of bad.length ? bad : [...values.keys()]) ignore(name);
    }
  }
}
