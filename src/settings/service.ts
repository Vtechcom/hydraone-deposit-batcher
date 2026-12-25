// What the console does with settings: show them, try the connection ones, and save. A live
// setting is written into the configuration between two cycles; a connection setting is stored
// and the application is then made again from what is stored (host.ts).

import type { Change, Check, Setting, SettingGroup, Text } from '../console/contract.ts';
import {
  ConfigError,
  createRedactor,
  loadConfig,
  readFile,
  webOrigin,
  type Config,
  type ReadSecretFile,
} from '../config.ts';
import { MAX_FEE } from '../core/settings.ts';
import { HttpError, unavailable } from '../http/respond.ts';
import type { ConsoleCore, Page } from '../ports.ts';
import {
  addressKey,
  allowedOrigins,
  DEFINITIONS,
  GROUPS,
  isSealed,
  ORIGIN_BOUND,
  SENT_TO,
  type Definition,
} from './catalog.ts';
import type { Checks, HeadCheck } from './check.ts';
import type { NewChange, SettingsDatabase, StoredRow } from './database.ts';
import { effectiveEnv, type Env, type Values } from './resolve.ts';
import type { Cipher } from './secrets.ts';

export type Changes = Record<string, string | null>;

/** A restart asked for: what was newly stored, and how to take it back if it cannot start. */
export interface Restart {
  names: string[];
  undo(): void;
}

export interface SettingsDeps {
  env: Env;
  database: SettingsDatabase;
  cipher: Cipher;
  /** The configuration in use. A live change is written into it. */
  config: Config;
  /** The stored values in use. */
  stored: Values;
  core: ConsoleCore;
  checks: Checks;
  redact: (text: string) => string;
  /** As new secrets are saved, so that none reaches a log. */
  learn: (config: Config) => void;
  restart: (restart: Restart) => void;
  /** What the start left out; an entry goes when its setting is saved again. */
  warnings: Text[];
  readSecretFile?: ReadSecretFile;
}

const MAX_VALUE = 4096;
const GROUP_IDS: SettingGroup['id'][] = ['limits', 'pace', 'connection', 'readonly'];
/** Without what an address may carry beside where it points. */
export function maskUrl(value: string): string {
  if (!URL.canParse(value)) return value;
  const url = new URL(value);
  if (!url.username && !url.password && !url.search && !url.hash) return value;
  const who = url.username || url.password ? '***@' : '';
  return `${url.protocol}//${who}${url.host}${url.pathname}${url.search ? '?***' : ''}`;
}

const invalid = (fields: Record<string, string>) =>
  new HttpError(400, 'INVALID', 'Some values cannot be used.', {}, { fields });

interface Plan {
  candidate: Config;
  /** The stored values the candidate is made of. */
  next: Map<string, string>;
  /** Names whose row is written or removed. */
  writes: Map<string, string | null>;
  connectionChanged: boolean;
  headChanged: boolean;
}

export class Settings {
  readonly #deps: SettingsDeps;
  #stored: Values;
  /** One save at a time. */
  #saving: Promise<unknown> = Promise.resolve();
  #restarting = false;

  constructor(deps: SettingsDeps) {
    this.#deps = deps;
    this.#stored = deps.stored;
  }

