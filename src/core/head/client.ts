// One WebSocket and the HTTP endpoints of hydra-node 2.5.0.
//
// What the node does that is easy to get wrong (B0 report §3):
// - it posts the increment again with every new snapshot, so `PostTxOnChainFailed` says
//   nothing about a batch and is ignored here;
// - `/snapshot/utxo` lists a deposit's outputs before `CommitFinalized`; the caller leaves
//   those out;
// - after a restart it takes about 100 seconds to be in sync.

import type { HeadStatus } from '../../ports.ts';
import { txIdOf, type ProtocolParams, type Utxo } from '../ledger.ts';
import { HeadUnavailable, type HeadAnswer, type HeadApi, type HeadEvent, type HeadState } from './api.ts';

export interface HeadOptions {
  url: string;
  /** Sent as `X-Api-Key`, which the proxy in front of a node checks. */
  token: string;
  timeoutMs?: number;
}

interface NodeMessage {
  tag?: string;
  headId?: string;
  hydraHeadId?: string;
  headStatus?: string;
  chainSyncedStatus?: string;
  env?: { depositPeriod?: number | string; depositActivation?: number | string; participants?: unknown[] };
  depositTxId?: string;
  decommitTx?: { cborHex?: string; txId?: string };
  decommitInvalidReason?: { tag?: string };
  distributedUTxO?: Record<string, { address?: string; value?: { lovelace?: number | string } }>;
}

const DECOMMIT_WAIT_MS = 5000;
const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 30_000;

const STATUSES: Record<string, HeadStatus> = {
  HeadIsOpen: 'Open',
  HeadIsClosed: 'Closed',
  ReadyToFanout: 'FanoutPossible',
  HeadIsFinalized: 'Idle',
};

/** The node lists its own key first among the participants of the head (hydra-node 2.5.0). */
const ownKey = (participants: unknown[] | undefined): string | null => {
  const first = participants?.[0];
  return typeof first === 'string' && /^[0-9a-f]{56}$/.test(first) ? first : null;
};

/**
 * Messages that may change what there is to do. The others, the snapshot of every
 * transaction in the head among them, would make the loop read the chain all the time.
 */
const WAKING = new Set(['Greetings', 'NodeSynced', 'NodeUnsynced', 'CommitRecorded', 'CommitRecovered', ...Object.keys(STATUSES)]);

/** Durations come as seconds, as a number or as `"300s"`. */
const millis = (value: number | string | undefined): number | null => {
  const seconds = Number(String(value ?? '').replace(/s$/, ''));
  return value !== undefined && Number.isFinite(seconds) ? seconds * 1000 : null;
};

const known = (status: string | undefined): HeadStatus =>
  status === 'Open' || status === 'Closed' || status === 'FanoutPossible' || status === 'Final' ? status : 'Idle';

interface NodeOutput {
  address: string;
  value: Record<string, unknown>;
  inlineDatumRaw?: string | null;
  referenceScript?: unknown;
}

export function parseSnapshot(snapshot: Record<string, NodeOutput>): Utxo[] {
  return Object.entries(snapshot).map(([ref, o]) => ({
    txHash: ref.slice(0, 64),
    index: Number(ref.slice(65)),
    address: o.address,
    lovelace: BigInt((o.value['lovelace'] as number | string | undefined) ?? 0),
    hasAssets: Object.keys(o.value).some((unit) => unit !== 'lovelace'),
    ...(o.inlineDatumRaw ? { datum: o.inlineDatumRaw } : {}),
    ...(o.referenceScript ? { refScriptHash: 'present' } : {}),
  }));
}

