/**
 * The sign-in screen (signin.js `signIn`, which loads this file when it is drawn): the product's
 * colour large, the form beside it, and "by Cronum Studio" under it. Everything signin.js says of
 * it holds here; only where it lives changed (0.285.0).
 */
import { el, clear } from './dom.js';
import { t, formatDateTime } from './i18n.js';
import { api, errorMessage } from './api.js';
import { at, FRAMED } from './base.js';
import { signature, toast } from './ui.js';
import { markOwned } from './mount.js';
import { straightToProvider, arrivalQuery } from './signin.js';
import { termsBox } from './terms.js';

const param = (name) => new URLSearchParams(window.location.search).get(name);
function dropParam(name) {
  const url = new URL(window.location.href);
  url.searchParams.delete(name);
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
}

/**
 * Just after deleting one's account in Settings: until when it can be taken
 * back, said once (Settings leaves the date in `suite.deletion` for this tab).
 */
function farewell() {
  let when = null;
  try {
    when = sessionStorage.getItem('suite.deletion');
    sessionStorage.removeItem('suite.deletion');
  } catch { /* private mode */ }
  if (when === null) return null;
  const date = when ? formatDateTime(when, { dateStyle: 'long' }) : '';
  return el('div', { class: 'kit-signin__notice', role: 'status' },
    el('strong', { text: date ? t('kit.signin.deleted.title', { date }) : t('kit.signin.deletion.titleSoon') }),
    el('p', { text: t('kit.signin.deleted.text') }));
}

/** A failed return from the provider (`?auth_error=…`), read once and taken away. */
function providerError() {
  const reason = param('auth_error');
  if (!reason) return '';
  dropParam('auth_error');
  return t(reason === 'unavailable' ? 'kit.signin.unavailable' : reason === 'disabled' ? 'kit.signin.disabled'
    : reason === 'signup_closed' ? 'errors.signup_closed' : 'kit.signin.failed');
}

const input = (props) => el('input', { class: 'kit-input', spellcheck: 'false', autocapitalize: 'none', ...props });
const labelled = (label, control) => el('div', { class: 'kit-field' }, el('label', { for: control.id, text: label }), control);
const errorLine = () => el('p', { class: 'kit-error', role: 'alert', hidden: true });
const showError = (node, text) => { node.textContent = text; node.hidden = !text; };

/**
 * @param {object} options
 * @param {object} options.app        { name, icon, tagline }
 * @param {object} [options.config]   /api/auth/config, when the page already has it
 * @param {Node}   [options.root]
 * @returns {Promise<object>} the user
 */
