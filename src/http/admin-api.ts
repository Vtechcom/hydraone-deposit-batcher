// The API the HydraOne portal calls (spec §9.3). Every request carries an HMAC over the
// timestamp, the method, the path of the request line and the exact bytes of the body.

import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GameRegistry, ListedGame, SeenSignature } from '../games/registry.ts';
import type { BatcherCore, OperatorWarning } from '../ports.ts';
import { jsonObject, parseJson, readBody, requireJsonType, SLUG, stringMatching } from './input.ts';
import { badRequest, HttpError, notFound, sendError, sendJson, unavailable } from './respond.ts';
import { statsJson, statusJson } from './serialize.ts';

const TOLERANCE_SECONDS = 300;
const BODY_LIMIT = 2 * 1024 * 1024;
const MAX_GAMES = 5_000;
const MAX_ORIGINS = 100;

export interface AdminApi {
  core: BatcherCore;
  /** Null without the portal's key: the whole group then answers 404. */
  admin: { keyId: string; secret: string; registry: GameRegistry } | null;
  /** What this side of the service has to tell the operator, next to the core's warnings. */
  warnings: () => OperatorWarning[];
  now: () => number;
  logError: (error: unknown) => void;
}

export function signAdminRequest(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  body: Buffer | string,
): Buffer {
  return createHmac('sha256', secret).update(`${timestamp}\n${method}\n${path}\n`).update(body).digest();
}

const unauthorized = () => new HttpError(401, 'UNAUTHORIZED', 'The request is not signed correctly.');

/** Checks the signature and returns the body it covers. */
async function authenticate(
  { keyId, secret }: { keyId: string; secret: string },
  request: IncomingMessage,
  now: number,
): Promise<{ body: Buffer; seen: SeenSignature }> {
  const header = (name: string) => {
    const value = request.headers[name];
    return typeof value === 'string' ? value : '';
  };
  const timestamp = header('x-hydraone-timestamp');
  const signature = header('x-hydraone-signature');
  // What can be refused without reading the body is refused first.
  if (
    header('x-hydraone-source') !== 'control-plane' ||
    header('x-hydraone-key-id') !== keyId ||
    !/^\d{1,12}$/.test(timestamp) ||
    Math.abs(now / 1000 - Number(timestamp)) > TOLERANCE_SECONDS ||
    !/^[0-9a-f]{64}$/.test(signature)
  ) {
    throw unauthorized();
  }
  const body = await readBody(request, BODY_LIMIT);
  const expected = signAdminRequest(secret, timestamp, request.method ?? '', request.url ?? '', body);
  if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) throw unauthorized();
  return { body, seen: { signature, expiresAt: (Number(timestamp) + TOLERANCE_SECONDS) * 1000 } };
}

// A field nobody here knows is ignored, so that the portal can add one without breaking a
// batcher that is not upgraded yet. A known field of the wrong type, or missing, is refused.
function gameOf(slug: string, value: Record<string, unknown>): ListedGame {
  const { enabled, origins, revision } = value;
  const studioId = stringMatching(value['studioId'], /^[A-Za-z0-9_-]{1,64}$/, '"studioId" must be an id.');
  if (typeof enabled !== 'boolean') throw badRequest('"enabled" must be true or false.');
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw badRequest('"revision" must be a whole number.');
  }
  const isOrigin = (origin: unknown): origin is string =>
    typeof origin === 'string' && URL.canParse(origin) && /^https?:/.test(origin) && new URL(origin).origin === origin;
  if (!Array.isArray(origins) || origins.length > MAX_ORIGINS || !origins.every(isOrigin)) {
    throw badRequest('"origins" must be a list of origins, such as https://play.example.com.');
  }
  return { slug, studioId, enabled, origins, revision };
}

function gameList(value: unknown): ListedGame[] {
  const { games } = jsonObject(value);
  if (!Array.isArray(games) || games.length > MAX_GAMES) throw badRequest('"games" must be a list.');
  const list = games.map((entry: unknown) => {
    const game = jsonObject(entry, 'A game');
    return gameOf(stringMatching(game['slug'], SLUG, '"slug" must be the slug of a game.'), game);
  });
  if (new Set(list.map((game) => game.slug)).size !== list.length) throw badRequest('A game is listed twice.');
  return list;
}

async function route(
  api: AdminApi,
  registry: GameRegistry,
  request: IncomingMessage,
  path: string,
  body: Buffer,
  seen: SeenSignature,
): Promise<unknown> {
  const { method } = request;
  if (method === 'GET') {
    if (path === '/v1/admin/status') {
      const status = await api.core.operatorStatus();
      return statusJson({ ...status, warnings: [...status.warnings, ...api.warnings()] });
    }
    const stats = /^\/v1\/admin\/games\/([^/]*)\/stats$/.exec(path);
    if (stats) {
      const slug = stringMatching(stats[1], SLUG, 'Not the slug of a game.');
      return statsJson(await api.core.gameStats(slug));
    }
  }
  const one = /^\/v1\/admin\/games\/([^/]*)$/.exec(path);
  if (method === 'PUT' && (path === '/v1/admin/games' || one)) {
    // A request is applied once. Sent again, within the window, it is answered and changes
    // nothing, so that a captured one cannot bring back a list or a state that was replaced.
    if (registry.wasApplied(seen.signature, api.now())) return {};
    requireJsonType(request);
    const json = parseJson(body);
    if (one) {
      const slug = stringMatching(one[1], SLUG, 'Not the slug of a game.');
      registry.put(gameOf(slug, jsonObject(json)), seen);
    } else {
      registry.replace(gameList(json), seen);
    }
    return {};
  }
  throw notFound();
}

export async function handleAdmin(
  api: AdminApi,
  request: IncomingMessage,
  response: ServerResponse,
  path: string,
): Promise<void> {
  try {
    if (!api.admin) throw notFound();
    const { body, seen } = await authenticate(api.admin, request, api.now());
    if (!api.core.isActive()) throw unavailable();
    sendJson(response, 200, await route(api, api.admin.registry, request, path, body, seen));
  } catch (error) {
    sendError(response, error, api.logError);
  }
}
