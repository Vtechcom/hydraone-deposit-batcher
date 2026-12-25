import { describe, expect, it } from 'vitest';
import { coreConfig, loadConfig, loadOperatorConfig, redactor, startNotices } from '../src/config.ts';
import { loadSigner } from '../src/core/keys.ts';
import { C } from '../src/core/ledger.ts';

const VALID = {
  CARDANO_NETWORK: 'preprod',
  HYDRA_NODE_URL: 'wss://node.example.com/socket',
  HYDRA_NODE_TOKEN: 'node-token-value',
  L1_API_URL: 'https://l1.example.com/api/v0',
  L1_API_KEY: 'l1-key-value',
  BATCHER_SIGNING_KEY: `5820${'ab'.repeat(32)}`,
  OPERATOR_KEY_HASH: 'cd'.repeat(28),
  DEPOSIT_FEE_LOVELACE: '1500000',
};

const HYDRAONE = {
  CONTROL_PLANE_KEY_ID: 'control-plane',
  CONTROL_PLANE_SECRET: 'control-plane-secret',
  HYDRAONE_WEBHOOK_URL: 'https://api.example.com/v1/webhooks/deposit-system',
  HYDRAONE_WEBHOOK_KEY_ID: 'batcher',
  HYDRAONE_WEBHOOK_SECRET: 'webhook-secret-value',
};

const problemOf = (env: Record<string, string>, files: Record<string, string> = {}) => {
  try {
    loadConfig(env, (path) => {
      const content = files[path];
      if (content === undefined) throw new Error(`ENOENT ${path}`);
      return content;
    });
    return '';
  } catch (error) {
    return (error as Error).message;
  }
};

