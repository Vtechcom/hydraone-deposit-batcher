// Full batch, withdrawal and recovery transactions on made-up UTxOs, evaluated offline with
// `aiken tx simulate`. Nothing here reaches a network.
//
// The simulator was checked against a batch of 40 on preprod (a43dd416…): the same memory to
// the unit, and CPU within 0.003%.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CardanoWASM as C } from '@hydra-sdk/cardano-wasm';

import { action, address, encode, con, hydraDeposit, order, payout } from './data.mjs';
import { readJson } from './blueprint.mjs';

/** Preprod protocol parameters, epoch 333. */
export const LIMITS = { mem: 16_500_000, steps: 10_000_000_000, size: 16_384 };
/** Those of a head with the sample parameters of hydra-node (hydra-cluster/config). */
export const HEAD_LIMITS = { mem: 14_000_000, steps: 10_000_000_000, size: 10_250 };
const PRICES = { feePerByte: 44, feeFixed: 155_381, mem: 0.0577, step: 0.0000721, refScriptByte: 15, collateralPercent: 150n, coinsPerByte: 4310 };

const big = (n) => C.BigNum.from_str(String(n));
const hash = (seed, size = 32) => createHash('sha256').update(seed).digest('hex').slice(0, size * 2);
const keyHash = (seed) => hash(seed, 28);
const key = C.PrivateKey.from_normal_bytes(Buffer.from(hash('batcher-key'), 'hex'));

const HEAD_ID = keyHash('head');
const BATCHER = key.to_public().hash().to_hex();
const OPERATOR = keyHash('operator');
const hydraScript = readJson('tools/hydra-deposit.json');

const enterprise = (credential) => C.EnterpriseAddress.new(0, credential).to_address();
const scriptAddress = (h) => enterprise(C.Credential.from_scripthash(C.ScriptHash.from_hex(h)));
const keyAddress = (payment, stake) =>
  stake
    ? C.BaseAddress.new(0, C.Credential.from_keyhash(C.Ed25519KeyHash.from_hex(payment)), C.Credential.from_keyhash(C.Ed25519KeyHash.from_hex(stake))).to_address()
    : enterprise(C.Credential.from_keyhash(C.Ed25519KeyHash.from_hex(payment)));

const plutusScript = (cbor) => C.PlutusScript.new_v3(Buffer.from(cbor, 'hex'));

function output({ address: to, lovelace, datum, refScript }) {
  const out = C.TransactionOutput.new(to, C.Value.new(big(lovelace)));
  if (datum) out.set_plutus_data(C.PlutusData.from_bytes(encode(datum)));
  if (refScript) out.set_script_ref(C.ScriptRef.new_plutus_script(plutusScript(refScript)));
  return out;
}

export const minAda = (spec) => Number(C.min_ada_for_output(output({ ...spec, lovelace: 10_000_000 }), C.DataCost.new_coins_per_byte(big(PRICES.coinsPerByte))).to_str());

/** A player with a key address; `staked` adds a staking part, as most wallets have. */
export function player(i, staked = true) {
  const payment = keyHash(`player-${i}`);
  const stake = staked ? keyHash(`stake-${i}`) : undefined;
  return { owner: payment, data: address(payment, stake), address: keyAddress(payment, stake) };
}

const inOrder = (list) => [...list].sort((a, b) => (a.txHash === b.txHash ? a.index - b.index : a.txHash < b.txHash ? -1 : 1));
const inputSet = (list) => {
  const set = C.TransactionInputs.new();
  for (const u of list) set.add(C.TransactionInput.new(C.TransactionHash.from_hex(u.txHash), u.index));
  return set;
};
const outputList = (list) => {
  const outputs = C.TransactionOutputs.new();
  for (const o of list) outputs.add(output(o));
  return outputs;
};

