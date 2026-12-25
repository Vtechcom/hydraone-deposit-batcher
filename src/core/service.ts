// The core as the HTTP side sees it (src/ports.ts).

import type { PublicKey, Vkeywitness } from '@emurgo/cardano-serialization-lib-nodejs';
import { randomUUID } from 'node:crypto';

import type { BatchRow, OpenOrder } from '../console/contract.ts';
import {
  BatcherError,
  type BatcherInfo,
  type ConsoleCore,
  type CoreSnapshot,
  type BuiltDeposit,
  type BuiltTransaction,
  type DepositRequest,
  type GameGate,
  type GameStats,
  type OperatorStatus,
  type RefundRequest,
  type SubmitRequest,
  type SubmitResult,
  type Transfer,
  type TransferEvent,
  type WithdrawalRequest,
} from '../ports.ts';
import { enterpriseAddress, parseWalletAddress, walletBech32 } from './address.ts';
import { ChainUnavailable, SubmitRejected, type ChainApi } from './chain/api.ts';
import { readOrder, withdrawDatum, type BatcherScript } from './contract.ts';
import { depositTiming, inputsOf, nodeWalletLow, LEASE_MS, type Engine, type EngineSettings, type Log } from './engine/context.ts';
import { msUntil } from './engine/budget.ts';
import { headBusy, MAX_STALLED, stalledBatches } from './engine/deposits.ts';
import { refundAddress } from './engine/players.ts';
import { tick, type Seen } from './engine/tick.ts';
import type { History } from './history.ts';
import { Trace } from './record.ts';
import { HeadUnavailable, type HeadApi, type HeadEvent } from './head/api.ts';
import { feeless, headCharges } from './head/fees.ts';
import type { Signer } from './keys.ts';
import {
  C,
  isDepositFunds,
  isSpendableFunds,
  minAda,
  msToSlot,
  parseRef,
  refOf,
  slotToMs,
  txIdOf,
  type Utxo,
} from './ledger.ts';
import { BATCH_SIZE, MIN_DEPOSIT, MIN_WITHDRAWAL, REFUND_AFTER_MS, WINDOW_MS } from './select.ts';
import { publicTransfer, type Store, type TransferRow } from './store.ts';
import { NotEnoughFunds, TxTooLarge } from './tx/build.ts';
import { buildDepositOrder, buildRefund, buildWithdrawOrder } from './tx/player.ts';

export interface ServiceSettings extends EngineSettings {
  maxDeposit: bigint;
}

export interface ServiceDeps {
  chain: ChainApi;
  head: HeadApi;
  store: Store;
  script: BatcherScript;
  batcher: Signer;
  settings: ServiceSettings;
  gate: GameGate;
  /** Where the cycles are recorded; without it they are not. */
  history?: History;
  now?: () => number;
  log?: Log;
  /** How long the loop rests while something is under way, and while nothing is. */
  intervalMs?: number;
  idleIntervalMs?: number;
}

/** Leaves the HTTP side time to drain within the 30 seconds of the container. */
const STOP_MS = 10_000;
/** How long a player has to sign. */
const DEPOSIT_SIGN_SLOTS = 900;
const SIGN_SLOTS = 600;
/** Measured in B0 with activation 10 s and an upper bound of 90 s. */
const BATCH_CYCLE_SECONDS = 210;
const DEPOSIT_BASE_SECONDS = 270;
const WITHDRAWAL_SECONDS = 60;
const WITHDRAWAL_BEHIND_DEPOSIT_SECONDS = 150;

const ada = (lovelace: bigint) => `${Number(lovelace) / 1e6} ADA`;
const unavailable = (what: string) => new BatcherError('UNAVAILABLE', what);
/** For a player, against a head that charges: nothing is built for them to sign. */
const onHold = () =>
  unavailable('This is on hold while the head is set up to charge fees. Your money stays where it is; try again later.');

/**
 * The least that can be withdrawn: 1.6 ADA, or more if the ledger asks more for the order
 * of an address with a staking part, the largest there is.
 */
