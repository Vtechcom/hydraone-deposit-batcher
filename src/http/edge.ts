// What happens to every request before the framework routes it: CORS for the players' API, its
// preflights and its wrong methods, and paths handed to the router exactly as they were sent.

import type { NextFunction, Request, Response } from 'express';
import { PLAYER_ROUTES } from './players-api.ts';
import { HttpError, sendError } from './respond.ts';

/** A path with its parameter left empty: the parameter is refused, the path is not unknown. */
const EMPTY_PARAMETER = /^(\/v1\/(?:transfers|transactions|admin\/games)\/)(?=$|\/submit$|\/stats$)/;

export function edge(log: (error: unknown) => void) {
  return (request: Request, response: Response, next: NextFunction): void => {
    const at = request.url.indexOf('?');
    const path = at < 0 ? request.url : request.url.slice(0, at);
    // The router decodes what is in a path; with every `%` escaped it gives back what was sent.
    // `originalUrl`, which the signature covers, is not touched.
    const literal = path.replace(EMPTY_PARAMETER, '$1_').replaceAll('%', '%25');
    request.url = literal + (at < 0 ? '' : request.url.slice(at));

    if (path === '/healthz' || path === '/v1/admin' || path.startsWith('/v1/admin/')) return next();
    // The console is for its own page: no other origin may read an answer of it.
    if (path === '/admin' || path.startsWith('/admin/')) return next();

    // Every origin, and before anything can fail, so that a page can read why it was refused.
    // Which game may deposit is `GameGate`'s to say; CORS would only hide its answer.
    response.setHeader('access-control-allow-origin', '*');
    const route = PLAYER_ROUTES.find(([, pattern]) => pattern.test(path));
    if (!route) return next();
    const [method] = route;
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-methods': method,
        'access-control-allow-headers': 'Content-Type',
        'access-control-max-age': '600',
      });
      response.end();
    } else if (request.method !== method) {
      const allow = { allow: `${method}, OPTIONS` };
      sendError(response, new HttpError(405, 'METHOD_NOT_ALLOWED', 'This method is not allowed here.', allow), log);
    } else {
      next();
    }
  };
}
