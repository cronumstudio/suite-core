/**
 * The page's beat for /admin › Usage (metrics.js): which module is in use, when one is opened, and
 * the seconds it was in sight with someone at it. Nothing of what is in it: only the module's name,
 * whether it was just opened, the seconds and whether this is the phone app.
 *
 *   const beat = startUsageBeat({ current: () => focusedModule() });
 *   beat.opened('tasks');          // a module brought into use
 *   beat.stop();
 *
 * Time counts while the page is in sight and someone touched, typed or scrolled in the last two
 * minutes: a tab left open on a desk is no use. What is counted is told once a minute, when the
 * page goes out of sight, and soon after something is opened. A beat that fails is let go: these
 * are counters, not someone's work, so nothing is kept to send again. An app without the counting
 * (`404`) or signed out (`401`) is told no more.
 */
import { inApp } from './native.js';

/** How often time is counted, and how often it is told. */
const TICK_MS = 5 * 1000;
const SEND_MS = 60 * 1000;
/** Without a touch, a key or a scroll for this long, nobody is at it. */
export const IDLE_MS = 2 * 60 * 1000;
/** What one beat may say (metrics.js BEAT_SECONDS_MAX). */
const MAX_SECONDS = 120;
/** After something is opened, told this soon (several opened at once go together). */
const SOON_MS = 3 * 1000;
const INPUTS = ['pointerdown', 'keydown', 'wheel', 'touchstart', 'scroll'];

/**
 * @param {object} options
 * @param {() => string|null} options.current   the module in use now (its name), or null
 * @param {string} [options.url]                where the beat goes
 * @param {() => number} [options.now]
 * @param {(url: string, body: object) => Promise<{status: number}>} [options.send]
 */
export function startUsageBeat({
  current, url = '/api/metrics/beat', now = () => Date.now(),
  send = (to, body) => fetch(to, {
    method: 'POST', credentials: 'same-origin', keepalive: true,
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }),
  win = globalThis.window, doc = globalThis.document,
} = {}) {
  const via = inApp(win) ? 'app' : 'web';
  /** Per module: seconds not told yet, and whether it was opened since. */
  const pending = new Map();
  let lastInput = now();
  let lastTick = now();
  let stopped = false;
  let soon = null;
  const of = (name) => {
    if (!pending.has(name)) pending.set(name, { seconds: 0, opened: false });
    return pending.get(name);
  };
  const inSight = () => !doc || doc.visibilityState !== 'hidden';
  const touched = () => { lastInput = now(); };

  function tick() {
    const at = now();
    const step = Math.min(at - lastTick, TICK_MS * 2);
    lastTick = at;
    if (stopped || !inSight() || at - lastInput > IDLE_MS) return;
    const name = current();
    if (name) of(name).seconds += step / 1000;
  }

  async function flush() {
    if (stopped) return;
    tick();
    const out = [];
    for (const [module, p] of pending) {
      const seconds = Math.min(MAX_SECONDS, Math.floor(p.seconds));
      if (!seconds && !p.opened) continue;
      out.push({ module, opened: p.opened, seconds, via });
      p.seconds -= seconds;
      p.opened = false;
    }
    for (const body of out) {
      try {
        const answer = await send(url, body);
        if (answer?.status === 404 || answer?.status === 401) { stop(); return; }
      } catch { /* offline or gone: these are counters, let go */ }
    }
  }

  function opened(name) {
    if (stopped || !name) return;
    of(name).opened = true;
    touched();
    clearTimeout(soon);
    soon = setTimeout(flush, SOON_MS);
  }

  const onHide = () => { if (doc?.visibilityState === 'hidden') flush(); };
  const ticking = setInterval(tick, TICK_MS);
  const sending = setInterval(flush, SEND_MS);
  for (const type of INPUTS) win?.addEventListener(type, touched, { capture: true, passive: true });
  doc?.addEventListener('visibilitychange', onHide);
  win?.addEventListener('pagehide', flush);

  function stop() {
    stopped = true;
    clearInterval(ticking);
    clearInterval(sending);
    clearTimeout(soon);
    for (const type of INPUTS) win?.removeEventListener(type, touched, { capture: true });
    doc?.removeEventListener('visibilitychange', onHide);
    win?.removeEventListener('pagehide', flush);
  }

  return { opened, flush, stop, tick };
}
