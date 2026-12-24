// Builds the validator from source into a temporary file and applies its parameters.
import { execFileSync } from 'node:child_process';
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ROOT = join(import.meta.dirname, '..');
export const readJson = (path) => JSON.parse(readFileSync(join(ROOT, path), 'utf8'));

const aiken = (args, cwd) => execFileSync('aiken', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

export const installedAiken = () => aiken(['--version'], ROOT).match(/v\d+\.\d+\.\d+/)[0];
export const pinnedAiken = () => readFileSync(join(ROOT, 'aiken.toml'), 'utf8').match(/^compiler = "(.+)"$/m)[1];

/** The blueprint the sources give, built in a copy so that plutus.json is left alone. */
function inCopy(use) {
  const dir = mkdtempSync(join(tmpdir(), 'batcher-blueprint-'));
  try {
    for (const file of ['aiken.toml', 'aiken.lock']) copyFileSync(join(ROOT, file), join(dir, file));
    for (const folder of ['validators', 'build']) {
      try {
        cpSync(join(ROOT, folder), join(dir, folder), { recursive: true });
      } catch (error) {
        // Without build/ aiken fetches the dependencies again.
        if (folder !== 'build' || error.code !== 'ENOENT') throw error;
      }
    }
    aiken(['build'], dir);
    return use(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export const freshBlueprint = () => inCopy((dir) => JSON.parse(readFileSync(join(dir, 'plutus.json'), 'utf8')));

const cborBytes = (hex) => `58${(hex.length / 2).toString(16).padStart(2, '0')}${hex}`;

function cborUint(value) {
  const n = BigInt(value);
  if (n < 24n) return n.toString(16).padStart(2, '0');
  const [head, width] = n < 0x100n ? ['18', 1] : n < 0x10000n ? ['19', 2] : n < 0x100000000n ? ['1a', 4] : ['1b', 8];
  return head + n.toString(16).padStart(width * 2, '0');
}

/** The validator with `hydra_deposit`, `min_lock` and `max_lock` applied, in that order. */
export function applied({ hydra_deposit: hydraDeposit, min_lock: minLock, max_lock: maxLock }) {
  return inCopy((dir) => {
    for (const parameter of [cborBytes(hydraDeposit), cborUint(minLock), cborUint(maxLock)]) {
      aiken(['blueprint', 'apply', '-m', 'batcher', '-v', 'batcher', '-o', 'plutus.json', parameter], dir);
    }
    const blueprint = JSON.parse(readFileSync(join(dir, 'plutus.json'), 'utf8'));
    const validator = blueprint.validators.find((v) => v.title === 'batcher.batcher.spend');
    return {
      hash: validator.hash,
      cbor: validator.compiledCode,
      address: aiken(['blueprint', 'address', '-m', 'batcher', '-v', 'batcher'], dir).trim(),
    };
  });
}
