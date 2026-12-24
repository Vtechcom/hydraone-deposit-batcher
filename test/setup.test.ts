import { describe, expect, it } from 'vitest';

import { loadBatcherScript } from '../src/core/contract.ts';
import { collectFees } from '../src/core/cli.ts';
import { readCoreConfig } from '../src/core/settings.ts';
import { encodeDataHex } from '../src/core/plutus.ts';
import { feesDatum } from '../src/core/contract.ts';
import { FakeChain } from './fake.ts';
import { ada, batcher, blueprint, contractParams, operator, script, signer } from './support.ts';

const env = {
  CARDANO_NETWORK: 'preprod',
  HYDRA_NODE_URL: 'wss://node.example',
  HYDRA_NODE_TOKEN: 'token',
  L1_API_URL: 'https://l1.example/api/v0',
  L1_API_KEY: 'key',
  BATCHER_SIGNING_KEY: '11'.repeat(32),
  OPERATOR_KEY_HASH: operator.keyHash,
};

describe('settings', () => {
  it('derive the thresholds of the fee wallet from the fee and the batch size', () => {
    expect(readCoreConfig(env)).toMatchObject({ pauseBelow: ada(40), warnBelow: ada(60), maxDeposit: ada(500) });
    expect(readCoreConfig({ ...env, DEPOSIT_FEE_LOVELACE: '2000000' })).toMatchObject({ pauseBelow: ada(50) });
    expect(readCoreConfig({ ...env, PAUSE_BELOW_LOVELACE: '20000000' }).warnBelow).toBe(ada(30));
  });

  it('name the variable that is wrong, and never its value', () => {
    for (const name of Object.keys(env)) {
      expect(() => readCoreConfig({ ...env, [name]: '' })).toThrow(name);
    }
    expect(() => readCoreConfig({ ...env, CARDANO_NETWORK: 'mainnet' })).toThrow('CARDANO_NETWORK');
    const secret = 'ed25519_sk1notreallyakey';
    const message = (() => {
      try {
        readCoreConfig({ ...env, BATCHER_SIGNING_KEY: secret });
        return '';
      } catch (error) {
        return (error as Error).message;
      }
    })();
    expect(message).toContain('BATCHER_SIGNING_KEY');
    expect(message).not.toContain('notreally');
  });

  it('refuse the batcher key as operator: that key stays off the server', () => {
    const own = readCoreConfig(env).batcher.keyHash;
    expect(() => readCoreConfig({ ...env, OPERATOR_KEY_HASH: own })).toThrow('operator key');
  });
});

describe('the compiled validator', () => {
  it('is applied only when its parameters are the three known ones, and match the file', () => {
    const [spend] = blueprint.validators;
    const without = { validators: [{ ...spend!, parameters: spend!.parameters!.slice(1) }] };
    const more = { validators: [{ ...spend!, parameters: [...spend!.parameters!, { title: 'surprise' }] }] };
    expect(() => loadBatcherScript(without, contractParams)).toThrow('missing [hydra_deposit]');
    expect(() => loadBatcherScript(more, contractParams)).toThrow('unknown [surprise]');
    expect(() => loadBatcherScript(blueprint, { ...contractParams, script_hash: 'ab'.repeat(28) })).toThrow('hash');
    expect(script.hash).toBe(contractParams.script_hash);
  });
});

describe('fees collect', () => {
  it('shows what it would take, and sends only when told to', async () => {
    const chain = new FakeChain();
    const datum = encodeDataHex(feesDatum({ kind: 'fees', batcher: batcher.keyHash, operator: operator.keyHash }));
    chain.force([], [{ address: script.address, lovelace: ada(12), hasAssets: false, datum }]);
    chain.fund(operator.address, ada(5));
    const run = (send: boolean, by = operator) =>
      collectFees({ chain, script, operator: by, destination: by.address, send, print: () => {} });
    await run(false);
    await run(true, signer('somebody else'));
    expect(chain.submitted).toHaveLength(0);
    await run(true);
    chain.mine();
    expect(chain.balance(script.address)).toBe(0n);
    expect(chain.balance(operator.address)).toBeGreaterThan(ada(16.5));
  });
});
