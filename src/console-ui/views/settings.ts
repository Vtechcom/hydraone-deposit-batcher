// The settings of the service: what is in use and where it comes from, changes reviewed before
// they are saved, and their history. Secrets are only written.

import { api, ApiError } from '../api.ts';
import { app, type View } from '../app.ts';
import { say } from '../codes.ts';
import { h, type Child } from '../dom.ts';
import { ada, adaField, duration, durationField, time } from '../format.ts';
import { label, t } from '../i18n.ts';
import { badge, batchTable, empty, orderTable, section, table } from '../parts.ts';
import type { BatchRow, Change, Changes, Checks, OpenOrder, Page, Setting, SettingGroup } from '../types.ts';
import { bestUnit, mergeNewest, parseAda, parseDuration, type Unit } from '../units.ts';

interface Draft {
  /** Null: nothing typed, the field shows what is in use. */
  text: string | null;
  unit: Unit;
}

interface GroupState {
  /** The answer of "Try the connection", and the changes it was given for. */
  tested?: { key: string; checks: Checks };
  testing?: boolean;
  /** How the last save takes effect. */
  saved?: 'live' | 'restart';
  problem?: { text: string; batches?: BatchRow[]; orders?: OpenOrder[]; checks?: Checks };
}

let data: { groups: SettingGroup[]; ignoresStored: boolean } | null = null;
let history: Page<Change> | null = null;
/** What was typed or chosen and not saved yet; it survives a refresh and a change of screen. */
const drafts = new Map<string, Draft | 'reset'>();
const serverErrors = new Map<string, string>();
const groupStates = new Map<string, GroupState>();

const stateOf = (id: string): GroupState => {
  let state = groupStates.get(id);
  if (!state) groupStates.set(id, (state = {}));
  return state;
};

function shown(setting: Pick<Setting, 'type'>, value: string | null): string {
  if (value === null || value === '') return '—';
  if (setting.type === 'lovelace') return ada(value);
  if (setting.type === 'seconds') return duration(Number(value) * 1000);
  return value;
}

const unitOf = (setting: Setting, draft: Draft | 'reset' | undefined): Unit =>
  draft && draft !== 'reset' ? draft.unit : bestUnit(Number(setting.value ?? 0));

/** A saved value, in use or not: saving null removes it. */
const removable = (setting: Setting): boolean => setting.source === 'stored' || setting.leftOut === true;

/** An address the service shows without what it may carry: it cannot be sent back as it reads. */
const masked = (setting: Setting): boolean => setting.type === 'url' && (setting.value?.includes('***') ?? false);

/** The field's text when nothing has been typed. */
function current(setting: Setting, unit: Unit): string {
  if (setting.type === 'secret' || setting.value === null || masked(setting)) return '';
  if (setting.type === 'lovelace') return adaField(setting.value);
  if (setting.type === 'seconds') return durationField(Number(setting.value), unit);
  return setting.value;
}

type Pending = { value: string | null } | { problem: string } | null;

function pending(setting: Setting): Pending {
  const draft = drafts.get(setting.name);
  if (!draft) return null;
  if (draft === 'reset') return removable(setting) ? { value: null } : null;
  if (draft.text === null) return null;
  if (setting.type === 'secret') return draft.text === '' ? null : { value: draft.text };
  if (setting.type === 'url' || setting.type === 'text') {
    const value = draft.text.trim();
    if (masked(setting) && !value) return null;
    return value === (setting.value ?? '') ? null : { value };
  }
  let value: string;
  if (setting.type === 'integer') {
    if (!/^\d+$/.test(draft.text.trim())) return { problem: t('st.err.whole') };
    value = String(BigInt(draft.text.trim()));
  } else {
    const parsed = setting.type === 'lovelace' ? parseAda(draft.text) : parseDuration(draft.text, draft.unit);
    if (!parsed.ok) return { problem: t(`st.err.${parsed.problem}`) };
    value = parsed.value;
  }
  if (value === setting.value) return null;
  const outside =
    (setting.min !== null && BigInt(value) < BigInt(setting.min)) ||
    (setting.max !== null && BigInt(value) > BigInt(setting.max));
  return outside ? { problem: `${t('st.err.range')} ${range(setting) ?? ''}` } : { value };
}

function range(setting: Setting): string | null {
  const { min, max } = setting;
  if (min !== null && max !== null) return t('st.range', { min: shown(setting, min), max: shown(setting, max) });
  if (min !== null) return t('st.min', { min: shown(setting, min) });
  if (max !== null) return t('st.max', { max: shown(setting, max) });
  return null;
}

function changesOf(group: SettingGroup): { changes: Changes; problems: number } {
  const changes: Changes = {};
  let problems = 0;
  for (const setting of group.settings) {
    const next = pending(setting);
    if (next && 'problem' in next) problems++;
    else if (next) changes[setting.name] = next.value;
  }
  return { changes, problems };
}

