// Builds the image and runs it with compose, with the development stub as the core. It needs
// Docker and takes a while, so it runs only with `pnpm test:docker`. It uses its own project name
// and port, and removes only what it made.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const project = `batcher-test-${process.pid}`;
const port = 24000 + (process.pid % 10_000);

const env = {
  PATH: process.env['PATH'],
  HOME: process.env['HOME'],
  DOCKER_HOST: process.env['DOCKER_HOST'],
  BATCHER_PORT: String(port),
  // The stub refuses to start in production.
  NODE_ENV: 'development',
  CARDANO_NETWORK: 'preprod',
  HYDRA_NODE_URL: 'ws://node.invalid:4001',
  HYDRA_NODE_TOKEN: 'test-node-token',
  L1_API_URL: 'http://l1.invalid/api/v0',
  L1_API_KEY: 'test-l1-key',
  BATCHER_SIGNING_KEY: 'ab'.repeat(32),
  OPERATOR_KEY_HASH: 'cd'.repeat(28),
  DEPOSIT_FEE_LOVELACE: '1500000',
  CONTROL_PLANE_KEY_ID: 'control-plane-test',
  CONTROL_PLANE_SECRET: 'test-secret-do-not-use',
  HYDRAONE_WEBHOOK_URL: 'https://portal.invalid/v1/webhooks/deposit-system',
  HYDRAONE_WEBHOOK_KEY_ID: 'batcher-test',
  HYDRAONE_WEBHOOK_SECRET: 'test-webhook-secret',
  MAX_DEPOSIT_LOVELACE: '100000000',
};

const compose = (args: string[], overrides: Record<string, string> = {}) =>
  run(
    'docker',
    ['compose', '--env-file', '/dev/null', '-p', project, '-f', 'docker-compose.yml', '-f', 'docker-compose.local.yml', ...args],
    { cwd: root, env: { ...env, ...overrides }, maxBuffer: 16 * 1024 * 1024 },
  );

const inspect = async (format: string) => {
  const id = (await compose(['ps', '-a', '-q', 'batcher'])).stdout.trim();
  return (await run('docker', ['inspect', '-f', format, id])).stdout.trim();
};

describe.runIf(process.env['DOCKER_TEST'])('the image under compose', () => {
  beforeAll(async () => {
    await compose(['up', '--build', '--detach', '--wait', '--wait-timeout', '90']);
  }, 600_000);

  afterAll(async () => {
    await compose(['down', '--volumes', '--rmi', 'local']);
  }, 120_000);

  it('answers, healthy, as the node user with a writable volume', async () => {
    expect(await inspect('{{.State.Health.Status}}')).toBe('healthy');
    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(await health.json()).toEqual({ status: 'ok', active: true });
    const info = await fetch(`http://127.0.0.1:${port}/v1/info`);
    expect(await info.json()).toMatchObject({
      headId: 'development-stub',
      depositFee: '1500000',
      maxDeposit: '100000000',
    });
    const logs = (await compose(['logs', 'batcher'])).stdout;
    expect(logs).toContain('HYDRA_NODE_URL has no TLS');
    expect(logs).not.toContain('node.invalid');
    expect((await compose(['exec', '-T', 'batcher', 'sh', '-c', 'id -un && ls /data'])).stdout).toMatch(
      /^node\n[\s\S]*games\.db[\s\S]*webhook\.db/,
    );
  });

  it('stops well within 30 seconds on SIGTERM, by itself', async () => {
    const started = Date.now();
    await compose(['stop', 'batcher']);
    expect(Date.now() - started).toBeLessThan(15_000);
    // 137 would mean it was killed.
    expect(await inspect('{{.State.ExitCode}}')).toBe('0');
  }, 60_000);

  it('does not start in production with the stub, and says why without a secret', async () => {
    const refused = await compose(['run', '--rm', '--no-deps', 'batcher'], { NODE_ENV: 'production' }).catch(
      (error: { code: number; stderr: string; stdout: string }) => error,
    );
    const output = `${refused.stdout}${refused.stderr}`;
    expect(output).toContain('does not start with NODE_ENV=production');
    expect(output).not.toContain(env.HYDRA_NODE_TOKEN);
    expect(output).not.toContain(env.BATCHER_SIGNING_KEY);
  }, 60_000);

  it('is not deployed with a required variable missing', async () => {
    await expect(compose(['config', '--quiet'], { BATCHER_SIGNING_KEY: '' })).rejects.toThrow('BATCHER_SIGNING_KEY');
  });
});