/** The node's ledger parameters, as cardano-cli writes them. */
export function parseParams(p: Record<string, unknown>): ProtocolParams {
  const number = (value: unknown, name: string): number => {
    const n = Number(value);
    if (value === null || value === undefined || !Number.isFinite(n)) {
      throw new HeadUnavailable(`the head's protocol parameters lack ${name}`);
    }
    return n;
  };
  const object = (value: unknown) => (value ?? {}) as Record<string, unknown>;
  const units = object(p['maxTxExecutionUnits']);
  const prices = object(p['executionUnitPrices']);
  const model = object(p['costModels'])['PlutusV3'];
  if (!Array.isArray(model)) throw new HeadUnavailable("the head's protocol parameters lack a PlutusV3 cost model");
  return {
    minFeeA: number(p['txFeePerByte'], 'txFeePerByte'),
    minFeeB: number(p['txFeeFixed'], 'txFeeFixed'),
    maxTxSize: number(p['maxTxSize'], 'maxTxSize'),
    maxTxExMem: number(units['memory'], 'maxTxExecutionUnits.memory'),
    maxTxExSteps: number(units['steps'], 'maxTxExecutionUnits.steps'),
    priceMem: number(prices['priceMemory'], 'priceMemory'),
    priceStep: number(prices['priceSteps'], 'priceSteps'),
    coinsPerUtxoByte: number(p['utxoCostPerByte'], 'utxoCostPerByte'),
    collateralPercent: number(p['collateralPercentage'], 'collateralPercentage'),
    maxCollateralInputs: number(p['maxCollateralInputs'], 'maxCollateralInputs'),
    // Nothing built in a head splits tokens over outputs: preprod's value will do where it is missing.
    maxValueSize: number(p['maxValueSize'] ?? 5000, 'maxValueSize'),
    refScriptFeePerByte: number(p['minFeeRefScriptCostPerByte'] ?? 0, 'minFeeRefScriptCostPerByte'),
    protocolMajor: number(object(p['protocolVersion'])['major'], 'protocolVersion.major'),
    costModelV3: model as number[],
  };
}

