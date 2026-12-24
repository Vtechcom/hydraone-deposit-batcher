// Prints what a batch costs at the sizes asked for, and the largest one that fits.
//   node tools/measure.mjs [sizes...]
import { applied, readJson } from './blueprint.mjs';
import { LIMITS, depositBatch, fits, recovery, withdrawBatch, withdrawalMinimum } from './tx.mjs';

const validator = applied(readJson('preprod.json'));
const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1, 20, 40, 50];
const share = (value, limit) => `${Math.round((value / limit) * 100)}%`;

/** The largest n for which the transaction fits, assuming that a larger one never costs less. */
function largest(build) {
  let low = 1;
  let high = 2;
  while (fits(build(high))) [low, high] = [high, high * 2];
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (fits(build(middle))) low = middle;
    else high = middle;
  }
  return low;
}

for (const [name, build] of [
  ['deposit batch', (n) => depositBatch(validator, n)],
  ['withdrawal batch', (n) => withdrawBatch(validator, n)],
  ['hydra recovery', (n) => recovery(n)],
]) {
  console.log(`\n${name} (players with a staking part)`);
  console.log('n\tbytes\tmemory\t\tCPU\t\tfee');
  const row = (n) => {
    const t = build(n);
    console.log(`${n}\t${t.size}\t${t.mem} ${share(t.mem, LIMITS.mem)}\t${t.steps} ${share(t.steps, LIMITS.steps)}\t${(t.fee / 1e6).toFixed(3)}${fits(t) ? '' : '\tdoes not fit'}`);
  };
  sizes.forEach(row);
  const n = largest(build);
  console.log('largest that fits:', n);
  row(n);
}

console.log('\nminimum ADA of a withdrawal order (lovelace)');
for (const staked of [true, false]) console.log(staked ? 'with a staking part' : 'without', withdrawalMinimum(validator, staked));