/** Any edit makes the earlier messages about the group out of date. */
function edit(group: SettingGroup, name: string, draft: Draft | 'reset' | null): void {
  if (draft === null) drafts.delete(name);
  else drafts.set(name, draft);
  serverErrors.delete(name);
  const state = stateOf(group.id);
  state.saved = undefined;
  state.problem = undefined;
  app.render();
}

const checkList = (checks: Checks): HTMLElement =>
  h(
    'ul',
    { class: 'checks', key: 'checks' },
    ([['st.head', checks.head], ['st.l1', checks.l1]] as const).map(([name, check]) =>
      h('li', null, h('strong', null, t(name)), badge(check.ok ? 'ok' : 'bad', t(check.ok ? 'st.testOk' : 'st.testFail')), h('span', null, say(check.text))),
    ),
  );

const meta = (setting: Setting): HTMLElement =>
  h(
    'p',
    { class: 'hint' },
    h('span', { class: `source ${setting.source}` }, t(`st.source.${setting.source}`)),
    setting.changedAt === null ? null : h('span', null, t('st.changedAt', { time: time(setting.changedAt) })),
    h('code', null, setting.name),
  );

function row(group: SettingGroup, setting: Setting): HTMLElement {
  const draft = drafts.get(setting.name);
  const name = label('set', setting.name);
  const secret = setting.type === 'secret';
  const unit = unitOf(setting, draft);
  const next = pending(setting);
  const error = next && 'problem' in next ? next.problem : serverErrors.get(setting.name);
  const id = `f-${setting.name}`;
  const typed = draft && draft !== 'reset' ? draft.text : null;
  const allowed = setting.origins;
  const notUsed = setting.leftOut ? `${t('st.leftOut')} ` : '';
  const help = secret
    ? notUsed + t('st.secretHint')
    : [
        notUsed.trim(),
        masked(setting) ? t('st.maskedHint') : (range(setting) ?? ''),
        allowed === undefined ? '' : allowed.length ? t('st.origins', { origins: allowed.join(', ') }) : t('st.noOrigins'),
      ]
        .filter(Boolean)
        .join(' ');

  return h(
    'div',
    { key: setting.name, class: `setting${next ? ' changed' : ''}` },
    h(
      'div',
      { class: 'setting-about' },
      h('label', { for: id }, name),
      h(
        'p',
        { class: 'now num' },
        secret ? badge(setting.isSet ? 'ok' : 'quiet', t(setting.isSet ? 'st.set' : 'st.notSet')) : shown(setting, setting.value),
      ),
      meta(setting),
    ),
    h(
      'div',
      { class: 'setting-edit' },
      draft === 'reset'
        ? h(
            'div',
            { key: 'reset', class: 'controls' },
            h('span', null, secret ? t('st.resetSecret') : t('st.resetPending', { value: shown(setting, setting.environment ?? setting.default) })),
            h('button', { type: 'button', id, on: { click: () => edit(group, setting.name, null) } }, t('st.undo')),
          )
        : h(
            'div',
            { key: 'input', class: 'controls' },
            h('input', {
              id,
              type: secret ? 'password' : setting.type === 'url' ? 'url' : 'text',
              inputmode: setting.type === 'lovelace' || setting.type === 'seconds' ? 'decimal' : setting.type === 'integer' ? 'numeric' : undefined,
              autocomplete: secret ? 'new-password' : 'off',
              spellcheck: 'false',
              'aria-label': t('st.newValue', { name }),
              'aria-invalid': error ? 'true' : undefined,
              'aria-describedby': `${id}-help`,
              value: typed ?? current(setting, unit),
              on: {
                input: (event) => edit(group, setting.name, { text: (event.target as HTMLInputElement).value, unit }),
                // Typed back to what is in use: the field follows the service again.
                blur: () => {
                  const held = drafts.get(setting.name);
                  if (held && held !== 'reset' && held.text !== null && pending(setting) === null) edit(group, setting.name, null);
                },
              },
            }),
            setting.type === 'lovelace' ? h('span', { class: 'suffix' }, 'ADA') : null,
            setting.type === 'seconds'
              ? h(
                  'select',
                  {
                    'aria-label': t('st.unit', { name }),
                    value: unit,
                    on: { change: (event) => edit(group, setting.name, { text: typed, unit: (event.target as HTMLSelectElement).value as Unit }) },
                  },
                  (['s', 'min', 'h'] as const).map((u) => h('option', { value: u }, t(`unit.${u}`))),
                )
              : null,
            removable(setting)
              ? h('button', { type: 'button', class: 'quiet', on: { click: () => edit(group, setting.name, 'reset') } }, t('st.reset'))
              : null,
          ),
      h('p', { id: `${id}-help`, class: error ? 'error' : 'hint' }, error ?? help),
    ),
  );
}

