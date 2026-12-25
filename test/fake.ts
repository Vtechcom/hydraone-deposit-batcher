// A scripted chain and head. The chain applies the ledger rules the service can get wrong:
// inputs unspent, value balanced, validity interval, signatures, minimum fee and ADA, and
// the real validators run on every script input. It proves nothing about how a provider or
// hydra-node behave; see the report.

import type { ChainApi, TxOnChain } from '../src/core/chain/api.ts';
import { ChainUnavailable, SubmitRejected } from '../src/core/chain/api.ts';
import { readHydraDeposit, type Commit } from '../src/core/contract.ts';
import { enterpriseAddress } from '../src/core/address.ts';
import { evaluate } from '../src/core/evaluate.ts';
import type { HeadApi, HeadEvent, HeadState } from '../src/core/head/api.ts';
import { C, minAda, msToSlot, refOf, sortInputs, txOutput, type ProtocolParams, type Utxo } from '../src/core/ledger.ts';
import { toHex } from '../src/core/plutus.ts';
import { b0, params as preprod, script, signer, txHash } from './support.ts';

export const HYDRA = enterpriseAddress(script.hydraDepositHash, true);

interface Parsed {
  txId: string;
  inputs: string[];
  references: string[];
  collateral: string[];
  outputs: Utxo[];
  fee: bigint;
  validFrom: number | null;
  validTo: number | null;
  required: string[];
  signers: Set<string>;
  declared: Map<number, { mem: number; steps: number }>;
  scriptBytes: number;
  metadata: unknown;
  size: number;
  cbor: string;
}

const refsOf = (set: ReturnType<ReturnType<typeof C.TransactionBody.from_hex>['inputs']> | undefined): string[] =>
  set
    ? Array.from({ length: set.len() }, (_, i) => `${set.get(i).transaction_id().to_hex()}#${set.get(i).index()}`)
    : [];

function parse(cbor: string): Parsed {
  const tx = C.Transaction.from_hex(cbor);
  const fixed = C.FixedTransaction.from_hex(cbor);
  const txId = fixed.transaction_hash().to_hex();
  const body = tx.body();
  const outputs: Utxo[] = Array.from({ length: body.outputs().len() }, (_, index) => {
    const o = body.outputs().get(index);
    const ref = o.script_ref()?.plutus_script();
    const datum = o.plutus_data()?.to_hex();
    return {
      txHash: txId,
      index,
      address: o.address().to_bech32(),
      lovelace: BigInt(o.amount().coin().to_str()),
      hasAssets: o.amount().multiasset() !== undefined,
      ...(o.amount().multiasset() && { assets: assetsOf(o.amount()) }),
      ...(datum && { datum }),
      ...(ref && { refScript: toHex(ref.bytes()), refScriptHash: ref.hash().to_hex() }),
    };
  });
  const signers = new Set<string>();
  const vkeys = tx.witness_set().vkeys();
  for (let i = 0; vkeys && i < vkeys.len(); i++) {
    const w = vkeys.get(i);
    const key = w.vkey().public_key();
    if (key.verify(fixed.transaction_hash().to_bytes(), w.signature())) signers.add(key.hash().to_hex());
  }
  const declared = new Map<number, { mem: number; steps: number }>();
  const redeemers = tx.witness_set().redeemers();
  for (let i = 0; redeemers && i < redeemers.len(); i++) {
    const r = redeemers.get(i);
    declared.set(Number(r.index().to_str()), {
      mem: Number(r.ex_units().mem().to_str()),
      steps: Number(r.ex_units().steps().to_str()),
    });
  }
  const general = tx.auxiliary_data()?.metadata();
  let metadata: unknown = null;
  const label = general?.get(C.BigNum.from_str('7268'));
  if (label) {
    const list = label.as_list();
    metadata = Array.from({ length: list.len() }, (_, i) => {
      const entry = list.get(i).as_list();
      return [`0x${toHex(entry.get(0).as_bytes())}`, Number(entry.get(1).as_int().to_str())];
    });
  }
  const required = body.required_signers();
  return {
    txId,
    inputs: refsOf(body.inputs()),
    references: refsOf(body.reference_inputs()),
    collateral: refsOf(body.collateral()),
    outputs,
    fee: BigInt(body.fee().to_str()),
    validFrom: body.validity_start_interval_bignum() ? Number(body.validity_start_interval_bignum()!.to_str()) : null,
    validTo: body.ttl_bignum() ? Number(body.ttl_bignum()!.to_str()) : null,
    required: required ? Array.from({ length: required.len() }, (_, i) => required.get(i).to_hex()) : [],
    signers,
    declared,
    scriptBytes: 0,
    metadata,
    size: cbor.length / 2,
    cbor,
  };
}

