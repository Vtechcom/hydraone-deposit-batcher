import { describe, expect, it } from 'vitest';

import { ScriptFailed } from '../src/core/evaluate.ts';
import { C, msToSlot, slotToMs, type Utxo } from '../src/core/ledger.ts';
import { feeless, headCharges } from '../src/core/head/fees.ts';
import type { HeadApi } from '../src/core/head/api.ts';
import { TxTooLarge } from '../src/core/tx/build.ts';
import {
  buildBatchDeposit,
  buildHeadWithdraw,
  buildL1Withdraw,
  drawNames,
  type BatchDepositInput,
} from '../src/core/tx/batch.ts';
import { readHydraDeposit } from '../src/core/contract.ts';
import {
  ada,
  batcher,
  depositOrder,
  depositUtxo,
  feeWallet,
  HEAD_ID,
  operator,
  params,
  player,
  potUtxo,
  referenceScript,
  script,
  signer,
  utxo,
  withdrawOrder,
  withdrawUtxo,
} from './support.ts';

const validFrom = msToSlot(Date.parse('2026-12-24T10:00:00Z'));
const validTo = validFrom + 120;

const batch = (over: Partial<BatchDepositInput> = {}): BatchDepositInput => {
  const input = {
    script,
  referenceScript: referenceScript(),
  params,
  wallet: feeWallet(),
  operator: operator.keyHash,
  headId: HEAD_ID,
  orders: [depositUtxo(depositOrder(player(1))), depositUtxo(depositOrder(player(2)))],
  pots: [potUtxo(ada(7))],
  deadline: slotToMs(validTo) + script.minLockMs + 10_000,
  validFrom,
    validTo,
    ...over,
  };
  return { ...input, names: over.names ?? drawNames(input.orders.length) };
};

const outputs = (cbor: string) => {
  const body = C.Transaction.from_hex(cbor).body().outputs();
  return Array.from({ length: body.len() }, (_, i) => ({
    address: body.get(i).address().to_bech32(),
    lovelace: BigInt(body.get(i).amount().coin().to_str()),
  }));
};

describe('batch deposit', () => {
  it('pays the Hydra script the amounts and the pot the fees', () => {
    const tx = buildBatchDeposit(batch());
    const [deposit, pot] = outputs(tx.cbor);
    expect(deposit!.lovelace).toBe(ada(10));
    expect(pot).toEqual({ address: script.address, lovelace: ada(10) });
  });

  it('names the outputs at random, in increasing order, and never after the orders', () => {
    const orders = Array.from({ length: 6 }, (_, i) => depositUtxo(depositOrder(player(i))));
    const tx = buildBatchDeposit(batch({ orders }));
    const datum = C.Transaction.from_hex(tx.cbor).body().outputs().get(0).plutus_data()!.to_hex();
    const names = readHydraDeposit(datum)!.commits.map((c) => c.txHash);
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(6);
    for (const o of orders) expect(names).not.toContain(o.utxo.txHash);
    // The names go to the orders in the order of the inputs.
    expect(tx.rows.map((r) => r.utxo.txHash)).toEqual(orders.map((o) => o.utxo.txHash).sort());
    expect(tx.rows.map((r) => r.name)).toEqual(names.map((n) => `${n}#0`));
    expect(drawNames(6)).not.toEqual(drawNames(6));
  });

  it('opens the pot itself when the first fee is enough, and tops it up when not', () => {
    const one = [depositUtxo(depositOrder(player(1)))];
    expect(outputs(buildBatchDeposit(batch({ orders: one, pots: [] })).cbor)[1]!.lovelace).toBe(ada(1.5));
    const cheap = [depositUtxo(depositOrder(player(1), { fee: 0n }))];
    const tx = buildBatchDeposit(batch({ orders: cheap, pots: [] }));
    expect(outputs(tx.cbor)[1]!.lovelace).toBeGreaterThan(ada(0.9));
  });

  it('fits 20 orders in the limits, and refuses 60', () => {
    const of = (n: number) => Array.from({ length: n }, (_, i) => depositUtxo(depositOrder(player(i))));
    const twenty = buildBatchDeposit(batch({ orders: of(20) }));
    expect(twenty.size).toBeLessThan(params.maxTxSize);
    // B0 measured 4.4 million memory units for 20 with the trial's validator.
    expect(twenty.units.mem).toBeLessThan(params.maxTxExMem / 2);
    expect(() => buildBatchDeposit(batch({ orders: of(60) }))).toThrow(TxTooLarge);
  });

  it.each<[string, Partial<BatchDepositInput>]>([
    ['another head', { orders: [depositUtxo(depositOrder(player(1), { headId: 'cd'.repeat(28) }))] }],
    ['another batcher', { orders: [depositUtxo(depositOrder(player(1), { batcher: signer('other').keyHash }))] }],
    ['another operator', { orders: [depositUtxo(depositOrder(player(1), { operator: signer('other').keyHash }))] }],
    ['a payout below 2 ADA', { orders: [depositUtxo(depositOrder(player(1)), ada(1.9))] }],
    ['an upper bound past refundAfter', { orders: [depositUtxo(depositOrder(player(1), { refundAfter: slotToMs(validTo) - 1000 }))] }],
    ['a pot of another operator', { pots: [potUtxo(ada(7), signer('other').keyHash)] }],
    ['a deadline that leaves the head too little time', { deadline: slotToMs(validTo) + script.minLockMs - 1000 }],
    ['a deadline that locks the money too long', { deadline: slotToMs(validFrom) + script.maxLockMs + 1000 }],
  ])('is refused by the validator with %s', (_, over) => {
    expect(() => buildBatchDeposit(batch(over))).toThrow(ScriptFailed);
  });
});

