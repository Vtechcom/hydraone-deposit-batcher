// The players' own transactions, and the orders found at the script or in the head, whether
// or not this service built them.

import { enterpriseAddress, ownsRecipient } from '../address.ts';
import { ChainUnavailable, SubmitRejected } from '../chain/api.ts';
import { readOrder } from '../contract.ts';
import { minAda, parseRef, refOf, type Utxo } from '../ledger.ts';
import type { TransferRow } from '../store.ts';
import { adoptBatch } from './deposits.ts';
import { EXPIRY_MARGIN_SLOTS, holdsLease, inFlight, RESEND_MS, type Engine, type World } from './context.ts';

const UNSIGNED_PER_PASS = 20;

async function resend(engine: Engine, txId: string, cbor: string): Promise<void> {
  if (engine.now() - (engine.resent.get(txId) ?? 0) < RESEND_MS || !holdsLease(engine)) return;
  engine.resent.set(txId, engine.now());
  try {
    await engine.chain.submit(cbor);
  } catch (error) {
    if (!(error instanceof SubmitRejected) && !(error instanceof ChainUnavailable)) throw error;
  }
}

/** Orders that are there and have no transfer: placed by hand, or before a lost database. */
export function discover(engine: Engine, world: World): void {
  const add = (utxo: Utxo, kind: 'deposit' | 'withdrawal', address: string, owner: string, fee: bigint) => {
    engine.store.insertTransfer({
      ref: refOf(utxo),
      txId: utxo.txHash,
      kind,
      status: 'waiting',
      amount: utxo.lovelace - fee,
      fee,
      address,
      owner,
      game: null,
      seen: true,
      unsignedCbor: null,
      signedCbor: null,
      validTo: null,
    });
  };
  // Only what a batch could take is listed: nothing else may count against anybody.
  const takeable = (utxo: Utxo, order: { owner: string; recipient: string }) =>
    !utxo.hasAssets &&
    utxo.refScriptHash === undefined &&
    ownsRecipient(order) &&
    utxo.lovelace >= minAda({ address: order.recipient }, world.params.coinsPerUtxoByte);
  const closed = world.head.status !== 'Open' && world.head.status !== 'Unreachable';
  for (const utxo of world.script) {
    const order = readOrder(utxo.datum);
    if (!order || order.kind === 'fees' || order.batcher !== engine.batcher.keyHash) continue;
    // The batcher's own collateral is nobody's transfer: no history, no figures, no event.
    if (order.kind === 'deposit' && order.owner === engine.batcher.keyHash) continue;
    // Left alone: its owner can take it back, and nothing here counts it.
    if (!takeable(utxo, order)) continue;
    const known = engine.store.transferByRef(refOf(utxo));
    if (order.kind === 'deposit') {
      if (known || order.operator !== engine.settings.operator || utxo.lovelace <= order.fee) continue;
      if (order.headId !== world.head.headId) continue;
      add(utxo, 'deposit', order.recipient, order.owner, order.fee);
    } else if (!known && !closed) {
      // Written straight to L1: paid when the head closes, and counted against nobody.
      add(utxo, 'withdrawal', order.recipient, order.owner, 0n);
    } else if (!known) {
      // An order the fanout carried to L1 has a new reference.
      const listed = new Set(world.script.map(refOf));
      const held = new Set(world.snapshot?.map(refOf));
      const moved = engine.store
        .transfersByStatus('waiting', 'batched')
        .find(
          (t) =>
            t.kind === 'withdrawal' &&
            t.address === order.recipient &&
            t.amount === utxo.lovelace &&
            !listed.has(t.ref) &&
            !held.has(t.ref),
        );
      if (moved) engine.store.moveTransfer(moved.ref, refOf(utxo));
      else add(utxo, 'withdrawal', order.recipient, order.owner, 0n);
    }
  }
  for (const utxo of world.snapshot ?? []) {
    if (utxo.address !== engine.script.address) continue;
    const order = readOrder(utxo.datum);
    if (order?.kind !== 'withdraw' || order.batcher !== engine.batcher.keyHash) continue;
    if (!takeable(utxo, order)) continue;
    if (!engine.store.transferByRef(refOf(utxo))) add(utxo, 'withdrawal', order.recipient, order.owner, 0n);
    engine.store.seenInHead(refOf(utxo));
  }
}

