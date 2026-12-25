// The API of the console: the types the service writes its answers by, and those only the page
// needs.

import type { Check } from '../console/contract.ts';

export type * from '../console/contract.ts';

export interface Checks {
  head: Check;
  l1: Check;
}

/** `null` goes back to the environment. */
export type Changes = Record<string, string | null>;

export interface Page<T> {
  items: T[];
  next: number | null;
}
