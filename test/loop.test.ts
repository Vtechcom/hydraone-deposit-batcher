import { afterEach, describe, expect, it } from 'vitest';

import { slotToMs } from '../src/core/ledger.ts';
import { ada, script } from './support.ts';
import { World } from './world.ts';

let world: World;
afterEach(() => world.dispose());

const potOf = () =>
  world.chain.unspent(script.address).filter((u) => u.datum?.startsWith('d87b'));

describe('a deposit', () => {
  it('goes from the player to the head, with the fee in the pot and one event', async () => {
    world = new World();
    await world.ready();
    const who = world.join(1);
    const [id] = await world.waiting([who]);
    expect(await world.status(id!)).toBe('submitted');
    await world.run(1);
    const [job] = world.jobs('deposit');
    expect(await world.status(id!)).toBe('batched');

    await world.settleBatch(job!.txId);
    expect(await world.status(id!)).toBe('done');
    expect(potOf().map((u) => u.lovelace)).toEqual([ada(1.5)]);
    const events = await world.service.pendingEvents(10);
    expect(events).toMatchObject([{ type: 'bridge.deposited', txHash: id, amountLovelace: ada(5) }]);
    await world.run(3);
    expect(await world.service.pendingEvents(10)).toHaveLength(1);
  });

  it('is not done before the node says the commit is final', async () => {
    world = new World();
    await world.ready();
    const [id] = await world.waiting([world.join(1)]);
    await world.run(3);
    world.head.activate(world.jobs('deposit')[0]!.txId);
    await world.run(3);
    expect(await world.status(id!)).toBe('batched');
  });

  it('is refused while the fee wallet could not give a batch of fees back', async () => {
    world = new World({ funds: [ada(39)] });
    await world.ready();
    const who = world.join(1);
    await expect(world.deposit(who)).rejects.toMatchObject({ code: 'PAUSED' });
    expect((await world.service.info()).paused).toBe(true);
  });

  it('is refused for a game that is switched off', async () => {
    world = new World();
    await world.ready();
    const who = world.join(1);
    await expect(world.service.buildDeposit({ address: who.wallet, amount: ada(5), game: 'off' })).rejects.toMatchObject({
      code: 'GAME_NOT_ENABLED',
    });
  });

  it('must leave the wallet 2 ADA', async () => {
    world = new World();
    await world.ready();
    const who = world.join(1, ada(8.5));
    await expect(world.deposit(who)).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' });
  });

  it('takes only the witnesses of what the wallet sends back', async () => {
    world = new World();
    await world.ready();
    const who = world.join(1);
    const built = await world.service.buildDeposit({ address: who.wallet, amount: ada(5) });
    await expect(world.service.submit({ txId: built.txId, txCbor: built.txCbor })).rejects.toMatchObject({
      code: 'TX_MISMATCH',
    });
    const signed = { txId: built.txId, txCbor: who.sign(built.txCbor) };
    await world.service.submit(signed);
    await expect(world.service.submit(signed)).resolves.toEqual({ txId: built.txId });
  });
});

describe('a stop at each step', () => {
  let mark = 0;
  const sentBatches = () => new Set(world.chain.submitted.slice(mark).map((s) => s.cbor));
  const start = async () => {
    world = new World();
    await world.ready();
    const ids = await world.waiting([world.join(1), world.join(2)]);
    mark = world.chain.submitted.length;
    return ids;
  };

  it('after storing the batch and before sending it: the same bytes are sent', async () => {
    const ids = await start();
    const send = world.chain.submit.bind(world.chain);
    world.chain.submit = async () => {
      throw new Error('killed');
    };
    await world.service.pass();
    const [stored] = world.jobs('deposit');
    expect(stored).toBeDefined();
    world.chain.submit = send;
    world.restart();
    await world.run(2);
    expect([...sentBatches()]).toEqual([stored!.cbor]);
    expect(await world.status(ids[0]!)).toBe('batched');
  });

  it('after sending, the transaction still waiting: no second batch', async () => {
    await start();
    await world.service.pass();
    const [stored] = world.jobs('deposit');
    world.restart({ holdLease: true });
    world.chain.now += 31_000;
    await world.run(2);
    expect([...sentBatches()]).toEqual([stored!.cbor]);
    expect(world.jobs('deposit').map((j) => j.txId)).toEqual([stored!.txId]);
  });

  it('while the head takes it, with the node\'s event missed', async () => {
    const ids = await start();
    await world.run(1);
    const [job] = world.jobs('deposit');
    world.head.increment(job!.txId, { silently: true });
    world.restart();
    await world.run(1);
    expect(await world.status(ids[1]!)).toBe('done');
    expect(await world.service.pendingEvents(10)).toHaveLength(2);
  });

  it('with the database lost: the batch in flight is found again and nothing is sent twice', async () => {
    const ids = await start();
    await world.run(1);
    const [job] = world.jobs('deposit');
    world.restart({ lose: true });
    await world.run(2);
    expect(world.jobs('deposit').map((j) => j.txId)).toEqual([job!.txId]);
    expect(await world.status(ids[0]!)).toBe('batched');
    await world.settleBatch(job!.txId);
    expect(await world.status(ids[0]!)).toBe('done');
    expect([...sentBatches()]).toEqual([job!.cbor]);
  });

  it('after publishing the reference script: it is published once', async () => {
    world = new World();
    await world.service.pass();
    world.restart({ holdLease: true });
    world.chain.now += 31_000;
    await world.run(3);
    expect(new Set(world.chain.submitted.map((s) => s.txId)).size).toBe(1);
  });
});

