// No transaction inside a head pays a fee, whatever the head's parameters say.
//
// A fee leaves the head's UTxO set and stays locked in the head output on L1. A decrement
// takes out only the outputs it pays, and a fanout demands that the head output holds
// exactly what it pays out, plus the burned tokens and the overhead fixed at Init
// (`Head.hs` of hydra 2.5.0, strict equality). After one lovelace of fee the head can never
// be fanned out: everybody's money in it stays locked. The node's ledger takes such a fee.
//
// So the builder sets the fee of a head transaction to 0 (`inHead`), nothing else is relayed
// to the node, and a head whose parameters ask for a fee is not used until they are 0.

import { C, type ProtocolParams } from '../ledger.ts';
import type { HeadApi } from './api.ts';

/** The parameters of the head that ask for a fee, by their names in the node's file. */
export function headCharges(params: ProtocolParams): string[] {
  const charged: [string, boolean][] = [
    ['txFeePerByte', params.minFeeA > 0],
    ['txFeeFixed', params.minFeeB > 0],
    ['executionUnitPrices', params.priceMem > 0 || params.priceStep > 0],
    ['minFeeRefScriptCostPerByte', params.refScriptFeePerByte > 0],
  ];
  return charged.filter(([, asked]) => asked).map(([name]) => name);
}

/** What the operator is told about a head that charges. */
export const headChargesWarning = (charged: readonly string[]): string =>
  `the head charges fees (${charged.join(', ')}), and a fee paid in a head stops it from ever being fanned out: ` +
  'deposits, withdrawals and refunds in the head wait. Set txFeePerByte, txFeeFixed, executionUnitPrices and ' +
  "minFeeRefScriptCostPerByte to 0 and restart the head's node with the new parameters; nothing else is needed";

function requireNoFee(txCbor: string): void {
  const fee = C.Transaction.from_hex(txCbor).body().fee().to_str();
  if (fee !== '0') throw new Error(`a transaction with a fee of ${fee} lovelace is never sent into a head`);
}

/** The node, reached through the rule: what has a fee is not passed on. */
export function feeless(head: HeadApi): HeadApi {
  return {
    start: (listener) => head.start(listener),
    stop: () => head.stop(),
    state: () => head.state(),
    utxos: () => head.utxos(),
    params: () => head.params(),
    pendingDeposits: () => head.pendingDeposits(),
    submit: async (txCbor) => {
      requireNoFee(txCbor);
      return head.submit(txCbor);
    },
    decommit: async (txCbor) => {
      requireNoFee(txCbor);
      return head.decommit(txCbor);
    },
  };
}
