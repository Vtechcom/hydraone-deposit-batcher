import { api, ApiError } from '../api.ts';
import { app } from '../app.ts';
import { h } from '../dom.ts';
import { duration } from '../format.ts';
import { t } from '../i18n.ts';

let password = '';
let problem: 'wrong' | 'unreachable' | { message: string } | null = null;
let lockedUntil = 0;
let sending = false;

/** Counts down while the address is locked. */
function countdown(): void {
  app.render();
  if (Date.now() < lockedUntil) setTimeout(countdown, 1000);
}

async function signIn(done: () => void): Promise<void> {
  if (sending || !password || Date.now() < lockedUntil) return;
  sending = true;
  problem = null;
  app.render();
  try {
    await api('POST', 'login', { password });
    password = '';
    done();
  } catch (error) {
    if (!(error instanceof ApiError)) problem = 'unreachable';
    else if (error.body.code === 'WRONG_PASSWORD') problem = 'wrong';
    else if (error.body.code === 'LOCKED') {
      lockedUntil = Date.now() + (error.body.retryAfterSeconds ?? 60) * 1000;
      countdown();
    } else problem = { message: error.message };
  } finally {
    sending = false;
    app.render();
  }
}

export function loginView(done: () => void): HTMLElement {
  const wait = lockedUntil - Date.now();
  const message =
    wait > 0
      ? t('login.locked', { time: duration(Math.ceil(wait / 1000) * 1000) })
      : problem === 'wrong'
        ? t('login.wrong')
        : problem === 'unreachable'
          ? t('ui.unreachable')
          : problem
            ? t('ui.refused', { message: problem.message })
            : '';
  return h(
    'main',
    { key: 'login', id: 'main', class: 'login' },
    h(
      'form',
      {
        class: 'panel',
        on: {
          submit: (event) => {
            event.preventDefault();
            void signIn(done);
          },
        },
      },
      h('h1', null, t('app.title')),
      // For a password manager, which files a password under a name.
      h('input', { type: 'text', name: 'username', value: 'admin', autocomplete: 'username', hidden: true }),
      h('label', { for: 'password' }, t('login.password')),
      h('input', {
        id: 'password',
        type: 'password',
        autocomplete: 'current-password',
        required: true,
        autofocus: true,
        'aria-describedby': 'login-problem',
        value: password,
        on: {
          input: (event) => {
            password = (event.target as HTMLInputElement).value;
          },
        },
      }),
      h('button', { type: 'submit', class: 'primary', disabled: sending || wait > 0 }, t('login.submit')),
      h('p', { id: 'login-problem', class: 'error', role: 'alert' }, message),
    ),
  );
}
