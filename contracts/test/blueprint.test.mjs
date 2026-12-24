// plutus.json and preprod.json must be what the sources give.
import { describe, expect, test } from 'vitest';

import { applied, freshBlueprint, installedAiken, pinnedAiken, readJson } from '../tools/blueprint.mjs';

describe('blueprint', { timeout: 180_000 }, () => {
  test('the installed compiler is the pinned one', () => {
    expect(installedAiken()).toBe(pinnedAiken());
  });

  test('plutus.json matches the sources', () => {
    expect(readJson('plutus.json')).toEqual(freshBlueprint());
  });

  test('preprod.json names the script these parameters give', () => {
    const preprod = readJson('preprod.json');
    const { hash, address } = applied(preprod);
    expect({ script_hash: preprod.script_hash, address: preprod.address }).toEqual({ script_hash: hash, address });
  });
});
