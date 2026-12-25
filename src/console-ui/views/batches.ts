import { api, ApiError } from '../api.ts';
import { app, type View } from '../app.ts';
import { say } from '../codes.ts';
import { h } from '../dom.ts';
import { ada, duration, short, time } from '../format.ts';
import { label, t } from '../i18n.ts';
import { badge, batchTable, empty, section, stateTone, table, txLink } from '../parts.ts';
import type { Batch, BatchKind, BatchRow, Page } from '../types.ts';
import { mergeNewest } from '../units.ts';

const KINDS: BatchKind[] = ['deposit', 'withdraw-head', 'withdraw-l1', 'recover', 'fee-refund', 'reference', 'collateral'];
const STATES = ['open', 'closed'] as const;

const lists = new Map<string, Page<BatchRow>>();

export function batchesView(kind: string, state: string): View {
  const query = new URLSearchParams();
  if ((KINDS as string[]).includes(kind)) query.set('kind', kind);
  if ((STATES as readonly string[]).includes(state)) query.set('state', state);
  const key = query.toString();
  const path = (before?: number) => `batches?${key}${key && '&'}limit=50${before ? `&before=${before}` : ''}`;

  const choose = (name: 'kind' | 'state') => (event: Event) => {
    const next = new URLSearchParams(query);
    const value = (event.target as HTMLSelectElement).value;
    if (value) next.set(name, value);
    else next.delete(name);
    location.hash = `#/batches${next.size ? `?${next.toString()}` : ''}`;
  };

  const older = async () => {
    const held = lists.get(key);
    if (!held?.next) return;
    const page = await api<Page<BatchRow>>('GET', path(held.next));
    const now = lists.get(key) ?? held;
    const have = new Set(now.items.map((row) => row.id));
    lists.set(key, { items: [...now.items, ...page.items.filter((row) => !have.has(row.id))], next: page.next });
    app.render();
  };

  return {
    title: () => t('nav.batches'),
    async load() {
      const fresh = await api<Page<BatchRow>>('GET', path());
      lists.set(key, mergeNewest(lists.get(key) ?? null, fresh));
    },
    render() {
      const list = lists.get(key);
      return [
        h(
          'div',
          { key: 'filter', class: 'toolbar' },
          h(
            'label',
            null,
            t('bt.kind'),
            h(
              'select',
              { value: query.get('kind') ?? '', on: { change: choose('kind') } },
              h('option', { value: '' }, t('bt.allKinds')),
              KINDS.map((name) => h('option', { value: name }, label('kind', name))),
            ),
          ),
          h(
            'label',
            null,
            t('bt.state'),
            h(
              'select',
              { value: query.get('state') ?? '', on: { change: choose('state') } },
              h('option', { value: '' }, t('bt.allStates')),
              h('option', { value: 'open' }, t('bt.open')),
              h('option', { value: 'closed' }, t('bt.closedState')),
            ),
          ),
        ),
        h(
          'div',
          { key: 'list', class: 'panel' },
          !list ? empty(t('ui.loading')) : list.items.length === 0 ? empty(t('bt.empty')) : batchTable(t('nav.batches'), list.items),
          list?.next ? h('button', { type: 'button', key: 'older', class: 'older', on: { click: () => void older().catch(() => app.refresh()) } }, t('ui.older')) : null,
        ),
      ];
    },
  };
}

export function batchView(txId: string, back: string): View {
  let batch: Batch | null = null;
  let missing = false;
  return {
    title: () => (batch ? `${label('kind', batch.kind)} ${short(txId)}` : short(txId)),
    async load() {
      try {
        batch = await api<Batch>('GET', `batches/${encodeURIComponent(txId)}`);
        missing = false;
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
        missing = true;
      }
    },
    render() {
      const backLink = h('p', { key: 'back' }, h('a', { href: back }, `← ${t('ui.back')}`));
      if (!batch) return [backLink, h('div', { key: 'none' }, empty(t(missing ? 'ui.notFound' : 'ui.loading')))];
      const fact = (name: string, value: Node | string | number) =>
        h('div', null, h('dt', null, name), h('dd', null, value));
      const events = batch.events;
      return [
        backLink,
        h(
          'dl',
          { key: 'facts', class: 'panel facts-list' },
          fact(t('bt.state'), badge(stateTone(batch.state), label('state', batch.state))),
          fact(t('bt.phase'), say(batch.phase)),
          fact(t('bt.orders'), batch.orders),
          fact(t('bt.amount'), ada(batch.amount)),
          fact(t('bt.created'), time(batch.createdAt)),
          fact(t('bt.closed'), batch.closedAt === null ? '—' : time(batch.closedAt)),
          fact(t('bt.tx'), txLink(batch.txId, batch.txId)),
        ),
        section(
          'events',
          t('bt.milestones'),
          events.length
            ? h(
                'ol',
                { class: 'milestones' },
                events.map((event, i) =>
                  h(
                    'li',
                    { key: String(i), class: batch!.state === 'failed' && i === events.length - 1 ? 'bad' : '' },
                    h('span', { class: 'num when' }, time(event.at)),
                    h('span', { class: 'num after' }, i ? `+${duration(event.at - events[i - 1]!.at)}` : ''),
                    h('span', null, say(event.text)),
                    event.cycleId === null ? null : h('a', { href: `#/cycles/${event.cycleId}` }, t('bt.inCycle', { id: event.cycleId })),
                  ),
                ),
              )
            : empty(t('bt.noEvents')),
        ),
        section(
          'transfers',
          t('bt.ordersIn'),
          batch.transfers.length
            ? table(
                t('bt.ordersIn'),
                [
                  { title: t('bt.order') },
                  { title: t('bt.address') },
                  { title: t('bt.amount'), num: true },
                  { title: t('bt.fee'), num: true },
                  { title: t('bt.game') },
                  { title: t('bt.state') },
                ],
                batch.transfers.map((transfer) => {
                  const [hash = '', index = ''] = transfer.ref.split('#');
                  return {
                    key: transfer.ref,
                    cells: [
                      txLink(hash, `${short(hash)}#${index}`),
                      h('span', { class: 'mono', title: transfer.address }, short(transfer.address, 14, 8)),
                      ada(transfer.amount),
                      ada(transfer.fee),
                      transfer.game ?? '—',
                      label('transfer', transfer.status),
                    ],
                  };
                }),
              )
            : empty(t('bt.noOrders')),
        ),
      ];
    },
  };
}
