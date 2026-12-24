// The API players' browsers call (spec §7.1). It needs no token: what a player may do is decided
// by their signature and by the contract.

import type { IncomingMessage, ServerResponse } from 'node:http';
import { BatcherError, type BatcherCore } from '../ports.ts';
import { objectWith, parseJson, readBody, requireJsonType, SLUG, stringMatching, TX_ID, type JsonObject } from './input.ts';
import { clientAddress, type RateLimiter } from './limits.ts';
import { badRequest, HttpError, notFound, sendError, sendJson, unavailable } from './respond.ts';
import { builtJson, depositJson, infoJson, transferJson } from './serialize.ts';

const SMALL_BODY = 4 * 1024;
/** A signed transaction as hex in JSON: several times the ledger's usual 16 kB limit. */
const TRANSACTION_BODY = 128 * 1024;

export interface PublicApi {
  core: BatcherCore;
  trustedProxyHeader: string | null;
  byClient: RateLimiter;
  depositsByWallet: RateLimiter;
  withdrawalsByWallet: RateLimiter;
  logError: (error: unknown) => void;
}

interface Call {
  request: IncomingMessage;
  /** Who sent it, as the rate limits count clients. */
  client: string;
  query: URLSearchParams;
  param: string;
}

interface Route {
  method: 'GET' | 'POST';
  path: RegExp;
  handle: (api: PublicApi, call: Call) => Promise<unknown>;
}

function walletAddress(value: unknown): string {
  // The core checks the address itself; this only keeps rubbish out of it.
  if (typeof value !== 'string' || !/^addr_test1[0-9a-z]{20,200}$/.test(value)) {
    throw new BatcherError('INVALID_ADDRESS', 'Expected a Cardano preprod payment address.');
  }
  return value;
}

/**
 * A wallet's address is public, so its limit counts per client: somebody else asking in its name
 * uses up their own share and not the player's.
 */
const walletKey = (client: string, address: string) => `${client} ${address}`;

function lovelace(value: unknown): bigint {
  return BigInt(stringMatching(value, /^(0|[1-9]\d{0,18})$/, 'Amounts are lovelace, as a string of digits.'));
}

function game(body: JsonObject): { game?: string } {
  if (body['game'] === undefined) return {};
  return { game: stringMatching(body['game'], SLUG, '"game" must be the slug of a game.') };
}

async function jsonBody(request: IncomingMessage, fields: string[], limit = SMALL_BODY): Promise<JsonObject> {
  requireJsonType(request);
  return objectWith(parseJson(await readBody(request, limit)), fields);
}

const ROUTES: Route[] = [
  {
    method: 'GET',
    path: /^\/v1\/info$/,
    handle: async ({ core }) => infoJson(await core.info()),
  },
  {
    method: 'POST',
    path: /^\/v1\/deposits$/,
    async handle({ core, depositsByWallet }, { request, client }) {
      const body = await jsonBody(request, ['address', 'amount', 'game']);
      const address = walletAddress(body['address']);
      const amount = lovelace(body['amount']);
      const { origin } = request.headers;
      const deposit = { address, amount, ...game(body), ...(origin === undefined ? {} : { origin }) };
      depositsByWallet.take(walletKey(client, address));
      // The core asks `GameGate` whether this game and origin may deposit.
      return depositJson(await core.buildDeposit(deposit));
    },
  },
  {
    method: 'POST',
    path: /^\/v1\/withdrawals$/,
    async handle({ core, withdrawalsByWallet }, { request, client }) {
      const body = await jsonBody(request, ['address', 'amount', 'game']);
      const address = walletAddress(body['address']);
      const amount = body['amount'] === 'all' ? 'all' : lovelace(body['amount']);
      const withdrawal = { address, amount, ...game(body) } as const;
      withdrawalsByWallet.take(walletKey(client, address));
      return builtJson(await core.buildWithdrawal(withdrawal));
    },
  },
  {
    method: 'POST',
    path: /^\/v1\/refunds$/,
    async handle({ core }, { request }) {
      const body = await jsonBody(request, ['ref']);
      const ref = stringMatching(body['ref'], /^[0-9a-f]{64}#(0|[1-9]\d{0,4})$/, '"ref" must be txHash#index.');
      return builtJson(await core.buildRefund({ ref }));
    },
  },
  {
    method: 'POST',
    path: /^\/v1\/transactions\/([^/]*)\/submit$/,
    async handle({ core }, { request, param }) {
      const txId = stringMatching(param, TX_ID, 'A transaction id is 64 lower case hex characters.');
      const body = await jsonBody(request, ['txCbor'], TRANSACTION_BODY);
      const txCbor = stringMatching(body['txCbor'], /^(?:[0-9a-fA-F]{2})+$/, '"txCbor" must be hex.');
      const result = await core.submit({ txId, txCbor });
      return { txId: result.txId };
    },
  },
  {
    method: 'GET',
    path: /^\/v1\/transfers\/([^/]*)$/,
    async handle({ core }, { param }) {
      const transfer = await core.transfer(
        stringMatching(param, TX_ID, 'A transaction id is 64 lower case hex characters.'),
      );
      if (!transfer) throw notFound();
      return transferJson(transfer);
    },
  },
  {
    method: 'GET',
    path: /^\/v1\/transfers$/,
    async handle({ core }, { query }) {
      const [first, ...rest] = [...query];
      if (first?.[0] !== 'address' || rest.length > 0) throw badRequest('Expected ?address=.');
      return { transfers: (await core.transfers(walletAddress(first[1]))).map(transferJson) };
    },
  },
];

export async function handlePublic(
  api: PublicApi,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
  query: string,
): Promise<void> {
  try {
    let route: Route | undefined;
    let param = '';
    for (const candidate of ROUTES) {
      const match = candidate.path.exec(path);
      if (match) {
        route = candidate;
        param = match[1] ?? '';
        break;
      }
    }

    // Every origin, and before anything can fail, so that a page can read why it was refused.
    // Which game may deposit is `GameGate`'s to say; CORS would only hide its answer.
    response.setHeader('access-control-allow-origin', '*');
    if (!route) throw notFound();

    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-methods': route.method,
        'access-control-allow-headers': 'Content-Type',
        'access-control-max-age': '600',
      });
      response.end();
      return;
    }
    if (request.method !== route.method) {
      throw new HttpError(405, 'METHOD_NOT_ALLOWED', 'This method is not allowed here.', {
        allow: `${route.method}, OPTIONS`,
      });
    }
    const client = clientAddress(request, api.trustedProxyHeader);
    api.byClient.take(client);
    if (!api.core.isActive()) throw unavailable();

    const call = { request, client, query: new URLSearchParams(query), param };
    sendJson(response, 200, await route.handle(api, call));
  } catch (error) {
    sendError(response, error, api.logError);
  }
}
