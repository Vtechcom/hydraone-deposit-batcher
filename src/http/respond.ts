// How every answer and every error leaves the service: JSON, and errors as
// `{ error: { code, message } }` (spec §7.1).

import type { ServerResponse } from 'node:http';
import { BatcherError, ERROR_STATUS } from '../ports.ts';

/** An error of the HTTP layer itself. `message` is shown to the caller as it is. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;

  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

export const notFound = () => new HttpError(404, 'NOT_FOUND', 'Not found.');
export const badRequest = (message: string) => new HttpError(400, 'BAD_REQUEST', message);
export const unavailable = () =>
  new HttpError(503, 'UNAVAILABLE', 'The batcher is not available right now. Try again shortly.');

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}

/** An error nobody planned for is logged and answered with one plain sentence. */
export function sendError(response: ServerResponse, error: unknown, log: (error: unknown) => void): void {
  let status = 500;
  let code = 'INTERNAL';
  let message = 'Something went wrong on the batcher. Try again later.';
  if (error instanceof HttpError) {
    ({ status, code, message } = error);
    for (const [name, value] of Object.entries(error.headers)) response.setHeader(name, value);
  } else if (error instanceof BatcherError && Object.hasOwn(ERROR_STATUS, error.code)) {
    status = ERROR_STATUS[error.code];
    ({ code, message } = error);
  } else {
    log(error);
  }
  if (response.headersSent) response.destroy();
  else sendJson(response, status, { error: { code, message } });
}
