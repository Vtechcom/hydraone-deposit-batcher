// What the loop asks the chain for, and the node's own wallet, which nothing else watches.

import { afterEach, describe, expect, it } from 'vitest';

import { nodeKey } from './fake.ts';
import { ada, batcher, script } from './support.ts';
import { World } from './world.ts';

let world: World;
afterEach(() => world.dispose());

const asked = (what: string) => world.chain.calls.get(what) ?? 0;

/** Passes as the loop would make them, for `seconds`. */
const live = async (seconds: number) => {
  for (let passed = 0; passed < seconds; ) {
    await world.service.pass();
    const rest = world.service.restMs() / 1000;
    world.chain.mine(rest);
    passed += rest;
  }
};

describe('with nothing going on', () => {
  it('reads the script every 30 seconds, the wallets every 5 minutes, and no more', async () => {
    world = new World();
    await world.ready();
    world.chain.calls.clear();
    await live(3600);
    expect(world.service.restMs()).toBe(30_000);
    expect(asked(script.address)).toBeLessThanOrEqual(121);
    expect(asked(batcher.address)).toBeLessThanOrEqual(13);
    expect(asked(nodeKey.address)).toBeLessThanOrEqual(13);
    expect(asked('tip')).toBe(0);
  });

  it('reads at once, and keeps up, when a player submits', async () => {
    world = new World();
    await world.ready();
    await live(60);
    const who = world.join(1);
    world.chain.calls.clear();
    const id = await world.deposit(who);
    await world.service.pass();
    expect(asked(script.address)).toBe(1);
    expect(asked(batcher.address)).toBeGreaterThanOrEqual(1);
    expect(world.service.restMs()).toBe(10_000);
    await live(60);
    expect(await world.status(id)).toBe('batched');
  });
});

describe("the node's wallet", () => {
  const warned = async () =>
    (await world.service.operatorStatus()).warnings.find((w) => w.code === 'node-wallet')?.message;

  const holds = async (lovelace: bigint) => {
    world = new World();
    for (const u of world.chain.unspent(nodeKey.address)) world.chain.force([`${u.txHash}#${u.index}`], []);
    world.chain.fund(nodeKey.address, lovelace);
    await world.ready();
  };

  it('is warned about below 30 ADA, deposits going on', async () => {
    await holds(ada(20));
    expect(await warned()).toContain('under 30000000');
    expect((await world.service.info()).paused).toBe(false);
  });

  it('pauses deposits below 10 ADA, and withdrawals go on', async () => {
    await holds(ada(9));
    expect(await warned()).toContain('deposits are paused');
    expect((await world.service.info()).paused).toBe(true);
    await expect(world.deposit(world.join(1))).rejects.toMatchObject({ code: 'PAUSED' });
    const who = world.join(2);
    world.head.give(who.wallet, ada(10));
    await world.withdraw(who, ada(4));
    await world.run(1);
    expect(world.head.decommits).toHaveLength(1);
  });

  it('is said not to be watched when the node does not name its key', async () => {
    world = new World();
    world.head.nodeKeyHash = null;
    await world.ready();
    expect(await warned()).toContain('not watched');
    expect((await world.service.info()).paused).toBe(false);
  });
});