describe('a batch that never reaches a block', () => {
  it('is given up after its upper bound, and the orders are batched again', async () => {
    world = new World();
    await world.ready();
    const [id] = await world.waiting([world.join(1)]);
    world.chain.dropping = true;
    await world.service.pass();
    const first = world.jobs('deposit')[0]!.txId;
    world.chain.dropping = false;
    // Well past the upper bound: a batch is not given up for being a little late.
    await world.run(1, 400);
    await world.run(2);
    const second = world.jobs('deposit')[0]!.txId;
    expect(second).not.toBe(first);
    expect(await world.status(id!)).toBe('batched');
  });
});

describe('a deposit the head did not take', () => {
  const expired = async (players: number) => {
    world = new World();
    await world.ready();
    const who = Array.from({ length: players }, (_, i) => world.join(i + 1));
    const ids = await world.waiting(who);
    await world.run(1);
    const job = world.jobs('deposit')[0]!;
    return { who, ids, job };
  };
  const afterDeadline = (job: { data: { deadline?: number } }) => {
    world.chain.now = job.data.deadline! + 1000;
    world.chain.mine(1);
  };
  const somebodyElseRecovers = (txId: string) => {
    const deposit = world.chain.ledger.get(`${txId}#0`)!;
    const commits = world.head.pending.get(txId)!.commits;
    world.chain.force(
      [`${txId}#0`],
      commits.map((c) => ({ address: c.recipient.bech32, lovelace: c.lovelace, hasAssets: false })),
    );
    expect(deposit.consumedBy).not.toBeNull();
    world.head.pending.delete(txId);
  };
  const fresh = (who: { wallet: string }) => world.chain.balance(who.wallet);

  it('is recovered with the fees in the same transaction, once', async () => {
    const { who, ids, job } = await expired(2);
    const before = fresh(who[0]!);
    afterDeadline(job);
    await world.run(4);
    expect(await world.status(ids[0]!)).toBe('returned');
    expect(fresh(who[0]!) - before).toBe(ada(5) + ada(1.5));
    await world.run(10, 60);
    expect(fresh(who[0]!) - before).toBe(ada(6.5));
    expect(world.jobs('recover')).toHaveLength(0);
    expect(world.jobs('fee-refund')).toHaveLength(0);
  });

  it('does not hold back the next batch', async () => {
    const { job } = await expired(1);
    world.chain.now = job.data.deadline! - 200_000;
    world.chain.mine(1);
    const [id] = await world.waiting([world.join(9)]);
    await world.run(2);
    expect(await world.status(id!)).toBe('batched');
  });

  it('recovered by somebody else gets its fees in a transaction of their own, once', async () => {
    const { who, ids, job } = await expired(2);
    const before = fresh(who[1]!);
    somebodyElseRecovers(job.txId);
    await world.run(4);
    expect(await world.status(ids[1]!)).toBe('returned');
    expect(fresh(who[1]!) - before).toBe(ada(6.5));
    await world.run(10, 60);
    expect(fresh(who[1]!) - before).toBe(ada(6.5));
  });

  it.each(['while the fee refund waits for a block', 'after it was paid'])(
    'does not give the fee twice when the database is lost %s',
    async (when) => {
      const { who, job } = await expired(1);
      const before = fresh(who[0]!);
      somebodyElseRecovers(job.txId);
      // The recovery counts once it is deep enough.
      for (let i = 0; i < 3; i++) world.chain.mine(1);
      await world.service.pass();
      await world.service.pass();
      expect(world.jobs('fee-refund')).toHaveLength(1);
      if (when === 'after it was paid') world.chain.mine();
      world.restart({ lose: true, holdLease: when !== 'after it was paid' });
      if (when !== 'after it was paid') world.chain.now += 31_000;
      // Passes without blocks first: a pending refund must not be doubled meanwhile.
      await world.service.pass();
      await world.service.pass();
      await world.run(30, 30);
      expect(fresh(who[0]!) - before).toBe(ada(6.5));
    },
  );

  it('is found again after the database is lost, and still recovered with the fees', async () => {
    const { who, job } = await expired(1);
    const before = fresh(who[0]!);
    world.restart({ lose: true });
    await world.run(1);
    afterDeadline(job);
    await world.run(5);
    expect(fresh(who[0]!) - before).toBe(ada(6.5));
  });
});

