// The pieces more than one screen uses.

import { serverNow } from './app.ts';
import { say } from './codes.ts';
import { h, type Child } from './dom.ts';
import { ada, duration, short, time } from './format.ts';
import { label, t } from './i18n.ts';
import type { BatchRow, Cycle, CycleRow, Step, Text, OpenOrder } from './types.ts';

export type Tone = 'ok' | 'warn' | 'bad' | 'run' | 'quiet';

/** A state in words, with a mark so that it does not rest on colour. */
export const badge = (tone: Tone, text: string): HTMLElement => h('span', { class: `badge ${tone}` }, text);

export const stateTone = (state: BatchRow['state']): Tone => (state === 'open' ? 'run' : state === 'done' ? 'ok' : 'bad');

export const outcomeTone = (outcome: CycleRow['outcome'] | Step['outcome']): Tone =>
  outcome === 'running' ? 'run' : outcome === 'failed' ? 'bad' : outcome === 'did' || outcome === 'worked' ? 'ok' : 'quiet';

export const txLink = (txId: string, text = short(txId)): HTMLElement =>
  h(
    'a',
    {
      class: 'mono ext',
      href: `https://preprod.cexplorer.io/tx/${encodeURIComponent(txId)}`,
      target: '_blank',
      rel: 'noopener noreferrer',
      title: `${t('bt.explorer')}: ${txId}`,
    },
    text,
  );

export const section = (key: string, title: string, ...body: Child[]): HTMLElement =>
  h('section', { key, class: 'panel' }, h('h2', null, title), ...body);

export const empty = (text: string): HTMLElement => h('p', { class: 'empty' }, text);

export interface Row {
  key: string | number;
  class?: string;
  cells: Child[];
}

/** A table that becomes one block per row on a narrow screen, each cell under its own name. */
export function table(caption: string, columns: { title: string; num?: boolean }[], rows: Row[]): HTMLElement {
  return h(
    'table',
    null,
    h('caption', { class: 'sr' }, caption),
    h('thead', null, h('tr', null, columns.map((c) => h('th', { scope: 'col', class: c.num ? 'num' : '' }, c.title)))),
    h(
      'tbody',
      null,
      rows.map((row) =>
        h(
          'tr',
          { key: String(row.key), class: row.class ?? '' },
          row.cells.map((cell, i) =>
            h('td', { class: columns[i]?.num ? 'num' : '', 'data-label': columns[i]?.title ?? '' }, h('div', null, cell)),
          ),
        ),
      ),
    ),
  );
}

export const notes = (texts: Text[]): HTMLElement | null =>
  texts.length ? h('ul', { class: 'notes' }, texts.map((note) => h('li', null, say(note)))) : null;

export function batchTable(caption: string, batches: BatchRow[]): HTMLElement {
  return table(
    caption,
    [
      { title: t('bt.kind') },
      { title: t('bt.state') },
      { title: t('bt.phase') },
      { title: t('bt.orders'), num: true },
      { title: t('bt.amount'), num: true },
      { title: t('bt.created') },
      { title: t('bt.tx') },
    ],
    batches.map((batch) => ({
      key: batch.txId,
      class: batch.state === 'failed' ? 'failed' : '',
      cells: [
        h('a', { href: `#/batches/${encodeURIComponent(batch.txId)}` }, label('kind', batch.kind)),
        badge(stateTone(batch.state), label('state', batch.state)),
        say(batch.phase),
        batch.orders,
        ada(batch.amount),
        time(batch.createdAt),
        txLink(batch.txId),
      ],
    })),
  );
}

/** Orders no batch holds yet. */
export function orderTable(caption: string, orders: OpenOrder[]): HTMLElement {
  return table(
    caption,
    [
      { title: t('bt.kind') },
      { title: t('bt.state') },
      { title: t('bt.amount'), num: true },
      { title: t('bt.created') },
      { title: t('bt.tx') },
    ],
    orders.map((order) => ({
      key: order.txId,
      cells: [
        label('order', order.kind),
        label('transfer', order.status),
        ada(order.amount),
        time(order.createdAt),
        h('span', { class: 'mono' }, short(order.txId)),
      ],
    })),
  );
}

/** The steps of a cycle, each with a bar placed where it ran within the cycle. */
export function timeline(cycle: Cycle): HTMLElement {
  const elapsed = (step: Step) => step.durationMs ?? Math.max(0, serverNow() - step.startedAt);
  const total = Math.max(
    1,
    cycle.durationMs ?? serverNow() - cycle.startedAt,
    ...cycle.steps.map((step) => step.startedAt - cycle.startedAt + elapsed(step)),
  );
  const percent = (ms: number) => Math.min(100, Math.max(0, (ms / total) * 100));
  return h(
    'ol',
    { class: 'timeline' },
    cycle.steps.map((step) => {
      const x = Math.min(percent(step.startedAt - cycle.startedAt), 99.5);
      const width = Math.max(0.5, percent(elapsed(step)));
      return h(
        'li',
        { key: `${step.name}-${step.startedAt}`, class: `step ${step.outcome}` },
        h('span', { class: 'step-name' }, label('step', step.name)),
        badge(outcomeTone(step.outcome), t(`outcome.${step.outcome}`)),
        h('span', { class: 'step-time num' }, duration(step.outcome === 'skipped' ? 0 : step.durationMs ?? elapsed(step))),
        h(
          'svg',
          { class: 'bar', 'aria-hidden': 'true', focusable: 'false' },
          h('rect', { x: `${x}%`, y: '0', width: `${Math.min(width, 100 - x)}%`, height: '100%' }),
        ),
        step.notes.length || step.txIds.length
          ? h(
              'div',
              { class: 'step-detail' },
              notes(step.notes),
              step.txIds.length ? h('p', { class: 'txs' }, step.txIds.map((id) => txLink(id))) : null,
            )
          : null,
      );
    }),
  );
}
