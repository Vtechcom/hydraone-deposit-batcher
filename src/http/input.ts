// The bytes a caller sends. Bodies are read by the guards, after what can be refused without
// them, and are limited in size; no body parser of the framework runs.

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

export function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw badRequest('The body is not valid JSON.');
  }
}

/** A game slug, as in `hydraone.json`. Deliberately no narrower than what the portal allows. */
export const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const TX_ID = /^[0-9a-f]{64}$/;
