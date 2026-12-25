// Shared fixtures: the compiled validator, preprod's parameters, wallets and UTxOs.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { DepositOrder, WithdrawOrder } from '../src/ports.ts';
import {
  depositDatum,
  feesDatum,
  loadBatcherScript,
  withdrawDatum,
  type Blueprint,
  type ContractParams,
} from '../src/core/contract.ts';
import { loadSigner, type Signer } from '../src/core/keys.ts';
import { C, type ProtocolParams, type Utxo } from '../src/core/ledger.ts';
import { encodeDataHex } from '../src/core/plutus.ts';
import type { FeeWallet } from '../src/core/tx/batch.ts';

const read = (name: string): unknown => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));

// The repository's contract, or another build of it: TEST_CONTRACT_DIR=<dir with both files>.
const contracts = process.env['TEST_CONTRACT_DIR'] ?? fileURLToPath(new URL('../contracts', import.meta.url));
const contract = (name: string): unknown => JSON.parse(readFileSync(join(contracts, name), 'utf8'));
export const blueprint = contract('plutus.json') as Blueprint;
export const contractParams = contract('preprod.json') as ContractParams;
export const params = read('preprod-params.json') as ProtocolParams;
export const b0 = read('preprod-b0-transactions.json') as {
  scripts: Record<string, string>;
  hydraDepositScript: string;
  transactions: {
    txId: string;
    cbor: string;
    utxos: (Omit<Utxo, 'lovelace' | 'hasAssets'> & { lovelace: string })[];
    units: { mem: number; steps: number };
  }[];
};

export const script = loadBatcherScript(blueprint, contractParams);

const seeded = (seed: string) => createHash('sha256').update(seed).digest('hex');

/** A key that is the same in every run. It holds nothing anywhere. */
export const signer = (name: string): Signer => loadSigner(seeded(`test key ${name}`), name);

export const batcher = signer('batcher');
export const operator = signer('operator');
export const HEAD_ID = 'ab'.repeat(28);

export interface Player extends Signer {
  wallet: string;
}

/** A wallet with a stake part, like the ones players use. */
export function player(n: number | string): Player {
  const key = signer(`player ${n}`);
  const stake = signer(`stake ${n}`);
  const address = C.BaseAddress.new(
    0,
    C.Credential.from_keyhash(C.Ed25519KeyHash.from_hex(key.keyHash)),
    C.Credential.from_keyhash(C.Ed25519KeyHash.from_hex(stake.keyHash)),
  );
  return { ...key, wallet: address.to_address().to_bech32() };
}

let counter = 0;
export const txHash = () => seeded(`output ${++counter}`);

export const utxo = (address: string, lovelace: bigint, extra: Partial<Utxo> = {}): Utxo => ({
  txHash: txHash(),
  index: 0,
  address,
  lovelace,
  hasAssets: false,
  ...extra,
});

export const ada = (n: number) => BigInt(Math.round(n * 1_000_000));

export const feeWallet = (lovelace = [ada(100), ada(10)]): FeeWallet => ({
  keyHash: batcher.keyHash,
  address: batcher.address,
  funds: lovelace.map((l) => utxo(batcher.address, l)),
});

export const referenceScript = (): Utxo =>
  utxo(batcher.address, ada(16), { refScript: script.cbor, refScriptHash: script.hash });

export const depositOrder = (who: Player, over: Partial<DepositOrder> = {}): DepositOrder => ({
  kind: 'deposit',
  owner: who.keyHash,
  recipient: who.wallet,
  headId: HEAD_ID,
  batcher: batcher.keyHash,
  operator: operator.keyHash,
  fee: ada(1.5),
  refundAfter: Date.parse('2026-12-24T12:00:00Z'),
  ...over,
});

export const depositUtxo = (order: DepositOrder, amount = ada(5)) => ({
  order,
  utxo: utxo(script.address, amount + order.fee, { datum: encodeDataHex(depositDatum(order)) }),
});

export const withdrawOrder = (who: Player, over: Partial<WithdrawOrder> = {}): WithdrawOrder => ({
  kind: 'withdraw',
  owner: who.keyHash,
  recipient: who.wallet,
  batcher: batcher.keyHash,
  ...over,
});

export const withdrawUtxo = (order: WithdrawOrder, lovelace = ada(3)) => ({
  order,
  utxo: utxo(script.address, lovelace, { datum: encodeDataHex(withdrawDatum(order)) }),
});

export const potUtxo = (lovelace: bigint, operatorHash = operator.keyHash): Utxo =>
  utxo(script.address, lovelace, {
    datum: encodeDataHex(feesDatum({ kind: 'fees', batcher: batcher.keyHash, operator: operatorHash })),
  });
