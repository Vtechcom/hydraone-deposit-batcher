import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';

import { afterEach, describe, expect, it } from 'vitest';

import { createBlockfrost } from '../src/core/chain/blockfrost.ts';
import { ChainUnavailable, SubmitRejected } from '../src/core/chain/api.ts';
import { HeadUnavailable, type HeadEvent } from '../src/core/head/api.ts';
import { createHeadClient, parseParams } from '../src/core/head/client.ts';

describe('the chain API', () => {
  const answers = (list: (number | Error)[], body = '{"slot":7}') => {
    const calls: { url: string; init: RequestInit }[] = [];
    const chain = createBlockfrost({
      url: 'https://provider.example/api/v0',
      key: 'very-secret',
      requestsPerSecond: 1000,
      attempts: 3,
      sleep: async () => {},
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        const next = list.shift() ?? 200;
        if (next instanceof Error) throw next;
        return new Response(body, { status: next });
      }) as typeof fetch,
    });
    return { chain, calls };
  };

  it('retries what may pass, and sends the same bytes each time', async () => {
    const { chain, calls } = answers([429, new Error('reset'), 200], '"ok"');
    await chain.submit('84a0');
    expect(calls.map((c) => Buffer.from(c.init.body as Uint8Array).toString('hex'))).toEqual(['84a0', '84a0', '84a0']);
  });

  it('does not take the refusal of a copy, sent after no answer, for a refusal', async () => {
    const { chain } = answers([new Error('timeout'), 400], 'All inputs are spent');
    await expect(chain.submit('84a0')).rejects.toThrow(ChainUnavailable);
  });

  it('reads every page of an address, with the assets of each UTxO, and counts none twice', async () => {
    const entry = (n: number) => ({
      tx_hash: n.toString(16).padStart(64, '0'),
      output_index: 0,
      address: 'addr_test1x',
      amount: [
        { unit: 'lovelace', quantity: '1200000' },
        { unit: `${'ab'.repeat(28)}74`, quantity: '18446744073709551615' },
      ],
    });
    const asked: string[] = [];
    const chain = createBlockfrost({
      url: 'https://provider.example/api/v0',
      key: 'k',
      requestsPerSecond: 1000,
      sleep: async () => {},
      fetch: (async (url: string) => {
        asked.push(url.replace(/^.*\?/, ''));
        // The list moved between the two pages: the last of the first comes again.
        const from = url.endsWith('page=1') ? 0 : 99;
        const length = url.endsWith('page=1') ? 100 : 51;
        return new Response(JSON.stringify(Array.from({ length }, (_, i) => entry(from + i))));
      }) as typeof fetch,
    });
    const utxos = await chain.utxos('addr_test1x');
    expect(asked).toEqual(['count=100&page=1', 'count=100&page=2']);
    expect(utxos).toHaveLength(150);
    expect([...utxos[149]!.assets!]).toEqual([[`${'ab'.repeat(28)}74`, 2n ** 64n - 1n]]);
  });

  it('tells a refusal from no answer, naming neither the address nor the key', async () => {
    await expect(answers([400], 'BadInputs').chain.submit('84a0')).rejects.toThrow(SubmitRejected);
    const failed = await answers([500, 500, 500]).chain.tip().catch((e: unknown) => e as Error);
    const thrown = await answers([new Error('getaddrinfo provider.example'), new Error('x'), new Error('x')])
      .chain.tip()
      .catch((e: unknown) => e as Error);
    for (const error of [failed, thrown]) {
      expect(error).toBeInstanceOf(ChainUnavailable);
      expect((error as Error).message).not.toMatch(/very-secret|provider\.example/);
    }
  });
});

