// The largest batches that fit one transaction on preprod, evaluated on the real script.
import { beforeAll, describe, expect, test } from 'vitest';

import { applied, readJson } from '../tools/blueprint.mjs';
import { depositBatch, fits, longNames, recovery, withdrawBatch, withdrawalMinimum } from '../tools/tx.mjs';

// Players with a staking part, which makes commits and datums larger.
const DEPOSITS = 53;
const WITHDRAWALS = 67;

describe('limits', { timeout: 180_000 }, () => {
  let validator;
  beforeAll(() => {
    validator = applied(readJson('preprod.json'));
  }, 180_000);

  test(`a batch of ${DEPOSITS} deposits fits and one more does not`, () => {
    expect(fits(depositBatch(validator, DEPOSITS))).toBe(true);
    expect(fits(depositBatch(validator, DEPOSITS + 1))).toBe(false);
  });

  test('the largest deposit batch can still be recovered, outputs in datum order', () => {
    expect(fits(recovery(DEPOSITS))).toBe(true);
    // Also with the longest ids a key could write into the rows of one batch.
    expect(fits(recovery(DEPOSITS, { names: longNames(DEPOSITS, 300) }))).toBe(true);
  });

  test(`a batch of ${WITHDRAWALS} withdrawals fits and one more does not`, () => {
    expect(fits(withdrawBatch(validator, WITHDRAWALS))).toBe(true);
    expect(fits(withdrawBatch(validator, WITHDRAWALS + 1))).toBe(false);
  });

  test('the smallest withdrawal order', () => {
    expect(withdrawalMinimum(validator, true).order).toBe(1_508_500);
    expect(withdrawalMinimum(validator, false).order).toBe(1_340_410);
  });
});