export function createHeadClient(options: HeadOptions): HeadApi {
  const http = new URL(options.url);
  http.protocol = http.protocol === 'wss:' || http.protocol === 'https:' ? 'https:' : 'http:';
  const socketUrl = new URL(options.url);
  socketUrl.protocol = http.protocol === 'https:' ? 'wss:' : 'ws:';
  socketUrl.searchParams.set('history', 'no');
  socketUrl.searchParams.set('snapshot-utxo', 'no');
  socketUrl.searchParams.set('X-Api-Key', options.token);
  const base = http.origin + http.pathname.replace(/\/+$/, '');
  const timeout = options.timeoutMs ?? 30_000;

  let state: HeadState = {
    status: 'Unreachable',
    headId: null,
    synced: false,
    depositPeriodMs: null,
    depositActivationMs: null,
    nodeKeyHash: null,
  };
  let socket: WebSocket | undefined;
  let running = false;
  let delay = RECONNECT_MIN_MS;
  let timer: NodeJS.Timeout | undefined;
  let listener: (event: HeadEvent) => void = () => {};

  function receive(message: NodeMessage): void {
    const tag = message.tag ?? '';
    if (tag === 'Greetings') {
      delay = RECONNECT_MIN_MS;
      state = {
        status: known(message.headStatus),
        headId: message.hydraHeadId ?? null,
        synced: message.chainSyncedStatus === 'InSync',
        depositPeriodMs: millis(message.env?.depositPeriod),
        depositActivationMs: millis(message.env?.depositActivation),
        nodeKeyHash: ownKey(message.env?.participants),
      };
    } else if (tag === 'NodeSynced' || tag === 'NodeUnsynced') {
      state = { ...state, synced: tag === 'NodeSynced' };
    } else if (STATUSES[tag]) {
      const status = STATUSES[tag];
      state = { ...state, status, headId: status === 'Idle' ? null : (message.headId ?? state.headId) };
    }
    if (
      (tag === 'DepositActivated' || tag === 'DepositExpired' || tag === 'CommitFinalized') &&
      message.depositTxId
    ) {
      listener({ tag, depositTxId: message.depositTxId });
    } else if (tag === 'DecommitFinalized') {
      const outputs = Object.entries(message.distributedUTxO ?? {}).map(([ref, o]) => ({
        txId: ref.slice(0, 64),
        address: String(o.address),
        lovelace: BigInt(o.value?.lovelace ?? 0),
      }));
      listener({ tag, outputs });
    } else if (tag === 'DecommitInvalid') {
      const tx = message.decommitTx;
      const txId = tx?.txId ?? (tx?.cborHex ? txIdOf(tx.cborHex) : '');
      listener({ tag, txId, reason: message.decommitInvalidReason?.tag ?? 'unknown' });
    } else if (WAKING.has(tag)) {
      listener({ tag: 'Changed' });
    }
  }

  function connect(): void {
    if (!running) return;
    let current: WebSocket;
    try {
      current = new WebSocket(socketUrl);
    } catch {
      // The error would quote the address and its token.
      throw new HeadUnavailable('the address of the head cannot be used for a WebSocket');
    }
    socket = current;
    current.onmessage = (event: MessageEvent) => {
      if (socket !== current) return;
      try {
        receive(JSON.parse(String(event.data)) as NodeMessage);
      } catch {
        // A message this service cannot read changes nothing it knows.
      }
    };
    current.onclose = () => {
      if (socket !== current || !running) return;
      state = { ...state, status: 'Unreachable', synced: false };
      listener({ tag: 'Changed' });
      timer = setTimeout(connect, delay);
      delay = Math.min(delay * 2, RECONNECT_MAX_MS);
    };
    // `onclose` follows; the error itself may quote the address and its token.
    current.onerror = () => {};
  }

  /** `waitMs`: give up waiting for the answer then, and say nothing came (null). */
  async function request(path: string, body?: unknown, waitMs?: number): Promise<{ status: number; text: string }> {
    try {
      const response = await fetch(base + path, {
        headers: { 'x-api-key': options.token, ...(body !== undefined && { 'content-type': 'application/json' }) },
        ...(body !== undefined && { method: 'POST', body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(waitMs ?? timeout),
      });
      return { status: response.status, text: await response.text() };
    } catch (error) {
      if (waitMs !== undefined && (error as Error).name === 'TimeoutError') return { status: 0, text: '' };
      throw new HeadUnavailable(`the head did not answer ${path}`);
    }
  }

  async function read<T>(path: string): Promise<T> {
    const { status, text } = await request(path);
    if (status !== 200) throw new HeadUnavailable(`the head answered ${status} to ${path}`);
    try {
      return JSON.parse(text) as T;
    } catch {
      // A waiting page of a proxy in front of the node.
      throw new HeadUnavailable(`the head answered ${path} with something that is not JSON`);
    }
  }

  async function command(path: string, cborHex: string, waitMs?: number): Promise<HeadAnswer> {
    const envelope = { type: 'Tx ConwayEra', description: '', cborHex, txId: txIdOf(cborHex) };
    const { status, text } = await request(path, envelope, waitMs);
    // The node holds `/decommit` until the money is on L1; the events tell the rest.
    if (status === 0) return { ok: false, reason: 'no answer yet' };
    if (status === 200 || status === 202) {
      // Some answers come back with 200 and the refusal in the body.
      return /Invalid|Rejected|InFlight/.test(text) ? { ok: false, reason: text.slice(0, 600) } : { ok: true };
    }
    if (status === 400) return { ok: false, reason: text.slice(0, 600) };
    throw new HeadUnavailable(`the head answered ${status} to ${path}`);
  }

  return {
    start(onEvent) {
      listener = onEvent;
      running = true;
      connect();
    },
    stop() {
      running = false;
      clearTimeout(timer);
      socket?.close();
      state = { ...state, status: 'Unreachable', synced: false };
    },
    state: () => state,
    utxos: async () => parseSnapshot(await read<Record<string, NodeOutput>>('/snapshot/utxo')),
    params: async () => parseParams(await read<Record<string, unknown>>('/protocol-parameters')),
    pendingDeposits: () => read<string[]>('/commits'),
    submit: (cbor) => command('/transaction', cbor),
    decommit: (cbor) => command('/decommit', cbor, DECOMMIT_WAIT_MS),
  };
}