async function tryConnection(group: SettingGroup): Promise<void> {
  const state = stateOf(group.id);
  const { changes } = changesOf(group);
  state.testing = true;
  state.problem = undefined;
  state.saved = undefined;
  app.render();
  try {
    const checks = await api<Checks>('POST', 'settings/test', { changes }, 40_000);
    state.tested = { key: JSON.stringify(changes), checks };
  } catch (error) {
    state.tested = undefined;
    failed(group, error);
  } finally {
    state.testing = false;
    app.render();
  }
}

/** Says beside the group why nothing was saved, or that it is unknown. */
function failed(group: SettingGroup, error: unknown): void {
  const state = stateOf(group.id);
  if (!(error instanceof ApiError)) {
    state.problem = { text: t('st.saveUnknown') };
  } else if (error.body.code === 'INVALID') {
    for (const [name, message] of Object.entries(error.body.fields ?? {})) serverErrors.set(name, message);
    state.problem = { text: `${t('st.invalid')} ${error.body.fields ? '' : error.message}` };
  } else if (error.body.code === 'BATCHES_OPEN') {
    state.problem = { text: t('st.batchesOpen'), batches: error.body.batches ?? [], orders: error.body.orders ?? [] };
  } else if (error.body.code === 'CANNOT_CONNECT') {
    state.tested = undefined;
    state.problem = { text: t('st.cannotConnect'), checks: error.body.checks };
  } else {
    state.problem = { text: t('ui.refused', { message: error.message }) };
    // A session that ended is found by the next read, which leads to sign in.
    app.refresh();
  }
}

async function save(group: SettingGroup, changes: Changes): Promise<void> {
  const state = stateOf(group.id);
  const startedAt = app.overview?.startedAt ?? 0;
  try {
    const { applied } = await api<{ applied: 'live' | 'restart' }>('PUT', 'settings', { changes }, 40_000);
    for (const name of Object.keys(changes)) drafts.delete(name);
    state.tested = undefined;
    state.problem = undefined;
    state.saved = applied;
    if (applied === 'restart') app.awaitRestart(startedAt);
    else app.refresh();
  } catch (error) {
    failed(group, error);
  }
  app.render();
}

/** Old and new side by side, in a dialog of its own that a refresh does not touch. */
function review(group: SettingGroup, changes: Changes): void {
  const rows = group.settings
    .filter((setting) => setting.name in changes)
    .map((setting) => {
      const value = changes[setting.name]!;
      const secret = setting.type === 'secret';
      const old = secret ? t(setting.isSet ? 'st.set' : 'st.notSet') : shown(setting, setting.value);
      const next =
        value === null
          ? secret
            ? t('st.environmentValue')
            : `${shown(setting, setting.environment ?? setting.default)} (${t('st.environmentValue').toLowerCase()})`
          : secret
            ? t('st.secretNew')
            : shown(setting, value);
      return { key: setting.name, cells: [label('set', setting.name), old, h('strong', null, next)] };
    });
  const restarts = group.settings.some((s) => s.name in changes && s.applies === 'restart');
  const close = () => dialog.close();
  const confirm = h(
    'button',
    {
      type: 'button',
      class: 'primary',
      on: {
        click: () => {
          confirm.setAttribute('disabled', '');
          confirm.textContent = t('st.saving');
          void save(group, changes).finally(close);
        },
      },
    },
    t('st.save'),
  );
  const dialog = h(
    'dialog',
    { 'aria-labelledby': 'review-title', on: { close: () => dialog.remove() } },
    h('h2', { id: 'review-title' }, t('st.confirmTitle')),
    table(t('st.confirmTitle'), [{ title: t('st.setting') }, { title: t('st.old'), num: true }, { title: t('st.new'), num: true }], rows),
    h('p', null, t(restarts ? 'st.applies.restart' : 'st.applies.live')),
    h('div', { class: 'actions' }, h('button', { type: 'button', autofocus: true, on: { click: close } }, t('st.cancel')), confirm),
  ) as HTMLDialogElement;
  document.body.append(dialog);
  dialog.showModal();
}