describe('the deadline of a deposit', () => {
  it('follows the setting, and is never nearer than min_lock', async () => {
    world = new World();
    world.settings.depositWindowMs = 60_000;
    world.restart();
    await world.ready();
    await world.waiting([world.join(1)]);
    await world.run(1);
    const job = world.jobs('deposit')[0]!;
    expect(job.data.deadline! - slotToMs(job.validTo!)).toBe(600_000);
  });
});

describe('a batch the head skips', () => {
  it('stops holding the next one and withdrawals back after 10 minutes; two pause deposits', async () => {
    world = new World();
    await world.ready();
    const who = world.join('withdrawer');
    world.head.give(who.wallet, ada(10));
    const stall = async (n: number) => {
      const [id] = await world.waiting([world.join(n)]);
      await world.run(2);
      const job = world.jobs('deposit').find((j) => j.data.orders!.some((o) => o.ref === `${id}#0`))!;
      world.head.activate(job.txId);
      // The node cannot take it and goes on without it.
      world.head.pending.get(job.txId)!.activated = false;
      return { id: id!, job };
    };
    const first = await stall(1);
    await world.withdraw(who, ada(4));
    const [next] = await world.waiting([world.join(2)]);
    await world.run(2);
    expect(await world.status(next!)).toBe('waiting');
    expect(world.head.decommits).toHaveLength(0);

    world.chain.mine(700);
    await world.run(3);
    expect(await world.status(next!)).toBe('batched');
    expect(world.head.decommits).toHaveLength(1);
    expect(await world.status(first.id)).toBe('batched');

    world.chain.mine(700);
    await world.run(2);
    expect((await world.service.info()).paused).toBe(true);
    const warning = (await world.service.operatorStatus()).warnings.find((w) => w.code === 'stalled-batch');
    expect(warning?.message).toContain('deposits are paused');

    // Followed to its end: recovered, and deposits go on.
    world.chain.now = first.job.data.deadline! + 1000;
    world.chain.mine(1);
    await world.run(4);
    expect(await world.status(first.id)).toBe('returned');
  });
});

describe('who batches', () => {
  it('is one process: a second one on the same database stands by', async () => {
    world = new World();
    await world.ready();
    const second = world.open(world.store);
    await second.pass();
    expect(second.isActive()).toBe(false);
    await expect(second.buildWithdrawal({ address: world.join(1).wallet, amount: 'all' })).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
  });

  it('takes at most 20 orders and 3 of one owner in a batch', async () => {
    world = new World({ funds: [ada(300), ada(20)] });
    await world.ready();
    const greedy = world.join('greedy', ada(300));
    for (let i = 0; i < 5; i++) {
      await world.deposit(greedy);
      world.chain.mine();
    }
    await world.waiting(Array.from({ length: 19 }, (_, i) => world.join(i)));
    await world.run(1);
    const orders = world.jobs('deposit')[0]!.data.orders!;
    expect(orders).toHaveLength(20);
    expect(orders.filter((o) => o.owner === greedy.keyHash).length).toBeLessThanOrEqual(3);
  });

  it('leaves alone an order taken back after refundAfter, and refunds it once', async () => {
    world = new World();
    await world.ready();
    const who = world.join(1);
    world.head.synced = false;
    await world.run(1);
    world.head.synced = true;
    const [id] = await world.waiting([who]);
    world.head.synced = false;
    const { ref } = (await (async () => {
      await world.run(1);
      return (await world.service.transfer(id!))!;
    })());
    await expect(world.service.buildRefund({ ref: ref! })).rejects.toMatchObject({ code: 'NOT_REFUNDABLE' });
    world.chain.mine(3700);
    await world.run(1);
    expect(await world.status(id!)).toBe('refundable');
    const built = await world.service.buildRefund({ ref: ref! });
    await world.service.submit({ txId: built.txId, txCbor: who.sign(built.txCbor) });
    world.head.synced = true;
    await world.run(3);
    expect(await world.status(id!)).toBe('refunded');
    expect(world.chain.submitted.filter((s) => s.txId !== built.txId && s.cbor.includes(ref!.slice(0, 64)))).toEqual([]);
  });
});
