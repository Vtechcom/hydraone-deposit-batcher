// The console: which screen is shown, the reading every two seconds, and what is around the screen.

import { api, ApiError } from './api.ts';
import { app, type View } from './app.ts';
import { h, patch } from './dom.ts';
import { duration, time } from './format.ts';
import { label, lang, remember, savedTheme, setLang, t, type Lang } from './i18n.ts';
import { badge } from './parts.ts';
import type { Overview } from './types.ts';
import { batchesView, batchView } from './views/batches.ts';
import { cyclesView, cycleView, type Filter } from './views/cycles.ts';
import { loginView } from './views/login.ts';
import { cycleStatus, overviewView } from './views/overview.ts';
import { settingsView } from './views/settings.ts';

const EVERY_MS = 2000;

const root = document.getElementById('app')!;
let signedIn = true;
/** When the service was last read; `offline` or `refused` say why it is not now. */
let readAt: number | null = null;
let offline = false;
let refused: string | null = null;

// ---- routes ------------------------------------------------------------------------------

let hash = '';
let view: View = overviewView;
let section = 'overview';
/** Where "back" leads from a cycle or a batch: the list as it was filtered. */
const lists = { cycles: '#/cycles', batches: '#/batches' };
const scrolled = new Map<string, number>();

function route(): void {
  if (hash) scrolled.set(hash, window.scrollY);
  hash = location.hash || '#/';
  const [path = '', query = ''] = hash.replace(/^#\/?/, '').split('?');
  // A batch is named by its transaction id, which needs no decoding.
  const [first = '', second] = path.split('/');
  const params = new URLSearchParams(query);
  section = ['cycles', 'batches', 'settings'].includes(first) ? first : 'overview';
  if (section === 'cycles' && second && /^\d+$/.test(second)) view = cycleView(Number(second), lists.cycles);
  else if (section === 'cycles') {
    lists.cycles = hash;
    const filter = params.get('filter');
    view = cyclesView((filter === 'work' || filter === 'error' ? filter : 'all') satisfies Filter);
  } else if (section === 'batches' && second) view = batchView(second, lists.batches);
  else if (section === 'batches') {
    lists.batches = hash;
    view = batchesView(params.get('kind') ?? '', params.get('state') ?? '');
  } else view = section === 'settings' ? settingsView : overviewView;
}

window.addEventListener('hashchange', () => {
  const active = document.activeElement;
  route();
  render();
  // A list comes back where it was left; anything else starts at the top.
  window.scrollTo(0, /^#\/(cycles|batches)(\?|$)/.test(hash) ? (scrolled.get(hash) ?? 0) : 0);
  // A link that is gone leaves the focus nowhere: the heading of the new screen takes it.
  if (!active || !active.isConnected || active === document.body) document.getElementById('title')?.focus({ preventScroll: true });
  refresh();
});

// ---- reading -----------------------------------------------------------------------------

let timer: number | undefined;
let reading = false;
let again = false;

async function read(): Promise<void> {
  window.clearTimeout(timer);
  if (reading) {
    again = true;
    return;
  }
  if (!signedIn || restart || document.visibilityState !== 'visible') return;
  reading = true;
  try {
    const [overview] = await Promise.all([api<Overview>('GET', 'overview'), view.load()]);
    app.overview = overview;
    app.skew = overview.now - Date.now();
    readAt = Date.now();
    offline = false;
    refused = null;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      signedIn = false;
      // A dialog left open would cover the sign in.
      for (const dialog of document.querySelectorAll('dialog')) dialog.close();
    }
    else if (error instanceof ApiError) refused = error.message;
    else offline = true;
  }
  reading = false;
  render();
  if (again) {
    again = false;
    void read();
  } else {
    timer = window.setTimeout(() => void read(), EVERY_MS);
  }
}

const refresh = () => void read();

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refresh();
  else window.clearTimeout(timer);
});

// ---- waiting for a restart ---------------------------------------------------------------

let restart: { since: number; startedAt: number; wasDown: boolean } | null = null;
let restarted = 0;
const overlay = h('div', { class: 'overlay', role: 'alertdialog', 'aria-modal': 'true', 'aria-labelledby': 'restart-title', tabindex: '-1' });

function drawOverlay(): void {
  if (!restart) return;
  const waited = Date.now() - restart.since;
  patch(overlay, [
    h(
      'div',
      { class: 'panel' },
      h('h2', { id: 'restart-title' }, t('restart.title')),
      h('p', null, t('restart.body')),
      h('p', { class: 'num', role: 'status' }, badge('run', t('restart.elapsed', { time: duration(Math.floor(waited / 1000) * 1000) }))),
      waited > 60_000 ? h('p', { class: 'error' }, t('restart.slow')) : null,
    ),
  ]);
}

async function awaitRestart(): Promise<void> {
  const waiting = restart;
  if (!waiting) return;
  drawOverlay();
  if (document.visibilityState !== 'visible') {
    window.setTimeout(() => void awaitRestart(), 1000);
    return;
  }
  let back = false;
  try {
    const overview = await api<Overview>('GET', 'overview', undefined, 3000);
    back = overview.startedAt !== waiting.startedAt || waiting.wasDown;
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) back = true;
    else waiting.wasDown = true;
  }
  if (!back) {
    window.setTimeout(() => void awaitRestart(), 1000);
    return;
  }
  restart = null;
  restarted = Date.now();
  overlay.remove();
  root.inert = false;
  refresh();
}