async function followDeposit(
  engine: Engine,
  world: World,
  t: TransferRow,
  atScript: Map<string, Utxo>,
  busy: Set<string>,
): Promise<void> {
  const order = atScript.get(t.ref);
  if (order) {
    const datum = readOrder(order.datum);
    const free = datum?.kind === 'deposit' && engine.now() > datum.refundAfter && !busy.has(t.ref);
    engine.store.setStatus(t.ref, free ? 'refundable' : 'waiting', { seen: true });
    return;
  }
  if (t.seen) {
    if (busy.has(t.ref)) return;
    // Spent: by its owner, or by a batch this database does not know.
    const placed = await engine.chain.transaction(t.txId);
    const spentBy = placed?.outputs[parseRef(t.ref).index]?.consumedBy;
    if (!spentBy) return;
    const consumer = await engine.chain.transaction(spentBy);
    if (!consumer) return;
    const hydra = enterpriseAddress(engine.script.hydraDepositHash, true);
    const batched = consumer.outputs[0]?.address === hydra;
    engine.store.setStatus(t.ref, batched ? 'batched' : 'refunded');
    // A batch that spends an order is never without a job, whatever was thought of it.
    if (batched) await adoptBatch(engine, spentBy, { finished: true });
    return;
  }
  const expired = t.validTo !== null && world.tipSlot > t.validTo + EXPIRY_MARGIN_SLOTS;
  if (t.status === 'created') {
    if (!expired) return;
    // The wallet may have sent it on its own.
    const sent = await engine.chain.transaction(t.txId);
    engine.store.setStatus(t.ref, sent ? 'waiting' : 'expired', { seen: sent !== null });
    return;
  }
  if (await engine.chain.transaction(t.txId)) engine.store.setStatus(t.ref, 'waiting', { seen: true });
  else if (expired) engine.store.setStatus(t.ref, 'expired');
  else if (t.signedCbor) await resend(engine, t.txId, t.signedCbor);
}

function followWithdrawal(
  engine: Engine,
  world: World,
  t: TransferRow,
  atScript: Map<string, Utxo>,
  inHead: Set<string> | null,
  busy: Set<string>,
): void {
  if (atScript.has(t.ref) || inHead?.has(t.ref)) {
    engine.store.setStatus(t.ref, 'waiting', { seen: true });
    if (inHead?.has(t.ref)) engine.store.seenInHead(t.ref);
    return;
  }
  // Nothing can be said of the head while it cannot be read.
  if (!inHead) return;
  if (t.seen) {
    if (!busy.has(t.ref)) engine.store.setStatus(t.ref, 'cancelled');
  } else if (t.validTo !== null && world.tipSlot > t.validTo + EXPIRY_MARGIN_SLOTS) {
    engine.store.setStatus(t.ref, 'expired');
  }
}

export async function followPlayers(engine: Engine, world: World): Promise<void> {
  const atScript = new Map(world.script.map((u) => [refOf(u), u]));
  const inHead = world.snapshot ? new Set(world.snapshot.map(refOf)) : null;
  const busy = inFlight(engine);
  for (const job of engine.store.openJobs()) for (const o of job.data.orders ?? []) busy.add(o.ref);
  for (const cancel of engine.store.sentCancels()) busy.add(cancel.ref);

  // Requests nobody signed cost a look at the chain each when they expire: a few per pass,
  // after everything else.
  const unsigned: TransferRow[] = [];
  for (const t of engine.store.transfersByStatus('created', 'submitted', 'waiting', 'refundable')) {
    if (t.kind === 'withdrawal') followWithdrawal(engine, world, t, atScript, inHead, busy);
    else if (t.status !== 'created' || atScript.has(t.ref)) await followDeposit(engine, world, t, atScript, busy);
    else if (t.validTo !== null && world.tipSlot > t.validTo + EXPIRY_MARGIN_SLOTS) unsigned.push(t);
  }
  for (const t of unsigned.slice(0, UNSIGNED_PER_PASS)) await followDeposit(engine, world, t, atScript, busy);

  for (const cancel of engine.store.sentCancels()) {
    const t = engine.store.transferByRef(cancel.ref);
    const status = t?.kind === 'withdrawal' ? 'cancelled' : 'refunded';
    const done = () => {
      engine.store.saveCancel({ ...cancel, status: 'done' });
      engine.store.setStatus(cancel.ref, status);
    };
    if (cancel.inHead) {
      if (inHead && !inHead.has(cancel.ref)) done();
    } else if (await engine.chain.transaction(cancel.txId)) done();
    else if (world.tipSlot > cancel.validTo + EXPIRY_MARGIN_SLOTS) {
      engine.store.saveCancel({ ...cancel, status: 'failed' });
    } else if (cancel.signedCbor) await resend(engine, cancel.txId, cancel.signedCbor);
  }
}

/** The owner of an order gets it back at their wallet; an order made by hand, at their key. */
export const refundAddress = (owner: string, recipient: string): string =>
  ownsRecipient({ owner, recipient }) ? recipient : enterpriseAddress(owner);