function assetsOf(value: ReturnType<ReturnType<typeof C.TransactionOutput.from_hex>['amount']>): Map<string, bigint> {
  const all = new Map<string, bigint>();
  const tokens = value.multiasset();
  if (!tokens) return all;
  const policies = tokens.keys();
  for (let p = 0; p < policies.len(); p++) {
    const assets = tokens.get(policies.get(p))!;
    const names = assets.keys();
    for (let n = 0; n < names.len(); n++) {
      const quantity = BigInt(assets.get(names.get(n))!.to_str());
      all.set(policies.get(p).to_hex() + toHex(names.get(n).name()), quantity);
    }
  }
  return all;
}

const keyOf = (address: string): string | null => {
  const a = C.Address.from_bech32(address);
  const cred = (C.BaseAddress.from_address(a) ?? C.EnterpriseAddress.from_address(a))?.payment_cred();
  return cred?.to_keyhash()?.to_hex() ?? null;
};

/** The rules both ledgers share. */
function check(tx: Parsed, utxos: (ref: string) => Utxo | undefined, slot: number, p: ProtocolParams): void {
  const refuse = (why: string) => new SubmitRejected(why);
  const resolve = (ref: string) => {
    const u = utxos(ref);
    if (!u) throw refuse(`BadInputsUTxO ${ref}`);
    return u;
  };
  const inputs = tx.inputs.map(resolve);
  const all = [...inputs, ...tx.references.map(resolve), ...tx.collateral.map(resolve)];
  if (tx.validFrom !== null && slot < tx.validFrom) throw refuse('OutsideValidityInterval (early)');
  if (tx.validTo !== null && slot >= tx.validTo) throw refuse('OutsideValidityInterval (late)');
  const spent = inputs.reduce((s, u) => s + u.lovelace, 0n);
  const paid = tx.outputs.reduce((s, u) => s + u.lovelace, 0n) + tx.fee;
  if (spent !== paid) throw refuse(`ValueNotConserved ${spent} ${paid}`);
  // Every token that goes in comes out: nothing here mints or burns.
  const tokens = (list: readonly Utxo[]) => {
    const sum = new Map<string, bigint>();
    for (const u of list) for (const [unit, q] of u.assets ?? []) sum.set(unit, (sum.get(unit) ?? 0n) + q);
    return sum;
  };
  const [given, taken] = [tokens(inputs), tokens(tx.outputs)];
  if (given.size !== taken.size || [...given].some(([unit, q]) => taken.get(unit) !== q)) {
    throw refuse('ValueNotConserved (tokens)');
  }
  for (const o of tx.outputs) {
    const size = txOutput({ address: o.address, lovelace: o.lovelace, ...(o.assets && { assets: o.assets }) }).amount();
    if (size.to_bytes().length > p.maxValueSize) throw refuse('OutputTooBigUTxO');
  }
  for (const h of tx.required) if (!tx.signers.has(h)) throw refuse(`MissingRequiredSigner ${h}`);
  for (const u of inputs) {
    const key = keyOf(u.address);
    if (key && !tx.signers.has(key)) throw refuse(`MissingVKeyWitness ${key}`);
  }
  for (const o of tx.outputs) {
    const min = minAda(
      {
        address: o.address,
        ...(o.assets && { assets: o.assets }),
        ...(o.datum && { datumHex: o.datum }),
        ...(o.refScript && { refScript: o.refScript }),
      },
      p.coinsPerUtxoByte,
    );
    if (o.lovelace < min) throw refuse(`BabbageOutputTooSmall ${o.lovelace} < ${min}`);
  }
  if (tx.size > p.maxTxSize) throw refuse('MaxTxSize');
  if (tx.declared.size) {
    const unique = [...new Map(all.map((u) => [refOf(u), u])).values()];
    let units: Map<number, { mem: number; steps: number }>;
    try {
      units = evaluate(tx.cbor, unique, p);
    } catch (error) {
      throw refuse((error as Error).message);
    }
    let mem = 0;
    let steps = 0;
    for (const [i, used] of units) {
      const d = tx.declared.get(i);
      if (!d || d.mem < used.mem || d.steps < used.steps) throw refuse('ExUnitsTooSmall');
      mem += d.mem;
      steps += d.steps;
    }
    if (mem > p.maxTxExMem || steps > p.maxTxExSteps) throw refuse('ExUnitsTooBig');
    const total = tx.collateral.map(resolve).reduce((s, u) => s + u.lovelace, 0n);
    if (tx.fee > 0n && total * 100n < tx.fee * BigInt(p.collateralPercent)) throw refuse('InsufficientCollateral');
    if (!tx.collateral.length) throw refuse('NoCollateralInputs');
  }
  const refBytes = [...inputs, ...tx.references.map(resolve)].reduce((s, u) => s + (u.refScript?.length ?? 0) / 2, 0);
  const refFee = refBytes
    ? BigInt(
        C.min_ref_script_fee(
          refBytes,
          C.UnitInterval.new(C.BigNum.from_str(String(p.refScriptFeePerByte)), C.BigNum.from_str('1')),
        ).to_str(),
      )
    : 0n;
  const units = [...tx.declared.values()].reduce((s, x) => s + x.mem * p.priceMem + x.steps * p.priceStep, 0);
  const min = BigInt(p.minFeeA * tx.size + p.minFeeB + Math.ceil(units)) + refFee;
  if (tx.fee < min) throw refuse(`FeeTooSmall ${tx.fee} < ${min}`);
}

