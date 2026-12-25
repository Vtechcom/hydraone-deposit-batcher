import { describe, expect, it } from 'vitest';

import { evaluate } from '../src/core/evaluate.ts';
import type { Utxo } from '../src/core/ledger.ts';
import { b0, params } from './support.ts';

describe('execution units', () => {
  // Batches of 1, 20 and 40 orders, a refund, a recovery of 40 and a fee collection.
  it.each(b0.transactions.map((t) => [t.txId.slice(0, 8), t] as const))(
    'are what preprod accepted: %s',
    (_, t) => {
      const utxos: Utxo[] = t.utxos.map((u) => ({
        ...u,
        lovelace: BigInt(u.lovelace),
        hasAssets: false,
        ...(u.refScriptHash && { refScript: b0.scripts[u.refScriptHash]! }),
      }));
      const spent = [...evaluate(t.cbor, utxos, params).values()];
      expect({
        mem: spent.reduce((s, x) => s + x.mem, 0),
        steps: spent.reduce((s, x) => s + x.steps, 0),
      }).toEqual(t.units);
    },
  );
});
