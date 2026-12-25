// The tokens of a transaction's inputs, given back in outputs of their own.

import { minAda, txOutput, type OutputSpec, type ProtocolParams, type Utxo } from '../ledger.ts';

const MAX_QUANTITY = 2n ** 64n - 1n;
/** Upper bounds of the CBOR of a value: its coin and map, a policy, and an asset beside its name. */
const VALUE_BYTES = 13;
const POLICY_BYTES = 33;
const ASSET_BYTES = 11;

export function heldTokens(utxos: readonly Utxo[]): Map<string, bigint> {
  const sum = new Map<string, bigint>();
  for (const u of utxos) for (const [unit, quantity] of u.assets ?? []) sum.set(unit, (sum.get(unit) ?? 0n) + quantity);
  return sum;
}

/**
 * Outputs to `address` that hold exactly these tokens, each within the ledger's limit on the
 * size of a value and with the least ADA it may hold.
 */
export function tokenOutputs(tokens: ReadonlyMap<string, bigint>, address: string, params: ProtocolParams): OutputSpec[] {
  const bundles: Map<string, bigint>[] = [];
  let bundle = new Map<string, bigint>();
  let policies = new Set<string>();
  let size = VALUE_BYTES;
  const close = () => {
    if (bundle.size) bundles.push(bundle);
    bundle = new Map();
    policies = new Set();
    size = VALUE_BYTES;
  };
  // Sorted by unit, the assets of one policy stand together.
  for (const unit of [...tokens.keys()].sort()) {
    const policy = unit.slice(0, 56);
    const bytes = () => ASSET_BYTES + (unit.length - 56) / 2 + (policies.has(policy) ? 0 : POLICY_BYTES);
    // What one output cannot count goes into a second.
    for (let left = tokens.get(unit)!; left > 0n; left -= MAX_QUANTITY) {
      if (bundle.has(unit) || size + bytes() > params.maxValueSize) close();
      size += bytes();
      policies.add(policy);
      bundle.set(unit, left > MAX_QUANTITY ? MAX_QUANTITY : left);
    }
  }
  close();
  return bundles.map((assets) => ({ address, assets, lovelace: minAda({ address, assets }, params.coinsPerUtxoByte) }));
}

export const tokenOutputsSize = (outputs: readonly OutputSpec[]): number =>
  outputs.reduce((s, o) => s + txOutput(o).to_bytes().length, 0);
