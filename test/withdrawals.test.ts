import { afterEach, describe, expect, it } from 'vitest';

import { hydraDepositDatum, withdrawDatum } from '../src/core/contract.ts';
import { parseWalletAddress } from '../src/core/address.ts';
import { refOf } from '../src/core/ledger.ts';
import { encodeDataHex } from '../src/core/plutus.ts';
import { HYDRA } from './fake.ts';
import { ada, batcher, HEAD_ID, script, signer, withdrawOrder, type Player } from './support.ts';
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
    await world.run(3);
    expect(balance(who) - before).toBeGreaterThanOrEqual(ada(4));
    expect(await world.status(id)).toBe('done');
    expect(world.chain.unspent(script.address).filter((u) => u.lovelace === ada(3))).toHaveLength(1);
  });
});

describe('a stranger naming somebody\'s order', () => {
  it('leaves that order out, and batches the rest', async () => {
    world = new World();
    await world.ready();
    const players = [world.join(1), world.join(2)];
    const stranger = world.join('stranger');
    world.head.synced = false;
    const ids: string[] = [];
    await world.run(1);
    world.head.synced = true;
    for (const who of players) ids.push(await world.deposit(who));
    world.head.synced = false;
    world.chain.mine();
    const victim = `${ids[0]}#0`;
    // A deposit of the stranger's own that names the victim's order.
    const commits = [
      { txHash: ids[0]!, index: 0, recipient: parseWalletAddress(stranger.wallet), lovelace: ada(3) },
    ];
    const datum = encodeDataHex(hydraDepositDatum({ headId: HEAD_ID, deadline: world.chain.now + 3_600_000, commits }));
    world.chain.force([], [{ address: HYDRA, lovelace: ada(3), hasAssets: false, datum }]);
    world.chain.mine();
    world.head.synced = true;
    await world.run(2);
    const orders = world.jobs('deposit')[0]!.data.orders!;
    expect(orders.map((o) => o.ref)).toEqual([`${ids[1]}#0`]);
    expect((await world.service.operatorStatus()).warnings.map((w) => w.code)).toContain('claimed-orders');
    expect(await world.status(ids[0]!)).toBe('waiting');
    expect(world.chain.unspent(script.address).map(refOf)).toContain(victim);
  });

  it('never reports done for something else under the reference in the head', async () => {
    world = new World();
    await world.ready();
    const who = world.join(1);
    const [id] = await world.waiting([who]);
    await world.run(1);
    const batch = world.jobs('deposit')[0]!.txId;
    world.head.increment(batch, { silently: true });
    world.head.snapshot.get(`${id}#0`)!.lovelace = ada(1);
    await world.run(2);
    expect(await world.status(id!)).toBe('batched');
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
