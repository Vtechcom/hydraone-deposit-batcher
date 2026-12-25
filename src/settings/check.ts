// The node of the head and the L1 API, tried before the connection settings are saved. A reason
// names a path or a status, never the address or its key; the caller redacts it as well.

import type { Check } from '../console/contract.ts';
import { createBlockfrost } from '../core/chain/blockfrost.ts';
import { createHeadClient } from '../core/head/client.ts';
import { msToSlot } from '../core/ledger.ts';
import { text } from '../core/record.ts';

export type HeadCheck = Check & { headId: string | null };

export interface Checks {
  head(url: string, token: string): Promise<HeadCheck>;
  l1(url: string, key: string): Promise<Check>;
}

const WAIT_MS = 8000;
/** How far the latest block of a preprod API may be from the clock, in slots of a second. */
const TIP_SLOTS = 600;
const POLL_MS = 100;

async function head(url: string, token: string): Promise<HeadCheck> {
  const failed = (reason: string): HeadCheck => ({
    ok: false,
    headId: null,
    text: text('head-failed', `The node of the head cannot be used: ${reason}`, { reason }),
  });
  const client = createHeadClient({ url, token, timeoutMs: WAIT_MS });
  try {
    client.start(() => {});
    const until = Date.now() + WAIT_MS;
    while (client.state().status === 'Unreachable') {
      if (Date.now() >= until) return failed('it did not answer over its WebSocket');
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    // And over HTTP, where the token is checked again.
    await client.params();
    const { status, headId } = client.state();
    return { ok: true, headId, text: text('head-ok', `The node of the head answers: the head is ${status}.`, { status }) };
  } catch (error) {
    return failed((error as Error).message.slice(0, 200));
  } finally {
    client.stop();
  }
}

async function l1(url: string, key: string): Promise<Check> {
  const chain = createBlockfrost({ url, key, requestsPerSecond: 10, attempts: 2, timeoutMs: WAIT_MS });
  try {
    await chain.params();
    // Another network answers these two as well; its slots are far from preprod's.
    const off = msToSlot(Date.now()) - (await chain.tip()).slot;
    if (Math.abs(off) > TIP_SLOTS) {
      throw new Error(`its latest block is ${off} seconds from preprod's clock: another network, or far behind`);
    }
    return { ok: true, text: text('l1-ok', 'The L1 API answers.') };
  } catch (error) {
    const reason = (error as Error).message.slice(0, 200);
    return { ok: false, text: text('l1-failed', `The L1 API cannot be used: ${reason}`, { reason }) };
  }
}

export const checks: Checks = { head, l1 };
