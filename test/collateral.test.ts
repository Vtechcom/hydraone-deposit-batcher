// The collateral the service puts into the head itself: one order, whatever stops and whenever.

import { afterEach, describe, expect, it } from 'vitest';

import { readOrder } from '../src/core/contract.ts';
import { C } from '../src/core/ledger.ts';
import { ada, batcher, script } from './support.ts';
import { World } from './world.ts';

let world: World;
let mark: number;
afterEach(() => world.dispose());

const inHead = () =>
  [...world.head.snapshot.values()].filter((u) => u.address === batcher.address).map((u) => u.lovelace);

/** A head without collateral, of a service that has been running a while. */
async function start(): Promise<void> {
  world = new World();
  await world.ready();
  for (const [ref, u] of world.head.snapshot) if (u.address === batcher.address) world.head.snapshot.delete(ref);
  mark = world.chain.submitted.length;
}

/** The distinct orders for its own collateral that the service sent, by transaction id. */
function placed(): string[] {
  const ids = world.chain.submitted.slice(mark).flatMap(({ txId, cbor }) => {
    const output = C.Transaction.from_hex(cbor).body().outputs().get(0);
    const order = output.address().to_bech32() === script.address ? readOrder(output.plutus_data()?.to_hex()) : null;
    return order?.kind === 'deposit' && order.owner === batcher.keyHash ? [txId] : [];
  });
  return [...new Set(ids)];
}

/** Lets whatever is on its way arrive. */
async function arrive(): Promise<void> {
  await world.run(3);
  const [job] = world.jobs('deposit');
  if (job) await world.settleBatch(job.txId);
  await world.run(5);
}

/** One order, 3 ADA in the head, and nobody told of it. */
async function expectOneCollateral(): Promise<void> {
  expect(placed()).toHaveLength(1);
  expect(inHead()).toEqual([ada(3)]);
  expect(world.jobs('deposit')).toHaveLength(0);
  expect(await world.service.transfers(batcher.address)).toEqual([]);
  expect(await world.service.pendingEvents(10)).toEqual([]);
}

/** The next transaction to be sent is stored and never leaves. */
async function stopBeforeSending(): Promise<void> {
  const submit = world.chain.submit.bind(world.chain);
  world.chain.submit = async () => {
    throw new Error('killed');
  };
  await world.service.pass();
  world.chain.submit = submit;
}

describe('the collateral in the head, and a stop at each step', () => {
  it('after storing the order and before sending it', async () => {
    await start();
    await stopBeforeSending();
    expect(placed()).toHaveLength(0);
    world.restart();
    await arrive();
    await expectOneCollateral();
  });

  it('after sending it, before it is in a block', async () => {
    await start();
    await world.service.pass();
    world.restart({ holdLease: true });
    world.chain.now += 31_000;
    await world.service.pass();
    await arrive();
    await expectOneCollateral();
  });

  it('in a block, before a batch takes it', async () => {
    await start();
    await world.service.pass();
    // Batches wait while the node is out of sync; the order is settled meanwhile.
    world.head.synced = false;
    await world.run(5);
    expect(world.store.openJobs('collateral')).toHaveLength(0);
    world.restart();
    await world.run(2);
    world.head.synced = true;
    await arrive();
    await expectOneCollateral();
  });

  it('in a batch on the chain that the node has not seen yet', async () => {
    await start();
    const nodeSees = world.chain.onBlock;
    world.chain.onBlock = () => {};
    await world.run(2);
    expect(world.jobs('deposit')).toHaveLength(1);
    world.restart();
    await world.run(5);
    world.chain.onBlock = nodeSees;
    world.chain.mine();
    await arrive();
    await expectOneCollateral();
  });

  it('with the database lost while the order is still on its way', async () => {
    await start();
    await world.service.pass();
    world.restart({ lose: true, holdLease: true });
    world.chain.now += 31_000;
    // Nothing on the chain tells of it yet.
    await world.service.pass();
    await world.service.pass();
    await world.run(20, 30);
    await arrive();
    await expectOneCollateral();
  });

  it('left for a head that closed: the new one gets its own, and the old order comes back once', async () => {
    await start();
    await world.service.pass();
    world.head.synced = false;
    await world.run(5);
    const [old] = placed();
    // Another head, before any batch took the order.
    (world.head as { headId: string }).headId = 'cd'.repeat(28);
    world.head.synced = true;
    await arrive();
    expect(placed()).toHaveLength(2);
    expect(inHead()).toEqual([ada(3)]);

    const atScript = () => world.chain.unspent(script.address).filter((u) => u.txHash === old);
    expect(atScript()).toHaveLength(1);
    world.chain.mine(3700);
    await stopBeforeSending();
    world.restart();
    await world.run(6);
    expect(atScript()).toHaveLength(0);
    expect(world.store.openJobs('collateral')).toHaveLength(0);
    expect(placed()).toHaveLength(2);
    expect(await world.service.pendingEvents(10)).toEqual([]);
  });
});
