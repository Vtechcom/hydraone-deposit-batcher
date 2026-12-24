// The two batches: deposits into the head, and withdrawals out of it (in the head, or on L1
// for orders that got there when the head closed). Plus the reference script they use.

import { randomBytes } from 'node:crypto';

import type { DepositOrder, WithdrawOrder } from '../../ports.ts';
import { enterpriseAddress, parseWalletAddress } from '../address.ts';
import { action, feesDatum, hydraDepositDatum, type BatcherScript, type Commit } from '../contract.ts';
import { minAda, refOf, sortInputs, type OutputSpec, type ProtocolParams, type Utxo } from '../ledger.ts';
import { build, selectCollateral, selectFunds, type BuiltTx, type Input } from './build.ts';

export interface OrderUtxo<T> {
  utxo: Utxo;
  order: T;
}

/** The wallet that pays for the batcher's own transactions. */
export interface FeeWallet {
  keyHash: string;
  address: string;
  /** ADA-only UTxOs without datum or reference script. */
  funds: Utxo[];
}

/** Marks the orders in `entries` as given their fee back (spec §4.2). */
export const FEE_REFUND_LABEL = 7268;

/** Pot UTxOs merged into one per batch; more would be somebody's dust. */
const MAX_POTS = 3;

/**
 * Names for the outputs a batch makes in the head: 32 random bytes each, in increasing
 * order, which the contract requires of the rows (Hydra sorts them by name at recovery).
 * They are drawn anew for every attempt and are secret until the batch is sent: whoever
 * knows one in advance can deposit under it and make the node refuse the batch.
 */
export function drawNames(count: number): string[] {
  const names = new Set<string>();
  while (names.size < count) names.add(randomBytes(32).toString('hex'));
  return [...names].sort();
}

export interface BatchDepositInput {
  script: BatcherScript;
  referenceScript: Utxo;
  params: ProtocolParams;
  wallet: FeeWallet;
  operator: string;
  headId: string;
  orders: OrderUtxo<DepositOrder>[];
  /** One per order, from `drawNames`; they go to the orders in the order of the inputs. */
  names: string[];
  pots: Utxo[];
  /** POSIX ms. */
  deadline: number;
  validFrom: number;
  validTo: number;
}

export interface BuiltBatchDeposit extends BuiltTx {
  commits: Commit[];
  /** The orders in the order of the commits, each with the name it was given. */
  rows: (OrderUtxo<DepositOrder> & { name: string })[];
  total: bigint;
  fees: bigint;
}

export function buildBatchDeposit(input: BatchDepositInput): BuiltBatchDeposit {
  const { script, params, wallet, operator } = input;
  const orders = sortInputs(input.orders.map((o) => ({ ...o, txHash: o.utxo.txHash, index: o.utxo.index })));
  if (orders.length === 0) throw new Error('a batch needs at least one order');
  const pots = [...input.pots].sort((a, b) => (a.lovelace > b.lovelace ? -1 : 1)).slice(0, MAX_POTS);

  if (input.names.length !== orders.length) throw new Error('every order needs a name');
  const rows = orders.map((o, i) => ({ utxo: o.utxo, order: o.order, name: `${input.names[i]!}#0` }));
  const commits: Commit[] = orders.map((o, i) => ({
    txHash: input.names[i]!,
    index: 0,
    recipient: parseWalletAddress(o.order.recipient),
    lovelace: o.utxo.lovelace - o.order.fee,
  }));
  const total = commits.reduce((s, c) => s + c.lovelace, 0n);
  const fees = orders.reduce((s, o) => s + o.order.fee, 0n);

  const pot: OutputSpec = {
    address: script.address,
    lovelace: 0n,
    datum: feesDatum({ kind: 'fees', batcher: wallet.keyHash, operator }),
  };
  const held = pots.reduce((s, u) => s + u.lovelace, 0n) + fees;
  const smallest = minAda(pot, params.coinsPerUtxoByte);
  // The fee wallet makes up what a first pot lacks to exist.
  pot.lovelace = held > smallest ? held : smallest;
  const topUp = pot.lovelace - held;

  const funds = selectFunds(wallet.funds, topUp + 3_000_000n, 1_000_000n);
  const scripted = [...orders.map((o) => o.utxo), ...pots];
  const all = sortInputs<Utxo>([...scripted, ...funds]);
  const scriptRefs = new Set(scripted.map(refOf));
  const leader = all.findIndex((u) => scriptRefs.has(refOf(u)));
  const inputs: Input[] = all.map((u, i) =>
    scriptRefs.has(refOf(u)) ? { ...u, redeemer: i === leader ? action.batchDeposit : action.join(leader) } : u,
  );

  const tx = build({
    inputs,
    outputs: [
      {
        address: enterpriseAddress(script.hydraDepositHash, true),
        lovelace: total,
        datum: hydraDepositDatum({ headId: input.headId, deadline: input.deadline, commits }),
      },
      pot,
    ],
    change: wallet.address,
    referenceInputs: [input.referenceScript],
    collateral: selectCollateral(wallet.funds, funds),
    collateralReturn: wallet.address,
    requiredSigners: [wallet.keyHash],
    signatures: 1,
    validFrom: input.validFrom,
    validTo: input.validTo,
    params,
  });
  return { ...tx, commits, rows, total, fees };
}

