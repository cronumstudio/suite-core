/**
 * Settings, the same in every app: a list of sections —on a phone, each one
 * a screen of its own— with what every account has (profile, language and
 * theme, password and sign-in, the AI where there is an MCP, notifications, plan, data, about) and
 * the app's own sections among them. Taken from Next's, on the suite's
 * routes: /api/me/*, /api/auth/*, /api/push/*.
 *
 *   openSettings({
 *     app: { id: 'notes', name: 'Notes', icon: '/icons/favicon.svg', tagline: tagline },
 *     user, config,                       // /api/auth/me's user, /api/auth/config
 *     live, updates,                      // from connectLive() and watchUpdates(), for About
 *     sections: [{ id: 'notes', label: sectionLabel, hint: …, iconName: 'notes', render: ({ close }) => node }],
 *     onUser: (user) => { state.user = user; },   // the account changed here
 *     onSignOut: () => signOut({ local }),
 *     applyTheme,                         // (theme) → paint it now
 *     setLanguage,                        // async (lang) → load the catalog and repaint the app
 *   });
 *
 * The profile is saved with PATCH /api/me (the app's: what it keeps of a
 * person, its preferences, is its own), with display_name, email, theme and
 * prefs.lang, as Next does.
 *
 * `shareNote`: what the app does with what the person shares with others when
 * their data or their account goes ("Your shared lists pass to…"), said in
 * Your data before they confirm.
 *
 * `plan`: true shows the plan and until when; `{ billing: true }` adds what
 * can be bought, "Upgrade" and "Change or cancel plan" where the server sells
 * (plan.js), and `hideCheckout: true` leaves those out again for a native
 * app's web view; `open()`, the app's own way to buy that a 402 met here
 * offers instead of the plan section (with hideCheckout, the only one);
 * `render(answer)` adds the app's own block. In a host that sells
 * (`app.host.billing`) every module's plan section sells too, as if it had
 * passed `{ billing: true }`: the plan is the host's, the same in all of them.
 *
 * Inside the suite's app on a phone (native.js) the plan is always shown as
 * `hideCheckout`, whatever the module passed: the stores' rules keep the web's
 * payments out of the app. Where the app sells (its 'purchase'), a plan's
 * barrier offers its store and the plan section has a way to it; where it
 * doesn't, only the reason. Notifications there are the app's: no Web Push,
 * and a way to the app's own settings.
 *
 * `standing`: the key, in the app's catalog, of the instruction to paste into
 * an assistant's own instructions. Your AI shows it, folded under the app's
 * name, with a way to copy it; in a host, one fold for each module in use. In
 * a host that builds one prompt for its modules (`/api/modules`' host
 * `aiInstruction`, createHost's), Your AI instead has a chip for each agent
 * with its steps (agents.js) and that prompt for the modules ticked, and each
 * module's `standingMore` under it.
 * `standingMore`: what goes under it, keys of the catalog (a paragraph each)
 * and pairs of keys (a line of a list: a label in bold, then its text).
 * `site`: the app's website, which About links to in a host.
 * `aboutExtra`: what the app is, under About (in a host, a section of its
 * own): `{ text, tips }`, keys of its catalog (a paragraph, a line for each
 * tip) drawn here as every module draws it; or a function that draws it.
 * `describeData(tables)`: what a copy holds, or an account has, in words;
 * `summaryOf(parts)` joins its parts as every module does.
 *
 * In a host (Cronum Work) Settings are one for the whole app, the same list
 * in every module: the account's sections, a group for each module in use and
 * the host's last (hostSections below). The module open draws its own; another
 * module's are named from the host's list and drawn there (`?settings=`,
 * settingsAsked()). About is the whole app's there: a card for the host and
 * one for each module, with its version.
 *
 * The list folds by group, one open at a time, so it stays short: the group
 * of the section open, or none on a phone until one is chosen.
 *
 * Without a signal (settings-queue.js `connection`): Settings are drawn from the install's
 * config of last time, kept on this device, so a module of a host still shows the host's list.
 * A preference (the theme, the language, the look, the name, the modules in use and their
 * order, the calendar) is applied here at once and sent when the server answers again. What
 * only the server knows (the password and sign-in, Your AI, notifications, the plan, the
 * sessions) says it needs a connection instead, and what can't wait for one (the email,
 * your data, deleting the account) is turned off until it comes back.
 */
import { el, clear, append } from './dom.js';
import { t, formatDateTime, currentLanguage, listFormat, shareLanguage, dateFormat } from './i18n.js';
import { api, errorMessage, Offline, ApiError } from './api.js';
import { at, BASE, FRAMED, SETTINGS_SHOWN_EVENT, SETTINGS_GOTO_EVENT, LOOKS, applyLook, installed, installedAlone } from './base.js';
import { icon } from './icons.js';
import { toast, field, revealable, segmented, switchRow, confirmDialog, openDialog, signature, copyText, holdBack, slideHidden, slidingDetails, menu, backLayer, offlineNotice } from './ui.js';
import { makeDraggable } from './drag.js';
import { planPayments, offerPlan, storePurchase, PLAN_EVENT } from './plan.js';
import { inApp, can, onNative, lastNative, openAppSettings, nativeInfo, openExternal, aloneAddress, openAddress } from './native.js';
import { hostWorker, workerRegistration, noticesToRenew, noticesRenewed } from './worker.js';
import { devicePushSubscription, ensureSubscription, pushSupport, noticesOnHere, markNoticesOff } from './push.js';
import { markOwned, workRegistry } from './mount.js';
import { openInWork } from './links.js';
import { leave } from './signin.js';
import { celebratePrefs, setCelebratePref, celebrate } from './celebrate.js';
import { connection, save, noSignal } from './settings-queue.js';

/**
 * What only Your AI's agents and prompt (agents.js) and Settings › Plan's usage (usage-view.js)
 * draw, asked for when those are, once per page: Settings open without them.
 * Both stay in the worker's kit (sw-core.js), so without a signal they still come. One
 * that couldn't be had is asked for again the next time.
 */
const later = (load) => {
  let asked = null;
  return () => (asked ||= load().catch((err) => { asked = null; throw err; }));
};
const agentsCode = later(() => import('./agents.js'));
const usageCode = later(() => import('./usage-view.js'));

const LANGUAGE_NAMES = { en: 'English', es: 'Español', fr: 'Français', de: 'Deutsch', it: 'Italiano' };

const block = (title, ...children) => el('section', { class: 'kit-settings__block' },
  title ? el('h3', { text: title }) : null, ...children);
const hint = (text) => el('p', { class: 'kit-hint', text });
const row = (...children) => el('div', { class: 'kit-row' }, ...children);
const button = (text, onClick, kind = '') => el('button', {
  type: 'button', class: `kit-btn kit-btn--small${kind ? ` kit-btn--${kind}` : ''}`, text, onClick,
});
const showError = (err) => toast(errorMessage(err), { error: true });
const input = (props) => el('input', { class: 'kit-input', ...props });

/**
 * What an app says it is (`aboutExtra`): `{ text, tips }`, keys of its catalog, a paragraph and a
 * line for each tip; or the app's own function, for one with more to show there.
 */
function aboutOf(extra) {
  if (typeof extra === 'function') return extra();
  return block(null, el('p', { text: t(extra.text) }),
    el('ul', { class: 'kit-hint' }, (extra.tips || []).map((key) => el('li', { text: t(key) }))));
}

/**
 * What a copy brings, or what an account has, in words, from its parts ("3 lists", "10 tasks"),
 * joined as the language joins quantities ("2 projects and 9 tasks"): the same in every module.
 * A part that is nothing (a count left out when there is none) is left out.
 */
export const summaryOf = (parts) => listFormat({ style: 'short', type: 'unit' }).format(parts.filter(Boolean));

/** A section's id, as `?settings=` names it (host.js moduleSettings). */
const SECTION_ID = /^[a-z][a-z0-9-]{0,40}$/;

/**
 * The modules or the calendar turned on or off: this page's rail and Linked rows ask again
 * (shell.js, links.js), and so does the page that frames it, when one does (Cronum Work's shell
 * with a module in a frame). `answer` is what the modules are now, as GET /api/modules says them:
 * the server's, or this device's own while there is no signal (the change kept for later), in the
 * event's `detail.answer`, so a rail follows at once without asking, as the theme does (it waited
 * for the signal to come back).
 */
function modulesChanged(answer = null) {
  const detail = answer && Array.isArray(answer.modules) ? { answer } : null;
  document.dispatchEvent(new CustomEvent('kit-modules', { detail }));
  if (!FRAMED) return;
  try {
    window.parent.document.dispatchEvent(new window.parent.CustomEvent('kit-modules', { detail }));
  } catch { /* the page that framed it went */ }
}

/**
 * How this device installs a web app, for Settings › Modules' steps: 'ios' (an iPhone or an iPad,
 * the suite's app on one too: Share › Add to Home Screen), 'android', 'mac-safari' (File › Add to
 * Dock), 'firefox' (on a computer it installs none) or 'desktop' (the install button of the address
 * bar, Chrome's and Edge's).
 */
