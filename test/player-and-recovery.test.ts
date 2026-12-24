import { describe, expect, it } from 'vitest';

import { hydraDepositDatum, readHydraDeposit, readOrder } from '../src/core/contract.ts';
import { enterpriseAddress, parseWalletAddress } from '../src/core/address.ts';
import { ScriptFailed } from '../src/core/evaluate.ts';
import { C, msToSlot, scriptHashOf, slotToMs, type Utxo } from '../src/core/ledger.ts';
import { encodeDataHex } from '../src/core/plutus.ts';
import { drawNames } from '../src/core/tx/batch.ts';
import { buildCollect } from '../src/core/tx/collect.ts';
import { buildRefund } from '../src/core/tx/player.ts';
import { buildFeeRefund, buildRecovery, type FeeRefund } from '../src/core/tx/recover.ts';
import {
  ada,
  b0,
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

const outputs = (cbor: string) => {
  const list = C.Transaction.from_hex(cbor).body().outputs();
  return Array.from({ length: list.len() }, (_, i) => ({
    address: list.get(i).address().to_bech32(),
    lovelace: BigInt(list.get(i).amount().coin().to_str()),
  }));
};

describe('recovering a deposit the head did not take', () => {
  const deadline = Date.parse('2026-12-24T11:00:00Z');
  // Random names, as a batch draws them: the Hydra validator sorts the rows by name.
  const commits = drawNames(2).map((name, i) => ({ name, n: i + 1 })).map(({ name, n }) => ({
    txHash: name,
    index: 0,
    recipient: parseWalletAddress(player(n).wallet),
    lovelace: ada(5),
  }));
  const datum = encodeDataHex(hydraDepositDatum({ headId: HEAD_ID, deadline, commits }));
  const deposit = (): Utxo => utxo(enterpriseAddress(script.hydraDepositHash, true), ada(10), { datum });
  const refunds: FeeRefund[] = [
    { txHash: 'aa'.repeat(32), index: 1, address: player(1).wallet, fee: ada(1.5) },
    { txHash: 'aa'.repeat(32), index: 2, address: player(2).wallet, fee: ada(0.2) },
  ];
  const recovery = (from = msToSlot(deadline) + 1) =>
    buildRecovery({
      params,
      wallet: feeWallet(),
      deposit: deposit(),
      commits,
      hydraScript: b0.hydraDepositScript,
      refunds,
      validFrom: from,
      validTo: from + 120,
    });

  it('uses the script of the hash the contract is built with', () => {
    expect(scriptHashOf(b0.hydraDepositScript)).toBe(script.hydraDepositHash);
    expect(readHydraDeposit(datum)).toEqual({ headId: HEAD_ID, deadline, commits });
  });

  it('gives the deposit back in its order, then each fee once, raised to the minimum', () => {
    const out = outputs(recovery().cbor);
    expect(out.slice(0, 2)).toEqual(commits.map((c) => ({ address: c.recipient.bech32, lovelace: c.lovelace })));
    expect(out[2]).toEqual({ address: player(1).wallet, lovelace: ada(1.5) });
    expect(out[3]!.lovelace).toBeGreaterThan(ada(0.9));
    expect(out).toHaveLength(5);
  });

  it('is refused by the Hydra validator for rows that are not in the order of their names', () => {
    const turned = [...commits].reverse();
    const other = encodeDataHex(hydraDepositDatum({ headId: HEAD_ID, deadline, commits: turned }));
    const from = msToSlot(deadline) + 1;
    expect(() =>
      buildRecovery({
        params,
        wallet: feeWallet(),
        deposit: { ...deposit(), datum: other },
        commits: turned,
        hydraScript: b0.hydraDepositScript,
        refunds: [],
        validFrom: from,
        validTo: from + 120,
      }),
    ).toThrow(ScriptFailed);
  });

  it('is refused by the Hydra validator before the deadline', () => {
    expect(() => recovery(msToSlot(deadline) - 10)).toThrow(ScriptFailed);
  });

  it('can give the fees back alone when somebody else recovered', () => {
    const tx = buildFeeRefund({ params, wallet: feeWallet(), refunds, validTo: 1000 });
    expect(outputs(tx.cbor)).toHaveLength(3);
    expect(C.Transaction.from_hex(tx.cbor).auxiliary_data()).toBeDefined();
  });
});

describe('taking an order back', () => {
  const who = player(1);
  const order = depositOrder(who, { refundAfter: slotToMs(msToSlot(Date.parse('2026-12-24T11:00:00Z'))) });
  const after = msToSlot(order.refundAfter) + 1;
  const refund = (over: Partial<Parameters<typeof buildRefund>[0]> = {}) =>
    buildRefund({
      script,
      params,
      order: depositUtxo(order).utxo,
      owner: who.keyHash,
      address: who.wallet,
      funds: [utxo(who.wallet, ada(2))],
      referenceScript: referenceScript(),
      validFrom: after,
      validTo: after + 600,
      inHead: false,
      ...over,
    });

  it('returns everything but the network fee to the wallet', () => {
    const tx = refund();
    expect(outputs(tx.cbor)).toEqual([{ address: who.wallet, lovelace: ada(6.5) - tx.fee }]);
    const body = C.Transaction.from_hex(tx.cbor).body();
    expect(body.total_collateral()).toBeDefined();
    expect(body.collateral_return()!.address().to_bech32()).toBe(who.wallet);
  });

  it('is refused before refundAfter and for anybody but the owner', () => {
    expect(() => refund({ validFrom: after - 2 })).toThrow(ScriptFailed);
    expect(() => refund({ owner: signer('other').keyHash })).toThrow(ScriptFailed);
  });

  it('works for a withdrawal order in the head at any time', () => {
    const headParams = { ...params, minFeeA: 0, minFeeB: 0, priceMem: 0, priceStep: 0 };
    const tx = buildRefund({
      script,
      params: headParams,
      order: withdrawUtxo(withdrawOrder(who)).utxo,
      owner: who.keyHash,
      address: who.wallet,
      funds: [utxo(who.wallet, ada(2))],
      validTo: after,
      inHead: true,
    });
    expect(tx.fee).toBe(0n);
  });
});

describe('collecting the fees', () => {
  const collect = (by = operator) =>
    buildCollect({
      script,
      referenceScript: referenceScript(),
      params,
      pots: [potUtxo(ada(40)), potUtxo(ada(5))],
      operator: by,
      funds: [utxo(by.address, ada(5))],
      destination: by.address,
      validTo: 1000,
    });

  it('pays the operator all pots', () => {
    expect(outputs(collect().cbor)[0]).toEqual({ address: operator.address, lovelace: ada(45) });
  });

  it('is refused for the batcher key', () => {
    expect(() => collect(batcher)).toThrow(ScriptFailed);
  });
});

describe('datums anybody can write', () => {
  it('reads as no order what it cannot act on', () => {
    for (const datum of ['00', 'd87980', 'ff', 'd8799f41aaff', '9f'.repeat(5000)]) expect(readOrder(datum)).toBeNull();
    expect(readOrder(depositUtxo(depositOrder(player(1))).utxo.datum)?.kind).toBe('deposit');
  });
});