const payouts = (orders: OrderUtxo<WithdrawOrder>[]) => {
  const sorted = sortInputs(orders.map((o) => ({ ...o, txHash: o.utxo.txHash, index: o.utxo.index })));
  return {
    sorted,
    // In the order of the inputs: the contract pairs them one by one.
    outputs: sorted.map((o) => ({ address: o.order.recipient, lovelace: o.utxo.lovelace })),
  };
};

const withdrawRedeemers = (all: Utxo[], scripted: Utxo[]): Input[] => {
  const refs = new Set(scripted.map(refOf));
  const leader = all.findIndex((u) => refs.has(refOf(u)));
  return all.map((u, i) =>
    refs.has(refOf(u)) ? { ...u, redeemer: i === leader ? action.batchWithdraw : action.join(leader) } : u,
  );
};

/** The decommit transaction: it spends orders in the head and nothing else. */
export function buildHeadWithdraw(input: {
  script: BatcherScript;
  /** The head's ledger parameters. */
  params: ProtocolParams;
  batcher: string;
  orders: OrderUtxo<WithdrawOrder>[];
  /** The batcher's ADA-only UTxO in the head. */
  collateral: Utxo;
  /** A node shows a decommit it refuses, signed, to its clients: it must not stay valid. */
  validTo: number;
}): BuiltTx {
  const { sorted, outputs } = payouts(input.orders);
  const utxos = sorted.map((o) => o.utxo);
  return build({
    inputs: withdrawRedeemers(utxos, utxos),
    outputs,
    change: null,
    scripts: [input.script.cbor],
    collateral: [input.collateral],
    requiredSigners: [input.batcher],
    signatures: 1,
    validTo: input.validTo,
    params: input.params,
    zeroFee: true,
  });
}

export function buildL1Withdraw(input: {
  referenceScript: Utxo;
  params: ProtocolParams;
  wallet: FeeWallet;
  orders: OrderUtxo<WithdrawOrder>[];
  validTo: number;
}): BuiltTx {
  const { wallet } = input;
  const { sorted, outputs } = payouts(input.orders);
  const utxos = sorted.map((o) => o.utxo);
  const funds = selectFunds(wallet.funds, 2_000_000n, 1_000_000n);
  return build({
    inputs: withdrawRedeemers(sortInputs<Utxo>([...utxos, ...funds]), utxos),
    outputs,
    change: wallet.address,
    referenceInputs: [input.referenceScript],
    collateral: selectCollateral(wallet.funds, funds),
    collateralReturn: wallet.address,
    requiredSigners: [wallet.keyHash],
    signatures: 1,
    validTo: input.validTo,
    params: input.params,
  });
}

/** Locks the validator in a UTxO of the fee wallet, so that batches need not carry it. */
export function buildReferenceScript(input: {
  script: BatcherScript;
  params: ProtocolParams;
  wallet: FeeWallet;
  validTo: number;
}): BuiltTx {
  const { wallet, script, params } = input;
  const output: OutputSpec = { address: wallet.address, lovelace: 0n, refScript: script.cbor };
  output.lovelace = minAda(output, params.coinsPerUtxoByte);
  return build({
    inputs: selectFunds(wallet.funds, output.lovelace + 1_000_000n, 1_000_000n),
    outputs: [output],
    change: wallet.address,
    signatures: 1,
    validTo: input.validTo,
    params,
  });
}