  view(): { groups: SettingGroup[]; ignoresStored: boolean } {
    const changedAt = this.#deps.database.changedAt();
    const rows = new Set(this.#deps.database.rows().map((row) => row.name));
    const groups = GROUP_IDS.map((id) => ({
      id,
      settings: DEFINITIONS.filter((d) => d.group === id).map((d) =>
        this.#setting(d, changedAt.get(d.name) ?? null, rows.has(d.name) && !this.#stored.has(d.name)),
      ),
    }));
    return { groups, ignoresStored: this.#deps.config.ignoreStored };
  }

  #setting(definition: Definition, changedAt: number | null, leftOut: boolean): Setting {
    const { env, config } = this.#deps;
    const { name, type, applies, min, max } = definition;
    const value = definition.read(config);
    const shown = (v: string | null) => (v === null || type === 'secret' ? null : type === 'url' ? maskUrl(v) : v);
    const fromEnv = env[name]?.trim() || undefined;
    const envSet = fromEnv !== undefined || Boolean(env[`${name}_FILE`]?.trim());
    const fallback = definition.fallback?.(config) ?? null;
    let environment: string | null;
    // What the environment has of a read-only setting is what is in use; never the key itself.
    if (applies === 'never') environment = shown(value);
    else environment = shown(envSet ? (fromEnv ?? null) : fallback);
    return {
      name,
      type,
      value: shown(value),
      isSet: value !== null,
      source: this.#stored.has(name) ? 'stored' : envSet ? 'environment' : 'default',
      environment,
      default: shown(fallback),
      min: min ?? null,
      max: max ?? null,
      changedAt,
      applies,
      ...(ORIGIN_BOUND.includes(name) && { origins: allowedOrigins(env, name, config.consoleOrigins) }),
      ...(leftOut && { leftOut }),
    };
  }

  changes(before: number | undefined, limit: number): Page<Change> {
    return this.#deps.database.changes(before, limit);
  }

  /** What saving these would give, or the fields that are wrong. */
  #plan(changes: Changes): Plan {
    const { env, config, database, readSecretFile = readFile } = this.#deps;
    const fields: Record<string, string> = {};
    const next = new Map(this.#stored);
    const writes = new Map<string, string | null>();
    const rows = new Set(database.rows().map((r) => r.name));
    for (const [name, raw] of Object.entries(changes)) {
      const definition = DEFINITIONS.find((d) => d.name === name);
      if (!definition) fields[name] = 'This is not a setting the console knows.';
      else if (definition.applies === 'never') fields[name] = `${name} can only be changed with the environment variable.`;
      else if (raw === null) {
        next.delete(name);
        if (rows.has(name)) writes.set(name, null);
      } else {
        const value = raw.trim();
        const url = definition.type === 'url' && URL.canParse(value) ? new URL(value) : null;
        if (config.ignoreStored) fields[name] = 'Stored settings are left out while SETTINGS_FROM_ENV is set.';
        else if (!value) fields[name] = 'Enter a value, or send null to go back to the environment.';
        else if (value.length > MAX_VALUE) fields[name] = 'This value is too long.';
        else if (definition.type === 'url' && value.includes('***')) {
          fields[name] = 'This is the masked form. Enter the whole address.';
        } else if (url?.hash) fields[name] = `${name} must not have a part after #.`;
        else {
          next.set(name, value);
          if (this.#stored.get(name) !== value) writes.set(name, value);
        }
      }
    }
    if (Object.keys(fields).length) throw invalid(fields);

    // A partner that the start left out goes with the save: it would otherwise come back at the
    // next start beside what is saved now, an old address with a new secret sent to it.
    if (!config.ignoreStored) {
      for (const set of [...SENT_TO, ...GROUPS]) {
        if (!set.some((name) => writes.has(name))) continue;
        for (const name of set) if (rows.has(name) && !next.has(name)) writes.set(name, null);
      }
    }

    let candidate: Config;
    try {
      candidate = loadConfig(effectiveEnv(env, next), readSecretFile);
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error;
      for (const problem of error.problems) fields[/^[A-Z0-9_]+/.exec(problem)?.[0] ?? 'changes'] ??= problem;
      throw invalid(fields);
    }
    if (typeof changes['DEPOSIT_FEE_LOVELACE'] === 'string' && candidate.depositFeeLovelace > MAX_FEE) {
      fields['DEPOSIT_FEE_LOVELACE'] = `The console sets a fee of at most ${MAX_FEE} lovelace (10 ADA).`;
    }
    for (const name of ORIGIN_BOUND) {
      const value = next.get(name);
      const allowed = allowedOrigins(env, name, config.consoleOrigins);
      if (value !== undefined && !allowed.includes(webOrigin(value) ?? '')) {
        const where = allowed.length ? `only point at ${allowed.join(', ')}` : 'not be set here yet';
        fields[name] = `${name} may ${where}. Allow another origin with CONSOLE_ALLOWED_ORIGINS in the environment.`;
      }
    }

    const read = (name: string, from: Config) => DEFINITIONS.find((d) => d.name === name)!.read(from);
    // A secret is sent only to the address it was given with, or to that of the environment:
    // otherwise whoever holds the console could have it sent to an address of their own.
    for (const [address, secret] of SENT_TO) {
      const after = addressKey(read(address, candidate));
      if (after === addressKey(env[address])) continue;
      const given = typeof changes[secret] === 'string';
      if (!next.has(secret) || (after !== addressKey(read(address, config)) && !given)) {
        fields[secret] = `Enter ${secret} again: ${address} points somewhere else, and a stored secret is not sent to a new address.`;
      }
    }
    if (Object.keys(fields).length) throw invalid(fields);

    const differs = (name: string) => read(name, candidate) !== read(name, config);
    return {
      candidate,
      next,
      writes,
      connectionChanged: DEFINITIONS.some((d) => d.applies === 'restart' && differs(d.name)),
      headChanged: differs('HYDRA_NODE_URL') || differs('HYDRA_NODE_TOKEN'),
    };
  }

  async #check(candidate: Config): Promise<{ head: HeadCheck; l1: Check }> {
    const { checks, redact } = this.#deps;
    // Only over what this try says: a value typed to be tried must not blank that word in every
    // log and record afterwards.
    const tried = createRedactor();
    tried.learn(candidate);
    const hide = (value: string) => tried.redact(redact(value));
    const [head, l1] = await Promise.all([
      checks.head(candidate.hydra.url, candidate.hydra.token),
      checks.l1(candidate.l1.url, candidate.l1.apiKey),
    ]);
    const clean = <T extends Check>(check: T): T => ({
      ...check,
      text: {
        ...check.text,
        message: hide(check.text.message),
        params: Object.fromEntries(
          Object.entries(check.text.params).map(([k, v]) => [k, typeof v === 'string' ? hide(v) : v]),
        ),
      },
    });
    return { head: clean(head), l1: clean(l1) };
  }

  async test(changes: Changes): Promise<{ head: Check; l1: Check }> {
    const { head, l1 } = await this.#check(this.#plan(changes).candidate);
    return { head: { ok: head.ok, text: head.text }, l1 };
  }

  save(changes: Changes): Promise<{ applied: 'live' | 'restart' }> {
    const saved = this.#saving.then(() => this.#save(changes));
    this.#saving = saved.catch(() => {});
    return saved;
  }

  async #save(changes: Changes): Promise<{ applied: 'live' | 'restart' }> {
    const { core, config, database, cipher, restart } = this.#deps;
    if (this.#restarting || !core.isActive()) throw unavailable();
    const plan = this.#plan(changes);
    const { candidate, writes } = plan;
    if (!writes.size && !plan.connectionChanged) return { applied: 'live' };

    let headId: string | null = null;
    if (plan.connectionChanged) {
      const { head, l1 } = await this.#check(candidate);
      if (!head.ok || !l1.ok) {
        const checks = { head: { ok: head.ok, text: head.text }, l1 };
        throw new HttpError(422, 'CANNOT_CONNECT', 'The new connection cannot be used.', {}, { checks });
      }
      headId = head.headId;
    }

    const rows = new Map<string, Omit<StoredRow, 'name'> | null>();
    const history: NewChange[] = [];
    for (const [name, value] of writes) {
      const definition = DEFINITIONS.find((d) => d.name === name)!;
      const sealed = isSealed(definition);
      rows.set(name, value === null ? null : { value: sealed ? cipher.seal(name, value) : value, encrypted: sealed });
      const secret = definition.type === 'secret';
      const shown = (from: Config) => {
        const used = definition.read(from);
        return secret || used === null ? null : definition.type === 'url' ? maskUrl(used) : used;
      };
      history.push({ name, from: shown(config), to: shown(candidate), secret });
    }

    // Between two cycles: none starts or ends while this is decided and written.
    await core.betweenCycles(() => {
      if (plan.headChanged) this.#refuseOtherHead(headId);
      this.#deps.learn(candidate);
      const before = new Map(database.rows().map((row) => [row.name, row]));
      database.write(rows, history);
      if (!plan.connectionChanged) {
        Object.assign(config, candidate);
        this.#stored = plan.next;
        // The operator has said again which head it is to be.
        if (writes.has('HYDRA_NODE_URL')) core.holdDeposits(false);
        return;
      }
      this.#restarting = true;
      core.halt();
      restart({
        names: [...writes].filter(([, value]) => value !== null).map(([name]) => name),
        undo: () =>
          database.write(
            new Map([...rows.keys()].map((name) => [name, before.get(name) ?? null])),
            history.map(({ name, from, to, secret }) => ({ name, from: to, to: from, secret })),
          ),
      });
    });

    const { warnings } = this.#deps;
    for (let i = warnings.length - 1; i >= 0; i--) {
      const name = warnings[i]!.params['name'];
      if (typeof name === 'string' ? writes.has(name) : warnings[i]!.code === 'settings-reverted') warnings.splice(i, 1);
    }
    return { applied: plan.connectionChanged ? 'restart' : 'live' };
  }

  #refuseOtherHead(headId: string | null): void {
    const { core } = this.#deps;
    const { head, lastHeadId } = core.snapshot();
    const known = head.id ?? lastHeadId;
    if (headId !== null && headId === known) return;
    const { batches, orders } = core.blockingHeadChange();
    if (batches.length || orders.length) {
      const message = 'This is another head, and batches or orders of the present one are not finished.';
      throw new HttpError(409, 'BATCHES_OPEN', message, {}, { batches, orders });
    }
  }
}
