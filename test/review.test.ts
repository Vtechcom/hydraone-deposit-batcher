// One test for each fix of the core review where money or a status is at stake. Most are the
// reviewer's own, which showed the wrong behaviour, turned around.

import { afterEach, describe, expect, it } from 'vitest';

import { depositDatum, withdrawDatum } from '../src/core/contract.ts';
import { encodeDataHex } from '../src/core/plutus.ts';
import { ada, batcher, depositOrder, script, withdrawOrder, type Player } from './support.ts';
import { World } from './world.ts';

let world: World;
afterEach(() => world.dispose());

const balance = (who: Player) => world.chain.balance(who.wallet);
const warned = async () => (await world.service.operatorStatus()).warnings.map((w) => w.code);
const events = async () => (await world.service.pendingEvents(10)).map((e) => e.type);
const inHead = (n: number | string) => {
  const who = world.join(n);
  world.head.give(who.wallet, ada(10));
  return who;
};
/** A withdrawal order anybody writes straight to L1. */
const onL1 = (who: Player, lovelace: bigint, extra: { refScriptHash?: string } = {}) => ({
  address: script.address,
  lovelace,
  hasAssets: false,
  datum: encodeDataHex(withdrawDatum(withdrawOrder(who))),
  ...extra,
});
const landedBatch = async () => {
  world = new World();
  await world.ready();
  const who = world.join(1);
  const [id] = await world.waiting([who]);
  await world.run(1);
  return { who, id: id!, job: world.jobs('deposit')[0]! };
};

describe('1: a decommit refused as the real node answers', () => {
  it('does not stop later withdrawals', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    await world.waiting([world.join(2)]);
    await world.run(1);
    const batch = world.jobs('deposit')[0]!.txId;
    // Activated, and the event missed: the node refuses with `Decommit invalid`.
    world.head.pending.get(batch)!.activated = true;
    const id = await world.withdraw(who, ada(4));
    await world.run(2);
    world.head.increment(batch);
    await world.run(8, 60);
    world.head.finalizeDecommit();
    await world.run(1);
    expect(await world.status(id)).toBe('done');
  });
});

describe('2: a batch that spends the orders is never without a job', () => {
  it('is picked up again after the provider lost sight of it, and recovered with the fees', async () => {
    const { who, id, job } = await landedBatch();
    await world.run(12, 30);
    const known = world.chain.transaction.bind(world.chain);
    world.chain.transaction = async (x) => (x === job.txId ? null : known(x));
    await world.service.pass();
    await world.service.pass();
    world.chain.transaction = known;
    // It spent its orders, so it could not have been given up.
    expect(world.jobs('deposit')).toHaveLength(1);
    // Even a job that was closed all the same is opened again when the orders are seen spent.
    world.store.saveJob({ ...world.jobs('deposit')[0]!, status: 'failed' });
    world.store.setStatus(`${id}#0`, 'waiting');
    const before = balance(who);
    await world.run(1);
    world.chain.now = job.data.deadline! + 1000;
    await world.run(8, 60);
    expect(await world.status(id)).toBe('returned');
    expect(balance(who) - before).toBe(ada(6.5));
  });
});

describe('3: a withdrawal is done only with its payout on L1', () => {
  it('is neither done nor reported while the node has not paid, or once the owner took it back', async () => {
    world = new World();
    await world.ready();
    const [who, other] = [inHead(1), inHead(2)];
    const unpaid = await world.withdraw(who, ada(4));
    await world.run(14, 60);
    expect(await world.status(unpaid)).toBe('batched');
    expect(await warned()).toContain('withdrawal-unproven');
    // It no longer holds the next one back. The node refuses that one (it is taking a
    // deposit), and its owner takes it back in the head by hand.
    world.head.decommitting = null;
    world.head.pending.set('ab'.repeat(32), { commits: [], deadline: world.chain.now + 3_600_000, activated: true });
    const taken = await world.withdraw(other, ada(3));
    await world.run(1);
    world.head.pending.clear();
    world.head.snapshot.delete(`${taken}#0`);
    world.head.give(other.wallet, ada(3));
    await world.run(14, 60);
    expect(await world.status(taken)).toBe('cancelled');
    expect(await events()).toEqual([]);
  });

  it('pays an order written to L1 only once the head is over, and reports nothing for it', async () => {
    world = new World();
    await world.ready();
    const who = world.join('farmer');
    world.chain.force([], [onL1(who, ada(5000))]);
    await world.run(5);
    expect(balance(who)).toBe(ada(100));
    world.head.close();
    await world.run(8);
    expect(balance(who)).toBe(ada(5100));
    expect(await events()).toEqual([]);
  });

  it('is done and reported when the head closed after it was paid', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    const id = await world.withdraw(who, ada(4));
    await world.run(1);
    world.head.finalizeDecommit({ silently: true });
    world.head.close();
    await world.run(1);
    world.head.fanout();
    await world.run(3, 100);
    expect(await world.status(id)).toBe('done');
    expect(await events()).toEqual(['bridge.withdrawn']);
  });
});

