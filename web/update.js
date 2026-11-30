/**
 * The notice of a new version. An app installed on the home screen has no
 * reload button, so it asks the server now and then whether the code it
 * serves is still the code this tab runs, and says so when it isn't.
 *
 * The version is a fingerprint of the front-end files the server works out
 * (`/version`); the tab's own comes in `/js/app-version.js`, which travels
 * with the code: an old cached copy of the app brings an old copy of that
 * too, so it really tells whether the latest is running.
 *
 * Lessons from Tasks (update-check.js, 1.34.1): the notice is a banner that
 * stays until the person updates or closes it, and comes back on the next
 * check —a toast went by unseen and the app stayed for days on old code
 * talking to a new server—; and updating waits for the new service worker to
 * take control before reloading, or the old one serves the old code again.
 *
 *   const updates = watchUpdates({ onUpdate: () => shell.showBanner('update', {…, action: { onClick: applyUpdate } }) });
 *
 * Quietly (`quietly`, Cronum Work's shell), no notice: the new version comes
 * in by itself when the page goes out of sight (another app, another tab)
 * with nothing typed unsaved, so the person finds it already there when they
 * come back. The notice is left for a check asked by hand, and for a page
 * that found no such moment in a day.
 *
 * A module of a host with one worker for everything (host.js `worker`,
 * worker.js) has one version with the whole app: it asks the host's /version
 * and compares it with the host's /js/app-version.js, and the notice names the
 * host (`theirs.name`, "Cronum Work"). In a frame of a host's page it says
 * nothing: that page shows the one notice for every frame.
 */

import { el } from './dom.js';
import { t } from './i18n.js';
import { at, FRAMED } from './base.js';

/**
 * The host's one worker, if there is one (worker.js hostWorker), asked once a check needs it:
 * worker.js, with push.js, comes only then, and a module mounted in Cronum Work, which never
 * watches for updates itself, doesn't evaluate them at all (audit of 6/11, perf-web-4).
 */
const hostWorker = () => import('./worker.js').then((worker) => worker.hostWorker());

const CHECK_EVERY = 10 * 60 * 1000;
const HANDOVER_MS = 3000;
/**
 * A host's one worker keeps the whole app (every module's shell): on a slow
 * phone it takes longer to install, and reloading before it takes over would
 * bring the old copy back, and with it the notice.
 */
const HOST_HANDOVER_MS = 20000;
/**
 * Quietly (`quietly`), how long a new version waits for a moment out of sight with nothing
 * unsaved before the notice shows after all: a page left in front all day, or a field always
 * written in, would otherwise stay on old code for days, which is what the notice is there for.
 */
const NOTICE_AFTER_MS = 24 * 60 * 60 * 1000;

/**
 * @param {object} options
 * @param {Function} options.onUpdate     (server) → show the notice
 * @param {Function} [options.fetch]      for tests
 * @param {Function} [options.loadLocal]  () → { version } of this tab; default: the app's js/app-version.js, at its base
 * @param {number}   [options.every]
 * @param {Function} [options.host]       () → Promise of the host's one worker or null (worker.js hostWorker)
 * @param {boolean}  [options.framed]     a frame of a host's page (base.js FRAMED)
 * @param {boolean}  [options.quietly]    bring a new version in by itself, with no notice, once the
 *   page is out of sight (another app, another tab) and nothing typed is unsaved (unsavedText);
 *   the notice only when asked by hand (`announce`) or after NOTICE_AFTER_MS without such a moment
 * @param {Function} [options.apply]      () → bring the new version in quietly; for tests
 * @returns {{ check: (opts?) => Promise<boolean|null>, stop: () => void, dismiss: () => void, loaded: () => object, latest: () => object }}
 */