export function installKind(win = globalThis.window) {
  const native = nativeInfo(win)?.platform;
  if (native === 'ios' || native === 'android') return native;
  const nav = win?.navigator || {};
  const agent = String(nav.userAgent || '');
  // iPadOS says it is a Mac; a Mac with a touch screen is an iPad.
  if (/iPhone|iPad|iPod/.test(agent) || (/Macintosh/.test(agent) && nav.maxTouchPoints > 1)) return 'ios';
  if (/Android/.test(agent)) return 'android';
  if (/Firefox\//.test(agent)) return 'firefox';
  if (/Macintosh/.test(agent) && /Version\/[\d.]+.*Safari\//.test(agent) && !/Chrome|Chromium|Edg\//.test(agent)) return 'mac-safari';
  return 'desktop';
}

/** The host's last answer of its modules that the frame keeps (shell.js RAIL_KEY), or none. */
function hostModulesKept() {
  try {
    const kept = JSON.parse(localStorage.getItem('host.modules') || 'null');
    return Array.isArray(kept?.modules) ? kept : { modules: [] };
  } catch {
    return { modules: [] };   // private mode, or not JSON
  }
}

/**
 * Another module's words, for naming its sections of Settings here: its catalog in `lang`
 * (`/<module>/i18n/<lang>.json`), asked for once per page and kept. → the words; undefined while
 * they are on their way (`then` is called once when they come, however many times the same
 * function asked); null when they couldn't be had, which stays so until Settings open again
 * (forgetMissingCatalogs): a list painted again while one fails doesn't ask for it again.
 */
const moduleCatalogs = new Map();
const catalogWaiters = new Map();
function moduleWords(m, lang, then) {
  const key = `${m.mount}:${lang}`;
  const known = moduleCatalogs.get(key);
  if (known instanceof Promise) {
    if (then) catalogWaiters.get(key)?.add(then);
    return undefined;
  }
  if (known !== undefined) return known;
  const waiters = new Set(then ? [then] : []);
  catalogWaiters.set(key, waiters);
  const asking = fetch(`${m.path}i18n/${lang}.json`, { credentials: 'same-origin' })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null)
    .then((words) => {
      moduleCatalogs.set(key, words && typeof words === 'object' ? words : null);
      catalogWaiters.delete(key);
      // One that fails doesn't keep the words from the others.
      for (const waiter of waiters) {
        try { waiter(); } catch (err) { queueMicrotask(() => { throw err; }); }
      }
    });
  moduleCatalogs.set(key, asking);
  return undefined;
}
/** The catalogs that couldn't be had, asked for again: as Settings open. */
function forgetMissingCatalogs() {
  for (const [key, words] of moduleCatalogs) if (words === null) moduleCatalogs.delete(key);
}

/**
 * The install's config for Settings (/api/auth/config): the one given, kept on this device for
 * this app's path, or without one (offline, the request found no signal) the one of last time,
 * so a module of a host doesn't draw itself as an app on its own. → the config, `{}` without any.
 */
export function settingsConfig(given, base = BASE) {
  const key = `suite.settings.config:${base}`;
  if (given && typeof given === 'object' && given.app) {
    try { localStorage.setItem(key, JSON.stringify(given)); } catch { /* private mode, or full */ }
    return given;
  }
  try {
    const kept = JSON.parse(localStorage.getItem(key) || 'null');
    if (kept && typeof kept === 'object' && kept.app) return kept;
  } catch { /* private mode, or not JSON */ }
  return given && typeof given === 'object' ? given : {};
}

/**
 * The section of Settings this page was opened for (`?settings=<id>`): another module's Settings
 * sent the person here, to one of this module's sections. Taken off the address, so going back or
 * reloading doesn't open Settings again. A module opens its Settings on it once it has started:
 *
 *   const asked = settingsAsked();
 *   if (asked) settings(asked);
 */
export function settingsAsked(win = globalThis.window) {
  try {
    const url = new URL(win.location.href);
    const id = url.searchParams.get('settings');
    if (id === null) return null;
    url.searchParams.delete('settings');
    win.history.replaceState(win.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    return SECTION_ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * Opens Settings over the app. Returns { close, show(sectionId) }.
 */
export function openSettings(options) {
  const {
    app, sections = [], onSignOut = null, root = document.body, start = null,
  } = options;
  const config = settingsConfig(options.config);
  const state = { user: options.user };
  const setUser = (user) => {
    state.user = user;
    options.onUser?.(user);
  };
  const provider = state.user?.auth_provider || config.provider || 'local';
  const local = provider === 'local';
  const modules = config.app?.modules || {};
  // A module of a host (Cronum Work): the person chooses which modules they use.
  const host = config.app?.host || null;
  // Deleting one's own account: how many days it waits before it goes (none: the install doesn't offer it).
  const deletionDays = config.deletion_days ?? null;
  // Its login is shared with other apps: whether it goes too is the person's to say, when they use one.
  const deletionIdentity = config.deletion_identity === true;
  // What the plan section sells (plan.js): only when the app asks for it, or in a host when the host
  // sells (the same in every module), and the server doesn't say it can't.
  const planOptions = options.plan && typeof options.plan === 'object' ? options.plan : {};
  const selling = (planOptions.billing === true || host?.billing === true) && modules.billing !== false;
  // Inside the suite's app the web's checkout never shows (the stores' rules), whatever the module passed.
  const inTheApp = inApp();
  const hideCheckout = planOptions.hideCheckout === true || inTheApp;
  // The app's own store, where the app sells and so does this install (STORE_BILLING): its way to buy here.
  const store = inTheApp && can('purchase') && (modules.stores === true || host?.stores === true)
    && Boolean(options.plan || host?.plans) && modules.billing !== false;
  // Where it sells, a plan's barrier met here offers a way to buy: the app's own (`plan.open`, a native
  // app's store) when it gives one, else the plan section, unless that sells nothing here (hideCheckout).
  // Inside the suite's app, its store, or only the reason. Elsewhere a notice, as always.
  const openPlan = inTheApp ? (store ? () => storePurchase() : null)
    : !selling ? null
      : typeof planOptions.open === 'function' ? planOptions.open
        : hideCheckout ? null : () => show('plan');
  // A request that found no signal says so by what the sections show (needsServer, needsConnection), not a toast.
  const fail = (err) => {
    if (noSignal(err)) { goOffline(); return; }
    if (!(openPlan && offerPlan(err, { open: openPlan }))) showError(err);
  };
  // A preference sent, or kept for when the server answers (settings-queue.js): `{ answer }` or
  // `{ queued }`, and kept it says so.
  const keep = async (method, path, body, { root: atRoot = false } = {}) => {
    const done = await save(method, path, body, { root: atRoot, user: state.user?.id ?? null });
    if (done.queued) {
      goOffline();
      toast(t('kit.offline.queued'));
    }
    return done;
  };
  // What Settings listens to while it is open, let go when it closes.
  const cleanups = [];
  // The host's modules, with the ones this person uses (GET /api/modules): the last answer the
  // frame kept (shell.js), at once, and the server's when it comes. With them, what the host is
  // (its name and icon, for About).
  const kept = host ? hostModulesKept() : { modules: [] };
  let inUse = kept.modules;
  let hostInfo = kept.host || {};
  // How an assistant gets the host's tools ('door': some on demand; 'all'), when the host keeps some on demand.
  let aiTools = kept.ai_tools || null;
  // This module installed as an app of its own (shell.js): its Settings are its own and the
  // account's, without the host's other modules nor the choice of them.
  const alone = () => Boolean(host) && installedAlone(hostInfo, { embedded: Boolean(workRegistry()) });
  // What is drawn from the modules in use, drawn again when the server's answer comes.
  const onModules = [];
  let closed = false;
  forgetMissingCatalogs();
  // Another module's words came (moduleWords): the list painted again once, for all that came together.
  let repaintAsked = false;
  const wordsCame = () => {
    if (closed || repaintAsked) return;
    repaintAsked = true;
    queueMicrotask(() => {
      repaintAsked = false;
      if (!closed) repaint();
    });
  };
  // A painting function called only while Settings are open, the same one each time for the same
  // function: moduleWords calls it once however often it is asked.
  const guarded = new WeakMap();
  const whileOpen = (fn) => {
    if (!guarded.has(fn)) guarded.set(fn, () => { if (!closed) fn(); });
    return guarded.get(fn);
  };

  /* ---------------------------- without a signal ---------------------------- */

  // Whether the server answers, for these Settings: not when the browser says so, nor once one of
  // their requests found no signal, until settings-queue.js hears it again. Their own, from when
  // they open: what another page found long ago says nothing of now.
  let offline = globalThis.navigator?.onLine === false;
  const offlineWatch = new Set();
  const setOffline = (now) => {
    if (closed || now === offline) return;
    offline = now;
    for (const fn of [...offlineWatch]) fn(now);
  };
  function goOffline() {
    setOffline(true);
    connection.noted();
  }
  cleanups.push(connection.on((off) => { if (!off || globalThis.navigator?.onLine === false) setOffline(off); }));
  const watchOffline = (paint) => {
    paint(offline);
    offlineWatch.add(paint);
    cleanups.push(() => offlineWatch.delete(paint));
  };

  /**
   * A section only the server can draw: built while it answers. Without a signal, a notice that
   * it needs a connection in its place, and the section built again, fresh, once it comes back.
   */
  function needsServer(render) {
    const box = el('div', {});
    let drawn = null;   // what the box holds: the section (true) or the notice (false)
    const paint = (off) => {
      if (closed || drawn === !off) return;
      drawn = !off;
      if (off) {
        clear(box).append(offlineNotice({ className: 'kit-settings__offline' }));
      } else {
        append(clear(box), render());
      }
    };
    watchOffline(paint);
    return box;
  }

  /**
   * What can't be done without the server (the email, your data, deleting the account): off while
   * there is no signal, saying why, and on again when it comes back.
   */
  function needsConnection(...children) {
    const why = el('p', { class: 'kit-hint kit-settings__offline-hint', role: 'status', text: t('kit.offline.actions') });
    const set = append(el('fieldset', { class: 'kit-settings__online' }, why), children);
    const paint = (off) => {
      set.disabled = off;
      why.hidden = !off;
      // A link (the export) isn't a control: out of reach too while off.
      for (const a of set.querySelectorAll('a')) {
        if (off) { a.setAttribute('aria-disabled', 'true'); a.setAttribute('tabindex', '-1'); }
        else { a.removeAttribute('aria-disabled'); a.removeAttribute('tabindex'); }
      }
    };
    watchOffline(paint);
    return set;
  }

  /* -------------------------------- sections -------------------------------- */

  // What every account has, each section in the group it is given. In a host (Cronum Work) these
  // are the same in every module: notices and the plan are the host's to say, not each module's.
  const profileSection = (group) => ({ group, id: 'profile', iconName: 'user', label: t('kit.profile.title'),
    hint: () => [state.user?.display_name, state.user?.email].filter(Boolean).join(' · '), render: () => profile() });
  // The password and two-step verification are the account's, next to who it is.
  const securitySection = (group) => ({ group, id: 'security', iconName: 'shield', label: t('kit.security.title'),
    hint: () => t(local || provider === 'workos' ? 'kit.security.hint' : 'kit.security.hintProvider'), render: () => needsServer(security) });
  const appearanceSection = (group) => ({ group, id: 'appearance', iconName: 'globe', label: t('kit.appearance.title'),
    hint: () => `${LANGUAGE_NAMES[currentLanguage()] || currentLanguage()} · ${t(`kit.appearance.theme.${state.user?.theme || 'system'}`)}`,
    render: () => appearance() });
  // The plan is the account's: what it is and what it includes, with the account's other things.
  const planSection = (group) => (options.plan || host?.plans ? { group, id: 'plan', iconName: 'card', label: t('kit.plan.title'),
    hint: () => t('kit.plan.hint'), render: () => needsServer(plan) } : null);
  // The affiliates' panel (/afiliados, affiliates.js), where the program is on: a page of the server's,
  // as Administration is. Never inside the suite's app on a phone: no rewards nor prices there (the
  // stores' rules, Apple's 3.1), so it is left out of the list, not hidden behind a tap.
  const recommendSection = (group) => ((host ? host.recommend === true : modules.recommend === true) && !inApp()
    ? { group, id: 'recommend', iconName: 'star', label: t('kit.recommend.title', { app: host?.name || app.name }),
      hint: () => t('kit.recommend.hint'), href: '/afiliados' } : null);
  // Only where there is an AI connector to set up; a server from before the flag says nothing and keeps it.
  const aiSection = (group) => (modules.mcp !== false ? { group, id: 'ai', iconName: 'spark', label: t('kit.ai.title'),
    hint: () => t('kit.ai.hint'), render: () => needsServer(ai) } : null);
  const notificationsSection = (group) => (options.push || host?.push ? { group, id: 'notifications', iconName: 'bell', label: t('kit.notifications.title'),
    hint: () => t('kit.notifications.hint'), render: () => needsServer(notifications) } : null);
  // The devices and browsers signed in to the account.
  const sessionsSection = (group) => ({ group, id: 'sessions', iconName: 'device', label: t('kit.security.sessions'),
    hint: () => t('kit.sessions.hint'), render: () => needsServer(sessionsBlock) });
  /** An app on its own: the account's sections, then what it connects to. */
  const common = () => [
    profileSection(t('kit.settings.groups.account')),
    securitySection(t('kit.settings.groups.account')),
    appearanceSection(t('kit.settings.groups.account')),
    planSection(t('kit.settings.groups.account')),
    recommendSection(t('kit.settings.groups.account')),
    aiSection(t('kit.settings.groups.connections')),
    notificationsSection(t('kit.settings.groups.connections')),
    sessionsSection(t('kit.settings.groups.connections')),
  ];
  const own = (group) => sections.map((section) => ({ group, ...section, hint: typeof section.hint === 'function' ? section.hint : () => section.hint || '' }));
  const admin = (group) => (state.user?.role === 'admin'
    ? { group, id: 'admin', iconName: 'shield', label: t('kit.admin.title'), hint: () => t('kit.admin.hint'), href: '/admin' } : null);

  /** An app on its own: the account's sections, then the app's, its data, administration and about. */
  const appSections = () => [
    ...common(),
    ...own(app.name),
    modules.data || deletionDays != null
      ? { group: app.name, id: 'data', iconName: 'box', label: t('kit.data.title'), hint: () => t(modules.data ? 'kit.data.hint' : 'kit.data.hintDelete'), render: () => needsConnection(data()) }
      : null,
    admin(app.name),
    { group: app.name, id: 'about', iconName: 'info', label: t('kit.about.title', { app: app.name }), hint: () => t('kit.about.hint', { app: app.name }), render: () => about() },
  ];

  /**
   * A module of a host: one Settings for the whole app, the same list in every module. First the
   * host's group, the whole app's: the language, the modules in use, the daily summary, the
   * calendar, the notices, the AI and administration. Then a group for each module the person
   * uses, in their order, with that module's own sections and its data; then the account's,
   * deleting it (every module's) last; and about the whole app on its own, at the foot. This module
   * draws its own sections here; another's are named here and drawn in that module (goTo).
   */
  const hostSections = () => [
    appearanceSection(host.name),
    !alone() ? { group: host.name, id: 'modules', iconName: 'grid', label: t('kit.modules.title'),
      hint: () => inUse.filter((m) => m.active && !m.door).map((m) => m.name).join(' · ') || t('kit.modules.hint'), render: () => moduleChoice() } : null,
    // The host's daily summary (host.js `day`), where it sends notices: the whole app's, not a module's.
    host.day && host.push && !alone() ? { group: host.name, id: 'day', iconName: 'sun', label: t('kit.day.title'),
      hint: () => t('kit.day.hint'), render: () => needsServer(daySummary) } : null,
    // The host's example to try it with (host.js `sampleData`, sample-data.js): added and taken away here.
    host.sampleData && !alone() ? { group: host.name, id: 'sample-data', iconName: 'list-todo', label: t('kit.sample.title'),
      hint: () => t('kit.sample.hint'), render: () => needsServer(sampleSection) } : null,
    // The host's calendar (host.js `calendar`): which modules show on it and, where the host has
    // one, its link for the person's own calendar app (`calendarFeed`). The whole app's.
    (host.calendarModules || host.calendarFeed) && !alone() ? { group: host.name, id: 'calendar-feed', iconName: 'calendar',
      label: t('kit.calendar.title'), hint: () => t(host.calendarFeed ? 'kit.calendar.hintFeed' : 'kit.calendar.hint'),
      render: () => needsServer(calendarSection) } : null,
    notificationsSection(host.name),
    aiSection(host.name),
    admin(host.name),
    ...modulesHere().flatMap((m) => (m.mount === host.mount ? thisModule() : otherModule(m))),
    profileSection(t('kit.settings.groups.account')),
    securitySection(t('kit.settings.groups.account')),
    sessionsSection(t('kit.settings.groups.account')),
    planSection(t('kit.settings.groups.account')),
    recommendSection(t('kit.settings.groups.account')),
    deletionDays != null ? { group: t('kit.settings.groups.account'), id: 'account', iconName: 'trash', label: t('kit.data.deleteTitle'),
      hint: () => t('kit.settings.accountHint', { app: host.name }), render: () => needsConnection(data({ module: false })) } : null,
    // A group of its own name: the list shows it as one row, at the foot, under no other.
    { group: t('kit.about.title', { app: host.name }), id: 'about', iconName: 'info', label: t('kit.about.title', { app: host.name }), hint: () => t('kit.about.hostHint'), render: () => about() },
  ];

  /**
   * The host's modules this person uses, in the host's order, and always the one open here: only it,
   * installed alone. A door on the rail (host.js `doors`, Croc) has no group of its own.
   */
  function modulesHere() {
    if (alone()) return [inUse.find((m) => m.mount === host.mount) || { mount: host.mount }];
    const shown = inUse.filter((m) => (m.active && !m.door) || m.mount === host.mount);
    return shown.some((m) => m.mount === host.mount) ? shown : [{ mount: host.mount }];
  }

  /**
   * This module's group: its sections, drawn here, and its data. What it is is out of the list (About
   * has its card) and opened from there.
   */
  const thisModule = () => [
    ...own(app.name),
    modules.data ? { group: app.name, id: 'data', iconName: 'box', label: t('kit.data.title'),
      hint: () => t('kit.settings.dataHint', { app: app.name }), render: () => needsConnection(data({ account: false })) } : null,
    options.aboutExtra ? { group: app.name, id: 'about-extra', iconName: 'info', label: t('kit.about.title', { app: app.name }), unlisted: true,
      hint: () => t('kit.settings.moduleAboutHint', { app: app.name }), render: () => [aboutOf(options.aboutExtra)] } : null,
  ];

  /**
   * Another module's group: its sections as the host lists them (host.js moduleSettings), named
   * in this language from its own catalog. Choosing one goes there, with Settings open on it.
   */
  function otherModule(m) {
    const declared = m.settings;
    if (!declared || !m.path) return [];
    const words = moduleWords(m, currentLanguage(), wordsCame);
    if (words === undefined) return [];   // on its way: painted when it comes
    const go = (id, iconName, label, text = '') => ({
      group: m.name, id: `${m.mount}:${id}`, iconName, label, hint: () => text, go: () => goTo(m, id),
    });
    // Without its words (offline, say), one way into its Settings all the same.
    if (words === null) {
      const first = declared.sections[0]?.id || (declared.data ? 'data' : null);
      return first ? [go(first, 'sliders', t('kit.settings.moduleOpen', { app: m.name }))] : [];
    }
    const say = (key) => (key && typeof words[key] === 'string' ? words[key] : '');
    // Its instruction is in Your AI, and what it is in About's card: there they are opened from.
    return [
      ...declared.sections.filter((s) => say(s.label)).map((s) => go(s.id, s.icon || 'sliders', say(s.label), say(s.hint))),
      declared.data ? go('data', 'box', t('kit.data.title'), t('kit.settings.dataHint', { app: m.name })) : null,
    ];
  }

  /**
   * To another module's section: there, with Settings open on it (`?settings=`, settingsAsked()).
   * In a frame of a host's page, that page opens it in the frame that shows that module, if
   * one does (`kit:settings-goto`), so the page stays; otherwise the whole window goes. In Work's
   * shell, the same event on this window: the shell opens it in that module's window, and the page
   * stays.
   */
  function goTo(m, id) {
    const address = `${m.path}?settings=${encodeURIComponent(id)}`;
    if (FRAMED) {
      const detail = { mount: m.mount, start: id, source: window, handled: false };
      close();
      try {
        window.parent.dispatchEvent(new window.parent.CustomEvent(SETTINGS_GOTO_EVENT, { detail }));
      } catch { /* the view went */ }
      if (!detail.handled) window.top.location.assign(address);
      return;
    }
    if (workRegistry()) {
      const detail = { mount: m.mount, start: id, source: window, handled: false };
      close();
      window.dispatchEvent(new CustomEvent(SETTINGS_GOTO_EVENT, { detail }));
      if (detail.handled) return;
    }
    window.location.assign(address);
  }

  const sectionsNow = () => (host ? hostSections() : appSections()).filter(Boolean);
  let all = sectionsNow();
  /** The list again, with what is known now: the modules in use, another module's words. */
  function repaint() {
    all = sectionsNow();
    paintList();
    // The groups that came in above may have pushed the open section out of sight.
    reveal();
  }
  if (host) {
    // Asked as Settings open: without a signal, that is how they know at once (goOffline).
    fetch('/api/modules', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : null), () => { goOffline(); return null; })
      .then((answer) => {
        if (closed || !Array.isArray(answer?.modules)) return;
        inUse = answer.modules;
        hostInfo = answer.host || hostInfo;
        aiTools = answer.ai_tools || null;
        repaint();
        for (const paint of onModules) paint();
      })
      .catch(() => { /* offline: the modules of last time */ });
  }

  /* ---------------------------------- frame --------------------------------- */

  const list = el('nav', { class: 'kit-settings__list', 'aria-label': t('kit.settings.title') });
  const page = el('div', { class: 'kit-settings__page', tabindex: '-1' });
  const frame = el('div', { class: 'kit-settings' }, el('div', { class: 'kit-settings__grid' }, list, page));
  const title = el('h1', { class: 'kit-settings-page__title', text: t('kit.settings.title') });
  const backButton = el('button', { type: 'button', class: 'kit-icon-btn', 'aria-label': t('kit.back'), onClick: () => back() }, icon('back'));
  const scroller = el('div', { class: 'kit-settings-page__body' }, frame);
  const overlay = el('div', { class: 'kit-settings-page', role: 'dialog', 'aria-modal': 'true', 'aria-label': t('kit.settings.title') },
    el('header', { class: 'kit-settings-page__bar' }, backButton, title), scroller);
  // In Work's shell they are the whole app's, over every window, whatever `root` the module gave: a
  // window keeps what it holds inside it (windows.css `contain`). On the page's body it says whose it
  // is, so the module's sheet reaches it (mount.js).
  const place = workRegistry() ? document.body : root;
  place.append(place === document.body ? markOwned(overlay) : overlay);
  // A swipe from the screen's start edge goes back as the bar's ← does: to the list, then out (shell.js).
  // The screen follows the finger: a section on a phone uncovers the list beneath it, where the
  // page had scrolled to; the list, or Settings beside a section, uncovers the app.
  cleanups.push(holdBack(overlay, () => back(), () => (!wide() && frame.hasAttribute('data-open') ? {
    moving: page,
    under: list,
    show: (on) => {
      frame.toggleAttribute('data-swipe', on);
      list.style.top = on ? `${scroller.scrollTop}px` : '';
      // As tall as the screen at least: a short section would show the list under its foot.
      page.style.minHeight = on ? `${scroller.scrollTop + scroller.clientHeight}px` : '';
    },
  } : { moving: overlay })));
  // In a frame of a host's page, that page gives this module's section the whole space while they are open.
  const shown = (open) => {
    if (!FRAMED) return;
    try {
      window.parent.dispatchEvent(new window.parent.CustomEvent(SETTINGS_SHOWN_EVENT, { detail: { open, source: window } }));
    } catch { /* the view went */ }
  };
  shown(true);
  // In Work's shell the system's Back closes them as their ← does: on a phone from a section to the
  // list, then out. With no entry of their own in the history, Android's Back changed the window
  // under them, or left the app.
  const layer = workRegistry() ? backLayer(() => {
    const stays = !wide() && frame.hasAttribute('data-open');
    back();
    return stays ? 'stay' : null;
  }) : null;

  const items = new Map();
  // Each group's heading and what it folds, by its name, to slide one open and the other shut.
  const folders = new Map();
  const built = new Map();
  let current = null;
  // The group unfolded in the list, by its name: one at a time.
  let unfolded = null;
  const wide = () => frame.clientWidth >= 720;

  /**
   * The list, folded by group: a group's heading unfolds it and folds the one that was open, or
   * folds it again, both sliding (unfold). A group with one section is that section's way in, with
   * no fold of its own. Sections marked `unlisted` are opened from another one, never from the list.
   */
  function paintList() {
    clear(list);
    items.clear();
    folders.clear();
    const groups = [];
    for (const section of all.filter((s) => !s.unlisted)) {
      const last = groups.at(-1);
      if (last?.name === section.group) last.sections.push(section);
      else groups.push({ name: section.group, sections: [section] });
    }
    for (const { name, sections } of groups) {
      if (sections.length === 1) {
        const [section] = sections;
        const heading = el('button', {
          type: 'button', class: 'kit-settings__group', 'aria-current': section.id === current ? 'page' : null,
          onClick: () => (section.go ? section.go() : show(section.id)),
        }, el('span', { class: 'kit-settings__group-name', text: name }), icon('chevron', { className: 'kit-settings__fold' }));
        items.set(section.id, heading);
        list.append(heading);
        continue;
      }
      const open = name === unfolded;
      const folder = el('div', { class: 'kit-settings__folder', role: 'group', 'aria-label': name, hidden: !open });
      const heading = el('button', {
        type: 'button', class: 'kit-settings__group', 'aria-expanded': String(open),
        onClick: () => unfold(unfolded === name ? null : name),
      }, el('span', { class: 'kit-settings__group-name', text: name }), icon('chevron', { className: 'kit-settings__fold' }));
      for (const section of sections) {
        const props = { class: 'kit-settings__item', 'aria-current': section.id === current ? 'page' : null };
        const content = [
          el('span', { class: 'kit-settings__icon' }, icon(section.iconName || 'sliders')),
          el('span', { class: 'kit-settings__text' }, el('span', { class: 'kit-settings__label', text: section.label }), el('small', { text: section.hint() })),
          icon(section.href ? 'external' : 'chevron', { className: 'kit-settings__chevron' }),
        ];
        // Administration is a page of the server's: without a signal, said here instead of a browser's error.
        const item = section.href
          ? el('a', {
            ...props, href: section.href, target: '_blank', rel: 'noopener',
            onClick: (ev) => { if (offline) { ev.preventDefault(); toast(t('kit.offline.server')); } },
          }, content)
          : el('button', { ...props, type: 'button', onClick: () => (section.go ? section.go() : show(section.id)) }, content);
        items.set(section.id, item);
        folder.append(item);
      }
      folders.set(name, { heading, folder });
      list.append(heading, folder);
    }
  }

  /** Unfolds the group of that name (null: none), sliding it open and the one that was open shut. */
  function unfold(name) {
    unfolded = name;
    return Promise.all([...folders].map(([group, { heading, folder }]) => {
      heading.setAttribute('aria-expanded', String(group === name));
      return slideHidden(folder, group !== name);
    }));
  }

  /**
   * Opens a section: built the first time and kept, so what was typed survives a visit to another.
   * → whether there was one of that id to open here.
   */
  function show(id) {
    const section = all.find((s) => s.id === id && !s.href && !s.go);
    if (!section) return false;
    current = id;
    if (!built.has(id)) built.set(id, el('div', {}, el('h2', { text: section.label }), section.render({ close, watchOffline })));
    clear(page).append(built.get(id));
    frame.setAttribute('data-open', '');
    // Its group unfolds in the list, folding the one that was open; one opened from another stays as it was.
    if (!section.unlisted && unfolded !== section.group) unfold(section.group).then(reveal);
    for (const [key, item] of items) {
      if (key === id) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    }
    reveal();
    title.textContent = wide() ? t('kit.settings.title') : section.label;
    // Side by side the section scrolls on its own; on a phone the whole page does.
    page.scrollTop = 0;
    if (!wide()) scroller.scrollTop = 0;
    page.focus({ preventScroll: true });
    return true;
  }

  /**
   * Beside the list, the section open is in sight in it: one far down, reached from another
   * module's Settings, would otherwise be open with nothing in the list saying which. Only the
   * list scrolls, never the page around it (a frame's view).
   */
  function reveal() {
    const item = current && items.get(current);
    if (!item || !wide() || typeof item.getBoundingClientRect !== 'function') return;
    const box = list.getBoundingClientRect();
    const at = item.getBoundingClientRect();
    if (at.top >= box.top && at.bottom <= box.bottom) return;
    list.scrollTop += at.top - box.top - Math.max(0, (box.height - at.height) / 2);
  }

  /** Back: from a section to the list on a phone; out of Settings otherwise. */
  function back() {
    if (!wide() && frame.hasAttribute('data-open')) {
      frame.removeAttribute('data-open');
      title.textContent = t('kit.settings.title');
      paintList();
      return;
    }
    close();
  }

  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    for (const cleanup of cleanups.splice(0)) cleanup();
    overlay.remove();
    layer?.close();
    shown(false);
    options.onClose?.();
  }
  // Escape is the top dialog's alone: one opened over Settings (a confirmation, a form) closes and
  // Settings stay. The key reaches the page before the browser closes that dialog, so it is still open.
  const onKey = (ev) => {
    if (ev.key !== 'Escape' || ev.defaultPrevented || document.querySelector('dialog[open]')) return;
    back();
  };
  document.addEventListener('keydown', onKey);

  paintList();
  // On a computer a section is always open beside the list: the one asked for, if it is here.
  if (!(start && show(start)) && wide()) show('profile');

  /* --------------------------------- profile -------------------------------- */

  function profile() {
    const name = input({ id: 'kit-profile-name', autocomplete: 'name', maxlength: '60', value: state.user?.display_name || '' });
    const saveName = button(t('kit.save'), async () => {
      const displayName = name.value.trim();
      try {
        const { answer, queued } = await keep('PATCH', '/api/me', { display_name: displayName });
        // Kept for later: this device shows it already.
        setUser(queued ? { ...state.user, display_name: displayName } : answer.user);
        if (!queued) toast(t('kit.saved'));
      } catch (err) { fail(err); }
    });
    const parts = [block(null, field(t('kit.profile.name'), name, t('kit.profile.nameHint')), row(saveName))];
    if (local) parts.push(needsConnection(emailBlock()));
    else parts.push(block(t('kit.profile.email.title'), el('p', { text: state.user?.email || '—' }), hint(t('kit.profile.email.provider'))));
    parts.push(block(null, row(el('span', { class: 'kit-hint', text: t('kit.profile.username', { username: state.user?.username || '' }) }))));
    // Signing out closes the page of the account, as on a phone's own settings: the account
    // button of the frame opens Settings, with no menu of its own any more.
    if (onSignOut) parts.push(block(null, row(button(t('kit.account.signOut'), onSignOut, 'danger-quiet'))));
    return parts;
  }

  /**
   * The email: what a forgotten password is recovered with. A new one gets a link to confirm it,
   * and asks for the current password where the account has one (PATCH /api/me).
   */
  function emailBlock() {
    const mail = config.mail !== false;
    const email = input({ id: 'kit-profile-email', type: 'email', autocomplete: 'email', maxlength: '254', value: state.user?.email || '' });
    const current = input({ id: 'kit-profile-email-password', type: 'password', autocomplete: 'current-password' });
    const asking = field(t('kit.security.currentPassword'), revealable(current));
    /** Shown only while the address typed is a new one. */
    const askFor = () => {
      const typed = email.value.trim().toLowerCase();
      asking.hidden = state.user?.has_password === false || !typed || typed === String(state.user?.email || '').toLowerCase();
    };
    askFor();
    email.addEventListener('input', askFor);
    const status = hint('');
    const resend = el('button', {
      type: 'button', class: 'kit-link', text: t('kit.profile.email.resend'),
      onClick: async () => {
        try {
          await api.post('/api/me/email/verify');
          toast(t('kit.profile.email.sent', { email: state.user.email }));
        } catch (err) { fail(err); }
      },
    });
    const paint = () => {
      const u = state.user || {};
      // Without a mail server no link arrives: say so, and who can confirm it instead.
      status.textContent = !u.email ? t('kit.profile.email.help')
        : u.email_verified ? t('kit.profile.email.confirmed')
          : !mail ? t(u.role === 'admin' ? 'kit.profile.email.noMailAdmin' : 'kit.profile.email.noMail')
            : t('kit.profile.email.unconfirmed');
      resend.hidden = !mail || !u.email || Boolean(u.email_verified);
    };
    paint();
    const save = button(t('kit.save'), async () => {
      try {
        const body = { email: email.value.trim() || null };
        if (!asking.hidden) body.current_password = current.value;
        const { user, verification } = await api.patch('/api/me', body);
        setUser(user);
        current.value = '';
        askFor();
        paint();
        // Saved either way; the link went out, or why not.
        if (verification && verification !== 'sent') {
          const reason = t(`errors.${verification}`);
          toast(`${t('kit.saved')} ${reason.startsWith('errors.') ? t('errors.generic') : reason}`, { error: true });
        } else {
          toast(mail && verification === 'sent' ? t('kit.profile.email.sent', { email: user.email }) : t('kit.saved'));
        }
      } catch (err) { fail(err); }
    });
    // Confirmed from the mail's link, often in another tab: the account changes there and this repaints.
    options.watchUser?.((user) => {
      state.user = user;
      if (document.activeElement !== email) email.value = user?.email || '';
      askFor();
      paint();
    });
    return block(t('kit.profile.email.title'), field(t('kit.profile.email.title'), email), asking, status, row(save, resend));
  }

  /* ------------------------------- appearance ------------------------------- */

  function appearance() {
    const languages = config.app?.languages || ['en'];
    const choice = state.user?.prefs?.lang || 'auto';
    const select = el('select', { class: 'kit-input', id: 'kit-language' },
      el('option', { value: 'auto', text: t('kit.appearance.languageAuto') }),
      languages.map((code) => el('option', { value: code, text: LANGUAGE_NAMES[code] || code })));
    select.value = choice;
    select.addEventListener('change', async () => {
      try {
        const lang = select.value;
        const { answer, queued } = await keep('PATCH', '/api/me', { prefs: { lang } });
        const user = queued ? { ...state.user, prefs: { ...state.user?.prefs, lang } } : answer.user;
        setUser(user);
        // The apps load it themselves (loadLanguage): in Work's shell every module speaks it, not this one
        // alone. An app that loads nothing here has nothing new to tell the shell.
        if (options.setLanguage) {
          await options.setLanguage(select.value);
          shareLanguage(currentLanguage());
        }
        // Everything here is written again in the new language.
        close();
        openSettings({ ...options, user, start: 'appearance' });
      } catch (err) { fail(err); }
    });
    const theme = segmented(['system', 'light', 'dark'].map((value) => ({ value, label: t(`kit.appearance.theme.${value}`) })),
      // In Work's shell the theme shown is the page's, which the shell keeps (`suite.theme`), not this module's account's.
      workRegistry()?.theme?.current?.() || state.user?.theme || 'system', async (value) => {
        // In Cronum Work's shell the theme is the page's, one for every module (`suite.theme`): the
        // shell paints it and tells the windows. A module painting <html> with its own key would win
        // over the others until the next one did.
        const shared = workRegistry()?.theme;
        if (shared) shared.set(value);
        else options.applyTheme?.(value);
        try {
          const { answer, queued } = await keep('PATCH', '/api/me', { theme: value });
          setUser(queued ? { ...state.user, theme: value } : answer.user);
        } catch (err) { fail(err); }
      });
    return [
      block(null, field(t('kit.appearance.language'), select)),
      block(t('kit.appearance.themeTitle'), theme, hint(t('kit.appearance.themeHint'))),
      host ? lookBlock() : null,
      celebrateBlock(),
    ];
  }

  /**
   * The celebration when something is done (celebrate.js), the same in every module and in the
   * host's calendar: on this device, as the theme kept in this browser.
   */
  function celebrateBlock() {
    const prefs = celebratePrefs();
    return block(t('kit.appearance.celebrate.title'),
      switchRow(t('kit.appearance.celebrate.animation'), {
        hint: t('kit.appearance.celebrate.animationHint'),
        checked: prefs.animation,
        onChange: (on) => setCelebratePref('animation', on),
      }),
      switchRow(t('kit.appearance.celebrate.sound'), {
        hint: t('kit.appearance.celebrate.soundHint'),
        checked: prefs.sound,
        onChange: (on) => setCelebratePref('sound', on),
      }),
      row(button(t('kit.appearance.celebrate.test'), (ev) => celebrate(ev.currentTarget))),
      hint(t('kit.appearance.celebrate.hint')));
  }

  /** In a host, the look of every module (host.js LOOKS): the suite's own, or Clean. */
  function lookBlock() {
    let saved = document.documentElement.getAttribute('data-look') === 'clean' ? 'clean' : 'cronum';
    const look = segmented(LOOKS.map((value) => ({ value, label: t(`kit.appearance.look.${value}`) })), saved, async (value) => {
      applyLook(value);
      try {
        // Kept for later, it stays painted: this device has it already.
        await keep('PUT', '/api/me/look', { look: value }, { root: true });
        saved = value;
      } catch (err) {
        applyLook(saved);   // not saved: the page goes back to the look this account has
        fail(err);
      }
    });
    return block(t('kit.appearance.lookTitle'), look, hint(t('kit.appearance.lookHint', { app: hostInfo.name || host.name })));
  }

  /* -------------------------------- security -------------------------------- */

  function security() {
    const parts = [];
    if (local) {
      const current = input({ id: 'kit-password-current', type: 'password', autocomplete: 'current-password' });
      const next = input({ id: 'kit-password-new', type: 'password', autocomplete: 'new-password', minlength: String(config.password_min || 10) });
      parts.push(block(t('kit.security.password'),
        state.user?.has_password === false ? null : field(t('kit.security.currentPassword'), revealable(current)),
        field(t('kit.security.newPassword'), revealable(next), t('kit.security.newPasswordHint', { n: config.password_min || 10 })),
        row(button(t('kit.security.changePassword'), async () => {
          try {
            await api.post('/api/me/password', { current_password: current.value, password: next.value });
            current.value = '';
            next.value = '';
            toast(t('kit.security.passwordChanged'));
          } catch (err) { fail(err); }
        }))));
      if (config.two_factor) parts.push(twoFactor());
    } else if (provider === 'workos') {
      parts.push(workosSecurity());
    } else {
      parts.push(block(null, hint(t('kit.security.provider'))));
    }
    return parts;
  }

  /**
   * With WorkOS, what fits how the person signs in (workos-security.js): with
   * a password, changing it and the second step; with Google, Apple… a plain
   * word that there is no password here, and where it is.
   */
  function workosSecurity() {
    const box = el('div', { class: 'kit-contents' });
    const appName = hostInfo.name || host?.name || app.name;
    (async () => {
      let answer;
      try { answer = await api.get('/api/me/sign-in'); } catch (err) { fail(err); return; }
      if (!answer.password) {
        clear(box).append(elsewhereBlock(answer.method));
        return;
      }
      const current = input({ id: 'kit-password-current', type: 'password', autocomplete: 'current-password' });
      // This app's shortest, as the server checks it before WorkOS is asked; 8, a server from before.
      const min = config.password_min || 8;
      const next = input({ id: 'kit-password-new', type: 'password', autocomplete: 'new-password', minlength: String(min) });
      append(clear(box), block(t('kit.security.password'),
        field(t('kit.security.currentPassword'), revealable(current)),
        field(t('kit.security.newPassword'), revealable(next), t('kit.security.workosPasswordHint', { n: min })),
        row(button(t('kit.security.changePassword'), async () => {
          try {
            await api.post('/api/me/sign-in/password', { current_password: current.value, password: next.value });
            current.value = '';
            next.value = '';
            toast(t('kit.security.passwordChanged'));
          } catch (err) { fail(err); }
        }))),
      answer.two_factor?.available ? twoFactor({ base: '/api/me/sign-in/two-factor', recovery: false, appName }) : null);
    })();
    return box;
  }

  /** Signing in with another account: its password and second step are there, and this says where. */
  function elsewhereBlock(method) {
    const where = {
      google: ['Google', 'https://myaccount.google.com/security'],
      apple: ['Apple', 'https://account.apple.com/account/manage'],
      microsoft: ['Microsoft', 'https://account.microsoft.com/security'],
      github: ['GitHub', 'https://github.com/settings/security'],
    }[method];
    if (where) {
      const [name, href] = where;
      return block(t('kit.security.elsewhere.title', { provider: name }),
        hint(t('kit.security.elsewhere.body', { provider: name })),
        el('a', { class: 'kit-link', href, target: '_blank', rel: 'noopener', text: t('kit.security.elsewhere.open', { provider: name }) }));
    }
    return block(null, hint(t(method === 'sso' ? 'kit.security.sso' : method === 'email_code' ? 'kit.security.emailCode' : 'kit.security.provider')));
  }

  /**
   * Where the person is signed in, each one closable. A session opened before
   * the device was noted (a sign-in through WorkOS before 0.35.0) says so, and
   * when it began, instead of a dash.
   */
  function sessionsBlock() {
    const box = el('div', { class: 'kit-list' });
    const paint = async () => {
      let sessions = [];
      try { sessions = await api.get('/api/me/sessions'); } catch (err) { fail(err); return; }
      if (!Array.isArray(sessions)) return;
      clear(box).append(...sessions.map((s) => el('div', { class: 'kit-list__row' },
        icon(/mobile|android|iphone/i.test(s.user_agent || '') ? 'phone' : 'device'),
        el('span', { class: 'kit-list__text' },
          el('strong', { text: deviceName(s.user_agent, t('kit.security.unknownDevice')) }),
          el('small', { text: [
            s.ip,
            s.user_agent ? null : t('kit.security.openedAt', { when: formatDateTime(s.created_at) }),
            t('kit.security.lastUsed', { when: formatDateTime(s.last_used_at) }),
          ].filter(Boolean).join(' · ') })),
        s.current ? el('span', { class: 'kit-badge kit-badge--accent', text: t('kit.security.thisDevice') })
          : button(t('kit.security.signOutDevice'), async () => {
            try {
              await api.delete(`/api/me/sessions/${encodeURIComponent(s.key)}`);
              paint();
            } catch (err) { fail(err); }
          }, 'quiet'))));
    };
    paint();
    // A section of its own, named by its title: the block needs none.
    return block(null, hint(t('kit.security.sessionsHint')), box);
  }

  /**
   * A code from an app on the phone after the password. Setting it up: the
   * password again, the QR code (or the key typed by hand), a first code, and
   * ten recovery codes shown only then. Turning it off, or new recovery
   * codes, asks for the password and a code.
   *
   * With WorkOS (`recovery: false`) the same steps at its own routes, with
   * no recovery codes: WorkOS has none, and whoever loses the phone is helped
   * by an administrator, which the texts say.
   */
  function twoFactor({ base = '/api/me/two-factor', recovery = true, appName = app.name } = {}) {
    const body = el('div', { class: 'kit-stack' });
    const cancel = () => el('button', { type: 'button', class: 'kit-link', text: t('kit.cancel'), onClick: paint });
    const code = (id) => input({ id, autocomplete: 'one-time-code', autocapitalize: 'none', spellcheck: 'false', maxlength: '12' });
    const password = (id) => input({ id, type: 'password', autocomplete: 'current-password' });
    const setOn = (on) => setUser({ ...state.user, two_factor: on });
    // Whether it is on, said in so many words above what it means, not left to the buttons.
    const status = (on) => el('p', {},
      el('span', { class: `kit-badge ${on ? 'kit-badge--on' : ''}`.trim() }, on ? icon('check') : null,
        t(on ? 'kit.twoFactor.statusOn' : 'kit.twoFactor.statusOff')));

    async function paint() {
      let current;
      try {
        current = recovery ? await api.get(base) : (await api.get('/api/me/sign-in')).two_factor;
      } catch (err) { fail(err); return; }
      if (!current.enabled) {
        clear(body).append(status(false), hint(t('kit.twoFactor.off')), row(button(t('kit.twoFactor.setUp'), askPassword, 'primary')));
        return;
      }
      if (!recovery) {
        clear(body).append(status(true), hint(t('kit.twoFactor.onNoCodes', { app: appName })),
          row(button(t('kit.twoFactor.turnOff'), () => confirmWith('off'), 'danger-quiet')));
        return;
      }
      clear(body).append(status(true),
        hint(t('kit.twoFactor.on', { n: current.recovery_codes_left })),
        row(button(t('kit.twoFactor.newCodes'), () => confirmWith('codes')), button(t('kit.twoFactor.turnOff'), () => confirmWith('off'), 'danger-quiet')));
    }

    function askPassword() {
      const pass = password('kit-2fa-password');
      clear(body).append(hint(t('kit.twoFactor.passwordFirst')), field(t('kit.security.currentPassword'), revealable(pass)),
        row(button(t('kit.twoFactor.continue'), async () => {
          try { await showSecret(await api.post(`${base}/setup`, { password: pass.value })); } catch (err) { fail(err); }
        }, 'primary'), cancel()));
      pass.focus();
    }

    async function showSecret({ secret, uri }) {
      let qr = null;
      try {
        const { qrSvg } = await import('./qr.js');
        qr = el('div', {}, qrSvg(uri, { label: t('kit.twoFactor.qrLabel', { app: app.name }) }));
      } catch { /* the key typed by hand does the same */ }
      const first = code('kit-2fa-first');
      const key = el('code', { class: 'kit-mono', text: secret.match(/.{1,4}/g).join(' ') });
      // Without a QR (an address too long for one) nothing stands in its place, not the text "null".
      append(clear(body),
        hint(t(qr ? 'kit.twoFactor.scan' : 'kit.twoFactor.typeKey')), qr,
        qr ? hint(t('kit.twoFactor.orKey')) : null,
        el('div', { class: 'kit-copy' }, key, el('button', { type: 'button', class: 'kit-link', text: t('kit.copy'), onClick: () => copyText(secret, key) })),
        // On the phone itself, the app opens with everything filled in.
        el('a', { class: 'kit-link', href: uri, text: t('kit.twoFactor.openApp') }),
        field(t('kit.twoFactor.firstCode'), first),
        recovery ? null : hint(t('kit.twoFactor.noCodesHint', { app: appName })),
        row(button(t('kit.twoFactor.turnOn'), async () => {
          try {
            const done = await api.post(`${base}/enable`, { code: first.value.trim() });
            setOn(true);
            if (!recovery) {
              toast(t('kit.twoFactor.onNow'));
              paint();
              return;
            }
            showRecovery(done.recovery_codes, t('kit.twoFactor.onNow'));
          } catch (err) { fail(err); }
        }, 'primary'), cancel()));
      first.focus();
    }

    function showRecovery(codes, lead) {
      const listNode = el('ul', { class: 'kit-codes' }, codes.map((c) => el('li', {}, el('code', { text: c }))));
      const who = state.user ? `${state.user.display_name} (${state.user.username})` : '';
      const file = `${t('kit.twoFactor.fileTitle', { app: app.name, user: who, host: window.location.host })}\n\n${codes.join('\n')}\n`;
      clear(body).append(hint(lead), hint(t('kit.twoFactor.recoveryHint')), listNode,
        row(el('button', { type: 'button', class: 'kit-link', text: t('kit.copy'), onClick: () => copyText(codes.join('\n'), listNode) }),
          el('button', { type: 'button', class: 'kit-link', text: t('kit.twoFactor.download'), onClick: () => download(`${app.id || 'app'}-recovery-codes.txt`, file) })),
        row(button(t('kit.twoFactor.saved'), paint, 'primary')));
    }

    function confirmWith(what) {
      const off = what === 'off';
      const pass = password('kit-2fa-confirm-password');
      const second = code('kit-2fa-confirm-code');
      clear(body).append(hint(t(!recovery ? 'kit.twoFactor.offAskNoCodes' : off ? 'kit.twoFactor.offAsk' : 'kit.twoFactor.newCodesAsk')),
        field(t('kit.security.currentPassword'), revealable(pass)), field(t(recovery ? 'kit.twoFactor.codeOrRecovery' : 'kit.twoFactor.code'), second),
        row(button(t(off ? 'kit.twoFactor.turnOff' : 'kit.twoFactor.newCodes'), async () => {
          try {
            if (off) {
              await api.post(`${base}/disable`, { password: pass.value, code: second.value.trim() });
              setOn(false);
              toast(t('kit.twoFactor.offNow'));
              paint();
            } else {
              const done = await api.post(`${base}/recovery-codes`, { password: pass.value, code: second.value.trim() });
              showRecovery(done.recovery_codes, t('kit.twoFactor.newCodesDone'));
            }
          } catch (err) { fail(err); }
        }, off ? 'danger' : 'primary'), cancel()));
      pass.focus();
    }

    paint();
    return block(t('kit.twoFactor.title'), body);
  }

  /**
   * Which modules of the host this person uses (PUT /api/me/modules at the host's root). One
   * stays on; one turned off keeps its data and only leaves their menus. Each can have its own
   * icon on a phone's home screen, installed from its own page. Their order on the rail and a
   * phone's tabs (PUT /api/me/modules/order): each row dragged by its grip, or moved from the
   * grip's menu, which the keyboard and a screen reader reach too. Each with its line under its
   * name: the host's catalog's (host.js `moduleHints`), or its own line in About.
   *
   * Under them, what is a button on the rail and not a module, each turned on and off, in no
   * order: the calendar, the daily summary and the doors (host.js `doors`, Croc), which leave the
   * modules' order and can't be installed alone.
   */
  function moduleChoice() {
    const switches = el('div', { class: 'kit-stack' });
    const buttons = el('div', { class: 'kit-stack' });
    const bar = block(t('kit.modules.barTitle'), hint(t('kit.modules.barHint')), buttons);
    bar.hidden = true;
    const icons = el('div', { class: 'kit-row' });
    // What the switches of modules and doors say now: two pressed one after the other both count.
    const shownOn = () => [...switches.querySelectorAll('.kit-switch'), ...buttons.querySelectorAll('.kit-switch')]
      .filter((s) => s.dataset.mount && s.getAttribute('aria-checked') === 'true').map((s) => s.dataset.mount);
    const doors = () => inUse.filter((m) => m.door).map((m) => m.mount);
    // The catalogs the lines come from, by path: asked once while this is open.
    const catalogs = new Map();
    const catalogAt = (place) => {
      if (!place.path) return null;
      if (!catalogs.has(place.path)) {
        catalogs.set(place.path, undefined);
        const now = moduleWords(place, currentLanguage(), () => {
          catalogs.set(place.path, moduleWords(place, currentLanguage(), () => {}) ?? null);
          if (!closed) paint(answered);
        });
        if (now !== undefined) catalogs.set(place.path, now);
      }
      return catalogs.get(place.path);
    };
    /** A module's line under its name: the host's catalog's, or its own in About; none while on its way. */
    const lineOf = (m, answer) => {
      const prefix = answer.host?.hints;
      const words = catalogAt(prefix ? { mount: '', path: '/' } : m);
      const key = prefix ? `${prefix}${m.mount}` : m.settings?.tagline || 'app.tagline';
      return typeof words?.[key] === 'string' ? words[key] : null;
    };
    /** A switch's row with what comes before its name (a grip, a colour, an icon) and its line under it. */
    const rowOf = (label, { checked, line = null, lead = [], onChange }) => {
      const row = switchRow(label, { checked, onChange });
      row.classList.add('kit-switch-row--swatch');
      clear(row.firstChild);
      row.firstChild.append(...lead, el('span', { class: 'kit-switch-row__text' }, label, line ? el('small', { text: line }) : null));
      return row;
    };
    // One change at a time, in the order they were made: the last one sent is what stays. Without
    // a signal it is kept for later (settings-queue.js), and the answer is this device's own: the
    // modules as they were, with the change, kept for the rail of the next page (shell.js) too.
    let sending = Promise.resolve();
    let answered = { ...hostModulesKept(), modules: inUse };
    const sendOne = (path, body, mine) => {
      sending = sending.catch(() => {}).then(async () => {
        const { answer, queued } = await keep('PUT', path, body, { root: true });
        if (!queued) return answer;
        const own = { ...answered, ...mine(answered) };
        try { localStorage.setItem('host.modules', JSON.stringify(own)); } catch { /* private mode, full */ }
        return own;
      });
      return sending.then((answer) => { answered = answer; return answer; });
    };
    const send = (active) => sendOne('/api/me/modules', { active },
      (was) => ({ modules: was.modules.map((m) => ({ ...m, active: active.includes(m.mount) })) }));
    // The order names the modules alone: a door the server keeps after them.
    const rank = (order, m) => (order.includes(m.mount) ? order.indexOf(m.mount) : order.length);
    const sendOrder = (order) => sendOne('/api/me/modules/order', { order },
      (was) => ({ modules: [...was.modules].sort((a, b) => rank(order, a) - rank(order, b)) }));
    /** The modules in a new order: drawn in it, kept, and the rail of every page follows. */
    const reorder = async (order) => {
      try {
        const answer = await sendOrder(order);
        paint(answer);
        repaint();
        modulesChanged(answer);
      } catch (err) {
        fail(err);
      }
    };
    // The modules that are put in order: not the doors.
    const sorted = () => inUse.filter((m) => !m.door);
    const mounts = () => sorted().map((m) => m.mount);
    /** The order with `mount` taken to `index` among the others. */
    const moved = (mount, index) => {
      const rest = mounts().filter((x) => x !== mount);
      rest.splice(Math.max(0, Math.min(index, rest.length)), 0, mount);
      return rest;
    };
    /** Where a row let go before or after another lands: the new order, or null where it already is. */
    const dropped = (row, place, zone) => {
      const rest = mounts().filter((x) => x !== row.dataset.mount);
      const at = rest.indexOf(place.dataset.mount);
      if (at < 0) return null;
      const order = moved(row.dataset.mount, zone === 'after' ? at + 1 : at);
      return order.join() === mounts().join() ? null : order;
    };
    const nameOf = (mount) => inUse.find((m) => m.mount === mount)?.name || mount;
    const dragging = makeDraggable(switches, {
      items: '.kit-switch-row[data-mount]',
      handle: '.kit-module-grip',
      targets: '.kit-switch-row[data-mount]',
      zones: 'between',
      label: (row) => nameOf(row.dataset.mount),
      check: (row, place, { zone }) => (dropped(row, place, zone)
        ? { ok: true, text: t(zone === 'after' ? 'kit.modules.after' : 'kit.modules.before', { name: nameOf(place.dataset.mount) }) }
        : { ok: false, text: t('kit.modules.here') }),
      onDrop: (row, place, { zone }) => {
        const order = dropped(row, place, zone);
        if (order) reorder(order);
      },
    });
    cleanups.push(() => dragging.destroy());
    /** A module or a door turned on or off: every switch's state sent, one module left on at least. */
    const turned = async () => {
      const active = shownOn();
      if (!active.some((mount) => !doors().includes(mount))) {
        toast(t('kit.modules.last'), { error: true });
        throw new Error('one stays on');   // the switch goes back
      }
      try {
        const answer = await send(active);
        // A later change still on its way repaints when it arrives.
        if (shownOn().join() === active.join()) paint(answer);
        repaint();
        // The frame's rail, in this tab, at once (shell.js), with or without a signal: the modules
        // as they are now go with it. Other tabs ask when they come back.
        modulesChanged(answer);
      } catch (err) {
        fail(err);
        throw err;   // the switch goes back
      }
    };
    /** A button of the host's on the rail (the calendar's, the daily summary's), shown or not: `path` takes `{ shown }`. */
    const shownSwitch = (label, line, iconName, checked, path, field) => rowOf(label, {
      checked, line, lead: [el('span', { class: 'kit-switch-row__icon' }, icon(iconName))],
      onChange: async (shown) => {
        try {
          // The host's root, as the modules' switches: a module's api.js would ask its own path.
          const answer = await sendOne(path, { shown }, () => ({ [field]: shown }));
          // The rail, in this tab, at once (shell.js); other tabs ask when they come back.
          modulesChanged(answer);
        } catch (err) {
          fail(err);
          throw err;   // the switch goes back
        }
      },
    });
    const paint = (answer) => {
      inUse = answer.modules || [];
      clear(switches);
      const ordered = sorted();
      for (const m of ordered) {
        const at = ordered.indexOf(m);
        const grip = el('button', {
          type: 'button', class: 'kit-module-grip', 'aria-haspopup': 'menu',
          'aria-label': t('kit.modules.move', { name: m.name }), title: t('kit.modules.move', { name: m.name }),
          onClick: (ev) => menu(ev.currentTarget, [
            at > 0 ? { label: t('kit.modules.moveUp'), onClick: () => reorder(moved(m.mount, at - 1)) } : null,
            at < ordered.length - 1 ? { label: t('kit.modules.moveDown'), onClick: () => reorder(moved(m.mount, at + 1)) } : null,
          ].filter(Boolean)),
        }, icon('grip'));
        const row = rowOf(m.name, {
          checked: m.active, line: lineOf(m, answer), onChange: turned,
          lead: [grip, el('span', { class: 'kit-nav__swatch', style: m.color ? `background:${m.color}` : null })],
        });
        row.querySelector('.kit-switch').dataset.mount = m.mount;
        row.dataset.mount = m.mount;
        switches.append(row);
      }
      // On the rail, not modules: the calendar's button only for whoever wants it, the daily
      // summary's until hidden, and each door (Croc) on or off as a module is, out of the order.
      clear(buttons);
      if (typeof answer.calendar_shown === 'boolean') {
        buttons.append(shownSwitch(t('kit.calendar.title'), t('kit.calendar.showHint'), 'calendar', answer.calendar_shown, '/api/me/calendar', 'calendar_shown'));
      }
      if (typeof answer.day_shown === 'boolean') {
        buttons.append(shownSwitch(t('kit.day.title'), t('kit.day.showHint'), 'sun', answer.day_shown, '/api/me/day', 'day_shown'));
      }
      for (const m of inUse.filter((x) => x.door)) {
        const row = rowOf(m.name, {
          checked: m.active, line: lineOf(m, answer), onChange: turned,
          lead: [el('span', { class: 'kit-switch-row__icon' }, icon('key'))],
        });
        row.querySelector('.kit-switch').dataset.mount = m.mount;
        buttons.append(row);
      }
      bar.hidden = !buttons.firstChild;
      clear(icons);
      // In the suite's app each one opens outside it, in the browser, where it can be installed.
      const native = inApp();
      // Work installed (this window is it, `installed()`), as in the suite's app: no button for it.
      const workHere = native || installed();
      const link = (href, image, name) => el('a', {
        class: 'kit-btn kit-btn--small', href, target: '_blank', rel: 'noopener',
        onClick: (ev) => { if (native && openExternal(new URL(href, window.location.href).href)) ev.preventDefault(); },
      }, image ? el('img', { src: image, alt: '', width: 18, height: 18 }) : null, name);
      // The host itself first, but not in its own app, which is it installed: one icon for all of it,
      // opening on the module used last. Its page at /?modules stays put instead of going on to a
      // module, so it can be installed from there.
      if (answer.host?.name && !workHere) icons.append(link('/?modules', answer.host.icon, answer.host.name));
      // A door (Croc) is a button of the whole app's, never installed alone.
      // Each module on its own (`?alone`): else, in a browser, its page goes on to the host's shell (native.js hostShellAddress).
      for (const m of inUse.filter((x) => x.active && !x.door)) icons.append(link(aloneAddress(m.path), m.icon, m.name));
    };
    // Without a signal, the modules of last time (with the changes kept for later): they can still
    // be turned on and off, and put in order.
    const kept = hostModulesKept();
    if (kept.modules.length) paint(answered = kept);
    fetch('/api/modules', { credentials: 'same-origin' })
      .catch(() => Promise.reject(new Offline()))
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then((answer) => { if (closed) return; paint(answered = answer); repaint(); }, fail);
    return el('div', {},
      block(null, hint(t('kit.modules.hint')), switches, hint(t('kit.modules.order')), hint(t('kit.modules.one')), hint(t('kit.modules.off'))),
      bar,
      installing(icons));
  }

  /**
   * Installing on this device: on the web Cronum Work or each module on its own, in the suite's
   * app (Cronum Work already) only the modules. First which one (`icons`), then this device's way,
   * then what installing it gives: it opens as an app and keeps what was seen, for without a signal.
   * Inside Work installed (a window of its own, `installed()`) as in the suite's app: Work is
   * installed already, and that window has no tab nor address bar; the module opens in the browser.
   */
  function installing(icons) {
    const kind = installKind();
    const touch = kind === 'ios' || kind === 'android';
    const native = inApp() || installed();
    const pick = native ? (touch || inApp() ? 'kit.modules.installPickApp' : 'kit.modules.installPickInstalled')
      : touch ? 'kit.modules.installPickTap' : 'kit.modules.installPickClick';
    const how = {
      ios: 'kit.modules.installIos', android: 'kit.modules.installAndroid',
      'mac-safari': 'kit.modules.installMacSafari', firefox: 'kit.modules.installFirefox',
    }[kind] || 'kit.modules.installDesktop';
    return block(t('kit.modules.installTitle'),
      hint(t(native ? 'kit.modules.installApp' : 'kit.modules.installWeb', { host: host.name })),
      el('ol', { class: 'kit-steps' },
        el('li', {}, el('p', { text: t(pick) }), icons),
        el('li', {}, el('p', { text: t(how) })),
        el('li', {}, el('p', { text: t('kit.modules.installOffline') }))));
  }

  /* ----------------------------------- AI ----------------------------------- */

  /**
   * Connecting an assistant: the MCP address; with the built-in OAuth or
   * WorkOS pasting it is enough and the apps connected that way are listed,
   * each one disconnectable here; manual tokens for clients that can't sign in.
   */
  function ai() {
    // What the assistant connects to: in a host, the whole app, at its one /mcp.
    const connected = host?.name || app.name;
    const endpoint = el('code', { text: `${window.location.origin}/mcp` });
    const intro = hint(t('kit.ai.intro', { app: connected }));
    const apps = el('div', { class: 'kit-list' });
    const appsBlock = block(t('kit.ai.apps'), apps);
    appsBlock.hidden = true;
    const tokens = el('div', { class: 'kit-list' });
    const created = el('div', { hidden: true });

    const paintApps = async () => {
      let answer = { enabled: false, grants: [] };
      try { answer = await api.get('/api/me/apps'); } catch { /* without the built-in OAuth: tokens only */ }
      intro.textContent = t(answer.enabled ? 'kit.ai.introOAuth' : 'kit.ai.intro', { app: connected });
      appsBlock.hidden = !answer.enabled;
      const rows = answer.grants.map((g) => el('div', { class: 'kit-list__row' },
        icon('spark'),
        el('span', { class: 'kit-list__text' }, el('strong', { text: g.client_name }),
          // Through WorkOS, when it was last used is only known since 0.35.0: no "never used" before.
          el('small', { text: [g.redirect_host, g.provider && !g.last_used_at ? null : used(g.last_used_at)].filter(Boolean).join(' · ') })),
        button(t('kit.ai.disconnect'), async () => {
          if (!(await confirmDialog(t('kit.ai.confirmDisconnect', { name: g.client_name }), { confirm: t('kit.ai.disconnect') }))) return;
          try { await api.delete(`/api/me/apps/${encodeURIComponent(g.id)}`); paintApps(); } catch (err) { fail(err); }
        }, 'danger-quiet')));
      if (answer.unavailable) rows.push(el('div', { class: 'kit-list__row' }, hint(t('kit.ai.appsUnavailable'))));
      else if (!rows.length) rows.push(el('div', { class: 'kit-list__row' }, hint(t('kit.ai.noApps'))));
      clear(apps).append(...rows);
    };

    const paintTokens = async () => {
      let rows = [];
      try { rows = await api.get('/api/me/tokens'); } catch (err) { fail(err); }
      clear(tokens).append(...(rows.length ? rows.map((tk) => el('div', { class: 'kit-list__row' },
        icon('key'),
        el('span', { class: 'kit-list__text' }, el('strong', { text: tk.name }), el('small', { text: `${tk.prefix || ''}… · ${used(tk.last_used_at)}` })),
        button(t('kit.ai.revoke'), async () => {
          if (!(await confirmDialog(t('kit.ai.confirmRevoke', { name: tk.name }), { confirm: t('kit.ai.revoke') }))) return;
          try { await api.delete(`/api/me/tokens/${tk.id}`); paintTokens(); } catch (err) { fail(err); }
        }, 'danger-quiet'))) : [el('div', { class: 'kit-list__row' }, hint(t('kit.ai.noTokens')))]));
    };

    const name = input({ id: 'kit-token-name', maxlength: '60', placeholder: 'Claude' });   // i18n-exempt: a product name, as an example
    const create = button(t('kit.ai.createToken'), async () => {
      try {
        const tk = await api.post('/api/me/tokens', { name: name.value.trim() || 'Claude' });   // i18n-exempt: a product name
        name.value = '';
        const value = el('code', { text: tk.token });
        // The value is only seen now: afterwards only its fingerprint remains.
        clear(created).append(hint(t('kit.ai.tokenCreated')),
          el('div', { class: 'kit-copy' }, value, el('button', { type: 'button', class: 'kit-link', text: t('kit.copy'), onClick: () => copyText(tk.token, value) })));
        created.hidden = false;
        paintTokens();
      } catch (err) { fail(err); }
    });

    paintApps();
    paintTokens();
    return [
      block(null, intro, el('div', { class: 'kit-copy' }, endpoint, el('button', {
        type: 'button', class: 'kit-link', text: t('kit.copy'), onClick: () => copyText(endpoint.textContent, endpoint),
      }))),
      ...hostAgents(endpoint.textContent, connected),
      toolsBlock(),
      appsBlock,
      instructions(),
      block(t('kit.ai.tokens'), hint(t('kit.ai.tokensHint')), tokens, field(t('kit.ai.tokenName'), name), row(create), created),
    ];
  }

  /**
   * In a host that keeps the tools used now and then on demand: whether the person's assistants
   * get every tool listed from the start instead. Hidden while the host says nothing of it.
   */
  function toolsBlock() {
    const section = block(t('kit.ai.toolsTitle'));
    const paint = () => {
      section.hidden = !aiTools;
      section.querySelector('.kit-switch-row')?.remove();
      if (!aiTools) return;
      section.append(switchRow(t('kit.ai.toolsAll'), {
        checked: aiTools === 'all',
        hint: t('kit.ai.toolsHint'),
        onChange: async (on) => {
          try {
            // The host's own route, at the site's root: from a module's page its base answered 404.
            const answer = await api.root.put('/api/me/ai-tools', { ai_tools: on ? 'all' : 'door' });
            aiTools = answer.ai_tools;
          } catch (err) {
            fail(err);
            throw err;   // the switch goes back
          }
        },
      }));
    };
    paint();
    onModules.push(paint);
    return section;
  }

  const used = (when) => (when ? t('kit.ai.lastUsed', { when: formatDateTime(when) }) : t('kit.ai.neverUsed'));

  /**
   * What to paste into the assistant's own instructions, for each app: connecting is not enough,
   * an assistant only reaches for an app when it is named. A fold for each, one open at a time:
   * this app's alone, open, or in a host one for every module in use, each in its own words
   * (another module's from its catalog). Hidden while no app has one.
   */
  function instructions() {
    const folds = el('div', { class: 'kit-folds' });
    const section = block(t('kit.ai.standingTitle'), hint(t('kit.ai.standingIntro')),
      el('ul', { class: 'kit-hint' }, ['claude', 'chatgpt', 'claudeCode'].map((k) => el('li', { text: t(`kit.ai.standingWhere.${k}`) }))),
      folds);
    const paint = () => {
      // The host's one prompt says it for every module (hostAgents).
      const shown = hostPrompt() ? [] : saying(paint).filter((a) => a.text);
      section.hidden = !shown.length;
      clear(folds).append(...shown.map((a) => fold(a, shown.length === 1)));
    };
    paint();
    onModules.push(paint);
    return section;
  }

  /** The path of the host's one prompt for its modules (`aiInstruction`), or null. */
  function hostPrompt() {
    return host && typeof hostInfo.aiInstruction === 'string' ? hostInfo.aiInstruction : null;
  }

  /**
   * What each app says for an assistant: its instruction and what goes under it, this app's
   * alone or in a host every module's in use, each in its own words (another module's from its
   * catalog, asked for once: `then` paints again when it comes).
   */
  function saying(then) {
    // This app's words from its own catalog; another module's from its own (moduleWords).
    const said = (key) => {
      const text = key ? t(key) : '';
      return text === key ? '' : text;
    };
    const mine = { mount: host?.mount, name: app.name, src: at(app.icon || '/icons/favicon.svg'), text: said(options.standing), more: notesOf(options.standingMore, said) };
    if (!host) return [mine];
    return modulesHere().map((m) => {
      if (m.mount === host.mount) return mine;
      const key = m.settings?.standing;
      const words = key ? moduleWords(m, currentLanguage(), whileOpen(then)) : null;
      const say = (k) => (typeof words?.[k] === 'string' ? words[k] : '');
      return { mount: m.mount, name: m.name, src: m.icon, text: say(key), more: notesOf(m.settings?.standingMore, say) };
    });
  }

  /**
   * In a host with one prompt for its modules: a chip for each agent, whose steps to add the
   * connector open in a dialog, the last one sending the person to the prompt below; the prompt,
   * built by the host for the modules ticked (the ones in use at first); and under it what each
   * module in use says of it (`standingMore`), folded under its name. Hidden in a host without it.
   */
  function hostAgents(endpoint, connected) {
    // agents.js, asked for the first time the host's prompt is to be shown (agentsCode).
    let code = null;
    let asking = false;
    let missing = false;
    const open = (agent) => openDialog({
      title: t('kit.ai.agentTitle', { agent: agent.name }),
      content: code.agentSteps(agent.id, { endpoint, app: connected, last: t('kit.agents.lastSection', { agent: agent.name, app: connected }) }),
    });
    const chips = el('div', { class: 'kit-contents' });
    const agents = block(t('kit.ai.agentsTitle'), hint(t('kit.ai.agentsHint', { app: connected })), chips);
    const prompt = el('div');
    const promptBlock = block(t('kit.ai.promptTitle'), hint(t('kit.ai.promptHint', { app: connected })), prompt);
    const folds = el('div', { class: 'kit-folds' });
    const more = block(t('kit.ai.moreTitle'), folds);
    let drawn = '';
    const paint = () => {
      const path = hostPrompt();
      // One that couldn't be had is asked for again next time Settings open, not on every paint.
      if (path && !code && !asking && !missing) {
        asking = true;
        agentsCode().then((loaded) => {
          code = loaded;
          chips.append(code.agentChips({ onPick: open, label: t('kit.ai.agentsTitle') }));
        }, () => { missing = true; }).finally(() => {
          asking = false;
          if (!closed) paint();
        });
      }
      // Without agents.js (offline, not in the worker's copy) there are no chips nor prompt to show.
      agents.hidden = !path || !code;
      promptBlock.hidden = !path || !code;
      // The modules: the host's, in its order, the ones in use ticked; drawn again only when they change.
      const list = !path ? [] : inUse.length && !alone() ? inUse : modulesHere();
      const key = path ? `${path}|${list.map((m) => `${m.mount}:${m.active ? 1 : 0}`).join(',')}` : '';
      if (key !== drawn && (code || !path)) {
        drawn = key;
        clear(prompt).append(path ? code.aiPrompt({ path, modules: list.map((m) => ({ ...m, name: m.name || app.name })) }) : []);
      }
      const shown = path ? saying(paint).filter((a) => a.more.length) : [];
      more.hidden = !shown.length;
      clear(folds).append(...shown.map((a) => fold({ ...a, text: '' }, false)));
    };
    paint();
    onModules.push(paint);
    return [agents, promptBlock, more];
  }

  /**
   * What an app says under its instruction (`standingMore`): each entry a key of its catalog, a
   * paragraph, or a pair of keys, a line of a list (a label in bold, then its text); pairs in a row
   * are one list. What its catalog doesn't have is left out.
   */
  function notesOf(entries, say) {
    const nodes = [];
    let list = null;
    for (const entry of Array.isArray(entries) ? entries : []) {
      if (Array.isArray(entry)) {
        const [label, text] = entry.map((key) => say(key));
        if (!label && !text) continue;
        if (!list) nodes.push(list = el('ul', { class: 'kit-hint kit-fold__list' }));
        list.append(el('li', {}, label ? el('strong', { text: label }) : null, label && text ? ' ' : null, text || null));
        continue;
      }
      list = null;
      const text = say(entry);
      if (text) nodes.push(hint(text));
    }
    return nodes;
  }

  /**
   * One app's instruction, folded under its name, with what it says about it (without `text`, only
   * that); opening it folds the others.
   */
  function fold({ name, src, text, more = [] }, open) {
    const instruction = text ? el('pre', { class: 'kit-instruction', text }) : null;
    const node = slidingDetails(el('details', { class: 'kit-fold', name: 'kit-standing', open },
      el('summary', {}, src ? el('img', { src, alt: '', width: 22, height: 22 }) : null, el('span', { text: name }),
        icon('chevron-down', { className: 'kit-fold__chevron' })),
      el('div', { class: 'kit-fold__body' }, instruction,
        instruction ? row(button(t('kit.ai.standingCopy'), () => copyText(text, instruction), 'primary')) : null,
        ...more)));
    return node;
  }

  /* ------------------------------ notifications ----------------------------- */

  function notifications() {
    if (inTheApp) return appNotifications();
    const box = el('div', { class: 'kit-list' });
    const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    const status = hint('');
    const paint = async () => {
      let devices = [];
      try { devices = await (await pushApi()).get('/api/push/devices'); } catch (err) { fail(err); }
      const mine = await ownEndpoint();
      clear(box).append(...(devices.length ? devices.map((d) => noticeDeviceRow(d, { mine, userId: state.user?.id, onGone: paint, fail }))
        : [el('div', { class: 'kit-list__row' }, hint(t('kit.notifications.none')))]));
      status.textContent = !supported ? t('kit.notifications.unsupported')
        : Notification.permission === 'denied' ? t('kit.notifications.denied')
          // The modules' own workers were retired for the host's one, and their notices couldn't follow (worker.js).
          : noticesToRenew() ? t('kit.notifications.renew') : '';
    };
    const enable = button(t('kit.notifications.enable'), async () => {
      try {
        await subscribePush();
        toast(t('kit.notifications.enabled'));
        paint();
      } catch (err) {
        if (err?.code) fail(err);
        else toast(t('kit.notifications.notAllowed'), { error: true });
      }
    }, 'primary');
    enable.disabled = !supported;
    const test = button(t('kit.notifications.test'), async () => {
      try {
        const result = await (await pushApi()).post('/api/push/test');
        toast(t(result.no_devices ? 'kit.notifications.none' : 'kit.notifications.testSent'));
      } catch (err) { fail(err); }
    });
    paint();
    // In a host, the whole app notifies (one worker, every module's notices): its name, not the module's.
    return [block(null, hint(t('kit.notifications.intro', { app: host?.name || app.name })), status, row(enable, test)),
      block(t('kit.notifications.devices'), box)];
  }

  /**
   * The host's daily summary (host.js `day`, day.js): a notice in the morning with what someone has
   * for today and one in the evening with what they did, each with its switch, its time, a switch
   * for each module in use that gives it something (`/api/modules`' `day`), when there are two or
   * more to choose from, and a button to its page. Kept in their row at the host's root
   * (`prefs.day`, PATCH /api/me there), which knows it: a module's /api/me keeps only its own keys.
   * The time is two lists, its hour and its minutes every five, the steps the server keeps: a time
   * field took any minute on an iPhone (its wheel has no steps), and 16:37 was kept as 16:35.
   */
  /**
   * Settings › Sample data (sample-data.js): an example in every module the person uses, to try the
   * app or record it without filling anything by hand. Added with one button (where the host has
   * several, a dialog to choose one, named in the host's catalog: `host.sampleData.words`); once
   * there, which one, where, and another button to take it away, which asks first: all of the
   * example goes, also what the person added or changed inside it.
   */
  function sampleSection() {
    const box = el('div', {});
    const option = host.sampleData && typeof host.sampleData === 'object' ? host.sampleData : {};
    const names = (mounts) => listFormat({ type: 'conjunction' })
      .format(mounts.map((mount) => inUse.find((m) => m.mount === mount)?.name || mount));
    const busy = (target, on) => { if (target) target.disabled = on; };
    let last = null;
    /** The host's catalog, where the examples are named (`words`): its words, or null without them. */
    const hostWords = () => new Promise((resolve) => {
      if (!option.words) { resolve(null); return; }
      const here = { mount: '', path: '/' };
      const now = moduleWords(here, currentLanguage(), () => resolve(moduleWords(here, currentLanguage()) ?? null));
      if (now !== undefined) resolve(now);
    });
    let words = null;
    /** An example's name or line (`title`, `hint`), from those words; null while they come or without one. */
    const wordOf = (id, part) => {
      const value = option.words ? words?.[`${option.words}${id}.${part}`] : null;
      return typeof value === 'string' ? value : null;
    };
    // Asked as the section opens, so the dialog and the line that names the example have them.
    hostWords().then((came) => { words = came; if (!closed && last) paint(last); });
    /** Which example, when there are several: a dialog with one button each. → its id, or null. */
    const choose = async (examples) => {
      words = await hostWords();
      return new Promise((resolve) => {
        let picked = null;
        let dialog = null;
        const choice = (id) => el('button', {
          type: 'button', class: 'kit-sample-choice',
          onClick: () => { picked = id; dialog?.close(); },
        }, el('strong', { text: wordOf(id, 'title') || id }), wordOf(id, 'hint') ? el('span', { text: wordOf(id, 'hint') }) : null);
        dialog = openDialog({
          title: t('kit.sample.chooseTitle'),
          content: [hint(t('kit.sample.chooseHint')), el('div', { class: 'kit-sample-choices' }, ...examples.map(choice))],
          actions: [{ label: t('kit.cancel') }],
          onClose: () => resolve(picked),
        });
      });
    };
    const paint = (answer) => {
      if (closed || !answer) return;
      last = answer;
      if (answer.present) {
        const take = button(t('kit.sample.remove'), async () => {
          if (!(await confirmDialog(t('kit.sample.confirmRemove'), { title: t('kit.sample.confirmTitle'), confirm: t('kit.sample.remove') }))) return;
          busy(take, true);
          try {
            await api.root.delete('/api/me/sample-data');
            toast(t('kit.sample.removed'));
            paint(await api.root.get('/api/me/sample-data'));
          } catch (err) { busy(take, false); fail(err); }
        });
        const name = answer.example ? wordOf(answer.example, 'title') : null;
        clear(box).append(block(null,
          hint(name ? t('kit.sample.presentNamed', { example: name, modules: names(answer.modules) })
            : t('kit.sample.present', { modules: names(answer.modules) })),
          hint(t('kit.sample.removeHint')),
          row(take)));
        return;
      }
      const examples = Array.isArray(answer.examples) && answer.examples.length ? answer.examples : [null];
      const add = answer.available?.length ? button(t('kit.sample.add'), async () => {
        const example = examples.length > 1 ? await choose(examples) : examples[0];
        if (examples.length > 1 && !example) return;
        busy(add, true);
        try {
          const out = await api.root.post('/api/me/sample-data', { locale: currentLanguage(), ...(example ? { example } : {}) });
          toast(t('kit.sample.added', { modules: names(out.modules || []) }));
          paint(await api.root.get('/api/me/sample-data'));
        } catch (err) { busy(add, false); fail(err); }
      }, 'primary') : null;
      clear(box).append(block(null,
        hint(t('kit.sample.intro', { app: host.name })),
        add ? hint(t('kit.sample.removeLater')) : hint(t('kit.sample.none')),
        add ? row(add) : null));
    };
    api.root.get('/api/me/sample-data').then(paint, fail);
    return box;
  }

  /**
   * Settings › Calendar: a switch for each module with dates that the person uses, whether it shows
   * on the calendar (its page, its link and the assistants' tool, calendar.js), for every plan; and
   * under them, where the host has it, the link for calendar apps (calendarFeed). A switch that
   * can't be saved goes back.
   */
  function calendarSection() {
    const modules = el('div', {});
    const paint = (answer) => {
      if (closed || !answer?.modules?.length) return;
      clear(modules).append(block(t('kit.calendar.modulesTitle'),
        hint(t(host.calendarFeed ? 'kit.calendar.modulesHintFeed' : 'kit.calendar.modulesHint')),
        ...answer.modules.map((m) => switchRow(m.name, {
          checked: m.shown,
          onChange: async (shown) => {
            try {
              await api.root.put(`/api/me/calendar/modules/${encodeURIComponent(m.mount)}`, { shown });
            } catch (err) {
              fail(err);
              throw err;   // the switch goes back
            }
          },
        }))));
    };
    if (host.calendarModules) api.root.get('/api/me/calendar/modules').then(paint, fail);
    return el('div', {}, modules, host.calendarFeed ? calendarFeed() : null);
  }

  /**
   * The host's calendar in Google Calendar, Outlook or Apple Calendar (calendar-feed.js): a secret
   * link of the person's, made here, copied, made again (the old one stops) or turned off, with a
   * line for each calendar app on how to subscribe. Where the plan doesn't include it, the plan's.
   * Its first block is titled: it goes under the module switches (calendarSection).
   */
  function calendarFeed() {
    const box = el('div', {});
    const native = inApp();
    /** A calendar app's own way in: outside the suite's app, in the browser or the system's app. */
    const away = (href, text) => el('a', {
      class: 'kit-btn kit-btn--small', href, target: '_blank', rel: 'noopener',
      onClick: (ev) => { if (native && openExternal(href)) ev.preventDefault(); },
    }, icon('calendar'), el('span', { text }));
    const change = async (method) => {
      try {
        paint(method === 'POST' ? await api.root.post('/api/me/calendar-feed') : await api.root.delete('/api/me/calendar-feed'));
      } catch (err) { fail(err); }
    };
    const paint = (answer) => {
      if (closed) return;
      const feed = answer.feed;
      const intro = hint(t('kit.calendarFeed.intro', { app: host.name }));
      const plan = answer.included ? null : hint(t(feed ? 'kit.calendarFeed.paused' : 'kit.calendarFeed.pro'));
      const seePlan = !answer.included && openPlan ? button(t('kit.plan.see'), () => openPlan(), 'primary') : null;
      if (!feed) {
        clear(box).append(block(t('kit.calendarFeed.title'), intro, plan,
          row(answer.included ? button(t('kit.calendarFeed.create'), () => change('POST'), 'primary') : seePlan)));
        return;
      }
      const value = el('code', { text: feed.url || '' });
      const read = feed.used_at ? t('kit.calendarFeed.read', { when: formatDateTime(feed.used_at) }) : t('kit.calendarFeed.unread');
      clear(box).append(
        block(t('kit.calendarFeed.title'), intro, plan, seePlan ? row(seePlan) : null,
          feed.url
            ? el('div', { class: 'kit-copy' }, value, el('button', { type: 'button', class: 'kit-link', text: t('kit.copy'), onClick: () => copyText(feed.url, value) }))
            : hint(t('kit.calendarFeed.lost')),
          hint(t('kit.calendarFeed.secret')), hint(read),
          feed.webcal ? row(
            away(`https://calendar.google.com/calendar/render?cid=${encodeURIComponent(feed.webcal)}`, t('kit.calendarFeed.google')),
            // In the phone app, webcal: only where it says it opens it (app 0.6.5); before, an https address that sends there.
            away(native && !can('webcal') && feed.subscribe ? feed.subscribe : feed.webcal, t('kit.calendarFeed.apple')),
          ) : null),
        // Android's Google Calendar app can't subscribe to a link: it is added on a computer, right after Google's.
        block(t('kit.calendarFeed.howTitle'), hint(t('kit.calendarFeed.howGoogle')), hint(t('kit.calendarFeed.howAndroid')),
          hint(t('kit.calendarFeed.howOutlook')), hint(t('kit.calendarFeed.howApple'))),
        block(null, row(
          button(t('kit.calendarFeed.renew'), async () => {
            if (await confirmDialog(t('kit.calendarFeed.confirmRenew'), { confirm: t('kit.calendarFeed.renew') })) change('POST');
          }),
          button(t('kit.calendarFeed.off'), async () => {
            if (await confirmDialog(t('kit.calendarFeed.confirmOff', { app: host.name }), { confirm: t('kit.calendarFeed.off') })) change('DELETE');
          }, 'danger-quiet'),
        )),
      );
    };
    api.root.get('/api/me/calendar-feed').then(paint, fail);
    return box;
  }

  function daySummary() {
    const box = el('div', { class: 'kit-day-list' });
    const page = host.day;
    const two = (n) => String(n).padStart(2, '0');
    /** The hours as the language writes them ("08", "08 AM"), each with its HH; the minutes every five. */
    const hours = () => Array.from({ length: 24 }, (_, h) => [two(h), dateFormat({ hour: '2-digit', timeZone: 'UTC' }).format(Date.UTC(2000, 0, 1, h))]);
    const MINUTES = Array.from({ length: 12 }, (_, i) => [two(i * 5), two(i * 5)]);
    const DAY_TIMES = { morning: '08:00', evening: '19:00' };
    /** A list of HH or MM, on `value`, or on the step of five under it (a time kept before the steps). */
    const list = (options, value, label) => {
      const kept = options.some(([v]) => v === value) ? value : two(Number(value) - (Number(value) % 5));
      const node = el('select', { class: 'kit-input kit-day__part', 'aria-label': label },
        options.map(([v, text]) => el('option', { value: v, text, selected: v === kept })));
      node.value = kept;
      return node;
    };
    const send = (kind, change) => keep('PATCH', '/api/me', { prefs: { day: { [kind]: change } } }, { root: true });
    /**
     * Its page: in Work's shell, in a window of its own (the shell's `open`), Settings closing over
     * it; from a module's page, the host's app opening on it (`/?open=`), never the page alone.
     */
    const link = (url, iconName, text) => {
      const shell = hostInfo.shell && !workRegistry();
      return el('a', {
        class: 'kit-btn kit-btn--small kit-day__see', href: shell ? openAddress(url) : url,
        onClick: (ev) => { if (openInWork(ev)) close(); },
      }, icon(iconName), el('span', { text }));
    };
    /** The modules in use that give this notice something, in the person's order. */
    const sourcesOf = (kind) => inUse.filter((m) => m.active !== false && Array.isArray(m.day)
      && m.day.includes(kind === 'morning' ? 'agenda' : 'done'));
    /** Each module's switch in a notice: on unless taken out; the summary and its page leave it out. */
    const included = (kind, prefs) => {
      const sources = sourcesOf(kind);
      if (sources.length < 2) return null;
      const rows = sources.map((m) => {
        const row = switchRow(m.name, {
          checked: prefs.modules?.[m.mount] !== false,
          onChange: async (on) => {
            try {
              await send(kind, { modules: { [m.mount]: on } });
              prefs.modules = { ...prefs.modules, [m.mount]: on };
            } catch (err) {
              fail(err);
              throw err;   // the switch goes back
            }
          },
        });
        row.className += ' kit-switch-row--swatch';
        row.firstChild.prepend(m.icon
          ? el('img', { class: 'kit-day__icon', src: m.icon, alt: '', width: 20, height: 20 })
          : el('span', { class: 'kit-nav__swatch', style: m.color ? `background:${m.color}` : null }));
        return row;
      });
      return el('div', { class: 'kit-day__modules', role: 'group', 'aria-label': t('kit.day.includes') },
        el('span', { class: 'kit-day__label', text: t('kit.day.includes') }), ...rows);
    };
    const notice = (kind, prefs) => {
      let at = /^\d{2}:\d{2}$/.test(prefs.at || '') ? prefs.at : DAY_TIMES[kind];
      const hour = list(hours(), at.slice(0, 2), t('kit.day.hour'));
      const minute = list(MINUTES, at.slice(3, 5), t('kit.day.minute'));
      hour.id = `kit-day-${kind}-time`;
      const show = (value) => {
        hour.value = value.slice(0, 2);
        minute.value = value.slice(3, 5);
      };
      // Either list changed: the time they make together, kept; refused, back to the one before.
      const changed = async () => {
        const chosen = `${hour.value}:${minute.value}`;
        if (chosen === at) return;
        const was = at;
        at = chosen;
        try {
          await send(kind, { at: chosen });
          prefs.at = chosen;
        } catch (err) {
          at = was;
          show(was);
          fail(err);
        }
      };
      hour.addEventListener('change', changed);
      minute.addEventListener('change', changed);
      const time = el('span', { class: 'kit-day__clock', role: 'group', 'aria-label': t('kit.day.time') },
        hour, el('span', { class: 'kit-day__colon', 'aria-hidden': 'true', text: ':' }), minute);
      const toggle = switchRow(t(`kit.day.${kind}`), {
        checked: prefs.on,
        hint: t(`kit.day.${kind}Hint`),
        onChange: async (on) => {
          try {
            await send(kind, { on });
            prefs.on = on;
          } catch (err) {
            fail(err);
            throw err;   // the switch goes back
          }
        },
      });
      const morning = kind === 'morning';
      const url = morning ? page : `${page}?v=done`;
      return el('section', { class: 'kit-day' }, toggle,
        el('label', { class: 'kit-day__time', for: hour.id }, el('span', { text: t('kit.day.time') }), time),
        included(kind, prefs),
        link(url, morning ? 'sun' : 'moon', t(morning ? 'kit.day.seeToday' : 'kit.day.seeDone')));
    };
    // Drawn again when the modules in use come from the server (onModules): their switches with them.
    let stored = null;
    const paint = () => {
      if (!stored || closed) return;
      clear(box).append(notice('morning', stored.morning), notice('evening', stored.evening));
    };
    onModules.push(paint);
    api.request('GET', '/api/me', undefined, { root: true })
      .then(({ user } = {}) => {
        if (closed) return;
        const prefs = user?.prefs?.day || {};
        stored = {
          morning: { on: true, at: '08:00', modules: {}, ...prefs.morning },
          evening: { on: true, at: '19:00', modules: {}, ...prefs.evening },
        };
        paint();
      }, fail);
    return [block(null, hint(t('kit.day.intro', { app: hostInfo.name || host.name })), box, hint(t('kit.day.devices')))];
  }

  /**
   * Inside the suite's app on a phone: its notices are the app's own, never Web Push (the web view
   * has none, and a notice would come twice). An app that notifies (its 'push') says whether the
   * phone allows them (`push-state`) and opens its own settings; one from before says they come
   * with an update. The devices and the test, as anywhere.
   */
  function appNotifications() {
    const product = host?.name || app.name;
    const pushing = can('push');
    const off = el('div', { class: 'kit-notice', role: 'status', hidden: true },
      el('strong', { text: t('kit.notifications.offTitle') }), el('p', { text: t('kit.notifications.offText', { app: product }) }));
    const settings = pushing ? button('', () => openAppSettings(), 'primary') : null;
    const paintState = () => {
      const view = appNotificationsView(pushing ? lastNative('push-state')?.state : null);
      off.hidden = !view.off;
      if (settings) settings.textContent = t(view.button);
    };
    paintState();
    if (pushing) {
      const stop = onNative('push-state', paintState);
      cleanups.push(stop);
    }
    const box = el('div', { class: 'kit-list' });
    const paint = async () => {
      let devices = [];
      try { devices = await (await pushApi()).get('/api/push/devices'); } catch (err) { fail(err); }
      const mine = await ownEndpoint();
      clear(box).append(...(devices.length ? devices.map((d) => noticeDeviceRow(d, { mine, userId: state.user?.id, onGone: paint, fail }))
        : [el('div', { class: 'kit-list__row' }, hint(t('kit.notifications.none')))]));
    };
    const test = button(t('kit.notifications.test'), async () => {
      try {
        const result = await (await pushApi()).post('/api/push/test');
        toast(t(result.no_devices ? 'kit.notifications.none' : 'kit.notifications.testSent'));
      } catch (err) { fail(err); }
    });
    paint();
    return [block(null, off, hint(t(pushing ? 'kit.notifications.inApp' : 'kit.notifications.appUpdate', { app: product })), row(settings, test)),
      block(t('kit.notifications.devices'), box)];
  }

  /* ---------------------------------- plan ---------------------------------- */

  function plan() {
    const box = el('div', { class: 'kit-stack' });
    const payments = selling ? planPayments({
      hideCheckout, fail, refresh: () => load(), appName: host?.name || app.name, benefit: benefitText,
    }) : null;
    // Inside the suite's app that sells: its store, for whoever has a plan above theirs to go to.
    const storeBlock = store ? block(t('kit.plan.upgradeTitle'), hint(t('kit.plan.storeHint')),
      row(button(t('kit.plan.see'), () => storePurchase(), 'primary'))) : null;
    if (storeBlock) storeBlock.hidden = true;
    const benefits = el('div', {});
    const usage = host ? yourUsage({ offer: payments?.blocks[1] || null, storeBlock }) : null;
    const paint = (answer) => {
      const name = answer.plan?.name ? t(answer.plan.name) : '—';
      const until = answer.ends
        ? el('p', { class: 'kit-plan-card__until', text: t('kit.plan.untilDate', { date: formatDateTime(answer.ends, { dateStyle: 'long' }) }) }) : null;
      // The plan as a card of its own: its name large, and until when, under what it is.
      clear(box).append(el('div', { class: 'kit-plan-card' },
        el('span', { class: 'kit-plan-card__label', text: t('kit.plan.current') }),
        el('strong', { class: 'kit-plan-card__name', text: answer.unlimited ? t('kit.plan.unlimited') : name }),
        until, payments?.status), benefits);
      paintBenefits(benefits, answer);
      if (options.plan?.render) box.append(options.plan.render(answer));
      if (storeBlock) {
        const order = (answer.plans || []).map((p) => p.id);
        // The top plan too while it ends on a date (a gift): it can be carried on by paying.
        const top = order.length > 0 && order.at(-1) === (answer.plan?.id ?? null);
        storeBlock.hidden = Boolean(answer.unlimited) || (top && !answer.ends);
        usage?.sync();
      }
      if (!payments) return;
      // Held by a live subscription, the plan's end is its period's (said under it), not the grace after it.
      if (until) until.hidden = true;
      payments.paint(answer).then((state) => {
        if (state && until) until.hidden = state.holds || state.noted;
        // Who pays already, here or in a store, or before sales open: nothing to buy in the store either.
        if (storeBlock && state?.sells === false) storeBlock.hidden = true;
        usage?.sync();
      });
    };
    // The newest answer wins: one read before the plan arrived from billingReturn mustn't paint over it.
    let reading = 0;
    const load = async () => {
      const turn = ++reading;
      try {
        const answer = await api.get('/api/me/entitlements');
        if (turn === reading) paint(answer);
      } catch (err) { if (turn === reading) fail(err); }
    };
    load();
    if (payments || storeBlock) {
      // Back from the checkout, or from the app's store (plan.js storePurchase), the plan read again is painted here too.
      const onPlan = (event) => {
        if (!event?.detail) return;
        reading++;
        // A new plan: what the other modules include and what is used under it, asked again too.
        othersFeatures = null;
        paint(event.detail);
        usage?.read();
      };
      document.addEventListener(PLAN_EVENT, onPlan);
      cleanups.push(() => document.removeEventListener(PLAN_EVENT, onPlan));
    }
    return [block(null, box), ...(usage ? [usage.node] : []), ...(payments ? payments.blocks : []), ...(storeBlock ? [storeBlock] : [])];
  }

  /**
   * What the person uses, under their plan: in a host, what they keep in each module in use against
   * the plan's caps, their storage and their calls from assistants (GET /api/me/usage at the host's
   * root, usage.js), drawn as the admin sees it. Near a cap it says so first, with the way to a
   * bigger plan when there is one here: the plans on offer below (`offer`) or the app's store
   * (`storeBlock`), as they show; `sync()` looks again once they have, and `read()` asks again (a new
   * plan). Where nothing answers (an app on its own, an older host, offline), the block goes.
   */
  function yourUsage({ offer, storeBlock }) {
    const body = el('div', { class: 'kit-stack' }, hint(t('kit.usage.loading')));
    const node = block(t('kit.usage.title'), body);
    const way = button(t('kit.plan.see'), () => {
      if (storeBlock && !storeBlock.hidden) return storePurchase();
      offer.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
      offer.querySelector?.('button')?.focus({ preventScroll: true });
      return undefined;
    }, 'primary');
    const sync = () => { way.hidden = !((storeBlock && !storeBlock.hidden) || (offer && !offer.hidden)); };
    sync();
    let reading = 0;
    const read = () => {
      const turn = ++reading;
      Promise.all([api.root.get('/api/me/usage'), usageCode()]).then(([usage, { atLimit, usageGroups }]) => {
        if (closed || turn !== reading) return;
        node.hidden = false;
        // What is at a cap, as they count it ("2 projects"), the worst first: which module is plain.
        const capped = atLimit(usage);
        const level = capped[0]?.level;
        const alert = level
          ? el('div', { class: `kit-notice kit-usage__alert kit-usage__alert--${level}`, role: 'status' },
            el('p', { text: t(`kit.usage.${level}Notice`) }),
            el('div', { class: 'kit-usage__at' }, capped.map((c) => el('span', {
              class: `kit-badge kit-badge--${c.level === 'reached' ? 'danger' : 'warn'}`, 'data-level': c.level, text: c.text,
            }))), way) : null;
        clear(body).append(...(alert ? [alert] : []), hint(t('kit.usage.lead')), usageGroups(usage));
      }).catch(() => { if (turn === reading) node.hidden = true; });
    };
    read();
    return { node, sync, read };
  }

  /**
   * What the plan includes, line by line: the features this app declares and, in a host, those of
   * every other module in use and the host's own too (each answers for its own, at its
   * /api/me/entitlements), once they come. Without any the kit can name, nothing.
   */
  let othersFeatures = null;
  function paintBenefits(node, answer) {
    const draw = (features) => {
      const lines = planBenefits(features, { app: host?.name || app.name });
      clear(node).append(...(lines.length ? [
        el('h3', { class: 'kit-benefits__title', text: t('kit.plan.benefitsTitle') }),
        el('ul', { class: 'kit-benefits' }, lines.map(({ text, included }) => el('li', { class: included ? null : 'kit-benefits__no' },
          icon(included ? 'check' : 'minus'), el('span', { text })))),
      ] : []));
    };
    const own = answer.features || {};
    draw(own);
    if (!host) return;
    const others = inUse.filter((m) => m.active && m.mount !== host.mount && m.path);
    // The host's own too, at its root: what is its alone, such as the calls from assistants of its
    // one MCP, which no module answers for (a module may still declare its own daily ones).
    othersFeatures ||= Promise.all([
      api.root.get('/api/me/entitlements').catch(() => null),
      ...others.map((m) => fetch(`${m.path}api/me/entitlements`, { credentials: 'same-origin' })
        .then((res) => (res.ok ? res.json() : null))
        .catch(() => null)),
    ])
      .then((answers) => Object.assign({}, ...answers.map((a) => a?.features || {})));
    const asked = othersFeatures;
    // Only the newest: one asked under the plan before mustn't paint over the new one's.
    asked.then((more) => { if (!closed && asked === othersFeatures && node.isConnected !== false) draw({ ...more, ...own }); });
  }

  /* ---------------------------------- data ---------------------------------- */

  /**
   * Asks before what can't be undone from here: the word typed, and the
   * password and code of an account that has them here. `run(body)` is the
   * request; while it fails the dialog stays open and says why. Resolves with
   * its answer, or null when the person leaves it.
   */
  async function sure({ title, lines, confirm, run }) {
    // With WorkOS, the password they have there, when they sign in with one: the server asks for it
    // as it asks for a local one (api.js identityCheck). Not knowing, it is asked.
    const signIn = provider === 'workos' ? await api.get('/api/me/sign-in').catch(() => null) : null;
    const atWorkos = provider === 'workos' && signIn?.password !== false;
    // Where they sign in with a password the button waits for it too, as for the word: the server
    // refuses an empty one (403 wrong_password) and nothing goes, but the red button was lit. Not
    // knowing how they sign in, it doesn't wait.
    const needsPassword = local ? state.user?.has_password === true : signIn?.method === 'password';
    return new Promise((resolve) => {
      let answer = null;
      const word = t('kit.data.confirmWord');
      const typed = input({ id: 'kit-sure-word', autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false' });
      // Not every app tells the browser whether the account has a password: only "none" leaves it out.
      const pass = (local && state.user?.has_password !== false) || atWorkos
        ? input({ id: 'kit-sure-password', type: 'password', autocomplete: 'current-password' }) : null;
      const code = local ? input({ id: 'kit-sure-code', autocomplete: 'one-time-code', autocapitalize: 'none', spellcheck: 'false', maxlength: '12' }) : null;
      const codeRow = code ? field(t('kit.twoFactor.codeOrRecovery'), code) : null;
      if (codeRow) codeRow.hidden = !state.user?.two_factor;
      const error = el('p', { class: 'kit-error', role: 'alert', hidden: true });
      const { dialog } = openDialog({
        title,
        content: el('div', { class: 'kit-stack kit-sure' },
          ...lines.filter(Boolean).map((line) => (typeof line === 'string' ? el('p', { text: line }) : line)),
          field(t('kit.data.typeWord', { word }), typed),
          pass ? field(t('kit.security.currentPassword'), revealable(pass)) : null,
          codeRow,
          error),
        actions: [
          { label: t('kit.cancel') },
          {
            label: confirm, danger: true,
            onClick: async () => {
              try {
                answer = await run({
                  confirm: true, ...(pass ? { password: pass.value } : {}), ...(codeRow && !codeRow.hidden ? { code: code.value.trim() } : {}),
                });
                return true;
              } catch (err) {
                // A second step the page didn't know of: its code is asked for now.
                if (err.code === 'code_invalid' && codeRow?.hidden) { codeRow.hidden = false; code.focus(); }
                error.textContent = errorMessage(err);
                error.hidden = false;
                return false;
              }
            },
          },
        ],
        onClose: () => resolve(answer),
      });
      // The button waits for the word: a slip of the finger is not a decision. And for the password,
      // where they sign in with one.
      const go = dialog.querySelector('.kit-btn--danger');
      const check = () => {
        go.disabled = typed.value.trim().toLocaleUpperCase() !== word.toLocaleUpperCase() || Boolean(needsPassword && pass && !pass.value);
      };
      typed.addEventListener('input', check);
      pass?.addEventListener('input', check);
      check();
      typed.focus();
    });
  }

  /**
   * Your data: everything of yours in a zip, and a copy made that way brought
   * in, here or in another install (suite-core portability.js). What a copy
   * brings, and what "replace" would delete, is said before anything changes.
   * Last, what goes for good: erasing what one has in this app and keeping the
   * account, and deleting the account, which waits the install's days first.
   */
  function data({ module: withModule = true, account: withAccount = true } = {}) {
    const describe = options.describeData || ((tables = {}) => t('kit.data.rows', { n: Object.values(tables).reduce((a, b) => a + b, 0) }));
    const area = el('div', { class: 'kit-stack' });
    const file = el('input', { type: 'file', accept: '.zip,application/zip', id: 'kit-data-file' });
    const check = button(t('kit.data.check'), async () => {
      const chosen = file.files?.[0];
      if (!chosen) return;
      // Over what this install takes, said before sending it: whatever stands before the server
      // (Cloudflare, at 100 MB) may cut it with a page of its own, or the connection, which read as
      // no signal.
      const most = Number(config.app?.imports?.max_bytes) || 0;
      if (most && chosen.size > most) {
        showError(new ApiError(413, 'file_too_large', { max_mb: Math.floor(most / (1024 * 1024)) }));
        return;
      }
      check.disabled = true;
      try {
        showPlan(await api.upload('/api/me/import', chosen));
      } catch (err) { fail(err); } finally { check.disabled = !file.files?.length; }
    });
    check.disabled = true;
    file.addEventListener('change', () => { check.disabled = !file.files?.length; clear(area); });

    function showPlan(answer) {
      const copy = answer.copy;
      const has = answer.replace || {};
      const owned = Object.values(has).reduce((a, b) => a + b, 0);
      // The groups shared with other people that "replace" takes them out of, by their names
      // (people's own words, never translated): said before, and confirmed with the rest.
      const shown = answer.hand_over || [];
      const leaving = shown.map((o) => o.name);
      const handOver = leaving.length ? t('kit.data.handOver', { names: listFormat({ type: 'conjunction' }).format(leaving) }) : '';
      // What they share with other people passes to them: said too, by the names they know it by.
      const sharedNames = answer.shared || [];
      const passesOn = sharedNames.length ? t('kit.data.sharedPassesOn', { names: listFormat({ type: 'conjunction' }).format(sharedNames) }) : '';
      // What the copy didn't take because it is shared (portability.js left_out): said, as the
      // copy promises, so nobody thinks it lost them.
      const leftOut = copy.left_out && typeof copy.left_out === 'object' ? copy.left_out : {};
      const leftCount = Object.values(leftOut).reduce((a, b) => a + (Number(b) || 0), 0);
      const replace = el('input', { type: 'checkbox', id: 'kit-data-replace' });
      const post = (body) => api.post(`/api/me/import/${encodeURIComponent(answer.import_id)}`, body);
      const done = (result) => {
        toast(t('kit.data.done', { what: describe(result.imported.tables) }));
        // Everything shown comes back with what arrived.
        setTimeout(() => window.location.reload(), 1200);
      };
      const apply = button(t('kit.data.apply'), async () => {
        if (replace.checked) {
          // Replacing empties what they have here first, as erasing does: asked as erasing is, the
          // word typed and the password given (the server asks for both).
          const text = [t('kit.data.replaceText', { what: describe(has) }), handOver, passesOn].filter(Boolean).join(' ');
          apply.disabled = true;
          const result = await sure({
            title: t('kit.data.replaceTitle'), lines: [text], confirm: t('kit.data.replaceButton'),
            // The groups as they were shown: if they have changed since, the server says so (409) and nothing is done.
            run: (asked) => post({
              ...asked, replace: true, ...(Array.isArray(answer.hand_over) ? { hand_over: shown.map((o) => o.id) } : {}),
            }),
          }).catch((err) => { fail(err); return null; });
          if (result) done(result);
          else apply.disabled = false;
          return;
        }
        apply.disabled = true;
        try {
          done(await post({ replace: false }));
        } catch (err) { fail(err); apply.disabled = false; }
      }, 'primary');
      apply.disabled = Boolean(copy.applied_at);
      const discard = button(t('kit.data.discard'), async () => {
        // If it doesn't reach the server, it expires by itself in a day.
        await api.delete(`/api/me/import/${encodeURIComponent(answer.import_id)}`).catch(() => {});
        clear(area);
        file.value = '';
        check.disabled = true;
      }, 'quiet');
      // The kit's append and not the area's own: that one writes a line left out as the text "null".
      append(clear(area),
        el('p', { text: t('kit.data.plan', { account: answer.account || '', date: formatDateTime(copy.created_at, { dateStyle: 'medium' }), what: describe(copy.tables) }) }),
        copy.applied_at ? hint(t('kit.data.applied')) : null,
        owned || leaving.length ? el('label', { class: 'kit-check' }, replace, el('span', { text: t('kit.data.replace', { what: describe(has) }) })) : null,
        leaving.length ? hint(handOver) : null,
        owned && passesOn ? hint(passesOn) : null,
        leftCount ? hint(t('kit.data.leftOut', { what: describe(leftOut) })) : null,
        row(discard, apply));
    }

    const note = () => (options.shareNote ? hint(options.shareNote) : null);
    // In a host the account is the host's: deleting it takes every module. What is shared, said
    // for all of them: each module's own note speaks only of its things.
    const product = host?.name || app.name;
    const sharedOnDelete = host ? t('kit.data.deleteShared') : options.shareNote;
    const downloadFirst = () => (modules.data
      ? el('p', {}, t('kit.data.downloadFirst'), ' ', el('a', { class: 'kit-link', href: at('/api/me/export'), download: '', text: t('kit.data.export') }))
      : null);
    // Deleting the account takes every module of a host, and each module's copy is its own: one
    // link for each, also for the ones this person has turned off, which keep what they had.
    const downloadEach = () => (host && inUse.length
      ? el('p', {}, t('kit.data.downloadEach'), ' ', ...inUse.flatMap((m, i) => [i ? ' · ' : '',
        el('a', { class: 'kit-link', href: `/${m.mount}/api/me/export`, download: '', text: m.name })]))
      : downloadFirst());

    // Erasing is not deleting the account: said, with where that is (in a host its own section of
    // Settings; an app on its own has it under this one).
    const keepsAccount = () => (deletionDays == null ? t('kit.data.eraseKeeps')
      : t(host ? 'kit.data.eraseKeepsGoTo' : 'kit.data.eraseKeepsBelow', { section: t('kit.data.deleteTitle') }));

    const erase = button(t('kit.data.eraseButton'), async () => {
      const done = await sure({
        title: t('kit.data.eraseAsk', { app: app.name }),
        lines: [t('kit.data.eraseText', { app: app.name }), keepsAccount(), options.shareNote, downloadFirst()],
        confirm: t('kit.data.eraseConfirm'),
        run: (body) => api.post('/api/me/erase', body),
      });
      if (!done) return;
      toast(t('kit.data.erased'));
      // Everything shown goes with it.
      setTimeout(() => window.location.reload(), 1200);
    }, 'danger-quiet');

    const remove = button(t('kit.data.deleteButton'), async () => {
      const inStores = modules.stores ? await storeSubscriptions() : [];
      if (inStores === undefined) return;
      const identity = deletionIdentity ? await identityChoice() : null;
      if (identity === undefined) return;
      const done = await sure({
        title: t('kit.data.deleteAsk'),
        lines: [
          t('kit.data.deleteText', { app: product, n: deletionDays }), sharedOnDelete,
          modules.billing ? t('kit.data.deleteBilling') : null, ...inStores, identity?.node, downloadEach(),
        ],
        confirm: t('kit.data.deleteConfirm'),
        run: async (given) => {
          const body = identity ? { ...given, identity: identity.box.checked } : given;
          // The sign-in screen says until when (signin.js farewell). Left before asking: the
          // session ends with the request, and the app may reload for that before the answer.
          const remember = (value) => { try { sessionStorage.setItem('suite.deletion', value); } catch { /* private mode */ } };
          remember(new Date(Date.now() + deletionDays * 24 * 60 * 60 * 1000).toISOString());
          try {
            const answer = await api.post('/api/me/deletion', body);
            remember(answer.delete_after || '');
            return answer;
          } catch (err) {
            try { sessionStorage.removeItem('suite.deletion'); } catch { /* private mode */ }
            throw err;
          }
        },
      });
      if (!done) return;
      // As signing out leaves (signin.js): every app's copy on this device goes with the account, the
      // suite's app is told, and the whole window goes to the provider's page or this site's sign-in
      // (in the suite's app, its own, without the farewell notice). Its notices went at the server.
      await leave({ answer: done });
    }, 'danger-quiet');

    /**
     * What goes on after the account, where the install sells in the stores: a subscription bought
     * in the App Store or Google Play, which no server can stop, only the person, in the store. Said
     * before they confirm, with where to cancel it as Settings › Plan says it (`kit.plan.store.*`).
     * → the lines (none without one), or undefined when it couldn't be known (offline: said, and
     * nothing is deleted).
     */
    async function storeSubscriptions() {
      let sources;
      try {
        ({ sources } = await api.get('/api/billing/overview'));
      } catch (err) {
        showError(err);
        return undefined;
      }
      // One already cancelled in the store renews no more (Settings › Plan says until when): nothing to warn of.
      return sources.filter((s) => s.kind === 'store' && s.organization_id == null && s.ending !== true).flatMap((s) => [
        el('p', { class: 'kit-warning', text: t('kit.data.deleteStore', { plan: s.plan_name ? t(s.plan_name) : s.product }) }),
        s.store ? hint(t(`kit.plan.store.${s.store}`, { app: product })) : null,
      ]);
    }

    /**
     * Whether the login goes too, asked only of someone who uses it in other apps (by their names,
     * or "other apps" when the provider can't say just now): unticked, only this app's account goes
     * and they still sign in there. → { node, box }, null when there is nothing to ask, undefined
     * when it couldn't be known (offline: said, and nothing is deleted).
     */
    async function identityChoice() {
      let others;
      try {
        others = (await api.get('/api/me/deletion')).other_apps;
      } catch (err) {
        showError(err);
        return undefined;
      }
      if (Array.isArray(others) && !others.length) return null;
      const apps = others ? listFormat({ type: 'conjunction' }).format(others) : null;
      const vars = { app: product, apps };
      const box = el('input', { type: 'checkbox', id: 'kit-delete-identity' });
      const node = el('div', { class: 'kit-stack kit-delete-identity' },
        el('p', { text: apps ? t('kit.data.identityUsed', vars) : t('kit.data.identityUnknown', vars) }),
        el('label', { class: 'kit-check' }, box, el('span', { text: apps ? t('kit.data.identityGoes', vars) : t('kit.data.identityGoesUnknown') })),
        el('p', { class: 'kit-hint', text: apps ? t('kit.data.identityHint', vars) : t('kit.data.identityHintUnknown', vars) }));
      return { node, box };
    }

    return [
      ...(modules.data && withModule ? [
        // A link, not a fetch: the browser saves the zip as it arrives, whatever its size.
        block(t('kit.data.exportTitle'), hint(t('kit.data.exportHint', { app: app.name })),
          row(el('a', { class: 'kit-btn kit-btn--small', href: at('/api/me/export'), download: '' }, icon('download'), t('kit.data.export')))),
        block(t('kit.data.importTitle'), hint(t('kit.data.importHint')), field(t('kit.data.file'), file), row(check), area),
        block(t('kit.data.eraseTitle'), hint(t('kit.data.eraseHint', { app: app.name })), note(), row(erase)),
      ] : []),
      ...(deletionDays != null && withAccount ? [
        // In a host it is a section of its own, already named: no second title.
        block(host ? null : t('kit.data.deleteTitle'), hint(t('kit.data.deleteHint', { app: product, n: deletionDays })),
          sharedOnDelete ? hint(sharedOnDelete) : null, row(remove)),
      ] : []),
    ];
  }

  /* ---------------------------------- about --------------------------------- */

  /**
   * What is running and whether it is the latest, the live channel, what the
   * app is and "by Cronum Studio". An installed app has no reload button, so
   * the new version can be checked by hand here. And the code's notice (licenceBlock): the
   * licence, the source of the version that runs, the closed parts and whoever runs it.
   */
  function about() {
    // A module mounted in Work's shell watches no version of its own: the shell's watcher is the
    // whole app's, and so is its update (mount.js `workRegistry().updates`).
    const shell = options.updates ? null : workRegistry();
    const updates = options.updates || shell?.updates || null;
    const applyUpdate = shell?.updates ? shell.applyUpdate : options.applyUpdate;
    const serverLine = el('div', { class: 'kit-fact__value' });
    let running = el('div', { class: 'kit-fact' });
    let liveFact = el('div', { class: 'kit-fact' });
    // What runs and the live channel are known a moment after opening: painted again after each check.
    const paintFacts = () => {
      const loaded = updates?.loaded?.() || null;
      // In a host with one worker for everything, the whole app's version, with its name (update.js).
      running.replaceWith(running = fact(t('kit.about.version'), loaded?.app ? `${loaded.name ? `${loaded.name} ` : ''}v${loaded.app}` : '—',
        [loaded?.built ? formatDateTime(loaded.built) : null, loaded?.version].filter(Boolean).join(' · ')));
      liveFact.replaceWith(liveFact = fact(t('kit.about.live'), t(`kit.live.${options.live?.state || 'closed'}`)));
    };
    const check = async () => {
      clear(serverLine).append(hint(t('kit.about.checking')));
      const isNew = updates ? await updates.check({ announce: true }) : null;
      paintFacts();
      paintCards?.();
      clear(serverLine).append(...(isNew === null ? [hint(t('kit.about.unknown'))]
        : isNew ? newest() : [el('strong', { class: 'kit-fact__ok', text: t('kit.about.upToDate') })]));
    };
    // The number the server has, and the button to bring it in. The same number as the one running
    // means a new build of it: its date tells them apart.
    const newest = () => {
      const theirs = updates?.latest?.() || null;
      const loaded = updates?.loaded?.() || null;
      const sameNumber = theirs?.app && theirs.app === loaded?.app;
      return [
        el('strong', { text: theirs?.app ? `v${theirs.app}` : t('kit.about.newVersion') }),
        sameNumber && theirs.built ? el('span', { class: 'kit-hint', text: formatDateTime(theirs.built) }) : null,
        button(t('kit.about.update'), (event) => applyUpdate?.(event), 'primary'),
      ].filter(Boolean);
    };
    // The source of the version that runs, as the install says it (/api/auth/config `about`,
    // about.js): in a host, the host's. A server from before it: the product's repository.
    const source = config.about?.source
      || (host ? hostInfo.source || `https://github.com/cronumstudio/${host.id}` : app.source || `https://github.com/cronumstudio/${app.id}`);
    // Inside the app from the store, its own number: updating the page doesn't move it (native.js).
    const native = nativeInfo();
    const nativeName = { ios: 'iOS', android: 'Android' }[native?.platform];
    const facts = el('div', { class: 'kit-facts' },
      running,
      native?.version && nativeName ? fact(t('kit.about.nativeApp', { platform: nativeName }), `v${native.version}`) : null,
      liveFact,
      el('div', { class: 'kit-fact' }, el('span', { text: t('kit.about.latest') }), serverLine, button(t('kit.about.check'), check)),
      // The AGPL asks modified versions to offer their source (section 13): the exact one that runs.
      el('div', { class: 'kit-fact' }, el('span', { text: t('kit.about.source') }),
        el('a', { class: 'kit-fact__source', href: source, target: '_blank', rel: 'noopener', text: sourceText(source) })));
    const cards = host ? el('div', { class: 'kit-about-cards' }) : null;
    // The host's icon and its modules' names come with its answer of the modules: painted again then.
    const hostIcon = el('img', { alt: '', width: 54, height: 54 });
    const hostLine = el('p', {});
    const paintCards = host ? () => {
      if (closed) return;
      hostIcon.setAttribute('src', hostInfo.icon || '/icons/favicon.svg');
      const names = modulesHere().map((m) => (m.mount === host.mount ? app.name : m.name || m.mount));
      hostLine.textContent = t('kit.about.hostTagline', { apps: listFormat({ type: 'conjunction' }).format(names) });
      clear(cards).append(...modulesHere().map((m) => moduleCard(m, paintCards)));
    } : null;
    paintFacts();
    paintCards?.();
    if (host) onModules.push(paintCards);
    check();
    const head = host
      ? el('div', { class: 'kit-about' }, hostIcon, el('div', {}, el('strong', { text: host.name }), hostLine))
      : el('div', { class: 'kit-about' },
        el('img', { src: at(app.icon || '/icons/favicon.svg'), alt: '', width: 54, height: 54 }),
        el('div', {}, el('strong', { text: app.name }), app.tagline ? el('p', { text: app.tagline }) : null));
    return [
      block(null, head),
      block(null, facts),
      // In a host, a card for each module in use, with its version: the whole app updates as one.
      ...(host ? [block(t('kit.about.modulesTitle'), hint(t('kit.about.modulesHint', { app: host.name })), cards)] : []),
      ...(options.aboutExtra && !host ? [aboutOf(options.aboutExtra)] : []),
      licenceBlock(nativeName),
      block(t('kit.about.keys'), shortcuts()),
      block(null, el('div', { class: 'kit-signature' }, signature())),
    ];
  }

  /**
   * The code's notice (the AGPL's «Appropriate Legal Notices», section 0): who holds its copyright
   * and who changed it, that it is free software under the AGPL with a link to the licence, that it
   * comes with no warranty but the person's rights as a user stay, the closed parts the service runs
   * beside it (the install's SOURCE_CLOSED, and the phone's app this page is in), and the links to
   * the notices and to whoever runs the install. All from the install's `about`; a server from
   * before it still shows the licence.
   */
  function licenceBlock(nativeName) {
    const about = config.about || {};
    const name = host ? hostInfo.name || host.name : app.name;
    const away = (text, href) => (typeof href === 'string' && /^https?:\/\//.test(href)
      ? el('li', {}, el('a', { class: 'kit-link', href, target: '_blank', rel: 'noopener', text })) : null);
    const parts = [
      ...(Array.isArray(about.closed) ? about.closed : []).map((part) => ({ croc: t('kit.about.closedCroc'), payments: t('kit.about.closedPayments') })[part]),
      nativeName ? t('kit.about.closedNativeApp', { platform: nativeName }) : null,
    ].filter(Boolean);
    const links = about.links || {};
    const list = [
      away(t('kit.about.thirdParty'), about.third_party),
      away(t('kit.about.trademarks'), about.trademarks),
      away(t('kit.about.terms'), links.terms),
      away(t('kit.about.privacy'), links.privacy),
      away(t('kit.about.cookies'), links.cookies),
      away(t('kit.about.legalNotice'), links.legal),
      away(t('kit.about.support'), links.support),
    ].filter(Boolean);
    const copyright = about.copyright?.holder
      ? el('p', { class: 'kit-about-licence__copyright', text: t('kit.about.copyright', { years: about.copyright.years, holder: about.copyright.holder }) }) : null;
    return block(t('kit.about.licenseTitle'),
      copyright,
      about.modified ? hint(t('kit.about.modifiedBy', { who: about.modified })) : null,
      el('p', { text: t('kit.about.license', { app: name }) }),
      el('p', {}, el('a', { class: 'kit-link', href: about.license || 'https://www.gnu.org/licenses/agpl-3.0.html', target: '_blank', rel: 'noopener', text: t('kit.about.licenseRead') })),
      hint(t('kit.about.warranty')),
      parts.length ? hint(t('kit.about.closed', { parts: listFormat({ type: 'conjunction' }).format(parts) })) : null,
      list.length ? el('ul', { class: 'kit-about-licence__links' }, ...list) : null);
  }

  /**
   * A module's card in the host's About: its icon, name and line, the version of it this tab runs
   * (the server's until the tab has said), and a link to its website, where what it is is told.
   * Another module's line comes from its catalog: `repaintCards` (About's) paints them again then.
   */
  function moduleCard(m, repaintCards) {
    const here = m.mount === host.mount;
    const name = here ? app.name : m.name || m.mount;
    const words = here ? null : moduleWords(m, currentLanguage(), whileOpen(repaintCards));
    const taglineKey = m.settings?.tagline || 'app.tagline';
    const tagline = here ? app.tagline : typeof words?.[taglineKey] === 'string' ? words[taglineKey] : '';
    const updates = options.updates || workRegistry()?.updates;
    const version = (updates?.loaded?.()?.modules || updates?.latest?.()?.modules || {})[m.mount]?.app;
    // What it is, on its own website (`site`), in a tab of its own: not a page of Settings.
    const site = here ? options.site : m.settings?.site;
    return el('div', { class: 'kit-about-card' },
      el('img', { src: here ? at(app.icon || '/icons/favicon.svg') : m.icon, alt: '', width: 36, height: 36 }),
      el('div', { class: 'kit-about-card__text' },
        el('strong', { text: name }),
        tagline ? el('p', { text: tagline }) : null,
        el('small', { text: version ? `v${version}` : '—' }),
        typeof site === 'string' && site.startsWith('https://')
          ? el('a', { class: 'kit-link', href: site, target: '_blank', rel: 'noopener', text: t('kit.about.more', { app: name }) }) : null));
  }

  return { close, show };
}

/* --------------------------------- helpers --------------------------------- */

/**
 * The plan's features the kit can name (plans.js), in the order they are read, each with its
 * name in the catalogs (`kit.plan.benefits.<name>`, and `<name>Unlimited` for a limit without one).
 */
const BENEFITS = Object.freeze([
  ['lists.max', 'lists'], ['projects.max', 'projects'], ['notebooks.max', 'notebooks'],
  ['storage.mb', 'storage'], ['attachments', 'attachments'], ['files.per_note', 'filesPerNote'],
  ['sharing', 'sharing'], ['assign', 'assign'], ['publish', 'publish'], ['embed', 'embed'], ['templates', 'templates'], ['activity', 'activity'],
  ['retention.days', 'retention'], ['history.days', 'history'], ['mcp', 'mcp'], ['mcp.calls_per_day', 'calls'],
  ['mcp.calls_per_week', 'callsWeek'],
]);

/**
 * What a plan includes as people read it: `features` as /api/me/entitlements gives them →
 * [{ text, included }], what is included first. A limit is a number, or null for none; a flag,
 * whether it is in. A key the kit doesn't name is left out, and so are the assistant's calls when
 * the assistant isn't included, and those of the day when they are counted by the week (a host's,
 * while a module of it still declares the daily ones).
 */
export function planBenefits(features = {}, { app = '' } = {}) {
  const lines = [];
  for (const [key, name] of BENEFITS) {
    if (!(key in features)) continue;
    const value = features[key];
    if (key.startsWith('mcp.calls_per_') && features.mcp === false) continue;
    if (key === 'mcp.calls_per_day' && 'mcp.calls_per_week' in features) continue;
    if (typeof value === 'boolean') {
      lines.push({ text: t(`kit.plan.benefits.${name}`, { app }), included: value });
    } else if (value === null) {
      lines.push({ text: t(`kit.plan.benefits.${name}Unlimited`, { app }), included: true });
    } else if (typeof value === 'number') {
      const size = key === 'storage.mb' ? (value >= 1024 ? `${numberText(value / 1024)} GB` : `${numberText(value)} MB`) : null;
      lines.push({ text: t(`kit.plan.benefits.${name}`, { n: value, size, app }), included: value > 0 });
    }
  }
  return [...lines.filter((l) => l.included), ...lines.filter((l) => !l.included)];
}

/**
 * An extra given on top of the plan as people read it ("Up to 100 lists"): `feature` as the grant
 * names it, perhaps with an app's prefix (`tasks.lists.max`). Empty for one the kit can't name.
 */
function benefitText(feature, value) {
  const key = String(feature || '');
  const known = (name) => BENEFITS.some(([k]) => k === name);
  const local = known(key) ? key : key.split('.').slice(1).join('.');
  return known(local) ? planBenefits({ [local]: value })[0]?.text || '' : '';
}

const numberText = (n) => new Intl.NumberFormat(currentLanguage(), { maximumFractionDigits: 1 }).format(n);

/**
 * The keys every module answers (shell.js), the same in each: «/» to the search, «n» for a new item,
 * Escape to close what is open.
 */
function shortcuts() {
  const row = (keys, label) => el('div', { class: 'kit-fact' }, el('span', { text: label }),
    el('span', { class: 'kit-keys' }, keys.map((key) => el('kbd', { class: 'kit-key', text: key }))));
  return el('div', { class: 'kit-facts' },
    row(['/'], t('kit.about.keySearch')),
    row(['n'], t('kit.about.keyNew')),
    row(['Esc'], t('kit.about.keyClose')));
}

/**
 * The source's address as About writes it: without its scheme, and a commit's full hash cut to its
 * first 12 characters, which name it as well and fit a phone's width. The link keeps all of it.
 */
export function sourceText(url) {
  return String(url || '').replace(/^https?:\/\//, '').replace(/\b([0-9a-f]{12})[0-9a-f]{28}\b/gi, '$1');
}

function fact(label, value, detail = '') {
  return el('div', { class: 'kit-fact' }, el('span', { text: label }), el('strong', { text: value }), detail ? el('small', { text: detail }) : null);
}

/**
 * What Settings › Notifications shows inside the suite's app for the phone's permission (the app's
 * `push-state`): turned off, a notice and the way to the phone's settings; never asked, the button
 * that asks (the app shows the system's prompt); on, or not told yet, the app's settings.
 */
export function appNotificationsView(state) {
  if (state === 'denied') return { off: true, button: 'kit.notifications.goToSettings' };
  if (state === 'undetermined') return { off: false, button: 'kit.notifications.turnOn' };
  return { off: false, button: 'kit.notifications.appSettings' };
}

/** A browser and system from a user agent, short: "Chrome · Windows"; `unknown` without one. */
export function deviceName(agent = '', unknown = '—') {
  const text = String(agent || '');
  const browser = /Edg\//.test(text) ? 'Edge' : /OPR\//.test(text) ? 'Opera' : /Firefox\//.test(text) ? 'Firefox'
    : /Chrome\//.test(text) ? 'Chrome' : /Safari\//.test(text) ? 'Safari' : null;
  const system = /iPhone|iPad/.test(text) ? 'iOS' : /Android/.test(text) ? 'Android' : /Windows/.test(text) ? 'Windows'
    : /Mac OS X/.test(text) ? 'macOS' : /Linux/.test(text) ? 'Linux' : null;
  return [browser, system].filter(Boolean).join(' · ') || text.slice(0, 40) || unknown;
}

/** A text file saved on the device, made here: nothing goes to the server. */
function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
  const link = el('a', { href: url, download: name, hidden: true });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Where a page's notices are kept: the app's /api/push/…, or in a host with one worker for
 * everything (worker.js) the host's at the root, one for every module, which a module without
 * notices of its own (Next, Notes) doesn't have under its path.
 */
async function pushApi() {
  return (await hostWorker()) ? api.root : api;
}

/**
 * Notices on this device: permission, the browser's subscription with the
 * install's key, and the server told, with the device's language.
 */
export async function subscribePush() {
  // Inside the suite's app its own notices are the device's one channel: never Web Push there too.
  if (inApp()) throw new Error('in_app');
  // The kit's one way (push.js), Tasks' banner's too: permission first, then the key, the
  // subscription replaced when the key changed, on the host's one worker where there is one.
  const { subscription } = await ensureSubscription({
    key: async () => (await (await pushApi()).get('/api/push/config')).public_key,
    post: async (body) => (await pushApi()).post('/api/push/subscribe', body),
    lang: currentLanguage(),
    registration: workerRegistration,
  });
  noticesRenewed();
  return subscription;
}

/**
 * Notices on again for whoever turned them on in this browser, at the start of a session: signing
 * out in a host let go of the browser's subscription (signin.js `forgetPush`), the server may have
 * forgotten it (closed from another device, a push service's 410), or the browser renewed it. With
 * the permission still given nothing is asked; someone who never turned them on here gets nothing.
 * → true when the server has this device now.
 */
export async function renewNotices({ userId } = {}) {
  if (inApp() || !noticesOnHere(userId) || pushSupport() !== 'granted') return false;
  const push = await pushApi();
  const { public_key: key } = await push.get('/api/push/config');
  const json = await devicePushSubscription(key, { ask: false });
  const answer = await push.post('/api/push/subscribe', {
    endpoint: json.endpoint, keys: json.keys, label: navigator.userAgent.slice(0, 120), lang: currentLanguage(),
  });
  if (String(answer?.user_id) !== String(userId)) return false;
  noticesRenewed();
  return true;
}

/** This browser's own subscription's address, to know its row among the devices; null without one. */
async function ownEndpoint() {
  try {
    const registration = await workerRegistration();
    return (await registration?.pushManager?.getSubscription())?.endpoint || null;
  } catch { return null; }
}

/**
 * A row of Settings' devices with notices, each removable: a phone lost, a computer left, where
 * closing the session didn't reach (rows from before). This browser's own also lets go of its
 * subscription, so nothing here says it still gets them.
 */
function noticeDeviceRow(device, { mine, userId, onGone, fail }) {
  if (device.phone) return phoneNoticeRow(device, { onGone, fail });
  const own = Boolean(mine && device.endpoint_hint && mine.startsWith(device.endpoint_hint));
  return el('div', { class: 'kit-list__row' },
    icon(/mobile|android|iphone/i.test(device.label || '') ? 'phone' : 'device'),
    el('span', { class: 'kit-list__text' }, el('strong', { text: deviceName(device.label, t('kit.security.unknownDevice')) }),
      el('small', { text: t('kit.notifications.since', { when: formatDateTime(device.created_at) }) })),
    own ? el('span', { class: 'kit-badge kit-badge--accent', text: t('kit.security.thisDevice') }) : null,
    button(t('kit.notifications.remove'), async () => {
      try {
        await (await pushApi()).delete(`/api/push/devices/${encodeURIComponent(device.id)}`);
        if (own) {
          markNoticesOff(userId);
          const registration = await workerRegistration().catch(() => null);
          await (await registration?.pushManager?.getSubscription())?.unsubscribe().catch(() => {});
        }
        onGone();
      } catch (err) { fail(err); }
    }, 'quiet'));
}

/**
 * A phone with the suite's app among the devices with notices (push.native), by the name the app
 * gave it, its model: the test reached it while the list said no device had them. «Remove» takes
 * its token away (`DELETE /api/push/phones/:id`), so nothing more reaches it, as a browser's row
 * does; the app asks for them again only when it is opened there with notices allowed, as a
 * browser turned on again. Inside the app, its own phone says so instead: there its notices are
 * the phone's settings for the app (appNotifications).
 */
function phoneNoticeRow(device, { onGone, fail }) {
  const name = device.name || (device.platform === 'android' ? 'Android' : device.platform === 'ios' ? 'iPhone' : t('kit.security.unknownDevice'));   // i18n-exempt: the systems' names
  return el('div', { class: 'kit-list__row' },
    icon('phone'),
    el('span', { class: 'kit-list__text' }, el('strong', { text: name }),
      el('small', { text: [t('kit.notifications.phoneApp'), t('kit.notifications.since', { when: formatDateTime(device.created_at) })].join(' · ') })),
    device.current ? el('span', { class: 'kit-badge kit-badge--accent', text: t('kit.security.thisDevice') })
      : button(t('kit.notifications.remove'), async () => {
        try {
          await (await pushApi()).delete(`/api/push/phones/${encodeURIComponent(device.id)}`);
          onGone();
        } catch (err) { fail(err); }
      }, 'quiet'));
}
