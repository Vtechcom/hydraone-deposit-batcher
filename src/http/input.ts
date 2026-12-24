// Reading what a caller sends. Bodies are limited in size.

import type { IncomingMessage } from 'node:http';
import { badRequest, HttpError } from './respond.ts';

const tooLarge = () =>
  new HttpError(413, 'PAYLOAD_TOO_LARGE', 'The request is too large.', { connection: 'close' });

export function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const refuse = () => {
      request.removeAllListeners('data');
      request.resume(); // The rest is read and thrown away, so that the answer can be sent.
      reject(tooLarge());
    };
    if (Number(request.headers['content-length'] ?? 0) > limit) return refuse();
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) refuse();
      else chunks.push(chunk);
    });
    request.on('end', () => resolve(Buffer.concat(chunks)));
    request.on('error', reject);
    // A caller that goes away in the middle ends neither with `end` nor always with `error`.
    request.on('close', () => reject(badRequest('The request was not received in full.')));
  });
}

export function requireJsonType(request: IncomingMessage): void {
  const type = request.headers['content-type']?.split(';')[0]?.trim().toLowerCase();
  if (type !== 'application/json') {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Send the body as application/json.');
  }
}

export type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function jsonObject(value: unknown, what = 'The body'): JsonObject {
  if (!isObject(value)) throw badRequest(`${what} must be a JSON object.`);
  return value;
}

/** `value` as an object with no other fields than `fields`, as the player API takes them. */
export function objectWith(value: unknown, fields: string[]): JsonObject {
  const object = jsonObject(value);
  if (Object.keys(object).some((key) => !fields.includes(key))) {
    throw badRequest(`The body has a field that is not expected; expected: ${fields.join(', ')}.`);
  }
  return object;
}

export function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw badRequest('The body is not valid JSON.');
  }
}

export function stringMatching(value: unknown, pattern: RegExp, message: string): string {
  if (typeof value !== 'string' || !pattern.test(value)) throw badRequest(message);
  return value;
}

/** A game slug, as in `hydraone.json`. Deliberately no narrower than what the portal allows. */
export const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const TX_ID = /^[0-9a-f]{64}$/;