export class FakeChain implements ChainApi {
  now = Date.parse('2026-12-24T08:00:00Z');
  slot = msToSlot(this.now);
  readonly ledger = new Map<string, Utxo & { consumedBy: string | null }>();
  readonly txs = new Map<string, { inputs: TxOnChain['inputs']; outputs: string[]; metadata: unknown }>();
  mempool: Parsed[] = [];
  /** Every submit call, in order. */
  readonly submitted: { txId: string; cbor: string }[] = [];
  /** The number of the latest block, and the block and time of each transaction. */
  height = 0;
  readonly blocks = new Map<string, { height: number; time: number }>();
  /** Set to make calls fail. */
  down = false;
  /** How often each thing was asked for. */
  readonly calls = new Map<string, number>();
  /** Set to lose transactions instead of queueing them. */
  dropping = false;
  onBlock: (txIds: string[]) => void = () => {};

  #put(u: Utxo): void {
    this.ledger.set(refOf(u), { ...u, consumedBy: null });
  }

  fund(address: string, lovelace: bigint, assets?: Record<string, bigint>): Utxo {
    const u: Utxo = {
      txHash: txHash(),
      index: 0,
      address,
      lovelace,
      hasAssets: assets !== undefined,
      ...(assets && { assets: new Map(Object.entries(assets)) }),
    };
    this.#put(u);
    this.txs.set(u.txHash, { inputs: [], outputs: [refOf(u)], metadata: null });
    this.blocks.set(u.txHash, { height: this.height, time: this.now });
    return u;
  }

  /** Records a transaction nothing checks: the node's own, or somebody else's. */
  force(inputs: string[], outputs: Omit<Utxo, 'txHash' | 'index'>[], id = txHash()): string {
    const spent = inputs.map((ref) => {
      const u = this.ledger.get(ref);
      if (!u || u.consumedBy) throw new Error(`cannot spend ${ref}`);
      u.consumedBy = id;
      return { address: u.address, txHash: u.txHash, index: u.index };
    });
    const made = outputs.map((o, index) => ({ ...o, txHash: id, index }));
    made.forEach((u) => this.#put(u));
    this.txs.set(id, { inputs: spent, outputs: made.map(refOf), metadata: null });
    this.blocks.set(id, { height: this.height, time: this.now });
    return id;
  }

  /** Time passes and a block is made of what waits. */
  mine(seconds = 20): string[] {
    this.now += seconds * 1000;
    this.slot = msToSlot(this.now);
    this.height++;
    const taken: string[] = [];
    for (const tx of this.mempool) {
      if (tx.validTo !== null && this.slot >= tx.validTo) continue;
      const inputs = tx.inputs.map((ref) => this.ledger.get(ref)!);
      if (inputs.some((u) => u.consumedBy)) continue;
      inputs.forEach((u) => (u.consumedBy = tx.txId));
      tx.outputs.forEach((o) => this.#put(o));
      this.txs.set(tx.txId, {
        inputs: inputs.map((u) => ({ address: u.address, txHash: u.txHash, index: u.index })),
        outputs: tx.outputs.map(refOf),
        metadata: tx.metadata,
      });
      this.blocks.set(tx.txId, { height: this.height, time: this.now });
      taken.push(tx.txId);
    }
    this.mempool = [];
    this.onBlock(taken);
    return taken;
  }

  unspent(address: string): Utxo[] {
    return [...this.ledger.values()]
      .filter((u) => u.address === address && !u.consumedBy)
      .map(({ consumedBy: _, refScript: __, ...u }) => u);
  }

  balance(address: string): bigint {
    return this.unspent(address).reduce((s, u) => s + u.lovelace, 0n);
  }

  #reach(): void {
    if (this.down) throw new ChainUnavailable();
  }

  async params() {
    this.#reach();
    return preprod;
  }
  async tip() {
    this.#reach();
    this.calls.set('tip', (this.calls.get('tip') ?? 0) + 1);
    return { slot: this.slot };
  }
  async utxos(address: string) {
    this.#reach();
    this.calls.set(address, (this.calls.get(address) ?? 0) + 1);
    return this.unspent(address);
  }
  async transaction(id: string): Promise<TxOnChain | null> {
    this.#reach();
    const tx = this.txs.get(id);
    if (!tx) return null;
    return {
      inputs: tx.inputs,
      outputs: tx.outputs.map((ref) => {
        const { refScript: _, ...u } = this.ledger.get(ref)!;
        return u;
      }),
    };
  }
  async inclusion(id: string) {
    this.#reach();
    const block = this.blocks.get(id);
    return block && this.txs.has(id) ? { depth: this.height - block.height, time: block.time } : null;
  }
  async addressTransactions(address: string, limit: number) {
    this.#reach();
    return [...this.txs]
      .filter(
        ([, tx]) =>
          tx.inputs.some((i) => i.address === address) ||
          tx.outputs.some((ref) => this.ledger.get(ref)!.address === address),
      )
      .map(([id]) => id)
      .reverse()
      .slice(0, limit);
  }
  async metadata(id: string, label: number) {
    this.#reach();
    return label === 7268 ? (this.txs.get(id)?.metadata ?? null) : null;
  }
  async script(hash: string) {
    this.#reach();
    if (hash !== script.hydraDepositHash) throw new Error('unknown script');
    return b0.hydraDepositScript;
  }
  async submit(cbor: string) {
    this.#reach();
    const tx = parse(cbor);
    this.submitted.push({ txId: tx.txId, cbor });
    if (this.txs.has(tx.txId) || this.mempool.some((t) => t.txId === tx.txId)) {
      throw new SubmitRejected('already known');
    }
    const busy = new Set(this.mempool.flatMap((t) => t.inputs));
    check(
      tx,
      (ref) => {
        const u = this.ledger.get(ref);
        return u && !u.consumedBy && !busy.has(ref) ? u : undefined;
      },
      this.slot,
      preprod,
    );
    if (!this.dropping) this.mempool.push(tx);
  }
}

