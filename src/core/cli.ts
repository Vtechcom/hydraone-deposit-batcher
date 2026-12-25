#!/usr/bin/env node
// The commands run by hand: `batcher keys`, which makes and reads the two keys, and `batcher fees
// collect`, run on the operator's machine with the operator's key (spec §4.2).

import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

import { loadOperatorConfig } from '../config.ts';
import { enterpriseAddress, parseWalletAddress } from './address.ts';
import { createBlockfrost } from './chain/blockfrost.ts';
import type { ChainApi } from './chain/api.ts';
import { readOrder, type BatcherScript } from './contract.ts';
import { loadSigner, type Signer } from './keys.ts';
import { C, isSpendableFunds, msToSlot } from './ledger.ts';
import { toHex } from './plutus.ts';
import { loadContract } from './settings.ts';
import { buildCollect } from './tx/collect.ts';

/** Pots in one transaction; run again for the rest. */
const MAX_POTS = 20;
const VALID_SLOTS = 300;

const USAGE = `usage: batcher keys new --out <file>
       batcher keys show <file>
       batcher fees collect [--to <address>] [--yes]

keys new makes a payment key and writes it to <file> as a cardano-cli signing key, readable
by you alone; it never writes over a file. Both keys commands print the key hash and the
preprod address of a key, and never the key.

fees collect takes the collected deposit fees to the operator's wallet. Without --yes it only shows what
it would do. Environment: CARDANO_NETWORK=preprod, L1_API_URL, L1_API_KEY,
OPERATOR_SIGNING_KEY or OPERATOR_SIGNING_KEY_FILE, BATCHER_BLUEPRINT and BATCHER_PARAMS
(optional).`;

/** The two things about a key that may be shown. */
function describeKey(key: Signer, print: (line: string) => void): void {
  print(`key hash: ${key.keyHash}`);
  print(`address:  ${key.address}`);
}

export function newKey(path: string, print: (line: string) => void): void {
  const key = C.PrivateKey.generate_ed25519();
  const file = `${JSON.stringify(
    { type: 'PaymentSigningKeyShelley_ed25519', description: 'Payment Signing Key', cborHex: `5820${toHex(key.as_bytes())}` },
    null,
    4,
  )}\n`;
  try {
    // `wx` fails on anything already there, a link included.
    writeFileSync(path, file, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(`${path} exists already: a key is never written over`, { cause: error });
  }
  // Exactly so, whatever the umask of the shell.
  chmodSync(path, 0o600);
  describeKey(loadSigner(file, path), print);
}

export function showKey(path: string, print: (line: string) => void): void {
  describeKey(loadSigner(readFileSync(path, 'utf8'), path), print);
}

export async function collectFees(input: {
  chain: ChainApi;
  script: BatcherScript;
  operator: Signer;
  destination: string;
  send: boolean;
  print: (line: string) => void;
}): Promise<void> {
  const { chain, script, operator, print } = input;
  const all = (await chain.utxos(script.address)).flatMap((u) => {
    const order = readOrder(u.datum);
    const plain = !u.hasAssets && u.refScriptHash === undefined;
    return order?.kind === 'fees' && order.operator === operator.keyHash && plain ? [{ u, order }] : [];
  });
  if (!all.length) return print('There are no fees to collect.');
  const chosen = all.sort((a, b) => (a.u.lovelace > b.u.lovelace ? -1 : 1)).slice(0, MAX_POTS);
  const batcher = enterpriseAddress(chosen[0]!.order.batcher);
  const reference = (await chain.utxos(batcher)).find((u) => u.refScriptHash === script.hash);
  const tip = await chain.tip();
  const funds = (await chain.utxos(operator.address)).filter(isSpendableFunds);
  if (funds.reduce((s, u) => s + u.lovelace, 0n) < 2_000_000n) {
    return print(`Put at least 2 ADA at ${operator.address} first: it pays the network fee and is the collateral.`);
  }
  const tx = buildCollect({
    script,
    ...(reference && { referenceScript: { ...reference, refScript: script.cbor } }),
    params: await chain.params(),
    pots: chosen.map((c) => c.u),
    operator,
    funds,
    destination: input.destination,
    validTo: Math.max(tip.slot, msToSlot(Date.now())) + VALID_SLOTS,
  });
  print(`${Number(tx.collected) / 1e6} ADA from ${chosen.length} of ${all.length} pots to ${input.destination}`);
  print(`network fee ${Number(tx.fee) / 1e6} ADA, transaction ${tx.txId}`);
  if (!input.send) return print('Nothing was sent. Run again with --yes to send it.');
  await chain.submit(operator.sign(tx.cbor));
  print('Sent.');
}

async function main(argv: string[], env: Record<string, string | undefined>): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { to: { type: 'string' }, yes: { type: 'boolean' }, out: { type: 'string' } },
  });
  const [group, command, file, ...rest] = positionals;
  const print = (line: string) => console.log(line);
  // Neither of the keys commands reads the environment: they talk to nothing.
  if (group === 'keys' && command === 'new' && values.out && file === undefined) return newKey(values.out, print);
  if (group === 'keys' && command === 'show' && file !== undefined && !rest.length) return showKey(file, print);
  if (positionals.join(' ') !== 'fees collect') {
    console.log(USAGE);
    process.exitCode = 1;
    return;
  }
  const config = loadOperatorConfig(env);
  const operator = loadSigner(config.operatorSigningKey, 'OPERATOR_SIGNING_KEY');
  const { url, apiKey, requestsPerSecond } = config.l1;
  await collectFees({
    chain: createBlockfrost({ url, key: apiKey, requestsPerSecond }),
    script: loadContract(config),
    operator,
    destination: values.to ? parseWalletAddress(values.to).bech32 : operator.address,
    send: values.yes === true,
    print: (line) => console.log(line),
  });
}

if (import.meta.main) {
  main(process.argv.slice(2), process.env).catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