export function smallestWithdrawal(coinsPerUtxoByte: number): bigint {
  const hash = 'ff'.repeat(28);
  const recipient = walletBech32(hash, { script: false, hash });
  const order = { kind: 'withdraw' as const, owner: hash, recipient, batcher: hash };
  const least = minAda(
    { address: enterpriseAddress(hash, true), datum: withdrawDatum(order) },
    coinsPerUtxoByte,
  );
  return least > MIN_WITHDRAWAL ? least : MIN_WITHDRAWAL;
}

export class Service implements ConsoleCore {
  readonly engine: Engine;
  readonly #history: History | null;
  #takeover: (() => boolean) | null = null;
  #held = false;
  /** When the next cycle is due while the loop rests; null while one runs. */
  #nextCycleAt: number | null = null;
  readonly #gate: GameGate;
  readonly #settings: ServiceSettings;
  readonly #interval: number;
  readonly #idleInterval: number;
  #seen: Seen | null = null;
  #active = false;
  #running = false;
  #loop: Promise<void> = Promise.resolve();
  #pass: Promise<void> = Promise.resolve();
  #wake: (() => void) | null = null;
  #woken = false;

  constructor(deps: ServiceDeps) {
    this.#gate = deps.gate;
    this.#settings = deps.settings;
    this.#interval = deps.intervalMs ?? 10_000;
    this.#idleInterval = deps.idleIntervalMs ?? 30_000;
    this.#history = deps.history ?? null;
    const now = deps.now ?? Date.now;
    const log: Log = deps.log ?? (() => {});
    this.engine = {
      chain: deps.chain,
      head: feeless(deps.head),
      store: deps.store,
      script: deps.script,
      batcher: deps.batcher,
      settings: deps.settings,
      now,
      log,
      trace: new Trace(this.#history, now, (reason) => log('warn', 'record-failed', { reason })),
      holder: randomUUID(),
      events: {
        finalized: new Set(),
        activated: new Map(),
        expired: new Set(),
        decommitted: [],
        refused: new Map(),
      },
      broken: new Map(),
      stopping: false,
      headParams: null,
      read: { script: null, wallet: null, nodeWallet: null, reference: null },
      stale: false,
      resent: new Map(),
      warnings: new Map(),
    };
  }

  // ---- lifecycle -------------------------------------------------------------------------

  async start(): Promise<void> {
    this.engine.stopping = false;
    this.engine.head.start((event) => this.onHeadEvent(event));
    this.#active = this.engine.store.lease(this.engine.holder, LEASE_MS);
    this.#running = true;
    this.#loop = this.#run();
  }

  /** Bounded in time (spec §6.1): what a pass had not finished, the next start does. */
  async stop(): Promise<void> {
    this.#running = false;
    this.engine.stopping = true;
    this.#wake?.();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all([this.#loop, this.#pass]),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, STOP_MS))),
    ]);
    clearTimeout(timer);
    this.engine.head.stop();
    this.engine.store.release(this.engine.holder);
    this.#active = false;
  }

  isActive(): boolean {
    return this.#active;
  }

  // ---- what the console asks -------------------------------------------------------------

  get history(): History {
    if (!this.#history) throw new Error('This service keeps no history.');
    return this.#history;
  }

  betweenCycles<T>(work: () => T): Promise<T> {
    // The chain of the passes is the lock of the cycle.
    const done = this.#pass.then(work);
    this.#pass = done.then(
      () => this.#wakeUp(),
      () => {},
    );
    return done;
  }

  blockingHeadChange(): { batches: BatchRow[]; orders: OpenOrder[] } {
    const { store, settings, now } = this.engine;
    const dayAgo = now() - WINDOW_MS;
    const batches = store
      .openJobs('deposit', 'withdraw-head', 'withdraw-l1')
      // One whose payout was not found never closes by itself: after a day it no longer holds.
      .filter((job) => !(job.data.unproven && (job.sentAt ?? job.createdAt) < dayAgo))
      .flatMap((job) => {
        const batch = this.history.batchByTx(job.txId);
        if (!batch) return [];
        const { events: _, transfers: __, ...row } = batch;
        return [row];
      });
    const fee = settings.depositFee;
    const orders = store
      .transfersByStatus('submitted', 'waiting')
      // Built here, seen in the head, or one a batch would take. Anybody can write an order by
      // hand that no batch takes, and such a one holds nothing.
      .filter((t) => t.unsignedCbor !== null || (t.kind === 'withdrawal' ? t.headSeen : t.fee >= fee && t.fee <= 2n * fee))
      .map(({ txId, kind, status, amount, address, createdAt }) => ({
        txId,
        kind,
        status,
        amount: String(amount),
        address,
        createdAt,
      }));
    return { batches, orders };
  }

  holdDeposits(held: boolean): void {
    this.#held = held;
  }

  onTakeover(rebuild: () => boolean): void {
    this.#takeover = rebuild;
  }

  /**
   * For a process that was standing by: takes the lease before anything is done with it, since
   * what the holder before it stored comes first. False while there is no cycle to run.
   */
  #takeOver(): boolean {
    if (!this.engine.store.lease(this.engine.holder, LEASE_MS)) return false;
    this.#history?.reload();
    if (this.#takeover?.()) {
      this.halt();
      return false;
    }
    this.#active = true;
    return true;
  }

  halt(): void {
    this.#running = false;
    this.engine.stopping = true;
    this.#wake?.();
  }

  close(): void {
    void Promise.allSettled([this.#loop, this.#pass]).then(() => this.engine.store.close());
  }

  snapshot(): CoreSnapshot {
    const { store, head, batcher, settings, read, warnings } = this.engine;
    const state = head.state();
    const seen = this.#seen;
    const nodeKeyHash = state.nodeKeyHash ?? read.nodeWallet?.keyHash ?? null;
    const transfers = store.transfersByStatus('submitted', 'waiting');
    const standby = this.#active ? [] : [{ code: 'standby', message: 'another process holds the lease' }];
    return {
      head: { status: state.status, id: state.headId, synced: state.synced },
      lastHeadId: store.meta('head_id'),
      depositsPaused: this.#paused(),
      wallets: {
        fee: {
          address: batcher.address,
          free: seen ? seen.spendable - seen.reserved : null,
          warnBelow: settings.warnBelow,
          pauseBelow: settings.pauseBelow,
        },
        node: {
          address: nodeKeyHash ? enterpriseAddress(nodeKeyHash) : null,
          free: read.nodeWallet?.lovelace ?? null,
          warnBelow: settings.nodeWalletWarnBelow,
          pauseBelow: settings.nodeWalletPauseBelow,
        },
        feePot: seen?.feeFund ?? null,
      },
      warnings: [...warnings.values(), ...standby],
      queue: {
        deposits: transfers.filter((t) => t.kind === 'deposit').length,
        withdrawals: transfers.filter((t) => t.kind === 'withdrawal').length,
        refunds: store.debts().length,
      },
      nextCycleAt: this.#nextCycleAt,
    };
  }

  async #run(): Promise<void> {
    // The lease is renewed also while a long pass waits for the provider.
    const renew = setInterval(() => {
      if (this.#active && !this.engine.stopping) this.engine.store.lease(this.engine.holder, LEASE_MS);
    }, LEASE_MS / 3);
    while (this.#running) {
      await this.pass();
      if (!this.#running) break;
      await new Promise<void>((resolve) => {
        if (this.#woken) return resolve();
        const rest = this.restMs();
        this.#nextCycleAt = this.engine.now() + rest;
        const timer = setTimeout(resolve, rest);
        this.#wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.#wake = null;
      this.#woken = false;
      this.#nextCycleAt = null;
    }
    clearInterval(renew);
  }

  /** How long the loop rests before the next pass, unless something wakes it. */
  restMs(): number {
    return this.#seen && !this.#seen.busy ? this.#idleInterval : this.#interval;
  }

  /** Something changed that the next pass should read now. */
  #wakeUp(): void {
    this.#woken = true;
    this.#wake?.();
  }

  /** One pass of the loop, never two at a time. */
  pass(): Promise<void> {
    this.#pass = this.#pass.then(async () => {
      try {
        if (!this.#active && !this.engine.stopping && !this.#takeOver()) return;
        const seen = await tick(this.engine);
        if (seen) this.#seen = seen;
        // Not after `stop` released the lease.
        if (!this.engine.stopping) this.#active = this.engine.store.lease(this.engine.holder, LEASE_MS);
      } catch (error) {
        this.engine.log('error', 'pass-failed', { reason: (error as Error).message.slice(0, 500) });
        const reason = (error as Error).message.slice(0, 300);
        this.engine.warnings.set('loop', { code: 'loop', message: reason, params: { reason } });
        return;
      }
      this.engine.warnings.delete('loop');
    });
    return this.#pass;
  }

  onHeadEvent(event: HeadEvent): void {
    const events = this.engine.events;
    if (event.tag === 'DepositActivated') {
      if (!events.activated.has(event.depositTxId)) events.activated.set(event.depositTxId, this.engine.now());
    }
    else if (event.tag === 'DepositExpired') events.expired.add(event.depositTxId);
    else if (event.tag === 'CommitFinalized') events.finalized.add(event.depositTxId);
    else if (event.tag === 'DecommitFinalized') {
      // Only a batch under way reads these; older ones are of no use.
      events.decommitted = [...events.decommitted.slice(-20), { at: this.engine.now(), outputs: event.outputs }];
    }
    else if (event.tag === 'DecommitInvalid') events.refused.set(event.txId, event.reason);
    // The node may have been restarted with other parameters.
    else this.engine.headParams = null;
    this.#wakeUp();
  }

  // ---- what the API asks -----------------------------------------------------------------

  #requireActive(): void {
    // Also while a restart is on its way: what is built or sent now may be for the settings before.
    if (!this.#active || this.engine.stopping) throw unavailable('This batcher is standing by. Try again shortly.');
  }

  /** Turns a provider or node that does not answer into an answer for the player. */
  async #reach<T>(work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ChainUnavailable) throw unavailable('The chain cannot be read right now. Try again shortly.');
      if (error instanceof HeadUnavailable) throw unavailable('The head cannot be reached right now. Try again shortly.');
      throw error;
    }
  }

  #paused(): boolean {
    const head = this.engine.head.state();
    const seen = this.#seen;
    return (
      !this.#active ||
      this.#held ||
      head.status !== 'Open' ||
      !head.synced ||
      depositTiming(this.engine.script, head, this.#settings.depositWindowMs) !== null ||
      this.engine.warnings.has('head-min-ada') ||
      this.engine.warnings.has('head-fees') ||
      nodeWalletLow(this.engine) ||
      stalledBatches(this.engine).length >= MAX_STALLED ||
      this.engine.warnings.has('chain') ||
      !seen?.referenceScript ||
      seen.spendable - seen.reserved < this.#settings.pauseBelow
    );
  }

  #headId(): string {
    const { headId } = this.engine.head.state();
    if (!headId) throw unavailable('The head is not available right now.');
    return headId;
  }

  async info(): Promise<BatcherInfo> {
    const { store, batcher, script } = this.engine;
    const waiting = store.transfersByStatus('waiting').filter((t) => t.kind === 'deposit').length;
    const inFlight = store.openJobs('deposit').some((j) => !j.data.overdue && !j.data.stalled) ? 1 : 0;
    return {
      network: 'preprod',
      headId: this.#headId(),
      scriptAddress: script.address,
      batcher: batcher.keyHash,
      operator: this.#settings.operator,
      depositFee: this.#settings.depositFee,
      minDeposit: MIN_DEPOSIT,
      maxDeposit: this.#settings.maxDeposit,
      minWithdrawal: await this.#reach(async () => smallestWithdrawal((await this.engine.chain.params()).coinsPerUtxoByte)),
      depositWaitSeconds: DEPOSIT_BASE_SECONDS + BATCH_CYCLE_SECONDS * (inFlight + Math.floor(waiting / BATCH_SIZE)),
      withdrawalWaitSeconds: this.#withdrawalWait(),
      paused: this.#paused(),
    };
  }

  /** The batch this one would be in, and when the budget of the head allows it. */
  #withdrawalWait(): number {
    const queued = this.engine.store
      .transfersByStatus('submitted', 'waiting')
      .filter((t) => t.kind === 'withdrawal').length;
    const batches = Math.ceil((queued + 1) / BATCH_SIZE);
    const behind = headBusy(this.engine, this.#seen?.pendingDeposits ?? []);
    const paid = behind ? WITHDRAWAL_BEHIND_DEPOSIT_SECONDS : WITHDRAWAL_SECONDS;
    const turn = Math.max(msUntil(this.engine, 'decommit', batches) / 1000, (batches - 1) * WITHDRAWAL_SECONDS);
    return Math.ceil(turn) + paid;
  }

  #now(): number {
    return this.engine.now();
  }

  async buildDeposit(request: DepositRequest): Promise<BuiltDeposit> {
    this.#requireActive();
    const game = request.game ?? null;
    if (!(await this.#gate.mayDeposit({ game, origin: request.origin ?? null }))) {
      throw new BatcherError('GAME_NOT_ENABLED', 'Deposits are not enabled for this game.');
    }
    const headId = this.#headId();
    if (this.#paused()) throw new BatcherError('PAUSED', 'Deposits are paused. Try again later.');
    const wallet = parseWalletAddress(request.address);
    const { amount } = request;
    if (amount < MIN_DEPOSIT) throw new BatcherError('AMOUNT_TOO_SMALL', `Deposit at least ${ada(MIN_DEPOSIT)}.`);
    if (amount > this.#settings.maxDeposit) {
      throw new BatcherError('AMOUNT_TOO_LARGE', `Deposit at most ${ada(this.#settings.maxDeposit)}.`);
    }
    return this.#reach(async () => {
      const fee = this.#settings.depositFee;
      const total = amount + fee;
      const held = await this.engine.chain.utxos(request.address);
      const funds = held.filter(isDepositFunds);
      const params = await this.engine.chain.params();
      const tip = await this.engine.chain.tip();
      const validTo = Math.max(tip.slot, msToSlot(this.#now())) + DEPOSIT_SIGN_SLOTS;
      const tx = this.#funded(
        () =>
          buildDepositOrder({
            script: this.engine.script,
            params,
            order: {
              kind: 'deposit',
              owner: wallet.paymentKeyHash,
              recipient: request.address,
              headId,
              batcher: this.engine.batcher.keyHash,
              operator: this.#settings.operator,
              fee,
              refundAfter: this.#now() + REFUND_AFTER_MS,
            },
            total,
            funds,
            validTo,
          }),
        (error) => {
          const aside = held.filter((u) => !isDepositFunds(u)).reduce((s, u) => s + u.lovelace, 0n);
          return aside ? `${error.message} Another ${ada(aside)} sits with a datum or a script and is not used.` : error.message;
        },
      );
      this.#remember(tx, 'deposit', amount, fee, request.address, wallet.paymentKeyHash, game, validTo);
      return { txCbor: tx.cbor, txId: tx.txId, amount, fee, total, expiresAt: slotToMs(validTo) };
    });
  }

  async buildWithdrawal(request: WithdrawalRequest): Promise<BuiltTransaction> {
    this.#requireActive();
    const head = this.engine.head.state();
    if (head.status !== 'Open' || !head.synced) throw unavailable('The head is not open right now.');
    const wallet = parseWalletAddress(request.address);
    this.#limit(wallet.paymentKeyHash);
    return this.#reach(async () => {
      const params = await this.engine.head.params();
      if (headCharges(params).length) throw onHold();
      const unripe = new Set(
        this.engine.store.openJobs('deposit').flatMap((j) => (j.data.orders ?? []).map((o) => o.head)),
      );
      const coins = (await this.engine.head.utxos()).filter(
        (u) => u.address === request.address && !u.hasAssets && u.datum === undefined && !unripe.has(refOf(u)),
      );
      const balance = coins.reduce((s, u) => s + u.lovelace, 0n);
      const asked = request.amount === 'all' ? balance : request.amount;
      const smallest = smallestWithdrawal(params.coinsPerUtxoByte);
      if (asked < smallest) throw new BatcherError('AMOUNT_TOO_SMALL', `Withdraw at least ${ada(smallest)}.`);
      const validTo = msToSlot(this.#now()) + SIGN_SLOTS;
      const tx = this.#funded(
        () =>
          buildWithdrawOrder({
            script: this.engine.script,
            params,
            order: {
              kind: 'withdraw',
              owner: wallet.paymentKeyHash,
              recipient: request.address,
              batcher: this.engine.batcher.keyHash,
            },
            amount: request.amount,
            coins,
            validTo,
          }),
        'Your balance in the head does not cover this. Withdraw everything, or leave at least 1 ADA.',
      );
      const game = request.game ?? null;
      this.#remember(tx, 'withdrawal', tx.amount, 0n, request.address, wallet.paymentKeyHash, game, validTo);
      return { txCbor: tx.cbor, txId: tx.txId, expiresAt: slotToMs(validTo) };
    });
  }

  async buildRefund(request: RefundRequest): Promise<BuiltTransaction> {
    this.#requireActive();
    try {
      parseRef(request.ref);
    } catch {
      throw new BatcherError('BAD_REQUEST', 'This is not an order reference.');
    }
    return this.#reach(async () => {
      const { store, chain, script } = this.engine;
      const busy = new Set(store.openJobs().flatMap((j) => [...inputsOf(j.cbor), ...(j.data.orders ?? []).map((o) => o.ref)]));
      const onL1 = (await chain.utxos(script.address)).find((u) => refOf(u) === request.ref);
      let snapshot: Utxo[] = [];
      let found = onL1;
      if (!found && this.engine.head.state().status === 'Open') {
        snapshot = await this.engine.head.utxos();
        found = snapshot.find((u) => refOf(u) === request.ref && u.address === script.address);
      }
      const order = readOrder(found?.datum);
      if (!found || !order || order.kind === 'fees') throw new BatcherError('NOT_FOUND', 'There is nothing to take back here.');
      if (busy.has(request.ref)) {
        throw new BatcherError('NOT_REFUNDABLE', 'This is being processed right now and cannot be taken back.');
      }
      const inHead = !onL1;
      const tip = await chain.tip();
      let validFrom: number | undefined;
      if (order.kind === 'deposit') {
        validFrom = msToSlot(order.refundAfter) + 1;
        if (inHead || validFrom >= tip.slot) {
          // Anybody can write a datum with a time no date can hold.
          const date = new Date(order.refundAfter);
          const when = Number.isNaN(date.getTime()) ? 'a much later time' : date.toISOString();
          throw new BatcherError('NOT_REFUNDABLE', `This deposit can be taken back after ${when}.`);
        }
      }
      const address = refundAddress(order.owner, order.recipient);
      const funds = (inHead ? snapshot.filter((u) => u.address === address) : await chain.utxos(address)).filter(
        isSpendableFunds,
      );
      const validTo = tip.slot + SIGN_SLOTS;
      const params = inHead ? await this.engine.head.params() : await chain.params();
      if (inHead && headCharges(params).length) throw onHold();
      const reference = inHead ? undefined : (this.#seen?.referenceScript ?? undefined);
      const tx = this.#funded(
        () =>
          buildRefund({
            script,
            params,
            order: found,
            owner: order.owner,
            address,
            funds,
            ...(reference && { referenceScript: reference }),
            ...(validFrom !== undefined && { validFrom }),
            validTo,
            inHead,
          }),
        'Your wallet needs a little ADA to put up as collateral for this.',
      );
      store.saveCancel({
        txId: tx.txId,
        ref: request.ref,
        unsignedCbor: tx.cbor,
        signedCbor: null,
        validTo,
        inHead,
        owner: order.owner,
        status: 'built',
      });
      return { txCbor: tx.cbor, txId: tx.txId, expiresAt: slotToMs(validTo) };
    });
  }

  #funded<T>(build: () => T, message: string | ((error: NotEnoughFunds) => string)): T {
    try {
      return build();
    } catch (error) {
      if (error instanceof NotEnoughFunds) {
        throw new BatcherError('INSUFFICIENT_FUNDS', typeof message === 'string' ? message : message(error));
      }
      if (error instanceof TxTooLarge) {
        throw new BatcherError('INSUFFICIENT_FUNDS', 'Your balance is split in too many parts. Withdraw a smaller amount first.');
      }
      throw error;
    }
  }

  #remember(
    tx: { cbor: string; txId: string },
    kind: 'deposit' | 'withdrawal',
    amount: bigint,
    fee: bigint,
    address: string,
    owner: string,
    game: string | null,
    validTo: number,
  ): void {
    this.engine.store.insertTransfer({
      ref: `${tx.txId}#0`,
      txId: tx.txId,
      kind,
      status: 'created',
      amount,
      fee,
      address,
      owner,
      game,
      seen: false,
      unsignedCbor: tx.cbor,
      signedCbor: null,
      validTo,
    });
  }

  /** Orders picked in the last day and those still waiting to be. */
  #limit(owner: string): void {
    const { store } = this.engine;
    const waiting = store
      .transfersByStatus('submitted', 'waiting')
      // Only what a batch could take: built here, or in the head. An order anybody wrote to L1
      // under somebody else's key counts for nothing.
      .filter(
        (t) =>
          t.kind === 'withdrawal' &&
          t.owner === owner &&
          (t.headSeen || t.unsignedCbor !== null) &&
          !store.picked(t.ref),
      ).length;
    if (store.picksSince(owner, this.#now() - WINDOW_MS) + waiting >= this.#settings.withdrawalsPerDay) {
      throw new BatcherError(
        'WITHDRAWAL_LIMIT',
        `You can withdraw ${this.#settings.withdrawalsPerDay} times a day. Try again later.`,
      );
    }
  }

  async submit(request: SubmitRequest): Promise<SubmitResult> {
    this.#requireActive();
    const { store } = this.engine;
    const transfer = store.transferByTx(request.txId);
    const cancel = transfer ? null : store.cancel(request.txId);
    const result = { txId: request.txId };

    if (transfer?.unsignedCbor) {
      if (transfer.status === 'expired') throw new BatcherError('TX_REJECTED', 'This transaction expired. Start again.');
      // Sent before: the same answer again.
      if (transfer.status !== 'created') return result;
      // An order for a head that is no longer this one would be money no batch takes.
      if (transfer.kind === 'deposit' && headOfOrder(transfer.unsignedCbor) !== this.#headId()) {
        throw new BatcherError('TX_REJECTED', 'The head has changed since this transaction was built. Start again.');
      }
      const signed = witnessed(transfer.unsignedCbor, request, transfer.owner);
      store.setStatus(transfer.ref, 'submitted', { signedCbor: signed });
      await this.#deliver(signed, transfer.kind === 'withdrawal', () =>
        store.setStatus(transfer.ref, 'created', { signedCbor: null }),
      );
      this.#submitted();
      return result;
    }
    if (cancel) {
      if (cancel.status === 'sent' || cancel.status === 'done') return result;
      const signed = witnessed(cancel.unsignedCbor, request, cancel.owner);
      store.saveCancel({ ...cancel, signedCbor: signed, status: 'sent' });
      await this.#deliver(signed, cancel.inHead, () => store.saveCancel(cancel));
      this.#submitted();
      return result;
    }
    throw new BatcherError('NOT_FOUND', 'This transaction was not built here. Start again.');
  }

  #submitted(): void {
    this.engine.stale = true;
    this.#wakeUp();
  }

  /** `undo` when it is known not to have been accepted. */
  async #deliver(signed: string, inHead: boolean, undo: () => void): Promise<void> {
    const refused = () => new BatcherError('TX_REJECTED', 'The network did not take the transaction. Start again.');
    if (inHead) {
      let answer;
      try {
        answer = await this.engine.head.submit(signed);
      } catch (error) {
        undo();
        if (error instanceof HeadUnavailable) throw unavailable('The head cannot be reached. Try again shortly.');
        throw error;
      }
      if (!answer.ok) {
        undo();
        this.engine.log('warn', 'head-refused', { reason: answer.reason.slice(0, 300) });
        throw refused();
      }
      return;
    }
    try {
      await this.engine.chain.submit(signed);
    } catch (error) {
      // No answer: the loop looks at the chain and sends the same bytes again.
      if (error instanceof ChainUnavailable) return;
      if (!(error instanceof SubmitRejected)) throw error;
      // Refused also when it is already in a block, sent by another way.
      if (await this.engine.chain.transaction(txIdOf(signed)).catch(() => null)) return;
      this.engine.log('warn', 'chain-refused', { reason: error.message.slice(0, 300) });
      undo();
      throw refused();
    }
  }

  async transfer(txId: string): Promise<Transfer | null> {
    const { store } = this.engine;
    const cancel = store.cancel(txId);
    const row = store.transferByTx(txId) ?? (cancel ? store.transferByRef(cancel.ref) : null);
    return row ? publicTransfer(row) : null;
  }

  async transfers(address: string): Promise<Transfer[]> {
    // What was built and never signed is no part of anybody's history.
    const real = (t: TransferRow) => t.seen || t.signedCbor !== null;
    return this.engine.store.transfersByAddress(address).filter(real).map(publicTransfer);
  }

  async gameStats(game: string): Promise<GameStats> {
    return this.engine.store.stats(game);
  }

  async operatorStatus(): Promise<OperatorStatus> {
    const { store, head, warnings } = this.engine;
    const job =
      store.openJobs('deposit').find((j) => !j.data.overdue && !j.data.stalled) ??
      store.openJobs('withdraw-head', 'withdraw-l1')[0];
    const extra = this.#active ? [] : [{ code: 'standby', message: 'another process holds the lease' }];
    return {
      headStatus: head.state().status,
      feeWalletLovelace: this.#seen?.spendable ?? null,
      feeFundLovelace: this.#seen?.feeFund ?? null,
      runningBatch: job
        ? {
            kind: job.kind === 'deposit' ? 'deposit' : 'withdrawal',
            txId: job.txId,
            orders: job.data.orders?.length ?? 0,
            since: job.createdAt,
          }
        : null,
      warnings: [...warnings.values(), ...extra],
    };
  }

  async pendingEvents(limit: number): Promise<TransferEvent[]> {
    return this.engine.store.pendingEvents(limit);
  }

  async markEventDelivered(id: number): Promise<void> {
    this.engine.store.eventDelivered(id);
  }

  async markEventFailed(id: number, retryAt: number | null): Promise<void> {
    this.engine.store.eventFailed(id, retryAt);
  }
}

