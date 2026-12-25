// A batcher on the fake chain and head, and what a player does with it.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Service, type ServiceSettings } from '../src/core/service.ts';
import { History } from '../src/core/history.ts';
import { Store } from '../src/core/store.ts';
import { defaultPauseBelow } from '../src/core/settings.ts';
import { FakeChain, FakeHead, nodeKey } from './fake.ts';
import { ada, batcher, HEAD_ID, operator, player, script, type Player } from './support.ts';

export const settings: ServiceSettings = {
  operator: operator.keyHash,
  depositFee: ada(1.5),
  maxDeposit: ada(500),
  pauseBelow: defaultPauseBelow(ada(1.5)),
  warnBelow: ada(60),
  nodeWalletPauseBelow: ada(10),
  nodeWalletWarnBelow: ada(30),
  withdrawalsPerDay: 10,
  headCollateral: ada(3),
  withdrawalBurst: 6,
  withdrawalRefillMs: 300_000,
  depositStallMs: 600_000,
  depositWindowMs: 3_600_000,
  confirmationBlocks: 3,
};

export class World {
  readonly chain = new FakeChain();
  readonly head = new FakeHead(this.chain, HEAD_ID);
  readonly dir = mkdtempSync(join(tmpdir(), 'batcher-'));
  store!: Store;
  service!: Service;
  settings: ServiceSettings = { ...settings };
  /** What the history takes out of a text, and what the service logged. */
  redact = (value: string) => value;
  readonly logged: string[] = [];

  constructor({ funds = [ada(150), ada(20)] } = {}) {
    for (const lovelace of funds) this.chain.fund(batcher.address, lovelace);
    this.head.give(batcher.address, ada(2));
    this.chain.fund(nodeKey.address, ada(100));
    this.restart();
  }

  /** A new process on the same volume; the old one is gone without a word. */
  restart({ lose = false, holdLease = false } = {}): Service {
    if (this.store) {
      this.store.close();
      if (lose) for (const f of ['batcher.db', 'batcher.db-wal', 'batcher.db-shm']) rmSync(join(this.dir, f), { force: true });
      // The dead process's lease runs out.
      if (!holdLease) this.chain.mine(31);
    }
    this.store = new Store(join(this.dir, 'batcher.db'), () => this.chain.now);
    this.service = this.open(this.store);
    this.head.start((event) => this.service.onHeadEvent(event));
    return this.service;
  }

  open(store: Store): Service {
    return new Service({
      chain: this.chain,
      head: this.head,
      store,
      history: new History(store, (value) => this.redact(value), () => this.chain.now),
      log: (_level, event) => this.logged.push(event),
      script,
      batcher,
      settings: this.settings,
      gate: { mayDeposit: async ({ game }) => game !== 'off' },
      now: () => this.chain.now,
    });
  }

  dispose(): void {
    this.store.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  /** Passes of the loop with a block after each. */
  async run(passes = 1, seconds = 20): Promise<void> {
    for (let i = 0; i < passes; i++) {
      await this.service.pass();
      this.chain.mine(seconds);
    }
    await this.service.pass();
  }

  /**
   * Publishes the reference script and reads it, then lets pass the time for which a new
   * database holds fee refunds back.
   */
  async ready(): Promise<void> {
    await this.run(4);
    this.chain.mine(300);
    await this.service.pass();
  }

  join(n: number | string, funds = ada(100)): Player {
    const who = player(n);
    this.chain.fund(who.wallet, funds);
    return who;
  }

  async deposit(who: Player, amount = ada(5)): Promise<string> {
    const built = await this.service.buildDeposit({ address: who.wallet, amount });
    await this.service.submit({ txId: built.txId, txCbor: who.sign(built.txCbor) });
    return built.txId;
  }

  /** Deposits that are on chain and waiting. */
  async waiting(players: Player[], amount = ada(5)): Promise<string[]> {
    const ids: string[] = [];
    for (const who of players) ids.push(await this.deposit(who, amount));
    this.chain.mine();
    return ids;
  }

  async withdraw(who: Player, amount: bigint | 'all'): Promise<string> {
    const built = await this.service.buildWithdrawal({ address: who.wallet, amount });
    await this.service.submit({ txId: built.txId, txCbor: who.sign(built.txCbor) });
    return built.txId;
  }

  status = async (txId: string) => (await this.service.transfer(txId))?.status;

  jobs = (kind: 'deposit' | 'recover' | 'fee-refund' | 'reference' | 'withdraw-head' | 'withdraw-l1') =>
    this.store.openJobs(kind);

  /** Lets the head take the deposit that is pending. */
  async settleBatch(id: string): Promise<void> {
    this.head.activate(id);
    this.head.increment(id);
    await this.run(1);
  }
}