describe('configuration', () => {
  it('stands alone with the variables of the service, and takes HydraOne’s as two whole groups', () => {
    const alone = loadConfig({ ...VALID, CONTROL_PLANE_KEY_ID: '', HYDRAONE_WEBHOOK_URL: '' });
    expect(alone).toMatchObject({ controlPlane: null, webhook: null, port: 3000, depositFeeLovelace: 1_500_000n });
    expect(loadConfig({ ...VALID, TRUSTED_PROXY_HEADER: 'none' }).trustedProxyHeader).toBeNull();
    const connected = loadConfig({ ...VALID, ...HYDRAONE });
    expect(connected.controlPlane).toEqual({ keyId: 'control-plane', secret: 'control-plane-secret' });
    expect(connected.webhook?.url).toBe(HYDRAONE.HYDRAONE_WEBHOOK_URL);
    expect(problemOf({ ...VALID, CONTROL_PLANE_SECRET: HYDRAONE.CONTROL_PLANE_SECRET })).toContain(
      'CONTROL_PLANE_KEY_ID is missing',
    );
    expect(problemOf({ ...VALID, HYDRAONE_WEBHOOK_URL: HYDRAONE.HYDRAONE_WEBHOOK_URL })).toContain(
      'HYDRAONE_WEBHOOK_SECRET is missing',
    );
  });

  it('names every missing variable', () => {
    const message = problemOf({});
    for (const name of Object.keys(VALID)) expect(message).toContain(name);
  });

  it('takes the forms of a signing key the core can load', () => {
    const forms = [
      'ab'.repeat(32),
      `5880${'ab'.repeat(128)}`,
      C.PrivateKey.from_normal_bytes(Buffer.from('ab'.repeat(32), 'hex')).to_bech32(),
      JSON.stringify({ type: 'PaymentSigningKeyShelley_ed25519', cborHex: `5820${'ab'.repeat(32)}` }),
    ];
    for (const key of forms) expect(problemOf({ ...VALID, BATCHER_SIGNING_KEY: key })).toBe('');
  });

  it('names a wrong variable and never its value', () => {
    const wrong = {
      CARDANO_NETWORK: 'mainnet',
      HYDRA_NODE_URL: 'ftp://user:pass@node.example.com',
      L1_API_URL: 'not a url secret-in-url',
      BATCHER_SIGNING_KEY: 'addr_sk-something-else',
      OPERATOR_KEY_HASH: 'CD'.repeat(28),
      DEPOSIT_FEE_LOVELACE: '1.5',
      CONTROL_PLANE_SECRET: 'short',
      HYDRAONE_WEBHOOK_URL: 'http://api.example.com/hook',
      PORT: '99999',
      TRUSTED_PROXY_HEADER: 'X Forwarded',
    };
    const message = problemOf({ ...VALID, ...HYDRAONE, ...wrong });
    for (const [name, value] of Object.entries(wrong)) {
      expect(message).toContain(name);
      expect(message.toLowerCase()).not.toContain(value.toLowerCase());
    }
  });

  it('reads a secret from a file, and names only the variable when that fails', () => {
    const env = { ...VALID, BATCHER_SIGNING_KEY: '', BATCHER_SIGNING_KEY_FILE: '/run/secrets/key' };
    const read = () => `${'ef'.repeat(32)}\n`;
    expect(loadConfig(env, read).batcherSigningKey).toBe('ef'.repeat(32));

    const missing = problemOf(env);
    expect(missing).toContain('BATCHER_SIGNING_KEY_FILE cannot be read');
    expect(missing).not.toContain('/run/secrets');
    expect(problemOf(env, { '/run/secrets/key': '\n' })).toContain('BATCHER_SIGNING_KEY_FILE points at an empty file');
    expect(problemOf({ ...VALID, L1_API_KEY_FILE: '/x' })).toContain('L1_API_KEY and L1_API_KEY_FILE are both set');
  });

  it('has the limits of the core by default, the pause level following the fee', () => {
    expect(loadConfig(VALID)).toMatchObject({
      maxDeposit: 500_000_000n,
      pauseBelow: 40_000_000n,
      warnBelow: 60_000_000n,
      withdrawalsPerDay: 10,
      scriptReference: null,
    });
    expect(loadConfig({ ...VALID, DEPOSIT_FEE_LOVELACE: '2000000' })).toMatchObject({
      pauseBelow: 50_000_000n,
      warnBelow: 75_000_000n,
    });
    const set = {
      MAX_DEPOSIT_LOVELACE: '100000000',
      PAUSE_BELOW_LOVELACE: '20000000',
      WITHDRAWALS_PER_DAY: '3',
      SCRIPT_REFERENCE: `${'ab'.repeat(32)}#0`,
    };
    expect(loadConfig({ ...VALID, ...set })).toMatchObject({
      maxDeposit: 100_000_000n,
      pauseBelow: 20_000_000n,
      warnBelow: 30_000_000n,
      withdrawalsPerDay: 3,
      scriptReference: set.SCRIPT_REFERENCE,
    });
    const wrong = {
      MAX_DEPOSIT_LOVELACE: '2999999',
      PAUSE_BELOW_LOVELACE: '-1',
      WARN_BELOW_LOVELACE: '1.5',
      WITHDRAWALS_PER_DAY: '0',
      SCRIPT_REFERENCE: 'ab#0',
    };
    const message = problemOf({ ...VALID, ...wrong });
    for (const name of Object.keys(wrong)) expect(message).toContain(name);
  });

  it('says by name which connection has no TLS to another machine', () => {
    const notices = (changes: Record<string, string>) => startNotices(loadConfig({ ...VALID, ...changes }));
    expect(notices({})).toEqual([]);
    expect(notices({ HYDRA_NODE_URL: 'ws://127.0.0.1:4001', L1_API_URL: 'http://localhost:3100' })).toEqual([]);
    const plain = notices({ HYDRA_NODE_URL: 'ws://hydra-node:4001', L1_API_URL: 'http://127.example.com/api' });
    expect(plain).toHaveLength(2);
    expect(plain[0]).toMatch(/^HYDRA_NODE_URL has no TLS/);
    expect(plain[1]).toMatch(/^L1_API_URL has no TLS/);
    expect(plain.join()).not.toMatch(/hydra-node|127\.example/);
  });

  it('refuses the batcher key as operator: that key stays off the server', () => {
    const own = loadSigner(VALID.BATCHER_SIGNING_KEY, 'key').keyHash;
    expect(problemOf({ ...VALID, OPERATOR_KEY_HASH: own })).toContain('operator key must not be on the server');
  });

  it('hands the core its settings, and the operator only what the command needs', () => {
    const set = { WITHDRAWAL_BATCHES_BURST: '3', WITHDRAWAL_BATCH_REFILL_SECONDS: '60' };
    expect(coreConfig(loadConfig({ ...VALID, ...set }))).toMatchObject({
      withdrawalBurst: 3,
      withdrawalRefillMs: 60_000,
      nodeWalletPauseBelow: 10_000_000n,
      depositWindowMs: 3_600_000,
      nodeWalletWarnBelow: 30_000_000n,
      l1RequestsPerSecond: 4,
      blueprintPath: 'contracts/plutus.json',
      contractParamsPath: 'contracts/preprod.json',
    });
    const operator = loadOperatorConfig({
      CARDANO_NETWORK: 'preprod',
      L1_API_URL: VALID.L1_API_URL,
      L1_API_KEY: VALID.L1_API_KEY,
      OPERATOR_SIGNING_KEY: 'ef'.repeat(32),
    });
    expect(operator.l1.url).toBe(VALID.L1_API_URL);
    expect(() => loadOperatorConfig({})).toThrow(/CARDANO_NETWORK.*L1_API_URL.*OPERATOR_SIGNING_KEY/);
  });

  it('keeps secrets out of logged text', () => {
    const redact = redactor(loadConfig({ ...VALID, ...HYDRAONE }));
    const secrets = [
      VALID.HYDRA_NODE_TOKEN,
      VALID.HYDRA_NODE_URL,
      VALID.L1_API_KEY,
      VALID.BATCHER_SIGNING_KEY,
      HYDRAONE.CONTROL_PLANE_SECRET,
      HYDRAONE.HYDRAONE_WEBHOOK_SECRET,
    ];
    const text = redact(`failed: ${secrets.join(' ')} ${VALID.HYDRA_NODE_TOKEN}`);
    for (const secret of secrets) expect(text).not.toContain(secret);

    const keyFile = JSON.stringify({ cborHex: VALID.BATCHER_SIGNING_KEY });
    const fromFile = redactor(loadConfig({ ...VALID, BATCHER_SIGNING_KEY: keyFile }));
    expect(fromFile(`bad key ${'ab'.repeat(32)}`)).toBe('bad key [redacted]');
  });
});