/** A head as it has to be: nothing costs a fee. */
export const headParams: ProtocolParams = { ...preprod, minFeeA: 0, minFeeB: 0, priceMem: 0, priceStep: 0, refScriptFeePerByte: 0 };

/** The node's Cardano key: its wallet pays increments and decrements. */
export const nodeKey = signer('node');

export class FakeHead implements HeadApi {
  readonly headId: string;
  status: HeadState['status'] = 'Open';
  synced = true;
  nodeKeyHash: string | null = nodeKey.keyHash;
  readonly snapshot = new Map<string, Utxo>();
  readonly pending = new Map<string, { commits: Commit[]; deadline: number; activated: boolean }>();
  decommitting: Utxo[] | null = null;
  /** The node's ledger parameters; another set stands for a restart with them. */
  ledger: ProtocolParams = headParams;
  readonly decommits: string[] = [];
  listener: (event: HeadEvent) => void = () => {};
  readonly chain: FakeChain;

  constructor(chain: FakeChain, headId: string) {
    this.chain = chain;
    this.headId = headId;
    chain.onBlock = () => this.#observe();
  }

  /** What the node sees in a block: new deposits into this head, and recovered ones. */
  #observe(): void {
    for (const u of this.chain.unspent(HYDRA)) {
      const deposit = readHydraDeposit(u.datum);
      if (deposit?.headId === this.headId && !this.pending.has(u.txHash)) {
        this.pending.set(u.txHash, { commits: deposit.commits, deadline: deposit.deadline, activated: false });
      }
    }
    for (const id of this.pending.keys()) {
      if (this.chain.ledger.get(`${id}#0`)?.consumedBy) this.pending.delete(id);
    }
  }

  activate(id: string): void {
    this.pending.get(id)!.activated = true;
    this.listener({ tag: 'DepositActivated', depositTxId: id });
  }

  /** The increment: the deposit is spent on L1 and its outputs exist in the head. */
  increment(id: string, { silently = false } = {}): void {
    const deposit = this.pending.get(id)!;
    this.pending.delete(id);
    this.chain.force([`${id}#0`], [{ address: HYDRA, lovelace: 2_000_000n, hasAssets: false }]);
    for (const c of deposit.commits) {
      this.snapshot.set(`${c.txHash}#${c.index}`, this.#committed(c));
    }
    if (!silently) this.listener({ tag: 'CommitFinalized', depositTxId: id });
  }

  #committed(c: Commit): Utxo {
    return { txHash: c.txHash, index: c.index, address: c.recipient.bech32, lovelace: c.lovelace, hasAssets: false };
  }

  give(address: string, lovelace: bigint): Utxo {
    const u: Utxo = { txHash: txHash(), index: 0, address, lovelace, hasAssets: false };
    this.snapshot.set(refOf(u), u);
    return u;
  }

  /** The decrement: the node's wallet pays the fee of the transaction that pays the players. */
  finalizeDecommit({ silently = false } = {}): void {
    const outputs = this.decommitting!;
    this.decommitting = null;
    const fuel = this.chain.unspent(nodeKey.address)[0]!;
    const change = { address: nodeKey.address, lovelace: fuel.lovelace - 500_000n, hasAssets: false };
    const l1 = this.chain.force([refOf(fuel)], [...outputs, change]);
    // As hydra-node 2.5.0 does: the outputs carry the id of the decrement on L1.
    const paid = outputs.map((o) => ({ txId: l1, address: o.address, lovelace: o.lovelace }));
    if (!silently) this.listener({ tag: 'DecommitFinalized', outputs: paid });
  }

  close(): void {
    this.status = 'Closed';
    this.listener({ tag: 'Changed' });
  }

  fanout(): void {
    this.status = 'Idle';
    this.chain.force([], sortInputs([...this.snapshot.values()]));
    this.snapshot.clear();
  }

  start(listener: (event: HeadEvent) => void): void {
    this.listener = listener;
  }
  stop(): void {}
  state(): HeadState {
    return {
      status: this.status,
      headId: this.status === 'Idle' ? null : this.headId,
      synced: this.synced,
      depositPeriodMs: 300_000,
      depositActivationMs: 10_000,
      nodeKeyHash: this.nodeKeyHash,
    };
  }
  async utxos() {
    // The node lists a deposit's outputs before they can be spent.
    const unripe = [...this.pending.values()].flatMap((d) => d.commits.map((c) => this.#committed(c)));
    return [...this.snapshot.values(), ...unripe];
  }
  async params() {
    return this.ledger;
  }
  async pendingDeposits() {
    return [...this.pending.keys()];
  }

  #apply(cbor: string): Parsed {
    const tx = parse(cbor);
    check(tx, (ref) => this.snapshot.get(ref), this.chain.slot, this.ledger);
    return tx;
  }

  async submit(cbor: string) {
    try {
      const tx = this.#apply(cbor);
      tx.inputs.forEach((ref) => this.snapshot.delete(ref));
      tx.outputs.forEach((o) => this.snapshot.set(refOf(o), o));
      this.listener({ tag: 'Changed' });
      return { ok: true as const };
    } catch (error) {
      return { ok: false as const, reason: (error as Error).message };
    }
  }

  async decommit(cbor: string) {
    // hydra-node 2.5.0 answers 400 "Decommit invalid" whatever the reason; the event tells it.
    const refuse = (reason: string) => {
      this.listener({ tag: 'DecommitInvalid', txId: parse(cbor).txId, reason });
      return { ok: false as const, reason: '"Decommit invalid"' };
    };
    if ([...this.pending.values()].some((d) => d.activated)) return refuse('DepositInFlight');
    if (this.decommitting) return refuse('DecommitAlreadyInFlight');
    let tx: Parsed;
    try {
      tx = this.#apply(cbor);
    } catch (error) {
      return refuse(`DecommitTxInvalid ${(error as Error).message}`);
    }
    this.decommits.push(tx.txId);
    tx.inputs.forEach((ref) => this.snapshot.delete(ref));
    this.decommitting = tx.outputs;
    return { ok: true as const };
  }
}