function simulate(tx, resolved) {
  const dir = mkdtempSync(join(tmpdir(), 'batcher-sim-'));
  try {
    writeFileSync(join(dir, 'tx'), tx);
    // The simulator wants a plain array of inputs, without the set tag.
    writeFileSync(join(dir, 'inputs'), inputSet(resolved).to_hex().replace(/^d90102/, ''));
    writeFileSync(join(dir, 'outputs'), outputList(resolved).to_hex());
    const printed = execFileSync('aiken', ['tx', 'simulate', join(dir, 'tx'), join(dir, 'inputs'), join(dir, 'outputs'), '--zero-time', '1655769600000', '--zero-slot', '86400'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return JSON.parse(printed.slice(printed.indexOf('['))).map((b) => ({ mem: b.mem, steps: b.cpu }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Assembles and evaluates a transaction. Inputs with a `redeemer` are script inputs. The change
 * output, the fee, execution units and one signature are filled in, so the size is the real one.
 */
function evaluate({ inputs, outputs, change, refInputs = [], script, collateral, collateralReturn, requiredSigner, validFrom, validTo, zeroFee }) {
  const spent = inOrder(inputs);
  const total = spent.reduce((s, u) => s + u.lovelace, 0n);
  const paid = outputs.reduce((s, o) => s + BigInt(o.lovelace), 0n);
  const assemble = (fee, units) => {
    const outs = [...outputs];
    if (change) outs.push({ address: change, lovelace: total - paid - fee });
    const body = C.TransactionBody.new_tx_body(inputSet(spent), outputList(outs), big(fee));
    if (validFrom !== undefined) body.set_validity_start_interval_bignum(big(validFrom));
    if (validTo !== undefined) body.set_ttl(big(validTo));
    if (refInputs.length) body.set_reference_inputs(inputSet(refInputs));
    if (requiredSigner) {
      const hashes = C.Ed25519KeyHashes.new();
      hashes.add(C.Ed25519KeyHash.from_hex(requiredSigner));
      body.set_required_signers(hashes);
    }
    const redeemers = C.Redeemers.new();
    let n = 0;
    spent.forEach((u, i) => {
      if (!u.redeemer) return;
      const budget = units[n++] ?? { mem: 0, steps: 0 };
      redeemers.add(C.Redeemer.new(C.RedeemerTag.new_spend(), big(i), C.PlutusData.from_bytes(encode(u.redeemer)), C.ExUnits.new(big(budget.mem), big(budget.steps))));
    });
    // Only its size matters here; the simulator does not check it.
    body.set_script_data_hash(C.ScriptDataHash.from_hex(hash('script-data')));
    body.set_collateral(inputSet([collateral]));
    if (collateralReturn) {
      const needed = (fee * PRICES.collateralPercent + 99n) / 100n;
      body.set_total_collateral(big(needed));
      body.set_collateral_return(output({ address: collateralReturn, lovelace: collateral.lovelace - needed }));
    }
    const witnesses = C.TransactionWitnessSet.new();
    witnesses.set_redeemers(redeemers);
    if (script) {
      const scripts = C.PlutusScripts.new();
      scripts.add(plutusScript(script));
      witnesses.set_plutus_scripts(scripts);
    }
    const tx = C.FixedTransaction.from_hex(C.Transaction.new(body, witnesses).to_hex());
    tx.sign_and_add_vkey_signature(key);
    return tx.to_hex();
  };
  const resolved = [...spent, ...refInputs, collateral];
  const units = simulate(assemble(zeroFee ? 0n : 2_000_000n, []), resolved);
  const mem = units.reduce((s, u) => s + u.mem, 0);
  const steps = units.reduce((s, u) => s + u.steps, 0);
  let fee = 0n;
  if (!zeroFee) {
    const size = assemble(2_000_000n, units).length / 2;
    const reference = refInputs.reduce((s, u) => s + (u.refScript ? u.refScript.length / 2 : 0), 0);
    fee = BigInt(Math.ceil(PRICES.feePerByte * size + PRICES.feeFixed + PRICES.mem * mem + PRICES.step * steps + PRICES.refScriptByte * reference));
  }
  return { size: assemble(fee, units).length / 2, mem, steps, fee: Number(fee) };
}

const wallet = keyAddress(BATCHER);
const plain = (label, lovelace) => ({ txHash: hash(label), index: 0, address: wallet, lovelace });
const reference = (cbor) => ({ txHash: hash('reference'), index: 0, address: wallet, lovelace: 20_000_000n, refScript: cbor });

const AMOUNT = 5_000_000n;
const FEE = 1_500_000n;
const SLOT = 142_400_000;
const msOfSlot = (slot) => (slot + 1_655_683_200) * 1000;

/**
 * The names a batcher gives the commits: random transaction ids, sorted, then assigned to the
 * rows in order.
 */
export const freshNames = (n) =>
  Array.from({ length: n }, (_, i) => hash(`name-${i}`))
    .sort()
    .map((txHash) => ({ txHash, index: 0 }));

/** `n` deposit orders and the fee pot into one Hydra deposit. */
export function depositBatch(validator, n, { staked = true, names = freshNames(n) } = {}) {
  const address_ = scriptAddress(validator.hash);
  const orders = inOrder(
    Array.from({ length: n }, (_, i) => {
      const who = player(i, staked);
      const datum = order.deposit({ owner: who.owner, recipient: who.data, headId: HEAD_ID, batcher: BATCHER, operator: OPERATOR, fee: FEE, refundAfter: msOfSlot(SLOT) + 3_600_000 });
      return { txHash: hash(`order-${i}`), index: 0, address: address_, lovelace: AMOUNT + FEE, datum, who };
    }),
  );
  const pot = { txHash: hash('pot'), index: 1, address: address_, lovelace: 2_000_000n, datum: order.fees({ batcher: BATCHER, operator: OPERATOR }) };
  const sorted = inOrder([...orders, pot, plain('wallet', 200_000_000n)]);
  const leader = sorted.findIndex((u) => u.datum);
  const inputs = sorted.map((u, i) => (u.datum ? { ...u, redeemer: i === leader ? action.batchDeposit : action.join(leader) } : u));
  const commits = orders.map((o, i) => ({ ...names[i], output: encode(payout(o.who.data, AMOUNT)) }));
  const deadline = msOfSlot(SLOT + 90) + 610_000;
  return evaluate({
    inputs,
    outputs: [
      { address: scriptAddress(hydraScript.hash), lovelace: AMOUNT * BigInt(n), datum: hydraDeposit(HEAD_ID, deadline, commits) },
      { address: address_, lovelace: pot.lovelace + FEE * BigInt(n), datum: pot.datum },
    ],
    change: wallet,
    refInputs: [reference(validator.cbor)],
    collateral: plain('collateral', 10_000_000n),
    collateralReturn: wallet,
    requiredSigner: BATCHER,
    validFrom: SLOT - 30,
    validTo: SLOT + 90,
  });
}

/** The transaction in the head that pays `n` withdrawal orders, with the script inline. */
export function withdrawBatch(validator, n, { staked = true } = {}) {
  const address_ = scriptAddress(validator.hash);
  const orders = inOrder(
    Array.from({ length: n }, (_, i) => {
      const who = player(i, staked);
      return { txHash: hash(`withdraw-${i}`), index: 0, address: address_, lovelace: AMOUNT, datum: order.withdraw({ owner: who.owner, recipient: who.data, batcher: BATCHER }), who };
    }),
  );
  return evaluate({
    inputs: orders.map((u, i) => ({ ...u, redeemer: i === 0 ? action.batchWithdraw : action.join(0) })),
    outputs: orders.map((o) => ({ address: o.who.address, lovelace: AMOUNT })),
    script: validator.cbor,
    collateral: plain('collateral', 1_000_000n),
    requiredSigner: BATCHER,
    zeroFee: true,
  });
}

/**
 * Hydra's recovery of a deposit of `n` commits, which gives the money back after the deadline.
 * The outputs are in the order of the datum, which the increasing ids make Hydra's order too.
 */
export function recovery(n, { staked = true, names = freshNames(n) } = {}) {
  const players = Array.from({ length: n }, (_, i) => player(i, staked));
  const commits = players.map((who, i) => ({ ...names[i], output: encode(payout(who.data, AMOUNT)) }));
  const deadline = msOfSlot(SLOT);
  const total = AMOUNT * BigInt(n);
  const deposit = { txHash: hash('deposit'), index: 0, address: scriptAddress(hydraScript.hash), lovelace: total, datum: hydraDeposit(HEAD_ID, deadline, commits), redeemer: con(1, BigInt(n)) };
  return evaluate({
    inputs: [deposit, plain('payer', 50_000_000n)],
    outputs: players.map((who) => ({ address: who.address, lovelace: AMOUNT })),
    change: wallet,
    script: hydraScript.cbor,
    collateral: plain('collateral', 10_000_000n),
    collateralReturn: wallet,
    validFrom: SLOT + 1,
    validTo: SLOT + 300,
  });
}

/** Minimum ADA of a withdrawal order, and of the output that pays it. */
export function withdrawalMinimum(validator, staked) {
  const who = player(0, staked);
  const datum = order.withdraw({ owner: who.owner, recipient: who.data, batcher: BATCHER });
  return { order: minAda({ address: scriptAddress(validator.hash), datum }), payout: minAda({ address: who.address }) };
}

export const fits = (t, limits = LIMITS) => t.mem <= limits.mem && t.steps <= limits.steps && t.size <= limits.size;

/**
 * The most expensive names a batch can write for its recovery: ids of `length` bytes that only
 * differ at the end, and indexes as large as they come.
 */
export const longNames = (n, length, index = 2n ** 64n - 1n) =>
  Array.from({ length: n }, (_, i) => ({ txHash: 'ff'.repeat(length - 2) + i.toString(16).padStart(4, '0'), index }));
