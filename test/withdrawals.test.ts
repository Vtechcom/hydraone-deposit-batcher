import { afterEach, describe, expect, it } from 'vitest';

import { available } from '../src/core/engine/budget.ts';
import { withdrawDatum } from '../src/core/contract.ts';
import { txIdOf } from '../src/core/ledger.ts';
import { encodeDataHex } from '../src/core/plutus.ts';
import { headParams } from './fake.ts';
import { ada, batcher, params as preprod, script, signer, withdrawOrder, type Player } from './support.ts';
import { World } from './world.ts';

let world: World;
afterEach(() => world.dispose());

/** A player with money in the head, and a wallet on L1. */
const inHead = (n: number | string, amount = ada(10)) => {
  const who = world.join(n);
  world.head.give(who.wallet, amount);
  return who;
};

const balance = (who: Player) => world.chain.balance(who.wallet);

describe('a withdrawal', () => {
  it('is paid to the wallet through a decommit, with one event', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    const before = balance(who);
    const id = await world.withdraw(who, ada(4));
    await world.run(1);
    expect(await world.status(id)).toBe('batched');
    world.head.finalizeDecommit();
    await world.run(1);
    expect(await world.status(id)).toBe('done');
    expect(balance(who) - before).toBe(ada(4));
    expect(await world.service.pendingEvents(10)).toMatchObject([{ type: 'bridge.withdrawn', txHash: id }]);
    expect(world.head.decommits).toHaveLength(1);
  });

  it('waits while the head takes a deposit, and is then paid', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    await world.waiting([world.join(2)]);
    await world.run(1);
    const batch = world.jobs('deposit')[0]!.txId;
    world.head.activate(batch);
    const id = await world.withdraw(who, ada(4));
    await world.run(3);
    expect(world.head.decommits).toHaveLength(0);
    world.head.increment(batch);
    await world.run(2);
    expect(world.head.decommits).toHaveLength(1);
    world.head.finalizeDecommit();
    await world.run(1);
    expect(await world.status(id)).toBe('done');
  });

  it('runs while a deposit batch waits to be activated', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    await world.waiting([world.join(2)]);
    await world.run(1);
    await world.withdraw(who, 'all');
    await world.run(1);
    expect(world.jobs('deposit')).toHaveLength(1);
    expect(world.head.decommits).toHaveLength(1);
  });

  it('is not asked for twice after a stop, and is done when the node\'s event was missed', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    const id = await world.withdraw(who, ada(4));
    await world.run(1);
    world.restart();
    await world.run(1);
    world.head.finalizeDecommit({ silently: true });
    await world.run(1, 400);
    await world.run(1);
    expect(await world.status(id)).toBe('done');
    expect(world.head.decommits).toHaveLength(1);
  });

  it('goes on while deposits are paused for lack of fee money', async () => {
    world = new World({ funds: [ada(30)] });
    await world.ready();
    await world.withdraw(inHead(1), ada(4));
    await world.run(1);
    expect((await world.service.info()).paused).toBe(true);
    expect(world.head.decommits).toHaveLength(1);
  });

  it('asks for at least 1.6 ADA', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    await expect(world.withdraw(who, ada(1.55))).rejects.toMatchObject({ code: 'AMOUNT_TOO_SMALL' });
    expect((await world.service.info()).minWithdrawal).toBe(ada(1.6));
  });

  it('can be taken back in the head while it waits', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    world.head.give(who.wallet, ada(3));
    world.head.synced = true;
    // The batcher has no collateral in the head, so the order waits.
    for (const [ref, u] of world.head.snapshot) if (u.address === batcher.address) world.head.snapshot.delete(ref);
    const id = await world.withdraw(who, ada(4));
    await world.run(1);
    const { ref } = (await world.service.transfer(id))!;
    const built = await world.service.buildRefund({ ref: ref! });
    await world.service.submit({ txId: built.txId, txCbor: who.sign(built.txCbor) });
    await world.run(1);
    expect(await world.status(id)).toBe('cancelled');
  });
});

describe('the daily limit', () => {
  const written = (who: Player, n: number) => {
    // Orders put into the head without the API.
    for (let i = 0; i < n; i++) {
      const u = world.head.give(script.address, ada(2));
      u.datum = encodeDataHex(withdrawDatum(withdrawOrder(who)));
    }
  };

  it('holds in the loop too: orders over it wait, and others go on', async () => {
    world = new World();
    world.settings.withdrawalsPerDay = 2;
    world.restart();
    await world.ready();
    const greedy = world.join('greedy');
    const other = world.join('other');
    written(greedy, 3);
    written(other, 1);
    const paid = async () => {
      await world.run(1);
      world.head.finalizeDecommit();
      await world.run(1);
    };
    await paid();
    expect(balance(greedy)).toBe(ada(100) + ada(4));
    expect(balance(other)).toBe(ada(100) + ada(2));
    await world.run(3);
    expect(world.head.decommitting).toBeNull();
    world.chain.mine(25 * 3600);
    await paid();
    expect(balance(greedy)).toBe(ada(100) + ada(6));
  });

  it('refuses to build one more', async () => {
    world = new World();
    world.settings.withdrawalsPerDay = 1;
    world.restart();
    await world.ready();
    const who = inHead(1);
    await world.withdraw(who, ada(3));
    await world.run(1);
    await expect(world.withdraw(who, ada(3))).rejects.toMatchObject({ code: 'WITHDRAWAL_LIMIT' });
  });
});

