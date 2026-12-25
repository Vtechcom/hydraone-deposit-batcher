// Stored secrets are encrypted: AES-256-GCM with a key made from the batcher's signing key, and
// the name of the variable bound to the value, so that one cannot be moved to another name. A
// copy of the database without the signing key says nothing.

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { loadSigner } from '../core/keys.ts';

export interface Cipher {
  seal(name: string, value: string): string;
  /** Null for what cannot be read: another key, another name, or changed bytes. */
  open(name: string, sealed: string): string | null;
}

export function createCipher(signingKey: string): Cipher {
  const key = loadSigner(signingKey, 'BATCHER_SIGNING_KEY').derive('console settings v1');
  return {
    seal(name, value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(name));
      const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
      return ['v1', ...[iv, cipher.getAuthTag(), data].map((part) => part.toString('base64url'))].join('.');
    },
    open(name, sealed) {
      const [version, iv, tag, data] = sealed.split('.');
      if (version !== 'v1' || data === undefined) return null;
      try {
        const bytes = (text: string) => Buffer.from(text, 'base64url');
        const decipher = createDecipheriv('aes-256-gcm', key, bytes(iv!), { authTagLength: 16 });
        decipher.setAAD(Buffer.from(name));
        decipher.setAuthTag(bytes(tag!));
        return Buffer.concat([decipher.update(bytes(data)), decipher.final()]).toString('utf8');
      } catch {
        return null;
      }
    },
  };
}
