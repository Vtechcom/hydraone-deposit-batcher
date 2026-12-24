#!/usr/bin/env node
// `batcher fees collect`: run on the operator's machine, with the operator's key (spec §4.2).

import { parseArgs } from 'node:util';

import { loadOperatorConfig } from '../config.ts';
import { enterpriseAddress, parseWalletAddress } from './address.ts';
import { createBlockfrost } from './chain/blockfrost.ts';
import type { ChainApi } from './chain/api.ts';
import { readOrder, type BatcherScript } from './contract.ts';
import { loadSigner, type Signer } from './keys.ts';
import { isSpendableFunds, msToSlot } from './ledger.ts';
import { loadContract } from './settings.ts';
import { buildCollect } from './tx/collect.ts';

/** Pots in one transaction; run again for the rest. */
const MAX_POTS = 20;
const VALID_SLOTS = 300;

const USAGE = `usage: batcher fees collect [--to <address>] [--yes]

Takes the collected deposit fees to the operator's wallet. Without --yes it only shows what
it would do. Environment: CARDANO_NETWORK=preprod, L1_API_URL, L1_API_KEY,
OPERATOR_SIGNING_KEY or OPERATOR_SIGNING_KEY_FILE, BATCHER_BLUEPRINT and BATCHER_PARAMS
(optional).`;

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
    options: { to: { type: 'string' }, yes: { type: 'boolean' } },
  });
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