describe('a head that closed', () => {
  it('pays the orders that reached L1 from the fee wallet, only those of this batcher', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    // No collateral in the head: the order is still waiting when the head closes.
    for (const [ref, u] of world.head.snapshot) if (u.address === batcher.address) world.head.snapshot.delete(ref);
    const id = await world.withdraw(who, ada(4));
    const foreign = world.head.give(script.address, ada(3));
    foreign.datum = encodeDataHex(withdrawDatum(withdrawOrder(who, { batcher: signer('other').keyHash })));
    await world.run(1);
    const before = balance(who);
    world.head.close();
    await world.run(1);
    world.head.fanout();
    await world.run(6);
    expect(balance(who) - before).toBeGreaterThanOrEqual(ada(4));
    expect(await world.status(id)).toBe('done');
    expect(world.chain.unspent(script.address).filter((u) => u.lovelace === ada(3))).toHaveLength(1);
  });
});

describe('the names of a batch', () => {
  it('are fresh for every attempt, and are what the head is asked for', async () => {
    world = new World();
    await world.ready();
    const [id] = await world.waiting([world.join(1)]);
    world.chain.dropping = true;
    await world.service.pass();
    const first = world.jobs('deposit')[0]!.data.orders![0]!.head!;
    world.chain.dropping = false;
    await world.run(1, 400);
    await world.run(2);
    const job = world.jobs('deposit')[0]!;
    const second = job.data.orders![0]!.head!;
    expect(second).not.toBe(first);
    expect(second).not.toContain(id);
    world.head.increment(job.txId);
    await world.run(1);
    expect(world.head.snapshot.get(second)).toMatchObject({ lovelace: ada(5) });
    expect(await world.status(id!)).toBe('done');
  });

  it('are read again from the chain after the database is lost', async () => {
    world = new World();
    await world.ready();
    await world.waiting([world.join(1), world.join(2), world.join(3)]);
    await world.run(1);
    const before = world.jobs('deposit')[0]!.data.orders!;
    world.restart({ lose: true });
    await world.run(1);
    expect(world.jobs('deposit')[0]!.data.orders).toEqual(before);
  });

  it('never reports done for something else under the name in the head', async () => {
    world = new World();
    await world.ready();
    const who = world.join(1);
    const [id] = await world.waiting([who]);
    await world.run(1);
    const job = world.jobs('deposit')[0]!;
    world.head.increment(job.txId, { silently: true });
    world.head.snapshot.get(job.data.orders![0]!.head!)!.lovelace = ada(1);
    await world.run(2);
    expect(await world.status(id!)).toBe('batched');
  });
});

describe('an order under a key that does not receive it', () => {
  it('is left alone, and does not use up that key\'s withdrawals', async () => {
    world = new World();
    world.settings.withdrawalsPerDay = 1;
    world.restart();
    await world.ready();
    const victim = inHead('victim');
    const stranger = world.join('stranger');
    const u = world.head.give(script.address, ada(3));
    u.datum = encodeDataHex(withdrawDatum(withdrawOrder(stranger, { owner: victim.keyHash })));
    await world.run(2);
    expect(world.head.decommits).toHaveLength(0);
    expect(await world.service.transfers(stranger.wallet)).toEqual([]);
    await world.withdraw(victim, ada(3));
    await world.run(1);
    expect(world.head.decommits).toHaveLength(1);
  });
});