describe('the node\'s word that it paid', () => {
  it('is enough at once, and one decrement proves one batch only', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    const first = await world.withdraw(who, ada(4));
    await world.run(1);
    world.head.finalizeDecommit();
    await world.service.pass();
    expect(await world.status(first)).toBe('done');
    // The same amount to the same wallet again: the first decrement says nothing about it.
    const again = await world.withdraw(who, ada(4));
    await world.run(14, 60);
    expect(await world.status(again)).toBe('batched');
    world.head.finalizeDecommit();
    await world.service.pass();
    expect(await world.status(again)).toBe('done');
  });
});

describe('4: orders nobody can batch', () => {
  it('use up nobody\'s withdrawals', async () => {
    world = new World();
    await world.ready();
    const victim = inHead('victim');
    world.chain.force([], Array.from({ length: 10 }, () => onL1(victim, ada(2), { refScriptHash: 'ab'.repeat(28) })));
    await world.run(2);
    await expect(world.withdraw(victim, ada(5))).resolves.toBeDefined();
  });
});

describe('5: fees', () => {
  it('are taken up to twice the published one, and no more', async () => {
    world = new World();
    await world.ready();
    const attacker = world.join('attacker');
    const order = depositOrder(attacker, { fee: ada(1000), refundAfter: world.chain.now + 3_600_000 });
    world.chain.force([], [{ address: script.address, lovelace: ada(1003), hasAssets: false, datum: encodeDataHex(depositDatum(order)) }]);
    await world.run(3);
    expect(world.jobs('deposit')).toHaveLength(0);
  });

  it('wait as a debt when the wallet cannot pay them: the principal goes back first', async () => {
    const { who, id, job } = await landedBatch();
    // All but a little of the fee wallet is gone.
    for (const u of world.chain.unspent(batcher.address)) {
      if (u.refScriptHash === undefined) world.chain.force([`${u.txHash}#${u.index}`], []);
    }
    world.chain.fund(batcher.address, ada(2.2));
    const before = balance(who);
    world.chain.now = job.data.deadline! + 1000;
    await world.run(8, 60);
    expect(await world.status(id)).toBe('returned');
    expect(balance(who) - before).toBe(ada(5));
    expect(world.store.debts()).toHaveLength(1);
    world.chain.fund(batcher.address, ada(100));
    await world.run(10, 60);
    expect(balance(who) - before).toBe(ada(6.5));
  });
});

describe('9: a rollback after one block', () => {
  it('of the fee refund leaves the debt, which is paid again', async () => {
    const { who, job } = await landedBatch();
    const before = balance(who);
    const commits = world.head.pending.get(job.txId)!.commits;
    world.chain.force(
      [`${job.txId}#0`],
      commits.map((c) => ({ address: c.recipient.bech32, lovelace: c.lovelace, hasAssets: false })),
    );
    for (let i = 0; i < 3; i++) world.chain.mine(1);
    await world.service.pass();
    await world.service.pass();
    const refund = world.jobs('fee-refund')[0]!.txId;
    await world.run(1);
    // The block is undone before the refund is deep.
    const tx = world.chain.txs.get(refund)!;
    for (const i of tx.inputs) world.chain.ledger.get(`${i.txHash}#${i.index}`)!.consumedBy = null;
    for (const ref of tx.outputs) world.chain.ledger.delete(ref);
    world.chain.txs.delete(refund);
    await world.run(12, 60);
    expect(balance(who) - before).toBe(ada(6.5));
  });
});

describe('14: requests nobody signs', () => {
  it('cost the loop at most twenty looks at the chain in a pass', async () => {
    world = new World();
    await world.ready();
    const who = world.join(1);
    for (let i = 0; i < 60; i++) {
      await world.service.buildDeposit({ address: who.wallet, amount: ada(5) });
      world.chain.now += 1;
    }
    world.chain.mine(1100);
    let calls = 0;
    const known = world.chain.transaction.bind(world.chain);
    world.chain.transaction = async (x) => {
      calls++;
      return known(x);
    };
    await world.service.pass();
    expect(calls).toBeLessThanOrEqual(20);
  });
});