export async function signIn({ app, config = null, root = document.body }) {
  let settings = config;
  if (!settings) {
    // Without network the usual is assumed: at least the form can be typed in.
    try { settings = await api.get('/api/auth/config'); } catch { settings = { provider: 'local', signup: 'admin', mail: false }; }
  }
  const local = (settings.provider || 'local') === 'local';
  const minimum = String(settings.password_min || 10);

  return new Promise((resolve) => {
    const card = el('div', { class: 'kit-signin__card' });
    const screen = el('main', { class: 'kit-signin' },
      el('section', { class: 'kit-signin__hero' },
        el('img', { src: at(app.icon || '/icons/favicon.svg'), alt: '', width: 76, height: 76 }),
        el('h1', { text: app.name }),
        app.tagline ? el('p', { text: app.tagline }) : null),
      el('div', { class: 'kit-signin__side' },
        el('div', { class: 'kit-signin__body' }, card),
        el('footer', { class: 'kit-signin__sig' }, signature())));
    root.append(root === document.body ? markOwned(screen) : screen);

    const done = (user) => {
      screen.remove();
      resolve(user);
    };
    const show = (...children) => {
      clear(card).append(...children.flat().filter(Boolean));
      // The first field to type in: never the box of the terms, which a card with none would focus otherwise.
      card.querySelector('input:not([type="hidden"]):not([type="checkbox"])')?.focus();
    };
    const back = () => el('button', {
      type: 'button', class: 'kit-link', text: t('kit.signin.back'),
      onClick: () => { dropParam('reset'); dropParam('signup'); main(); },
    });
    const form = (onSubmit, ...children) => {
      const node = el('form', { class: 'kit-stack', novalidate: false }, children);
      node.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const button = node.querySelector('button[type="submit"]');
        button.disabled = true;
        try { await onSubmit(); } finally { button.disabled = false; }
      });
      return node;
    };
    const submit = (text) => el('button', { type: 'submit', class: 'kit-btn kit-btn--primary kit-btn--block', text });

    /* ------------------------------- the usual -------------------------------- */

    // Said on the first card only: going back to it later, it is old news.
    let goodbye = farewell();
    // Only the first card may be skipped: a later one is someone coming back to it.
    let first = true;
    function main(message = '') {
      const notice = goodbye;
      goodbye = null;
      const skippable = first && !message && !notice;
      first = false;
      if (!local) {
        // WorkOS is who signs people in, not a name they know: its button just says "Sign in".
        const name = settings.provider === 'workos' ? '' : settings.name || '';
        // Back to this page after the provider (a module installed on its own stays in its app).
        const login = (extra = '') => {
          let here = '/';
          try { const page = (FRAMED ? window.top : window).location; here = page.pathname + page.search; } catch { /* another origin's frame */ }
          // Where they came from, for an account made now: the link's tag and the site before (signin.js).
          let from = '';
          try {
            const top = FRAMED ? window.top : window;
            from = arrivalQuery({ search: top.location.search, referrer: top.document?.referrer || '', host: top.location.hostname });
          } catch { /* another origin's frame */ }
          const query = [extra, from, here === '/' ? '' : `return=${encodeURIComponent(here)}`].filter(Boolean).join('&');
          return `/auth/login${query ? `?${query}` : ''}`;
        };
        // Nothing to say first: the provider's page now, and Back from it skips this one.
        if (skippable && straightToProvider()) {
          window.location.replace(login());
          return;
        }
        show(
          notice,
          el('h2', { text: t('kit.signin.title') }),
          message ? el('p', { class: 'kit-error', role: 'alert', text: message }) : null,
          el('a', { class: 'kit-btn kit-btn--primary kit-btn--block', href: login(), target: FRAMED ? '_top' : null, text: name ? t('kit.signin.with', { provider: name }) : t('kit.signin.submit') }),
          // Signing up is AuthKit's; an OIDC provider has its own, if it allows it.
          settings.provider === 'workos' ? signUpAt(login('signup=1')) : null);
        return;
      }
      const username = input({ id: 'kit-signin-username', name: 'username', autocomplete: 'username', required: true });
      const password = input({ id: 'kit-signin-password', name: 'password', type: 'password', autocomplete: 'current-password', required: true });
      const error = errorLine();
      showError(error, message);
      show(
        notice,
        el('h2', { text: t('kit.signin.title') }),
        form(async () => {
          try {
            const answer = await api.post('/api/auth/login', { username: username.value.trim(), password: password.value });
            password.value = '';
            if (answer?.two_factor_required) code(answer.challenge);
            else if (answer?.deletion_pending) takeBack(answer.ticket, answer.delete_after);
            else done(answer.user);
          } catch (err) {
            showError(error, errorMessage(err));
            password.select();
          }
        },
        labelled(t('kit.signin.username'), username),
        labelled(t('kit.signin.password'), password),
        error,
        submit(t('kit.signin.submit'))),
        el('div', { class: 'kit-signin__links' },
          // A forgotten password comes back by mail: without mail the link would never arrive.
          settings.mail ? el('button', { type: 'button', class: 'kit-link', text: t('kit.signin.forgotLink'), onClick: () => forgot(username.value) }) : null,
          settings.signup === 'open' ? el('button', { type: 'button', class: 'kit-link', text: t('kit.signin.signupLink'), onClick: () => signup() }) : null));
    }

    /**
     * «Create an account» at the provider. With the install's terms (`settings.terms`), the box to
     * accept them goes before it, and the button waits for it. The tick is posted to /auth/login,
     * which holds it on the server for the account made on return (the server's terms.js) and
     * answers the provider's address, opened from here: a form posted there would be redirected to
     * another site, which the pages' `form-action 'self'` stops; a link could be sent by anyone.
     * Without an answer, the provider's page all the same, and the terms are asked after it.
     */
    function signUpAt(href) {
      const link = () => el('a', { class: 'kit-btn kit-btn--block', href, target: FRAMED ? '_top' : null, text: t('kit.signin.signupLink') });
      const box = settings.terms ? termsBox(settings.terms, { id: 'kit-signin-terms', onChange: (ticked) => { make.disabled = !ticked; } }) : null;
      if (!box) return link();
      const make = el('button', { type: 'submit', class: 'kit-btn kit-btn--block', disabled: true, text: t('kit.signin.signupLink') });
      const node = el('form', { class: 'kit-stack kit-signin__signup', method: 'post', action: href }, box.node, make);
      node.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (!box.input.checked) return;
        make.disabled = true;
        const page = FRAMED ? window.top : window;
        try {
          const res = await fetch(href, {
            method: 'POST', credentials: 'same-origin', body: 'terms=1',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
          });
          const answer = res.ok ? await res.json() : null;
          if (typeof answer?.location !== 'string' || !/^https?:\/\//.test(answer.location)) throw new Error('no address');
          page.location.assign(answer.location);
        } catch {
          page.location.assign(href);
        }
      });
      return node;
    }

    /* ------------------------------ second step ------------------------------- */

    function code(challenge) {
      const field = input({ id: 'kit-signin-code', autocomplete: 'one-time-code', inputmode: 'text', maxlength: '12', required: true });
      const error = errorLine();
      show(
        el('h2', { text: t('kit.signin.code.title') }),
        el('p', { text: t('kit.signin.code.intro', { app: app.name }) }),
        form(async () => {
          try {
            const answer = await api.post('/api/auth/login/code', { challenge, code: field.value.trim() });
            if (answer?.deletion_pending) { takeBack(answer.ticket, answer.delete_after); return; }
            const left = answer?.recovery_codes_left;
            done(answer.user);
            // A recovery code: how many are left, before they run out.
            if (left != null) toast(t('kit.signin.code.recoveryLeft', { n: left }), { error: left <= 2, duration: 8000 });
          } catch (err) {
            // Too long on this card: the password again.
            if (err.code === 'challenge_expired' || err.code === 'challenge_invalid') main(errorMessage(err));
            else { showError(error, errorMessage(err)); field.select(); }
          }
        },
        labelled(t('kit.signin.code.label'), field),
        el('p', { class: 'kit-hint', text: t('kit.signin.code.hint') }),
        error,
        submit(t('kit.signin.code.submit'))),
        back());
    }

    /* ------------------------- an account going away ------------------------- */

    /**
     * Signed in to an account its owner asked to delete: when it goes, and
     * the button to take it back as it was. Leaving it, it goes on that day.
     */
    function takeBack(ticket, when) {
      // This card is the first one: leaving it for the usual one is someone choosing to, not a page
      // to skip (AuthKit, its session still open, would bring them straight back here).
      first = false;
      dropParam('account_deletion');
      dropParam('until');
      const error = errorLine();
      const date = when ? formatDateTime(when, { dateStyle: 'long' }) : '';
      show(
        el('h2', { text: date ? t('kit.signin.deletion.title', { date }) : t('kit.signin.deletion.titleSoon') }),
        el('p', { text: t('kit.signin.deletion.intro') }),
        form(async () => {
          try {
            const answer = await api.post('/api/auth/restore', { ticket });
            toast(t('kit.signin.deletion.restored'));
            done(answer.user);
          } catch (err) {
            // Too long on this card: signing in again gives another ticket.
            if (err.code === 'ticket_expired' || err.code === 'ticket_invalid') main(errorMessage(err));
            else showError(error, errorMessage(err));
          }
        },
        error,
        submit(t('kit.signin.deletion.restore'))),
        el('button', { type: 'button', class: 'kit-link', text: t('kit.signin.deletion.leave'), onClick: () => main() }));
    }

    /* --------------------------- forgotten password --------------------------- */

    function forgot(typed = '') {
      const login = input({ id: 'kit-signin-forgot', autocomplete: 'username', required: true, value: typed });
      const error = errorLine();
      const sent = el('p', { class: 'kit-signin__notice', role: 'status', text: t('kit.signin.forgot.sent'), hidden: true });
      show(
        el('h2', { text: t('kit.signin.forgot.title') }),
        el('p', { text: t('kit.signin.forgot.intro') }),
        // The same answer whether the account exists or not: it can't be used to find out.
        form(async () => {
          try {
            await api.post('/api/auth/forgot', { login: login.value.trim() });
            showError(error, '');
            sent.hidden = false;
          } catch (err) { showError(error, errorMessage(err)); }
        },
        labelled(t('kit.signin.forgot.login'), login),
        error, sent,
        submit(t('kit.signin.forgot.submit'))),
        back());
    }

    /** The mail's link: a new password, and the code too when the account has a second step. */
    function reset(token) {
      const password = input({ id: 'kit-signin-new', type: 'password', autocomplete: 'new-password', minlength: minimum, required: true });
      const codeField = input({ id: 'kit-signin-reset-code', autocomplete: 'one-time-code', maxlength: '12' });
      const codeRow = labelled(t('kit.signin.code.label'), codeField);
      codeRow.hidden = true;
      const error = errorLine();
      show(
        el('h2', { text: t('kit.signin.reset.title') }),
        form(async () => {
          try {
            const answer = await api.post('/api/auth/reset', {
              token, password: password.value, ...(codeRow.hidden ? {} : { code: codeField.value.trim() }),
            });
            dropParam('reset');
            done(answer?.user ?? (await api.get('/api/auth/me')).user);
          } catch (err) {
            if (err.code === 'two_factor_required') {
              // Whoever reads the mail isn't enough: the code of the app too.
              codeRow.hidden = false;
              codeField.required = true;
              codeField.focus();
            }
            showError(error, errorMessage(err));
          }
        },
        labelled(t('kit.signin.reset.password'), password),
        codeRow, error,
        submit(t('kit.signin.reset.submit'))),
        back());
    }

    /** An account of one's own: with an invitation the email is already known. */
    function signup(token = null) {
      const username = input({ id: 'kit-signup-username', autocomplete: 'username', required: true });
      const name = input({ id: 'kit-signup-name', autocomplete: 'name', autocapitalize: 'words', spellcheck: 'true' });
      const email = input({ id: 'kit-signup-email', type: 'email', autocomplete: 'email', required: !token });
      const password = input({ id: 'kit-signup-password', type: 'password', autocomplete: 'new-password', minlength: minimum, required: true });
      const error = errorLine();
      const create = submit(t('kit.signin.signup.submit'));
      // With the install's terms, the box to accept them, and the button waits for it.
      const box = settings.terms ? termsBox(settings.terms, { id: 'kit-signup-terms', onChange: (ticked) => { create.disabled = !ticked; } }) : null;
      if (box) create.disabled = true;
      show(
        el('h2', { text: t('kit.signin.signup.title') }),
        el('p', { text: t(token ? 'kit.signin.signup.invited' : settings.mail ? 'kit.signin.signup.open' : 'kit.signin.signup.openNoMail') }),
        form(async () => {
          if (box && !box.input.checked) return;
          try {
            const answer = await api.post('/api/auth/signup', {
              token: token || undefined, username: username.value.trim(), display_name: name.value.trim() || undefined,
              email: token ? undefined : email.value.trim(), password: password.value,
              ...(box ? { accept_terms: true } : {}),
            });
            dropParam('signup');
            done(answer?.user ?? (await api.get('/api/auth/me')).user);
          } catch (err) { showError(error, errorMessage(err)); }
        },
        labelled(t('kit.signin.username'), username),
        labelled(t('kit.signin.signup.name'), name),
        token ? null : labelled(t('kit.signin.signup.email'), email),
        labelled(t('kit.signin.password'), password),
        box?.node,
        error,
        create),
        back());
    }

    if (local && param('reset')) reset(param('reset'));
    else if (local && param('signup')) signup(param('signup'));
    // Back from the provider's page to an account waiting to be deleted.
    else if (param('account_deletion')) takeBack(param('account_deletion'), param('until'));
    else main(providerError());
  });
}

