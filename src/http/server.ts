// The HTTP server: `/healthz`, the players' API and the admin API. `node:http` is enough for a
// dozen routes, needs no dependency and hands over the raw request line and bytes that the admin
// signature covers.

import { createServer, type Server } from 'node:http';
import type { Config } from '../config.ts';
import type { GameRegistry } from '../games/registry.ts';
import type { BatcherCore, OperatorWarning } from '../ports.ts';
import { handleAdmin, type AdminApi } from './admin-api.ts';
import { createRateLimiter } from './limits.ts';
import { handlePublic, type PublicApi } from './public-api.ts';
import { sendJson } from './respond.ts';

export interface ServerOptions {
  core: BatcherCore;
  config: Pick<Config, 'controlPlane' | 'trustedProxyHeader' | 'rateLimit'>;
  /** The games registry; used only with the portal's key configured. */
  registry: GameRegistry | null;
  logError: (error: unknown) => void;
  /** Added to the warnings of the operator status. */
  warnings?: () => OperatorWarning[];
  now?: () => number;
}

export function createApiServer(options: ServerOptions): Server {
  const { core, config, registry, logError, warnings = () => [], now = Date.now } = options;
  const { controlPlane, trustedProxyHeader, rateLimit } = config;
  const publicApi: PublicApi = {
    core,
    trustedProxyHeader,
    byClient: createRateLimiter(rateLimit.ipPerMinute, now),
    // Apart, so that asking for deposits in someone's name does not stop their withdrawals.
    depositsByWallet: createRateLimiter(rateLimit.addressPerMinute, now),
    withdrawalsByWallet: createRateLimiter(rateLimit.addressPerMinute, now),
    logError,
  };
  const adminApi: AdminApi = {
    core,
    admin: controlPlane && registry ? { ...controlPlane, registry } : null,
    warnings,
    now,
    logError,
  };

  const server = createServer((request, response) => {
    const url = request.url ?? '/';
    const split = url.indexOf('?');
    const path = split < 0 ? url : url.slice(0, split);
    const query = split < 0 ? '' : url.slice(split + 1);

    if (path === '/healthz') {
      // 200 while the process lives; a closed head or an empty fee wallet is not a reason to restart it.
      sendJson(response, 200, { status: 'ok', active: core.isActive() });
    } else if (path === '/v1/admin' || path.startsWith('/v1/admin/')) {
      void handleAdmin(adminApi, request, response, path);
    } else {
      void handlePublic(publicApi, request, response, path, query);
    }
  });
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  return server;
}