function editableGroup(group: SettingGroup): HTMLElement {
  const state = stateOf(group.id);
  const { changes, problems } = changesOf(group);
  const count = Object.keys(changes).length;
  const connection = group.id === 'connection';
  const tested = state.tested?.key === JSON.stringify(changes) ? state.tested.checks : null;
  const passed = !connection || (tested !== null && tested.head.ok && tested.l1.ok);
  const hint = problems ? t('st.fixFirst') : count && !passed ? t('st.tryFirst') : '';

  return section(
    group.id,
    t(`st.group.${group.id}`),
    h('p', { key: 'applies', class: 'hint' }, t(connection ? 'st.applies.restart' : 'st.applies.live')),
    h(
      'form',
      {
        key: 'form',
        novalidate: true,
        on: {
          submit: (event) => {
            event.preventDefault();
            if (count && !problems && passed) review(group, changesOf(group).changes);
          },
        },
      },
      group.settings.map((setting) => row(group, setting)),
      h(
        'div',
        { key: 'actions', class: 'actions' },
        connection
          ? h(
              'button',
              { type: 'button', key: 'try', disabled: state.testing || problems > 0, on: { click: () => void tryConnection(group) } },
              t(state.testing ? 'st.trying' : 'st.try'),
            )
          : null,
        h('button', { type: 'submit', key: 'review', class: 'primary', disabled: !count || problems > 0 || !passed }, t('st.review')),
        count || problems
          ? h(
              'button',
              {
                type: 'button',
                key: 'discard',
                class: 'quiet',
                on: {
                  click: () => {
                    for (const s of group.settings) edit(group, s.name, null);
                  },
                },
              },
              t('st.discard'),
            )
          : null,
        h('span', { key: 'hint', class: 'hint' }, hint),
      ),
    ),
    h(
      'div',
      { key: 'outcome', role: 'status' },
      tested ? checkList(tested) : null,
      state.saved
        ? h('p', { key: 'saved', class: 'saved' }, t(state.saved === 'restart' ? 'st.savedRestart' : 'st.saved'))
        : null,
      state.problem ? h('p', { key: 'problem', class: 'error' }, state.problem.text) : null,
      state.problem?.checks ? checkList(state.problem.checks) : null,
      state.problem?.batches?.length ? h('div', { key: 'batches' }, batchTable(t('ov.openBatches'), state.problem.batches)) : null,
      state.problem?.orders?.length ? h('div', { key: 'orders' }, orderTable(t('st.openOrders'), state.problem.orders)) : null,
    ),
  );
}

const readonlyGroup = (group: SettingGroup): HTMLElement =>
  section(
    group.id,
    t('st.group.readonly'),
    h('p', { key: 'applies', class: 'hint' }, t('st.applies.never')),
    group.settings.map((setting) =>
      h(
        'div',
        { key: setting.name, class: 'setting' },
        h('div', { class: 'setting-about' }, h('span', { class: 'label' }, label('set', setting.name)), meta(setting)),
        h(
          'p',
          { class: 'setting-edit mono wrap' },
          setting.type === 'secret' && setting.value === null ? t(setting.isSet ? 'st.set' : 'st.notSet') : shown(setting, setting.value),
        ),
      ),
    ),
  );

function historyPanel(): HTMLElement {
  const byName = new Map(data?.groups.flatMap((g) => g.settings).map((s) => [s.name, s]));
  const side = (change: Change, value: string | null): Child => {
    if (value === null) return t('st.environmentValue');
    const setting = byName.get(change.name);
    return setting ? shown(setting, value) : value;
  };
  const older = async () => {
    if (!history?.next) return;
    const page = await api<Page<Change>>('GET', `settings/changes?before=${history.next}&limit=50`);
    const have = new Set(history.items.map((c) => c.id));
    history = { items: [...history.items, ...page.items.filter((c) => !have.has(c.id))], next: page.next };
    app.render();
  };
  return section(
    'history',
    t('st.history'),
    !history?.items.length
      ? empty(t(history ? 'st.noHistory' : 'ui.loading'))
      : table(
          t('st.history'),
          [{ title: t('st.when') }, { title: t('st.setting') }, { title: t('st.old') }, { title: t('st.new') }],
          history.items.map((change) => ({
            key: change.id,
            cells: [
              time(change.at),
              label('set', change.name),
              change.secret ? '—' : side(change, change.from),
              change.secret ? t('st.changedSecret') : side(change, change.to),
            ],
          })),
        ),
    history?.next ? h('button', { type: 'button', class: 'older', on: { click: () => void older().catch(() => app.refresh()) } }, t('ui.older')) : null,
  );
}

export const settingsView: View = {
  title: () => t('nav.settings'),
  async load() {
    const [settings, changes] = await Promise.all([
      api<{ groups: SettingGroup[]; ignoresStored: boolean }>('GET', 'settings'),
      api<Page<Change>>('GET', 'settings/changes?limit=50'),
    ]);
    data = settings;
    history = mergeNewest(history, changes);
  },
  render() {
    if (!data) return [h('div', { key: 'loading' }, empty(t('ui.loading')))];
    return [
      ...(data.ignoresStored ? [h('p', { key: 'ignored', class: 'alert' }, t('st.ignoresStored'))] : []),
      ...data.groups.map((group) => (group.id === 'readonly' ? readonlyGroup(group) : editableGroup(group))),
      historyPanel(),
    ];
  },
};