describe('batch withdrawal', () => {
  const orders = () => [
    withdrawUtxo(withdrawOrder(player(1)), ada(2)),
    withdrawUtxo(withdrawOrder(player(2)), ada(4)),
    withdrawUtxo(withdrawOrder(player(1)), ada(3)),
  ];
  const headParams = { ...params, minFeeA: 0, minFeeB: 0, priceMem: 0, priceStep: 0, refScriptFeePerByte: 0 };
  const collateral = (): Utxo => utxo(batcher.address, ada(1));

  it('pays every order in the head, without a fee and signed by the batcher', () => {
    const list = orders();
    const tx = buildHeadWithdraw({ script, params: headParams, batcher: batcher.keyHash, orders: list, collateral: collateral(), validTo });
    expect(tx.fee).toBe(0n);
    expect(C.Transaction.from_hex(tx.cbor).body().ttl_bignum()!.to_str()).toBe(String(validTo));
    expect(outputs(tx.cbor).map((o) => o.lovelace).sort()).toEqual([ada(2), ada(3), ada(4)].sort());
    const required = C.Transaction.from_hex(tx.cbor).body().required_signers()!;
    expect(required.get(0).to_hex()).toBe(batcher.keyHash);
  });

  it('never gets a fee into the head, whatever its parameters say', async () => {
    // Preprod's own parameters charge for everything.
    expect(headCharges(params)).toEqual(['txFeePerByte', 'txFeeFixed', 'executionUnitPrices', 'minFeeRefScriptCostPerByte']);
    const built = buildHeadWithdraw({ script, params, batcher: batcher.keyHash, orders: orders(), collateral: collateral(), validTo });
    expect(built.fee).toBe(0n);
    // One that has a fee is not passed on to the node.
    const paid = buildL1Withdraw({ referenceScript: referenceScript(), params, wallet: feeWallet(), orders: orders(), validTo });
    const node = feeless({} as HeadApi);
    await expect(node.submit(paid.cbor)).rejects.toThrow('never sent into a head');
    await expect(node.decommit(paid.cbor)).rejects.toThrow('never sent into a head');
  });

  it('pays them on L1 from the fee wallet when the head is closed', () => {
    const tx = buildL1Withdraw({ referenceScript: referenceScript(), params, wallet: feeWallet(), orders: orders(), validTo });
    expect(tx.fee).toBeGreaterThan(0n);
    expect(outputs(tx.cbor)).toHaveLength(4);
  });

  it('is refused by the validator for an order of another batcher, or signed by another key', () => {
    const other = signer('other').keyHash;
    const theirs = [withdrawUtxo(withdrawOrder(player(1), { batcher: other }))];
    const base = { script, params: headParams, collateral: collateral(), validTo };
    expect(() => buildHeadWithdraw({ ...base, batcher: batcher.keyHash, orders: theirs })).toThrow(ScriptFailed);
    expect(() => buildHeadWithdraw({ ...base, batcher: other, orders: orders() })).toThrow(ScriptFailed);
  });
});
