import { describe, expect, it } from 'vitest';

import { loadBatcherScript } from '../src/core/contract.ts';
import { collectFees } from '../src/core/cli.ts';
import { encodeDataHex } from '../src/core/plutus.ts';
import { feesDatum } from '../src/core/contract.ts';
import { FakeChain } from './fake.ts';
import { ada, batcher, blueprint, contractParams, operator, script, signer } from './support.ts';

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