/** A node that answers HTTP and speaks just enough WebSocket. */
async function fakeNode() {
  const seen: { path: string; key: string | undefined }[] = [];
  const sockets: Duplex[] = [];
  const server: Server = createServer((request, response) => {
    seen.push({ path: request.url!, key: request.headers['x-api-key'] as string });
    if (request.url === '/snapshot/utxo') {
      const value = { lovelace: 5_000_000 };
      response.end(JSON.stringify({ [`${'ab'.repeat(32)}#1`]: { address: 'addr_test1x', value } }));
    } else if (request.url === '/decommit') {
      response.writeHead(400).end('"DepositInFlight"');
    } else if (request.url === '/commits') {
      response.end('<html>starting</html>');
    } else response.writeHead(503).end('"SubmitTxRejected"');
  });
  server.on('upgrade', (request: IncomingMessage, socket: Duplex) => {
    seen.push({ path: request.url!, key: undefined });
    const accept = createHash('sha1')
      .update(`${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.push(socket);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    sockets,
    send(message: object) {
      const data = Buffer.from(JSON.stringify(message));
      const head = data.length < 126 ? [0x81, data.length] : [0x81, 126, data.length >> 8, data.length & 0xff];
      sockets.at(-1)!.write(Buffer.concat([Buffer.from(head), data]));
    },
    close: () => {
      sockets.forEach((s) => s.destroy());
      server.close();
    },
  };
}

const until = async (done: () => boolean) => {
  for (let i = 0; i < 300 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(done()).toBe(true);
};

describe('the node', () => {
  let node: Awaited<ReturnType<typeof fakeNode>>;
  let stop = () => {};
  afterEach(() => {
    stop();
    node.close();
  });

  it('is followed by its messages, and connected to again when it goes away', async () => {
    node = await fakeNode();
    const head = createHeadClient({ url: node.url, token: 't0ken' });
    const events: HeadEvent[] = [];
    head.start((e) => events.push(e));
    stop = () => head.stop();
    await until(() => node.sockets.length === 1);
    expect(node.seen[0]!.path).toBe('/?history=no&snapshot-utxo=no&X-Api-Key=t0ken');
    node.send({
      tag: 'Greetings',
      headStatus: 'Open',
      hydraHeadId: 'cd'.repeat(28),
      chainSyncedStatus: 'CatchingUp',
      env: { depositPeriod: 300, depositActivation: 10, participants: ['12'.repeat(28), '34'.repeat(28)] },
    });
    await until(() => head.state().status === 'Open');
    expect(head.state()).toMatchObject({
      synced: false,
      depositPeriodMs: 300_000,
      depositActivationMs: 10_000,
      // The node's own key is the first participant.
      nodeKeyHash: '12'.repeat(28),
    });

    node.send({ tag: 'NodeSynced' });
    node.send({ tag: 'PostTxOnChainFailed', postTxError: {} });
    node.send({ tag: 'SnapshotConfirmed', snapshot: {} });
    node.send({ tag: 'CommitFinalized', depositTxId: 'ee' });
    node.send({
      tag: 'DecommitFinalized',
      distributedUTxO: { [`${'ab'.repeat(32)}#1`]: { address: 'addr_test1x', value: { lovelace: 2_000_000 } } },
    });
    node.send({ tag: 'DecommitInvalid', decommitTx: { txId: 'ff' }, decommitInvalidReason: { tag: 'DepositInFlight' } });
    await until(() => events.some((e) => e.tag === 'DecommitInvalid'));
    expect(head.state().synced).toBe(true);
    // Neither the node's repeated increment nor a game's transactions wake the loop.
    expect(events.map((e) => e.tag)).toEqual(['Changed', 'Changed', 'CommitFinalized', 'DecommitFinalized', 'DecommitInvalid']);
    expect(events[3]).toEqual({
      tag: 'DecommitFinalized',
      outputs: [{ txId: 'ab'.repeat(32), address: 'addr_test1x', lovelace: 2_000_000n }],
    });
    expect(events.at(-1)).toMatchObject({ txId: 'ff', reason: 'DepositInFlight' });

    node.sockets[0]!.destroy();
    await until(() => head.state().status === 'Unreachable');
    await until(() => node.sockets.length === 2);
  });

  it('is asked over HTTP with the token', async () => {
    node = await fakeNode();
    const head = createHeadClient({ url: node.url, token: 't0ken' });
    const [utxo] = await head.utxos();
    expect(utxo).toMatchObject({ txHash: 'ab'.repeat(32), index: 1, lovelace: 5_000_000n, hasAssets: false });
    const signed = '84a300d90102800180020aa0f5f6';
    await expect(head.decommit(signed)).resolves.toMatchObject({ ok: false, reason: '"DepositInFlight"' });
    await expect(head.submit(signed)).rejects.toThrow('503');
    // A waiting page of a proxy is an unreachable node, not a broken pass.
    await expect(head.pendingDeposits()).rejects.toThrow(HeadUnavailable);
    expect(node.seen.every((s) => s.key === 't0ken')).toBe(true);
  });

  it('gives ledger parameters as cardano-cli writes them', () => {
    const read = parseParams({
      txFeePerByte: 0,
      txFeeFixed: 0,
      maxTxSize: 16384,
      maxTxExecutionUnits: { memory: 16_500_000, steps: 10_000_000_000 },
      executionUnitPrices: { priceMemory: 0, priceSteps: 0 },
      utxoCostPerByte: 4310,
      collateralPercentage: 150,
      maxCollateralInputs: 3,
      protocolVersion: { major: 11, minor: 0 },
      costModels: { PlutusV3: [1, 2] },
    });
    expect(read).toMatchObject({ maxTxExMem: 16_500_000, coinsPerUtxoByte: 4310, costModelV3: [1, 2] });
  });
});
