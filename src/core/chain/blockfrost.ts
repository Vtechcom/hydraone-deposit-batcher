// Layer 1 through a Blockfrost-style API at a configurable address: rate limited, retried.
// Errors name the path asked for, never the address or the key.

import { scriptHashOf, type ProtocolParams, type Utxo } from '../ledger.ts';
import { ChainUnavailable, SubmitRejected, type ChainApi, type TxOnChain, type TxOutputOnChain } from './api.ts';

export interface BlockfrostOptions {
  /** The base the paths are appended to, `…/api/v0` included where the provider has it. */
  url: string;
  key: string;
  /** A function when it may change while the client is in use. */
  requestsPerSecond: number | (() => number);
  attempts?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}

interface Amount {
  unit: string;
  quantity: string;
}

interface Output {
  address: string;
  amount: Amount[];
  data_hash?: string | null;
  inline_datum?: string | null;
  reference_script_hash?: string | null;
}

const PARAMS_TTL_MS = 10 * 60 * 1000;

const toUtxo = (o: Output, txHash: string, index: number): Utxo => {
  const tokens = o.amount.filter((a) => a.unit !== 'lovelace');
  return {
    txHash,
    index,
    address: o.address,
    lovelace: BigInt(o.amount.find((a) => a.unit === 'lovelace')?.quantity ?? '0'),
    hasAssets: tokens.length > 0,
    ...(tokens.length ? { assets: new Map(tokens.map((a) => [a.unit, BigInt(a.quantity)])) } : {}),
    ...(o.data_hash ? { datumHash: o.data_hash } : {}),
    ...(o.inline_datum ? { datum: o.inline_datum } : {}),
    ...(o.reference_script_hash ? { refScriptHash: o.reference_script_hash } : {}),
  };
};

