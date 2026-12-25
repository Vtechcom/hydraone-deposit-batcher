import { app, serverNow, type View } from '../app.ts';
import { say } from '../codes.ts';
import { h } from '../dom.ts';
import { ada, duration, short, time } from '../format.ts';
import { label, t } from '../i18n.ts';
import { badge, batchTable, empty, notes, outcomeTone, section, timeline, type Tone } from '../parts.ts';
import type { Overview, Wallet } from '../types.ts';

const headTone = (head: Overview['head']): Tone =>
  head.status === 'Open' ? (head.synced ? 'ok' : 'warn') : head.status === 'Unreachable' ? 'bad' : 'warn';

function wallet(name: string, of: Wallet): HTMLElement {
  const free = of.free === null ? null : BigInt(of.free);
  const tone: Tone = free === null ? 'quiet' : free < BigInt(of.pauseBelow) ? 'bad' : free < BigInt(of.warnBelow) ? 'warn' : 'quiet';
  return h(
    'div',
    { class: `stat ${tone}` },
    h('span', { class: 'stat-name' }, name),
    h('strong', { class: 'num' }, ada(of.free)),
    h('span', { class: 'hint' }, t('ov.levels', { warn: ada(of.warnBelow), pause: ada(of.pauseBelow) })),
    of.address ? h('span', { class: 'mono hint', title: of.address }, short(of.address, 14, 8)) : null,
  );
}

const stat = (name: string, value: Node | string, hint?: string | null): HTMLElement =>
  h('div', { class: 'stat' }, h('span', { class: 'stat-name' }, name), h('strong', { class: 'num' }, value), hint ? h('span', { class: 'hint' }, hint) : null);

export function cycleStatus(overview: Overview): HTMLElement {
  if (!overview.active) return badge('warn', t('ov.standby'));
  if (overview.cycle) {
    const step = overview.cycle.steps.findLast((s) => s.outcome === 'running');
    return badge('run', step ? `${t('outcome.running')}: ${label('step', step.name)}` : t('outcome.running'));
  }
  const wait = overview.nextCycleAt === null ? 0 : overview.nextCycleAt - serverNow();
  return badge('quiet', wait >= 1000 ? t('ov.nextIn', { time: duration(Math.round(wait / 1000) * 1000) }) : t('ov.due'));
}

export const overviewView: View = {
  title: () => t('nav.overview'),
  // The overview is read for every screen.
  load: async () => {},
  render() {
    const o = app.overview;
    if (!o) return [];
    const last = o.lastCycle;
    return [
      h(
        'div',
        { key: 'status', class: 'stats' },
        stat(
          t('ov.head'),
          badge(headTone(o.head), label('head', o.head.status)),
          [o.head.status === 'Open' ? t(o.head.synced ? 'ov.synced' : 'ov.notSynced') : null, o.head.url, o.head.id && short(o.head.id)]
            .filter(Boolean)
            .join(' · '),
        ),
        stat(t('ov.deposits'), o.depositsPaused ? badge('warn', t('ov.paused')) : badge('ok', t('ov.accepting'))),
        stat(
          t('ov.cycle'),
          cycleStatus(o),
          last ? `${t('ov.lastCycle')}: ${time(last.lastAt)} · ${t(`outcome.${last.outcome}`)}` : null,
        ),
        stat(
          t('ov.queue'),
          String(o.queue.deposits + o.queue.withdrawals + o.queue.refunds),
          `${t('ov.queue.deposits')} ${o.queue.deposits} · ${t('ov.queue.withdrawals')} ${o.queue.withdrawals} · ${t('ov.queue.refunds')} ${o.queue.refunds}`,
        ),
      ),
      section(
        'warnings',
        o.warnings.length ? `${t('ov.warnings')} (${o.warnings.length})` : t('ov.warnings'),
        o.warnings.length
          ? h(
              'ul',
              { class: 'warnings' },
              // Several warnings may carry one code, one per setting for instance.
              o.warnings.map((w, i) => h('li', { key: `${w.code}-${i}` }, h('span', null, say(w)), h('code', null, short(w.code, 24, 8)))),
            )
          : empty(t('ov.noWarnings')),
      ),
      section(
        'cycle',
        o.cycle ? `${t('ov.running')} · #${o.cycle.id}` : t('ov.lastCycle'),
        o.cycle
          ? h('div', { key: 'running' }, timeline(o.cycle))
          : last
            ? h(
                'div',
                { key: 'last' },
                h(
                  'p',
                  { class: 'facts' },
                  h('a', { href: `#/cycles/${last.id}` }, t('cy.cycle', { id: last.id })),
                  badge(outcomeTone(last.outcome), t(`outcome.${last.outcome}`)),
                  h('span', { class: 'num' }, time(last.lastAt)),
                  h('span', { class: 'num' }, duration(last.durationMs)),
                ),
                last.did.length ? notes(last.did) : empty(t(last.outcome === 'failed' ? 'cy.failedRow' : 'cy.idle')),
              )
            : empty(t('cy.empty')),
      ),
      section('batches', t('ov.openBatches'), o.openBatches.length ? batchTable(t('ov.openBatches'), o.openBatches) : empty(t('ov.noOpenBatches'))),
      section(
        'wallets',
        t('ov.wallets'),
        h(
          'div',
          { class: 'stats' },
          wallet(t('ov.feeWallet'), o.wallets.fee),
          wallet(t('ov.nodeWallet'), o.wallets.node),
          stat(t('ov.feePot'), ada(o.wallets.feePot), t('ov.feePotHint')),
        ),
      ),
      h('p', { key: 'about', class: 'hint' }, t('ov.about', { version: o.version, time: duration(o.now - o.startedAt) })),
    ];
  },
};