/** The head the deposit order of a transaction built here names. */
function headOfOrder(cbor: string): string | null {
  const order = readOrder(C.Transaction.from_hex(cbor).body().outputs().get(0).plutus_data()?.to_hex());
  return order?.kind === 'deposit' ? order.headId : null;
}

/**
 * The service's own transaction with the wallet's witnesses: nothing else of what was sent
 * back is used.
 */
function witnessed(unsigned: string, request: SubmitRequest, owner: string): string {
  const mismatch = () => new BatcherError('TX_MISMATCH', 'This is not the transaction that was built, signed by your wallet.');
  let witnesses;
  try {
    const theirs = C.FixedTransaction.from_hex(request.txCbor);
    if (theirs.transaction_hash().to_hex() !== request.txId) throw mismatch();
    witnesses = C.TransactionWitnessSet.from_bytes(theirs.raw_witness_set()).vkeys();
  } catch {
    throw mismatch();
  }
  const tx = C.FixedTransaction.from_hex(unsigned);
  const hash = tx.transaction_hash().to_bytes();
  let signedByOwner = false;
  for (let i = 0; witnesses && i < witnesses.len(); i++) {
    const witness: Vkeywitness = witnesses.get(i);
    const key: PublicKey = witness.vkey().public_key();
    if (!key.verify(hash, witness.signature())) continue;
    tx.add_vkey_witness(witness);
    if (key.hash().to_hex() === owner) signedByOwner = true;
  }
  if (!signedByOwner) throw mismatch();
  return tx.to_hex();
}
