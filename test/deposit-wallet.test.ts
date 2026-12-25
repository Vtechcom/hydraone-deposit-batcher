// Deposits from wallets as players have them: tokens beside the ADA, and many small UTxOs.

import { afterEach, describe, expect, it } from 'vitest';

import { C } from '../src/core/ledger.ts';
import { ada, script, type Player } from './support.ts';
import { World } from './world.ts';

let world: World;
afterEach(() => world.dispose());

const POLICY = 'cd'.repeat(28);
const unit = (name: number | string, policy = POLICY) => policy + Buffer.from(`token ${name}`).toString('hex');

/** A player whose wallet holds exactly these UTxOs. */
const wallet = async (utxos: [number, Record<string, bigint>?][]) => {
  world = new World();
  await world.ready();
  const who = world.join('tokens', ada(0));
  for (const u of world.chain.unspent(who.wallet)) world.chain.ledger.delete(`${u.txHash}#${u.index}`);
  for (const [lovelace, assets] of utxos) world.chain.fund(who.wallet, ada(lovelace), assets);
  return who;
};

const held = (who: Player) => {
  const sum: Record<string, bigint> = {};
  for (const u of world.chain.unspent(who.wallet)) {
    for (const [name, q] of u.assets ?? []) sum[name] = (sum[name] ?? 0n) + q;
  }
  return sum;
};

/**
 * What the page of the game asks of a deposit before it is signed: a payment and nothing else,
 * one output to the script holding ADA alone, everything else to the wallet, a modest fee.
 */
function asThePageReadsIt(txCbor: string, who: Player, total: bigint) {
  const tx = C.Transaction.from_hex(txCbor);
  const body = tx.body();
  expect(body.mint()).toBeUndefined();
  expect(body.collateral()).toBeUndefined();
  expect(body.certs()).toBeUndefined();
  expect(body.withdrawals()).toBeUndefined();
  expect(BigInt(body.fee().to_str())).toBeLessThanOrEqual(ada(2));
  const outputs = Array.from({ length: body.outputs().len() }, (_, i) => body.outputs().get(i));
  const [paid, ...rest] = outputs;
  expect(paid!.address().to_bech32()).toBe(script.address);
  expect(paid!.amount().multiasset()).toBeUndefined();
  expect(BigInt(paid!.amount().coin().to_str())).toBe(total);
  for (const o of rest) expect(o.address().to_bech32()).toBe(who.wallet);
  return {
    inputs: body.inputs().len(),
    change: rest.map((o) => ({ lovelace: BigInt(o.amount().coin().to_str()), tokens: o.amount().multiasset() !== undefined })),
  };
}

/** Builds, signs and sends it: the fake chain applies the ledger's rules for value and size. */
async function deposit(who: Player, amount: number) {
  const built = await world.service.buildDeposit({ address: who.wallet, amount: ada(amount) });
  const shape = asThePageReadsIt(built.txCbor, who, built.total);
  await world.service.submit({ txId: built.txId, txCbor: who.sign(built.txCbor) });
  world.chain.mine();
  // Taken into a block: the money is at the script.
  expect(world.chain.txs.has(built.txId)).toBe(true);
  // 2 ADA or more stays in an output of ADA alone, for the collateral of a refund.
  expect(shape.change.some((o) => !o.tokens && o.lovelace >= ada(2))).toBe(true);
  return shape;
}

const said = (who: Player, amount: number) =>
  world.service.buildDeposit({ address: who.wallet, amount: ada(amount) }).then(
    () => 'built',
    (e: { code: string; message: string }) => `${e.code}: ${e.message}`,
  );

describe('a deposit from a wallet with tokens', () => {
  it('spends UTxOs with tokens when there is no other ADA, and gives every token back', async () => {
    const who = await wallet(Array.from({ length: 10 }, (_, i) => [2, { [unit(i % 3)]: 7n }]));
    const before = held(who);
    await deposit(who, 10);
    expect(held(who)).toEqual(before);
  });

  it('leaves them alone while ADA alone is enough, and takes as few as it needs otherwise', async () => {
    const who = await wallet([
      [20],
      [30, { [unit('a')]: 1n }],
      [3, { [unit('b')]: 1n, [unit('c')]: 1n, [unit('d')]: 1n }],
    ]);
    expect((await deposit(who, 10)).inputs).toBe(1);
    const mixed = await wallet([
      [5],
      [30, { [unit('a')]: 2n ** 63n }],
      [3, { [unit('b')]: 1n, [unit('c')]: 1n, [unit('d')]: 1n }],
    ]);
    const before = held(mixed);
    // The one with most ADA for each asset is enough beside the 5.
    expect((await deposit(mixed, 10)).inputs).toBe(2);
    expect(held(mixed)).toEqual(before);
  });

  it('splits the tokens of one large UTxO into outputs the ledger takes', async () => {
    const many = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [unit(i, `${(i % 4) + 1}`.repeat(56)), 1n]));
    const who = await wallet([[100, many]]);
    const before = held(who);
    const { change } = await deposit(who, 10);
    expect(change.filter((o) => o.tokens).length).toBeGreaterThan(1);
    expect(held(who)).toEqual(before);
  });
});

describe('a deposit from many small UTxOs', () => {
  it('is made of more than a hundred of them', async () => {
    const who = await wallet(Array.from({ length: 150 }, () => [1.2]));
    expect((await deposit(who, 150)).inputs).toBeGreaterThan(100);
  });

  it('says what the wallet has and what is needed when it is not enough', async () => {
    const who = await wallet([[4], [3, { [unit(1)]: 1n }]]);
    expect(await said(who, 10)).toMatch(
      /^INSUFFICIENT_FUNDS: Your wallet has 7 ADA that can be used, and this deposit needs about 1\d\.\d+ ADA: 10 ADA to deposit, 1\.5 ADA fee, about 0\.\d+ ADA network fee, 2 ADA that stays with you and 1\.\d+ ADA that stays with your tokens\.$/,
    );
  });

  it('says so when they are too many for one transaction, unless one large one with tokens will do', async () => {
    const dust = Array.from({ length: 600 }, (): [number] => [1]);
    expect(await said(await wallet(dust), 490)).toMatch(
      /^INSUFFICIENT_FUNDS: Your wallet has 600 ADA, but in 600 pieces, too many for one transaction\./,
    );
    const who = await wallet([...dust, [450, { [unit(1)]: 1n }]]);
    expect((await deposit(who, 490)).inputs).toBeLessThan(100);
  });
});