// ---- the page ----------------------------------------------------------------------------

function applyTheme(theme: string): void {
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}

function preferences(): HTMLElement {
  const theme = savedTheme();
  return h(
    'div',
    { class: 'prefs' },
    h(
      'select',
      {
        'aria-label': t('ui.language'),
        value: lang,
        on: {
          change: (event) => {
            setLang((event.target as HTMLSelectElement).value as Lang);
            render();
          },
        },
      },
      h('option', { value: 'vi' }, 'Tiếng Việt'),
      h('option', { value: 'en' }, 'English'),
    ),
    h(
      'select',
      {
        'aria-label': t('ui.theme'),
        value: theme,
        on: {
          change: (event) => {
            const next = (event.target as HTMLSelectElement).value;
            remember('theme', next);
            applyTheme(next);
            render();
          },
        },
      },
      (['auto', 'light', 'dark'] as const).map((name) => h('option', { value: name }, t(`theme.${name}`))),
    ),
  );
}

function header(): HTMLElement {
  const o = app.overview;
  const tabs = [
    ['overview', '#/', t('nav.overview')],
    ['cycles', '#/cycles', t('nav.cycles')],
    ['batches', '#/batches', t('nav.batches')],
    ['settings', '#/settings', t('nav.settings')],
  ] as const;
  return h(
    'header',
    { key: 'header' },
    h(
      'div',
      { class: 'bar-top' },
      h('strong', { class: 'brand' }, t('app.title')),
      h('span', { class: 'network' }, 'preprod'),
      preferences(),
      h(
        'button',
        {
          type: 'button',
          class: 'quiet',
          on: {
            click: () => {
              // Nothing read while signed in stays in the page.
              void api('POST', 'logout').finally(() => location.reload());
            },
          },
        },
        t('ui.signOut'),
      ),
    ),
    // What is running and what is wrong, on every screen.
    o
      ? h(
          'p',
          { class: `pulse${offline ? ' stale' : ''}` },
          badge(o.head.status === 'Open' ? (o.head.synced ? 'ok' : 'warn') : 'bad', `Head: ${label('head', o.head.status)}`),
          cycleStatus(o),
          o.depositsPaused ? badge('warn', `${t('ov.deposits')}: ${t('ov.paused')}`) : null,
          o.warnings.length ? h('a', { href: '#/' }, badge('warn', `${t('ov.warnings')}: ${o.warnings.length}`)) : null,
        )
      : null,
    h(
      'nav',
      { 'aria-label': t('nav.label') },
      tabs.map(([name, href, text]) => h('a', { href, 'aria-current': name === section ? 'page' : undefined }, text)),
    ),
  );
}

function banner(): HTMLElement {
  return h(
    'div',
    { key: 'banner', class: 'banner', role: 'status' },
    offline
      ? h('p', { class: 'alert' }, t('ui.unreachable'), readAt === null ? null : ` ${t('ui.unreachableSince', { time: time(readAt) })}`)
      : refused !== null
        ? h('p', { class: 'alert' }, t('ui.refused', { message: refused }))
        : Date.now() - restarted < 8000
          ? h('p', { class: 'saved' }, t('restart.done'))
          : null,
  );
}

function render(): void {
  if (restart) return drawOverlay();
  if (!signedIn) {
    document.title = `${t('login.title')} · ${t('app.title')}`;
    patch(root, [
      h('div', { key: 'login-prefs', class: 'login-prefs' }, preferences()),
      loginView(() => {
        signedIn = true;
        render();
        refresh();
      }),
    ]);
    return;
  }
  const title = view.title();
  document.title = `${title} · ${t('app.title')}`;
  patch(root, [
    h(
      'a',
      {
        key: 'skip',
        class: 'skip',
        href: '#main',
        on: {
          click: (event) => {
            // The hash names the screen, so the link only moves the focus.
            event.preventDefault();
            document.getElementById('title')?.focus();
          },
        },
      },
      t('ui.skip'),
    ),
    header(),
    banner(),
    h(
      'main',
      { key: 'main', id: 'main' },
      h(
        'div',
        { key: hash.split('?')[0]!, class: 'screen' },
        h('h1', { key: 'title', id: 'title', tabindex: '-1' }, title),
        app.overview || offline || refused !== null ? view.render() : h('p', { key: 'loading', class: 'empty' }, t('ui.loading')),
      ),
    ),
  ]);
}

app.render = render;
app.refresh = refresh;
app.awaitRestart = (startedAt) => {
  restart = { since: Date.now(), startedAt, wasDown: false };
  window.clearTimeout(timer);
  root.inert = true;
  document.body.append(overlay);
  overlay.focus();
  // The service takes a moment to begin to stop.
  window.setTimeout(() => void awaitRestart(), 1000);
};

applyTheme(savedTheme());
route();
render();
refresh();
