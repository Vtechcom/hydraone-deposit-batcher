// The calls to /admin/api. A service that cannot be reached is told apart from one that refuses.

import type { BatchRow, Checks, OpenOrder } from './types.ts';

export interface ErrorBody {
  code: string;
  message: string;
  retryAfterSeconds?: number;
  fields?: Record<string, string>;
  batches?: BatchRow[];
  orders?: OpenOrder[];
  checks?: Checks;
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: ErrorBody;

  constructor(status: number, body: ErrorBody) {
    super(body.message);
    this.status = status;
    this.body = body;
  }
}

export class Unreachable extends Error {}

/** Trying a connection may take the service a while. */
export async function api<T>(method: string, path: string, body?: unknown, timeoutMs = 10_000): Promise<T> {
  let response: Response;
  let text: string;
  try {
    response = await fetch(`/admin/api/${path}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      credentials: 'same-origin',
      cache: 'no-store',
      ...(body !== undefined && { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    text = await response.text();
  } catch {
    throw new Unreachable('unreachable');
  }
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    // A proxy answering for a service that is down.
    throw new Unreachable(`HTTP ${response.status}`);
  }
  if (response.ok) return json as T;
  const error = (json as { error?: ErrorBody } | undefined)?.error;
  if (!error || response.status === 502 || response.status === 503 || response.status === 504) {
    throw new Unreachable(error?.message ?? `HTTP ${response.status}`);
  }
  throw new ApiError(response.status, error);
}
