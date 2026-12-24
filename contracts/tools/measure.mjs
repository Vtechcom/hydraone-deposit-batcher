// Prints what a batch costs at the sizes asked for, and the largest one that fits.
//   node tools/measure.mjs [sizes...]
import { applied, readJson } from './blueprint.mjs';
import { HEAD_LIMITS, LIMITS, depositBatch, fits, longNames, recovery, withdrawBatch, withdrawalMinimum } from './tx.mjs';

const validator = applied(readJson('preprod.json'));
const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [1, 20, 40, 50];
const share = (value, limit) => `${Math.round((value / limit) * 100)}%`;

/** The largest n that passes, assuming that a larger one never costs less. */
function largest(passes) {
  let low = 1;
  let high = 2;
  while (passes(high)) [low, high] = [high, high * 2];
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (passes(middle)) low = middle;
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
  const n = largest((size) => fits(build(size)));
  console.log('largest that fits:', n);
  row(n);
}

const inHead = largest((n) => fits(withdrawBatch(validator, n), HEAD_LIMITS));
console.log('\nwithdrawals in a head with the sample parameters:', inHead);

console.log('\nrecovery with the longest ids a batch transaction can carry');
console.log('rows\tid bytes\tmemory\t\tCPU');
const carries = (n, length) => depositBatch(validator, n, { names: longNames(n, length) }).size <= LIMITS.size;
for (const n of [2, 10, 30, 53]) {
  // Bytes are the only limit the ids move: every row costs the batch the same otherwise.
  // Ids longer than this would not fit beside each other in any transaction.
  let [low, high] = [32, Math.floor(LIMITS.size / n) + 1];
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (carries(n, middle)) low = middle;
    else high = middle;
  }
  const t = recovery(n, { names: longNames(n, low) });
  console.log(`${n}\t${low}\t\t${t.mem} ${share(t.mem, LIMITS.mem)}\t${t.steps} ${share(t.steps, LIMITS.steps)}`);
}

console.log('\nminimum ADA of a withdrawal order (lovelace)');
for (const staked of [true, false]) console.log(staked ? 'with a staking part' : 'without', withdrawalMinimum(validator, staked));