export function createBlockfrost(options: BlockfrostOptions): ChainApi {
  const base = options.url.replace(/\/+$/, '');
  const rate = options.requestsPerSecond;
  const spacing = typeof rate === 'function' ? () => 1000 / rate() : () => 1000 / rate;
  const attempts = options.attempts ?? 5;
  const timeout = options.timeoutMs ?? 20_000;
  const request = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let next = 0;
  let params: { at: number; value: ProtocolParams } | undefined;

  /** One request after another, no closer than the rate allows. */
  async function turn(): Promise<void> {
    const at = Math.max(Date.now(), next);
    next = at + spacing();
    if (at > Date.now()) await sleep(at - Date.now());
  }

  /** `body` is the same bytes on every attempt. */
  async function call(path: string, body?: Uint8Array): Promise<{ status: number; text: string; attempt: number }> {
    for (let attempt = 1; ; attempt++) {
      await turn();
      let status: number;
      let text = '';
      try {
        const response = await request(base + path, {
          headers: { project_id: options.key, ...(body && { 'content-type': 'application/cbor' }) },
          ...(body && { method: 'POST', body: body as Uint8Array<ArrayBuffer> }),
          redirect: 'error',
          signal: AbortSignal.timeout(timeout),
        });
        status = response.status;
        text = await response.text();
      } catch {
        status = 0;
      }
      const transient = status === 0 || status === 425 || status === 429 || status >= 500;
      if (!transient) return { status, text, attempt };
      if (attempt >= attempts) throw new ChainUnavailable(`the chain API failed on ${path} (${status || 'no answer'})`);
      await sleep(Math.min(500 * 2 ** (attempt - 1), 8000));
    }
  }

  /** Null for 404: the provider knows nothing by that name. */
  async function get<T>(path: string): Promise<T | null> {
    const { status, text } = await call(path);
    if (status === 404) return null;
    if (status !== 200) throw new ChainUnavailable(`the chain API answered ${status} to ${path}`);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new ChainUnavailable(`the chain API answered nonsense to ${path}`);
    }
  }

  async function need<T>(path: string): Promise<T> {
    const value = await get<T>(path);
    if (value === null) throw new ChainUnavailable(`the chain API knows nothing at ${path}`);
    return value;
  }

  return {
    async params() {
      if (params && Date.now() - params.at < PARAMS_TTL_MS) return params.value;
      const p = await need<Record<string, unknown>>('/epochs/latest/parameters');
      const number = (name: string): number => {
        const value = Number(p[name]);
        if (p[name] === null || p[name] === undefined || !Number.isFinite(value)) {
          throw new ChainUnavailable(`the protocol parameters lack ${name}`);
        }
        return value;
      };
      const raw = (p['cost_models_raw'] as { PlutusV3?: number[] } | undefined)?.PlutusV3;
      if (!Array.isArray(raw)) throw new ChainUnavailable('the protocol parameters lack cost_models_raw.PlutusV3');
      const value: ProtocolParams = {
        minFeeA: number('min_fee_a'),
        minFeeB: number('min_fee_b'),
        maxTxSize: number('max_tx_size'),
        maxTxExMem: number('max_tx_ex_mem'),
        maxTxExSteps: number('max_tx_ex_steps'),
        priceMem: number('price_mem'),
        priceStep: number('price_step'),
        coinsPerUtxoByte: number('coins_per_utxo_size'),
        collateralPercent: number('collateral_percent'),
        maxCollateralInputs: number('max_collateral_inputs'),
        maxValueSize: number('max_val_size'),
        refScriptFeePerByte: number('min_fee_ref_script_cost_per_byte'),
        protocolMajor: number('protocol_major_ver'),
        costModelV3: raw,
      };
      params = { at: Date.now(), value };
      return value;
    },

    async tip() {
      const block = await need<{ slot: number }>('/blocks/latest');
      return { slot: block.slot };
    },

    async utxos(address) {
      // By reference: the list may move between two pages, and no UTxO is to be counted twice.
      const all = new Map<string, Utxo>();
      for (let page = 1; ; page++) {
        const list =
          (await get<(Output & { tx_hash: string; output_index: number })[]>(
            `/addresses/${address}/utxos?count=100&page=${page}`,
          )) ?? [];
        for (const o of list) all.set(`${o.tx_hash}#${o.output_index}`, toUtxo(o, o.tx_hash, o.output_index));
        if (list.length < 100) return [...all.values()];
      }
    },

    async transaction(txHash): Promise<TxOnChain | null> {
      const tx = await get<{
        inputs: { address: string; tx_hash: string; output_index: number; collateral: boolean; reference?: boolean }[];
        outputs: (Output & { output_index: number; collateral: boolean; consumed_by_tx?: string | null })[];
      }>(`/txs/${txHash}/utxos`);
      if (!tx) return null;
      return {
        inputs: tx.inputs
          .filter((i) => !i.collateral && !i.reference)
          .map((i) => ({ address: i.address, txHash: i.tx_hash, index: i.output_index })),
        // In the order of their index: a reference `#n` is looked up by position.
        outputs: tx.outputs
          .filter((o) => !o.collateral)
          .sort((a, b) => a.output_index - b.output_index)
          .map((o): TxOutputOnChain => {
            if (o.consumed_by_tx === undefined) {
              throw new ChainUnavailable('the chain API does not say which transaction spent an output');
            }
            return { ...toUtxo(o, txHash, o.output_index), consumedBy: o.consumed_by_tx };
          }),
      };
    },

    async inclusion(txHash) {
      const tx = await get<{ block_height: number; block_time: number }>(`/txs/${txHash}`);
      if (!tx) return null;
      const tip = await need<{ height: number }>('/blocks/latest');
      return { depth: Math.max(0, tip.height - tx.block_height), time: tx.block_time * 1000 };
    },

    async addressTransactions(address, limit) {
      const all: string[] = [];
      for (let page = 1; all.length < limit; page++) {
        const list =
          (await get<{ tx_hash: string }[]>(`/addresses/${address}/transactions?order=desc&count=100&page=${page}`)) ??
          [];
        all.push(...list.map((t) => t.tx_hash));
        if (list.length < 100) break;
      }
      return all.slice(0, limit);
    },

    async metadata(txHash, label) {
      const list = (await get<{ label: string; json_metadata: unknown }[]>(`/txs/${txHash}/metadata`)) ?? [];
      return list.find((m) => m.label === String(label))?.json_metadata ?? null;
    },

    async script(hash) {
      const { cbor } = await need<{ cbor: string }>(`/scripts/${hash}/cbor`);
      if (scriptHashOf(cbor) !== hash) throw new ChainUnavailable('the script served does not have the hash asked for');
      return cbor;
    },

    async submit(txCbor) {
      const { status, text, attempt } = await call('/tx/submit', Uint8Array.from(Buffer.from(txCbor, 'hex')));
      if (status === 200 || status === 202) return;
      // After an attempt that got no answer, a refusal may be of a copy of what was taken.
      if (status === 400 && attempt > 1) throw new ChainUnavailable('a resent transaction was refused: unknown');
      if (status === 400) throw new SubmitRejected(`the ledger refused the transaction: ${text.slice(0, 600)}`);
      throw new ChainUnavailable(`the chain API answered ${status} to /tx/submit`);
    },
  };
}