export function watchUpdates({
  onUpdate, fetch: get = (...args) => globalThis.fetch(...args), every = CHECK_EVERY,
  loadLocal = null,
  timers = globalThis, doc = globalThis.document, now = Date.now, host = hostWorker, framed = FRAMED,
  quietly = false, apply = () => applyQuietly(doc),
}) {
  // The whole app's version where the host has one worker for everything; the app's own otherwise.
  const hosted = Promise.resolve().then(() => host()).catch(() => null);
  const where = async (file) => ((await hosted) ? file : at(file));
  const loadOwn = loadLocal || (async () => {
    const mod = await import(await where('/js/app-version.js'));
    return { app: mod.APP_NAME_VERSION, version: mod.APP_VERSION, built: mod.APP_BUILT, ...(mod.APP_NAME ? { name: mod.APP_NAME } : {}), ...(mod.APP_MODULES ? { modules: mod.APP_MODULES } : {}) };
  });
  let loaded = null;
  // What the server said last time it was asked: { app, version, built }.
  let latest = null;
  // Closed by the person: quiet until the next round of checks, then shown again if still new.
  let quietUntil = 0;
  // Quietly: since when the server has had a version this page doesn't run (null: it runs the latest).
  let newSince = null;
  const away = () => doc?.visibilityState === 'hidden';
  /** Quietly, out of sight and with nothing unsaved: the new version comes in now. */
  const bringIn = () => {
    if (quietly && newSince !== null && away() && !unsavedText(doc)) apply();
  };

  async function local() {
    if (loaded) return loaded;
    try {
      loaded = await loadOwn();
      if (loaded?.name) wholeApp = true;
    } catch {
      // A server older than the generated module: its own version at start-up
      // at least tells successive checks apart.
      try { loaded = await server(); } catch { /* offline: nothing to compare yet */ }
    }
    return loaded;
  }

  async function server() {
    const res = await get(await where('/version'), { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  /**
   * Asks now. → true when there is a new version, false when this is the
   * latest, null when the server couldn't be asked. `announce` shows the
   * notice even if it was closed (a "Check" button in Settings).
   */
  async function check({ announce = false } = {}) {
    const mine = await local();
    let theirs;
    try { theirs = await server(); } catch { return null; }
    latest = theirs;
    if (!mine?.version) return null;
    const isNew = theirs.version !== mine.version;
    // A frame of a host's page: that page says it, once for every frame.
    const quiet = framed && (await hosted);
    if (!isNew) newSince = null;
    else if (newSince === null) newSince = now();
    // Quietly, the notice only when asked by hand or once the wait for a quiet moment is too long.
    const tell = !quietly || announce || now() - newSince >= NOTICE_AFTER_MS;
    if (isNew && !quiet && tell && (announce || now() >= quietUntil)) onUpdate?.(theirs, mine);
    // Found while out of sight (a tab left behind, checked by the timer): in now.
    if (isNew && !quiet) bringIn();
    return isNew;
  }

  // In a frame of a host's page, that page asks, once for every frame: here only when Settings
  // ask (About's Check), and this tab's own version is read for them.
  const timer = framed ? null : timers.setInterval(() => { check().catch(() => {}); }, every);
  // Coming back to the app is the natural moment to look; leaving it, quietly, the one to update.
  const onVisible = () => {
    if (doc?.visibilityState === 'visible') check().catch(() => {});
    else bringIn();
  };
  if (!framed) doc?.addEventListener?.('visibilitychange', onVisible);
  if (framed) local().catch(() => {});
  else check().catch(() => {});

  return {
    check,
    loaded: () => loaded,
    latest: () => latest,
    dismiss: () => { quietUntil = now() + every; },
    stop: () => {
      if (timer !== null) timers.clearInterval(timer);
      doc?.removeEventListener?.('visibilitychange', onVisible);
    },
  };
}

let updating = null;
/**
 * A new worker took over while this page was bringing the new version in (handOver): if the page
 * then didn't reload (applyQuietly, someone back in it), it runs old code under the new copy, as
 * watchNewCode's `stale` says.
 */
let handedOver = false;
/** Whether this page runs a host's whole app (its app-version.js names the host): its worker keeps everything. */
let wholeApp = false;

/**
 * Brings the new code in: the new service worker first (waiting for it to
 * take control, three seconds at most), then a reload that skips any cache
 * in between. The caches aren't wiped here: the new worker drops the old
 * ones when it takes over, and wiping them took the page itself away, and
 * with it opening offline until the next version.
 *
 * That takes a few seconds, so the button pressed (the click's
 * `currentTarget`) says at once that it is updating, and pressing again
 * doesn't start it over: a button that didn't change was pressed two or
 * three times more.
 *
 * @param {Event} [event]  the click, to mark its button
 * @returns {Promise<void>} the same one while an update is under way
 */
export function applyUpdate(event) {
  const button = event?.currentTarget;
  if (button?.setAttribute) showBusy(button);
  updating ??= bringNewCode();
  return updating;
}

function showBusy(button) {
  button.setAttribute('aria-busy', 'true');
  button.setAttribute('aria-disabled', 'true');
  button.textContent = '';
  button.append(el('span', { class: 'kit-spinner', 'aria-hidden': 'true' }), t('kit.update.applying'));
}

async function bringNewCode() {
  await handOver();
  reloadPage();
}

/**
 * The new version brought in with nobody looking (watchUpdates `quietly`): the same steps as the
 * notice's button, but the page reloads only if it is still out of sight with nothing unsaved once
 * the new worker took over, which can take seconds; someone back in it meanwhile, and writing,
 * keeps their page, and the next time it goes out of sight tries again.
 */
export function applyQuietly(doc = globalThis.document) {
  updating ??= (async () => {
    await handOver();
    if (doc?.visibilityState === 'hidden' && !unsavedText(doc)) reloadPage();
    else updating = null;
  })();
  return updating;
}

/**
 * What says whether a page has something typed that isn't saved yet (holdUpdates): checked before
 * a new version comes in quietly.
 */
const holds = new Set();

/**
 * A module's own word that it has something unsaved (an editor that saves a moment later, a form
 * half filled in), as `() → boolean`, asked before the new version comes in quietly; a hold that
 * throws counts as unsaved. → a function that takes it away.
 */
export function holdUpdates(unsaved) {
  holds.add(unsaved);
  return () => { holds.delete(unsaved); };
}

const TEXT_INPUTS = new Set(['', 'text', 'search', 'email', 'url', 'tel', 'password', 'number']);

/** A field someone writes in (an input of text, a textarea, an editor), and what is in it. */
function written(node) {
  if (!node || node.disabled || node.readOnly) return null;
  const tag = String(node.tagName || '').toLowerCase();
  if (tag === 'textarea') return node.value ?? '';
  if (tag === 'input') return TEXT_INPUTS.has(String(node.type || '').toLowerCase()) ? (node.value ?? '') : null;
  if (node.isContentEditable) return node.textContent ?? '';
  return null;
}

/**
 * Whether the page may have text that isn't saved, so a new version mustn't reload it now: a
 * module's hold says so (holdUpdates); the field with the focus has something in it (it may be
 * saved only on leaving it, or not yet); or a dialog open has a field with something in it (a new
 * task half written). Looked into the frames of the page too, of the same origin. Cautious on
 * purpose: a field whose text was saved already only makes the update wait for the next time.
 */
export function unsavedText(doc = globalThis.document) {
  for (const hold of holds) {
    try { if (hold()) return true; } catch { return true; }
  }
  if (!doc) return false;
  let focused = doc.activeElement;
  // The focus in a frame of the page: the field inside it.
  for (let depth = 0; focused && String(focused.tagName || '').toLowerCase() === 'iframe' && depth < 4; depth += 1) {
    let inner = null;
    try { inner = focused.contentDocument; } catch { /* another origin */ }
    if (!inner) break;
    if (unsavedInDialogs(inner)) return true;
    focused = inner.activeElement;
  }
  if (written(focused)?.trim()) return true;
  return unsavedInDialogs(doc);
}

function unsavedInDialogs(doc) {
  const fields = doc.querySelectorAll?.('dialog[open] input, dialog[open] textarea, dialog[open] [contenteditable]') ?? [];
  for (const field of fields) if (written(field)?.trim()) return true;
  return false;
}

/** The new service worker in charge, or as much of a wait as it gets (HANDOVER_MS). */
async function handOver() {
  try {
    const sw = navigator.serviceWorker;
    if (sw) {
      const registrations = await sw.getRegistrations();
      const wait = wholeApp ? HOST_HANDOVER_MS : HANDOVER_MS;
      let timer = null;
      const handover = new Promise((done) => {
        sw.addEventListener('controllerchange', () => { handedOver = true; done(); }, { once: true });
        timer = setTimeout(done, wait);
      });
      await Promise.all(registrations.map((r) => r.update().catch(() => {})));
      const coming = registrations.map((r) => r.installing || r.waiting).filter(Boolean);
      // A worker whose install fails won't take over (a host's copy the network left short,
      // sw-core.js): the page reloads on the worker it has without the whole wait, and the notice
      // comes back at its next check, while the browser tries the new worker again.
      if (coming.length) await Promise.race([handover, Promise.all(coming.map(givenUp))]);
      clearTimeout(timer);
    }
  } catch { /* a plain reload is usually enough */ }
}

/** The page loaded anew, past any cache, with what it shows kept in its address. */
function reloadPage() {
  // From a frame of a host's page, that page is what reloads, with every frame in it.
  const page = FRAMED ? window.top : window;
  const url = new URL(page.location.href);
  url.searchParams.set('fresh', String(Date.now()));
  page.location.replace(url.pathname + url.search + url.hash);
}

/** Resolves once `worker` can no longer take over: it turned redundant. */
function givenUp(worker) {
  return new Promise((done) => {
    if (worker.state === 'redundant') done();
    worker.addEventListener?.('statechange', () => { if (worker.state === 'redundant') done(); });
  });
}

/**
 * Whether a newer service worker took this page over since it loaded: one installed because
 * another tab or window reloaded, or a notice came, without applyUpdate() here. From then on what
 * the page loads late (a module's first mount, Settings, any `import()`) comes from the new copy,
 * and joined to the old code it already has under the same addresses it may not even load (a
 * name the old base.js doesn't export). A page that lives for days (Cronum Work's shell) asks
 * `stale()` before loading code late, and brings the new version instead (applyUpdate).
 *
 * A page that had no worker when it loaded got its code from the server: the first worker taking
 * it over brings the same code.
 *
 * @param {object} [options]
 * @param {Function} [options.onNew]  () → the page is stale now (show the notice of a new version)
 * @param {object}   [options.sw]     navigator.serviceWorker, for tests
 * @returns {{ stale: () => boolean }}
 */
export function watchNewCode({ onNew = null, sw = globalThis.navigator?.serviceWorker } = {}) {
  let stale = false;
  let controlled = Boolean(sw?.controller);
  sw?.addEventListener?.('controllerchange', () => {
    if (!controlled) {
      controlled = true;
      return;
    }
    // Asked for here (applyUpdate): the page reloads with it.
    if (updating || stale) return;
    stale = true;
    onNew?.();
  });
  return { stale: () => stale || (handedOver && !updating) };
}

/** Takes away the `fresh` parameter applyUpdate() left in the address. */
export function tidyAddress() {
  const url = new URL(window.location.href);
  if (!url.searchParams.has('fresh')) return;
  url.searchParams.delete('fresh');
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
}