describe('a decommit the node refuses', () => {
  const refuseOnce = () => {
    const decommit = world.head.decommit.bind(world.head);
    const seen: string[] = [];
    world.head.decommit = async (cbor) => {
      seen.push(cbor);
      world.service.onHeadEvent({ tag: 'DecommitInvalid', txId: txIdOf(cbor), reason: 'DepositInFlight' });
      return { ok: false, reason: '"Decommit invalid"' };
    };
    return { seen, restore: () => (world.head.decommit = decommit) };
  };

  it('is not sent again, and its orders are free only when its upper bound passed', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    const node = refuseOnce();
    const id = await world.withdraw(who, ada(4));
    await world.run(1, 10);
    node.restore();
    await world.run(2, 10);
    expect(node.seen).toHaveLength(1);
    expect(world.head.decommits).toHaveLength(0);
    expect(world.jobs('withdraw-head')).toHaveLength(1);
    await world.run(1, 200);
    await world.run(1, 10);
    expect(world.head.decommits).toHaveLength(1);
    world.head.finalizeDecommit();
    await world.run(1);
    expect(await world.status(id)).toBe('done');
  });

  it('and somebody sends again as an ordinary transaction is not reported as withdrawn', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    const node = refuseOnce();
    const id = await world.withdraw(who, ada(4));
    await world.run(1, 10);
    node.restore();
    // The node showed it, signed, to its clients.
    expect(await world.head.submit(node.seen[0]!)).toEqual({ ok: true });
    await world.run(1, 200);
    await world.run(1, 10);
    expect(await world.status(id)).toBe('cancelled');
    expect(await world.service.pendingEvents(10)).toEqual([]);
  });

  it('is not sent while any deposit is being taken, a stranger\'s too', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    await world.withdraw(who, ada(4));
    const theirs = 'ab'.repeat(32);
    world.head.pending.set(theirs, { commits: [], deadline: world.chain.now + 3_600_000, activated: false });
    world.head.activate(theirs);
    await world.run(3, 10);
    expect(world.head.decommits).toHaveLength(0);
    world.head.pending.delete(theirs);
    await world.run(1, 10);
    expect(world.head.decommits).toHaveLength(1);
  });
});

describe('a head whose ledger allows smaller outputs than L1', () => {
  it('takes no deposits, and says why', async () => {
    world = new World();
    const params = world.head.params.bind(world.head);
    world.head.params = async () => ({ ...(await params()), coinsPerUtxoByte: 100 });
    await world.ready();
    expect((await world.service.info()).paused).toBe(true);
    await expect(world.deposit(world.join(1))).rejects.toMatchObject({ code: 'PAUSED' });
    expect((await world.service.operatorStatus()).warnings.map((w) => w.code)).toContain('head-min-ada');
  });
});

describe('a head that charges for execution', () => {
  const priced = { ...headParams, priceMem: preprod.priceMem, priceStep: preprod.priceStep };

  it('holds everything that would pay in it, and pays the order that waited once the prices are 0', async () => {
    world = new World();
    await world.ready();
    const who = inHead(1);
    world.head.give(who.wallet, ada(3));
    // As the release before this one did: it built without a fee whatever the head asked, and was refused.
    world.head.ledger = priced;
    const read = world.head.params.bind(world.head);
    world.head.params = async () => headParams;
    const id = await world.withdraw(who, ada(4));
    await world.run(1, 10);
    expect(world.head.decommits).toHaveLength(0);
    expect(world.jobs('withdraw-head')).toHaveLength(1);

    world.head.params = read;
    world.restart();
    await world.run(1, 200);
    await world.run(3);
    expect(world.jobs('withdraw-head')).toHaveLength(0);
    expect(await world.status(id)).toBe('waiting');
    expect(available(world.service.engine, 'decommit')).toBe(world.settings.withdrawalBurst);
    expect((await world.service.operatorStatus()).warnings.map((w) => w.code)).toEqual(['head-fees']);
    expect((await world.service.info()).paused).toBe(true);
    await expect(world.deposit(world.join(2))).rejects.toMatchObject({ code: 'PAUSED' });
    await expect(world.withdraw(who, ada(2))).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    const { ref } = (await world.service.transfer(id))!;
    await expect(world.service.buildRefund({ ref: ref! })).rejects.toMatchObject({ code: 'UNAVAILABLE' });

    // The node is restarted with the new parameters; no word from it is needed.
    world.head.ledger = headParams;
    await world.run(1);
    world.head.finalizeDecommit();
    await world.run(1);
    expect(await world.status(id)).toBe('done');
    expect((await world.service.operatorStatus()).warnings).toEqual([]);
  });

  it('is noticed when the node comes back, without waiting for the parameters to be read again', async () => {
    world = new World();
    await world.ready();
    expect((await world.service.info()).paused).toBe(false);
    world.head.ledger = priced;
    world.service.onHeadEvent({ tag: 'Changed' });
    await world.run(1);
    expect((await world.service.info()).paused).toBe(true);
  });
});

describe('the node\'s deposit period', () => {
  it('pauses deposits when a deposit could not be taken within min_lock', async () => {
    world = new World();
    await world.ready();
    const state = world.head.state.bind(world.head);
    world.head.state = () => ({ ...state(), depositPeriodMs: 3_600_000 });
    await world.run(1);
    expect((await world.service.info()).paused).toBe(true);
    expect((await world.service.operatorStatus()).warnings.map((w) => w.code)).toContain('deposit-timing');
    await expect(world.deposit(world.join(1))).rejects.toMatchObject({ code: 'PAUSED' });
  });
});
