// How every answer and every error leaves the service: JSON, and errors as
// `{ error: { code, message } }` (spec §7.1).

import type { ServerResponse } from 'node:http';
import { Catch, Inject, NotFoundException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { BatcherError, ERROR_STATUS } from '../ports.ts';
import { LOG_ERROR } from '../tokens.ts';

/** An error of the HTTP layer itself. `message` is shown to the caller as it is. */
export class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;
  /** Goes into `error` beside the code and the message. */
  readonly details: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    headers: Record<string, string> = {},
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
    this.details = details;
  }
}

export const notFound = () => new HttpError(404, 'NOT_FOUND', 'Not found.');
export const badRequest = (message: string) => new HttpError(400, 'BAD_REQUEST', message);
export const unavailable = () =>
  new HttpError(503, 'UNAVAILABLE', 'The batcher is not available right now. Try again shortly.');

/** Every JSON answer carries these. */
export const JSON_HEADERS = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

export function sendJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...JSON_HEADERS });
  response.end(JSON.stringify(value));
}

/** An error nobody planned for is logged and answered with one plain sentence. */
export function sendError(response: ServerResponse, error: unknown, log: (error: unknown) => void): void {
  let status = 500;
  let code = 'INTERNAL';
  let message = 'Something went wrong on the batcher. Try again later.';
  let details: Record<string, unknown> = {};
  if (error instanceof HttpError) {
    ({ status, code, message, details } = error);
    for (const [name, value] of Object.entries(error.headers)) response.setHeader(name, value);
  } else if (error instanceof BatcherError && Object.hasOwn(ERROR_STATUS, error.code)) {
    status = ERROR_STATUS[error.code];
    ({ code, message } = error);
  } else {
    log(error);
  }
  if (response.headersSent) response.destroy();
  else sendJson(response, status, { error: { code, message, ...details } });
}

/** The one exception filter of the application. */
@Catch()
export class ErrorFilter implements ExceptionFilter {
  private readonly log: (error: unknown) => void;

  constructor(@Inject(LOG_ERROR) log: (error: unknown) => void) {
    this.log = log;
  }

  catch(error: unknown, host: ArgumentsHost): void {
    // Nest's own exception for a path no controller has.
    sendError(host.switchToHttp().getResponse(), error instanceof NotFoundException ? notFound() : error, this.log);
  }
}
