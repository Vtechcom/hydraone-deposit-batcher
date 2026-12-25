import { api, ApiError } from '../api.ts';
import { app, type View } from '../app.ts';
import { say } from '../codes.ts';
import { h } from '../dom.ts';
import { duration, time } from '../format.ts';
import { t } from '../i18n.ts';
import { badge, empty, notes, outcomeTone, section, table, timeline } from '../parts.ts';
import type { Cycle, CycleRow, Page } from '../types.ts';
import { mergeNewest } from '../units.ts';

const FILTERS = ['all', 'work', 'error'] as const;
export type Filter = (typeof FILTERS)[number];

/** Kept while the page is open, so that coming back from a cycle finds the list as it was. */
const lists = new Map<Filter, Page<CycleRow>>();

export function cyclesView(filter: Filter): View {
  return {
    title: () => t('nav.cycles'),
    async load() {
      const fresh = await api<Page<CycleRow>>('GET', `cycles?filter=${filter}&limit=50`);
      lists.set(filter, mergeNewest(lists.get(filter) ?? null, fresh));
    },
    render() {
      const list = lists.get(filter);
      const older = async () => {
        const held = lists.get(filter);
        if (!held?.next) return;
        const page = await api<Page<CycleRow>>('GET', `cycles?filter=${filter}&before=${held.next}&limit=50`);
        // The list may have been refreshed meanwhile; the older rows go after what is there now.
        const now = lists.get(filter) ?? held;
        const have = new Set(now.items.map((row) => row.id));
        lists.set(filter, { items: [...now.items, ...page.items.filter((row) => !have.has(row.id))], next: page.next });
        app.render();
      };
      return [
        h(
          'div',
          { key: 'filter', class: 'toolbar', role: 'group', 'aria-label': t('cy.filter') },
          FILTERS.map((name) =>
            h(
              'button',
              {
                type: 'button',
                'aria-pressed': String(name === filter),
                on: { click: () => (location.hash = `#/cycles?filter=${name}`) },
              },
              t(`cy.filter.${name}`),
            ),
          ),
        ),
        h(
          'div',
          { key: 'list', class: 'panel' },
          !list
            ? empty(t('ui.loading'))
            : list.items.length === 0
              ? empty(t('cy.empty'))
              : table(
                  t('nav.cycles'),
                  [
                    { title: t('cy.when') },
                    { title: t('cy.outcome') },
                    { title: t('cy.duration'), num: true },
                    { title: t('cy.did') },
                  ],
                  list.items.map((row) => ({
                    key: row.id,
                    class: `${row.outcome}`,
                    cells: [
                      h('a', { href: `#/cycles/${row.id}`, title: t('cy.cycle', { id: row.id }) }, time(row.startedAt)),
                      badge(outcomeTone(row.outcome), t(`outcome.${row.outcome}`)),
                      duration(row.durationMs),
                      row.repeated > 1
                        ? t(row.outcome === 'failed' ? 'cy.failedRepeat' : 'cy.idleRow', { count: row.repeated, time: time(row.lastAt) })
                        : row.did.length
                          ? row.did.map((did) => h('span', { class: 'did' }, say(did)))
                          : t(row.outcome === 'failed' ? 'cy.failedRow' : 'cy.idle'),
                    ],
                  })),
                ),
          list?.next ? h('button', { type: 'button', key: 'older', class: 'older', on: { click: () => void older().catch(() => app.refresh()) } }, t('ui.older')) : null,
        ),
      ];
    },
  };
}

export function cycleView(id: number, back: string): View {
  let cycle: Cycle | null = null;
  let missing = false;
  return {
    title: () => t('cy.cycle', { id }),
    async load() {
      // A cycle that has ended does not change.
      if (cycle && cycle.outcome !== 'running') return;
      try {
        cycle = await api<Cycle>('GET', `cycles/${id}`);
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 404)) throw error;
        // A running cycle that did nothing is folded into the row before it and is gone under
        // its own number: what was last read of it stays, as ended.
        if (cycle) cycle = { ...cycle, outcome: 'idle', steps: cycle.steps.map((s) => (s.outcome === 'running' ? { ...s, outcome: 'nothing' } : s)) };
        else missing = true;
      }
    },
    render() {
      return [
        h('p', { key: 'back' }, h('a', { href: back }, `← ${t('ui.back')}`)),
        !cycle
          ? h('div', { key: 'none' }, empty(t(missing ? 'ui.notFound' : 'ui.loading')))
          : section(
              'cycle',
              t('cy.steps'),
              h(
                'p',
                { class: 'facts' },
                badge(outcomeTone(cycle.outcome), t(`outcome.${cycle.outcome}`)),
                h('span', { class: 'num' }, time(cycle.startedAt)),
                h('span', { class: 'num' }, `${t('cy.duration')}: ${duration(cycle.durationMs)}`),
                cycle.repeated > 1
                  ? h('span', null, t(cycle.outcome === 'failed' ? 'cy.failedRepeat' : 'cy.idleRow', { count: cycle.repeated, time: time(cycle.lastAt) }))
                  : null,
              ),
              notes(cycle.did),
              timeline(cycle),
            ),
      ];
    },
  };
}
