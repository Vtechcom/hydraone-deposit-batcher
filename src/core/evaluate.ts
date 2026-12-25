// Execution units, computed in this process for L1 and the head alike.

import { evaluator } from 'scalus';

import { C, PREPROD, txInput, txOutput, type ProtocolParams, type Utxo } from './ledger.ts';
import { fromHex } from './plutus.ts';

export interface ExUnits {
  mem: number;
  steps: number;
}

export class ScriptFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScriptFailed';
  }
}

/**
 * The units of every spend redeemer, keyed by the index of its input in ledger order.
 * `resolved` holds every input, reference input and collateral input of the transaction.
 */
export function evaluate(txCbor: string, resolved: readonly Utxo[], params: ProtocolParams): Map<number, ExUnits> {
  const pairs = new Map<string, Uint8Array>();
  for (const u of resolved) {
    const output = txOutput({
      address: u.address,
      lovelace: u.lovelace,
      ...(u.datum !== undefined && { datumHex: u.datum }),
      ...(u.refScript !== undefined && { refScript: u.refScript }),
    });
    pairs.set(`${u.txHash}#${u.index}`, fromHex(`82${txInput(u).to_hex()}${output.to_hex()}`));
  }
  try {
    const budgets = evaluator.evaluateTx(
      fromHex(txCbor),
      [...pairs.values()],
      { zeroTime: PREPROD.zeroTime, zeroSlot: PREPROD.zeroSlot, slotLength: PREPROD.slotLength },
      { PlutusV3: params.costModelV3 },
      params.protocolMajor,
    );
    return new Map(
      budgets
        .filter((b) => b.tag === 'Spend')
        .map((b) => [b.index, { mem: Number(b.budget.memory), steps: Number(b.budget.steps) }]),
    );
  } catch (error) {
    const e = error as { message?: string; logs?: readonly string[] };
    const logs = e.logs?.length ? ` [${e.logs.join(' | ').slice(0, 500)}]` : '';
    throw new ScriptFailed(`script evaluation failed: ${String(e.message).slice(0, 1000)}${logs}`);
  }
}

/** The cost models in the form the script data hash is computed from. */
export function costModels(params: ProtocolParams) {
  const models = C.Costmdls.new();
  const model = C.CostModel.new();
  params.costModelV3.forEach((v, i) => model.set(i, C.Int.from_str(String(v))));
  models.insert(C.Language.new_plutus_v3(), model);
  return models;
}
