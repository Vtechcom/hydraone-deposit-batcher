// The head's budget of withdrawal batches: a flood is gathered, honest players are not
// pushed back, and the count survives a restart.

import { afterEach, describe, expect, it } from 'vitest';

import { withdrawDatum } from '../src/core/contract.ts';
import { txIdOf } from '../src/core/ledger.ts';
import { encodeDataHex } from '../src/core/plutus.ts';
import { ada, player, script, withdrawOrder, type Player } from './support.ts';
import { World } from './world.ts';

let world: World;
afterEach(() => world.dispose());

const start = async (over: Partial<World['settings']> = {}) => {
  world = new World({ funds: [ada(150), ada(20)] });
  Object.assign(world.settings, over);
  world.restart();
  await world.ready();
};

const datum = (who: Player) => encodeDataHex(withdrawDatum(withdrawOrder(who)));

/** Orders put into the head without the API, under keys anybody can make. */
const flood = (orders: number, owners = orders, name = 'flood') => {
  const refs: string[] = [];
  for (let i = 0; i < orders; i++) {
    const u = world.head.give(script.address, ada(2));
    u.datum = datum(player(`${name} ${i % owners}`));
    refs.push(`${u.txHash}#0`);
  }
  return refs;
};

const inHead = () => [...world.head.snapshot.values()].filter((u) => u.address === script.address).length;

/** Passes of the loop, finishing every decommit the node takes. */
const drain = async (passes: number) => {
  for (let i = 0; i < passes; i++) {
    await world.run(1, 10);
    if (world.head.decommitting) world.head.finalizeDecommit();
  }
  await world.run(1, 10);
};

describe('the budget of decommits', () => {
  it('pays at once while there is budget, then gathers a flood into full batches', async () => {
    await start({ withdrawalBurst: 2 });
    flood(70);
    await drain(6);
    expect(world.head.decommits).toHaveLength(2);
    expect(inHead()).toBe(30);
    expect((await world.service.info()).withdrawalWaitSeconds).toBeGreaterThan(400);
    world.chain.mine(300);
    await drain(3);
    expect(world.head.decommits).toHaveLength(3);
    expect(inHead()).toBe(10);
  });

  it('is not filled again by a restart', async () => {
    await start({ withdrawalBurst: 1 });
    flood(30);
    await drain(2);
    expect(world.head.decommits).toHaveLength(1);
    world.restart();
    await drain(3);
    expect(world.head.decommits).toHaveLength(1);
    world.chain.mine(300);
    await drain(2);
    expect(world.head.decommits).toHaveLength(2);
  });

  it('puts owners with few orders first, and among equals the oldest order', async () => {
    await start({ withdrawalBurst: 1 });
    flood(1, 1, 'first');
    await drain(1);
    // Waiting since before the flood.
    const [early] = flood(1, 1, 'early');
    await world.run(1, 10);
    flood(25);
    flood(12, 4, 'heavy');
    await world.run(1, 10);
    // One order, but the newest.
    const [late] = flood(1, 1, 'late');
    await world.run(1, 10);
    world.chain.mine(300);
    await world.service.pass();
    const batch = world.jobs('withdraw-head')[0]!.data.orders!.map((o) => o.ref);
    expect(batch).toContain(early);
    // 27 owners have one order each, and 20 of the older ones go before the newest.
    expect(batch).not.toContain(late);
    const heavy = new Set([0, 1, 2, 3].map((i) => player(`heavy ${i}`).keyHash));
    expect(world.jobs('withdraw-head')[0]!.data.orders!.filter((o) => heavy.has(o.owner))).toHaveLength(0);
  });

  it('does not count a batch the node refused', async () => {
    await start({ withdrawalBurst: 1 });
    flood(3);
    const decommit = world.head.decommit.bind(world.head);
    world.head.decommit = async (cbor) => {
      world.service.onHeadEvent({ tag: 'DecommitInvalid', txId: txIdOf(cbor), reason: 'DecommitTxInvalid' });
      return { ok: false, reason: '"Decommit invalid"' };
    };
    await world.run(1, 10);
    world.head.decommit = decommit;
    // Past the upper bound of the refused batch, well within one refill period.
    await world.run(1, 200);
    await drain(1);
    expect(world.head.decommits).toHaveLength(1);
  });

  it('gathers orders that are on L1 into one batch per period', async () => {
    await start();
    world.head.close();
    const outputs = Array.from({ length: 25 }, (_, i) => ({
      address: script.address,
      lovelace: ada(2),
      hasAssets: false,
      datum: datum(player(`l1 ${i}`)),
    }));
    world.chain.force([], outputs);
    const left = () => world.chain.unspent(script.address).filter((u) => u.lovelace === ada(2)).length;
    await world.run(4);
    expect(left()).toBe(5);
    world.chain.mine(300);
    await world.run(3);
    expect(left()).toBe(0);
  });
});
