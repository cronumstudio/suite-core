/**
 * How much the app is used, for whoever runs the install: accounts made and active each week, and
 * for each module how many people opened it, for how long, what they made in it and what their
 * assistants did there. Off unless the app says `modules.metrics`; /admin › Usage shows it.
 *
 * Where each figure comes from:
 *   opens, minutes  the app's own page tells (`POST /api/metrics/beat`, web/metrics-beat.js): which
 *                   module is in use, whether it was just opened, and the seconds it was in sight
 *                   with someone at it. Kept as one row per person, day, module and way in (`web`,
 *                   or `app`: the phone app's web view), only counters, for USAGE_DAYS_KEPT days.
 *                   From the day it is deployed: nothing of before.
 *   assistants      the audit log's `mcp.tool` rows (host.js), by the module of the tool: as far
 *                   back as the log keeps them (a year).
 *   sign-ins        the audit log's `auth.login` rows.
 *   made            each module's own answer (`metrics`, below): what people made in it, by day, as
 *                   far back as its data goes.
 *
 * Never what anybody wrote: no titles, no text, no addresses, no browsers. Test accounts (the
 * install's ADMIN_MCP_TEST_EMAILS patterns) and administrators are left out of every figure, so
 * the install's own trying-out doesn't read as use.
 *
 * A module says what it can of itself with `createModule().metrics(options)`, read-only and only
 * when an administrator asks:
 *
 *   metrics: ({ since, excluded, lang }) => ({
 *     made: { label: { en: 'Tasks created', es: 'Tareas creadas' }, rows: [{ user_id, day: '2026-11-23', count }] },
 *     figures: [{ label, value, hint }],                       // a few of its own
 *     tables: [{ title, columns: [label…], rows: [[cell…]] }],   // and tables, if it has them
 *   })
 *
 * `since` is 00:00 UTC of the Monday of the first week shown; `excluded` the ids to leave out
 * (`NOT IN (SELECT value FROM json_each(?))`); `lang` the administrator's language. A label may be a
 * text or an object of languages, of which `lang` is taken, else English. A cell is a text, a
 * number or null. One that throws is said to have failed, and the rest still show.
 *
 *   const metrics = createMetrics({ database, accounts, testEmails, log });
 *   accounts.whenRemoved(metrics.forget);
 *   registerMetricsApi(api, { metrics, modules: () => [{ mount, name, metrics }], known: (name) => … });
 */
import { sendJson, requireAdmin, unauthorized, badRequest, notFound, readJson, int } from './http.js';
import { testEmailPatterns, fitsTestEmail } from './admin-mcp.js';
import { weekOf } from './origins.js';

const DAY = 24 * 3600 * 1000;
/** How long a day's counters are kept: a year and a month, to compare a week with the year before's. */
export const USAGE_DAYS_KEPT = 400;
/** The most seconds one beat may add: the page tells every minute, a little late at most. */
export const BEAT_SECONDS_MAX = 120;
/** The most a day can hold for one module and way in, whatever is told. */
const DAY_SECONDS_MAX = 24 * 3600;
const DAY_OPENS_MAX = 2000;
/** The weeks the panel may show. */
export const METRIC_SPANS = Object.freeze([4, 8, 12, 26]);
/** How someone came in: the web, or the phone app's web view. */
export const VIAS = Object.freeze(['web', 'app']);
/** A module's name as the page tells it: its mount, or one of the host's own pages. */
const NAME = /^[a-z][a-z0-9-]{1,30}$/;
const LANGS = new Set(['en', 'es', 'fr', 'de', 'it']);

/** Migration 42: a day's counters of each person in each module, as the page told them. */
export function metricsSchema(d) {
  d.exec(`CREATE TABLE IF NOT EXISTS usage_days (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    day     TEXT NOT NULL,
    module  TEXT NOT NULL,
    via     TEXT NOT NULL,
    opens   INTEGER NOT NULL DEFAULT 0,
    seconds INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day, module, via)
  );
  CREATE INDEX IF NOT EXISTS ix_usage_days_day ON usage_days (day);`);
}

/** Migration 43: the accounts the administrator chose to leave out of the figures (theirs, a store's reviewer…). */
export function metricsIgnoredSchema(d) {
  d.exec(`CREATE TABLE IF NOT EXISTS metrics_ignored (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    at      TEXT NOT NULL
  );`);
}

/** Why an account is left out: an administrator, a test account by its email, or chosen in /admin. */
export const LEFT_OUT_WHY = Object.freeze(['admin', 'test', 'chosen']);

/** A label in the administrator's language: a text as it is, an object by language, else English. */
export function labelIn(value, lang = 'en') {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number') return String(value);
  if (typeof value === 'object') {
    const text = value[lang] ?? value.en ?? Object.values(value).find((v) => typeof v === 'string');
    return typeof text === 'string' ? text : '';
  }
  return '';
}

/** The Mondays of the last `weeks` weeks, the oldest first, this week's last. */
export function weeksTo(now, weeks) {
  const last = weekOf(new Date(now));
  const mondays = [];
  for (let i = weeks - 1; i >= 0; i -= 1) mondays.push(new Date(Date.parse(`${last}T00:00:00Z`) - i * 7 * DAY).toISOString().slice(0, 10));
  return mondays;
}

/** A module's answer, kept to what the panel can show, in one language. */
function cleanAnswer(answer, lang) {
  const made = answer?.made && Array.isArray(answer.made.rows) ? {
    label: labelIn(answer.made.label, lang),
    rows: answer.made.rows
      .filter((r) => Number.isSafeInteger(Number(r?.user_id)) && /^\d{4}-\d{2}-\d{2}/.test(String(r?.day ?? '')))
      .map((r) => ({ user_id: Number(r.user_id), day: String(r.day).slice(0, 10), count: Math.max(0, Math.trunc(Number(r.count) || 0)) })),
  } : null;
  const cell = (value) => (value == null ? null : typeof value === 'number' ? (Number.isFinite(value) ? value : null) : labelIn(value, lang));
  const figures = (Array.isArray(answer?.figures) ? answer.figures : []).slice(0, 12).map((f) => ({
    label: labelIn(f?.label, lang), value: cell(f?.value), hint: f?.hint == null ? null : labelIn(f.hint, lang),
  })).filter((f) => f.label);
  const tables = (Array.isArray(answer?.tables) ? answer.tables : []).slice(0, 8).map((table) => ({
    title: labelIn(table?.title, lang),
    hint: table?.hint == null ? null : labelIn(table.hint, lang),
    columns: (Array.isArray(table?.columns) ? table.columns : []).map((c) => labelIn(c, lang)),
    rows: (Array.isArray(table?.rows) ? table.rows : []).slice(0, 200).map((row) => (Array.isArray(row) ? row.map(cell) : [])),
  })).filter((table) => table.columns.length);
  return { made, figures, tables };
}

/**
 * @param {object} deps
 * @param {object} deps.database
 * @param {object} deps.accounts
 * @param {string} [deps.testEmails]   ADMIN_MCP_TEST_EMAILS: whose accounts are tests, left out
 */
export function createMetrics({ database, accounts, testEmails = '', clock = () => Date.now(), log = console.log }) {
  const { patterns } = testEmailPatterns(testEmails);

  /** What the page tells of someone: a module in use, just opened or not, and the seconds since it last told. */
  function beat(userId, { module, opened = false, seconds = 0, via = 'web' }) {
    const day = new Date(clock()).toISOString().slice(0, 10);
    const opens = opened ? 1 : 0;
    const secs = Math.max(0, Math.min(BEAT_SECONDS_MAX, Math.round(Number(seconds) || 0)));
    if (!opens && !secs) return;
    database.run(`INSERT INTO usage_days (user_id, day, module, via, opens, seconds) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (user_id, day, module, via) DO UPDATE SET
        opens = MIN(?, usage_days.opens + excluded.opens), seconds = MIN(?, usage_days.seconds + excluded.seconds)`,
    userId, day, module, VIAS.includes(via) ? via : 'web', opens, secs, DAY_OPENS_MAX, DAY_SECONDS_MAX);
  }

  /**
   * The accounts left out of the figures, with why (LEFT_OUT_WHY): administrators, the install's
   * test accounts and those the administrator chose. Their counters are still kept: one taken back
   * into the figures counts again with all it did.
   */
  function leftOut() {
    const chosen = new Set(database.all('SELECT user_id FROM metrics_ignored').map((r) => r.user_id));
    return database.all('SELECT id, username, display_name, email, role FROM users ORDER BY id')
      .map((u) => ({
        id: u.id, username: u.username, display_name: u.display_name, email: u.email || null,
        why: [u.role === 'admin' && 'admin', fitsTestEmail(patterns, u.email) && 'test', chosen.has(u.id) && 'chosen'].filter(Boolean),
      }))
      .filter((u) => u.why.length);
  }

  function excludedIds() {
    return leftOut().map((u) => u.id);
  }

  /** An account out of the figures (`on`), or back in them. → false when there is no such account. */
  function ignore(userId, on) {
    if (!database.get('SELECT id FROM users WHERE id = ?', userId)) return false;
    if (on) database.run('INSERT OR IGNORE INTO metrics_ignored (user_id, at) VALUES (?, ?)', userId, new Date(clock()).toISOString());
    else database.run('DELETE FROM metrics_ignored WHERE user_id = ?', userId);
    return true;
  }

  /** Every figure for the last `weeks` weeks; `modules`, the host's ({ mount, name, metrics }). */
  function report({ weeks = 8, lang = 'en', modules = [] } = {}) {
    const language = LANGS.has(lang) ? lang : 'en';
    const mondays = weeksTo(clock(), weeks);
    const since = `${mondays[0]}T00:00:00.000Z`;
    const sinceDay = mondays[0];
    const excluded = excludedIds();
    const out = new Set(excluded);
    const json = JSON.stringify(excluded);
    const weekOfDay = (day) => weekOf(day);
    const inSpan = (week) => week && week >= sinceDay;

    // Per week: a set of people, by what made them count.
    const blank = () => ({ people: new Set(), web: new Set(), app: new Set(), mcp: new Set(), signin: new Set() });
    const accountsByWeek = new Map(mondays.map((m) => [m, { made: 0, ...blank() }]));

    // Accounts made.
    for (const row of database.all(`SELECT id, created_at FROM users WHERE created_at >= ?
        AND id NOT IN (SELECT value FROM json_each(?))`, since, json)) {
      const w = accountsByWeek.get(weekOfDay(row.created_at));
      if (w) w.made += 1;
    }
    const total = database.get(`SELECT COUNT(*) AS n FROM users WHERE disabled_at IS NULL
      AND id NOT IN (SELECT value FROM json_each(?))`, json).n;

    // Sign-ins.
    for (const row of database.all(`SELECT DISTINCT actor_user_id AS user_id, substr(at, 1, 10) AS day FROM audit_log
        WHERE action = 'auth.login' AND at >= ? AND actor_user_id IS NOT NULL`, since)) {
      if (out.has(row.user_id)) continue;
      const w = accountsByWeek.get(weekOfDay(row.day));
      if (w) { w.signin.add(row.user_id); w.people.add(row.user_id); }
    }

    // The modules' rows, by mount: the page's counters, the assistants' calls, what was made.
    const rowsOf = new Map();
    const moduleRows = (mount) => {
      if (!rowsOf.has(mount)) {
        rowsOf.set(mount, new Map(mondays.map((m) => [m, {
          opens: 0, seconds: 0, people: new Set(), calls: 0, callers: new Set(), made: 0, makers: new Set(),
        }])));
      }
      return rowsOf.get(mount);
    };

    for (const row of database.all(`SELECT user_id, day, module, via, opens, seconds FROM usage_days WHERE day >= ?
        AND user_id NOT IN (SELECT value FROM json_each(?))`, sinceDay, json)) {
      const week = weekOfDay(row.day);
      const r = moduleRows(row.module).get(week);
      const w = accountsByWeek.get(week);
      if (!r || !w) continue;
      r.opens += row.opens;
      r.seconds += row.seconds;
      r.people.add(row.user_id);
      w.people.add(row.user_id);
      (row.via === 'app' ? w.app : w.web).add(row.user_id);
    }

    for (const row of database.all(`SELECT actor_user_id AS user_id, substr(at, 1, 10) AS day, json_extract(meta, '$.module') AS module, COUNT(*) AS n
        FROM audit_log WHERE action = 'mcp.tool' AND at >= ? AND actor_user_id IS NOT NULL GROUP BY 1, 2, 3`, since)) {
      if (out.has(row.user_id)) continue;
      const week = weekOfDay(row.day);
      const w = accountsByWeek.get(week);
      if (!w) continue;
      w.mcp.add(row.user_id);
      w.people.add(row.user_id);
      const r = moduleRows(row.module || '').get(week);
      r.calls += row.n;
      r.callers.add(row.user_id);
    }

    const shown = [];
    for (const m of modules) {
      const entry = { mount: m.mount, name: m.name || null, page: Boolean(m.page), made_label: null, figures: [], tables: [], failed: false };
      if (typeof m.metrics === 'function') {
        try {
          const answer = cleanAnswer(m.metrics({ since, excluded: [...excluded], lang: language }), language);
          entry.made_label = answer.made?.label || null;
          entry.figures = answer.figures;
          entry.tables = answer.tables;
          for (const row of answer.made?.rows ?? []) {
            if (out.has(row.user_id) || !row.count) continue;
            const week = weekOfDay(row.day);
            if (!inSpan(week)) continue;
            const r = moduleRows(m.mount).get(week);
            const w = accountsByWeek.get(week);
            if (!r || !w) continue;
            r.made += row.count;
            r.makers.add(row.user_id);
            w.people.add(row.user_id);
          }
        } catch (error) {
          entry.failed = true;
          log(`[metrics] ${m.mount}: ${error.message}`);
        }
      }
      shown.push(entry);
    }

    const weekRows = (mount) => mondays.map((week) => {
      const r = moduleRows(mount).get(week);
      return {
        week, people: r.people.size, opens: r.opens, minutes: Math.round(r.seconds / 60),
        calls: r.calls, callers: r.callers.size, made: r.made, makers: r.makers.size,
        // Who did anything there that week: opened it, made something, or had an assistant act in it.
        active: new Set([...r.people, ...r.callers, ...r.makers]).size,
      };
    });
    for (const entry of shown) entry.weeks = weekRows(entry.mount);
    // The host's own tools (the calendar, links between modules): their calls, when there are any.
    const own = rowsOf.has('') ? weekRows('') : null;

    const first = database.get('SELECT MIN(day) AS day FROM usage_days').day ?? null;
    return {
      weeks: mondays,
      since: first,
      excluded: excluded.length,
      accounts: {
        total,
        weeks: mondays.map((week) => {
          const w = accountsByWeek.get(week);
          return { week, made: w.made, active: w.people.size, web: w.web.size, app: w.app.size, mcp: w.mcp.size, signins: w.signin.size };
        }),
      },
      modules: shown,
      host: own && own.some((r) => r.calls) ? { weeks: own } : null,
    };
  }

  /** The counters older than USAGE_DAYS_KEPT days go. */
  function sweep() {
    const before = new Date(clock() - USAGE_DAYS_KEPT * DAY).toISOString().slice(0, 10);
    return database.run('DELETE FROM usage_days WHERE day < ?', before).changes;
  }

  /** An account that goes takes its counters with it. */
  function forget(userId) {
    database.run('DELETE FROM usage_days WHERE user_id = ?', userId);
    database.run('DELETE FROM metrics_ignored WHERE user_id = ?', userId);
  }

  return { beat, report, excludedIds, leftOut, ignore, sweep, forget };
}

/**
 * The page's beat (`POST /api/metrics/beat`), for anyone signed in, and the figures for the admin
 * (`GET /api/admin/metrics?weeks=8&lang=es`). `modules()`: the host's modules ({ mount, name,
 * metrics }); `known(name)`: whether a module's name is one the page may tell (a mount, or one of
 * the host's own pages). The accounts left out (`GET /api/admin/metrics/ignored`), and one put out
 * or back in by the admin (`PUT /api/admin/metrics/ignored/:id { ignored }`, in the activity log).
 */
export function registerMetricsApi(api, { metrics, modules = () => [], known = () => true, admin = true, audit = null }) {
  api.post('/api/metrics/beat', async (ctx) => {
    if (!ctx.user) throw unauthorized();
    const body = await readJson(ctx.req);
    const module = typeof body?.module === 'string' ? body.module : '';
    if (!NAME.test(module) || !known(module)) throw badRequest('field_invalid', { field: 'module' });
    const seconds = body.seconds == null ? 0 : Number(body.seconds);
    if (!Number.isFinite(seconds) || seconds < 0) throw badRequest('field_invalid', { field: 'seconds' });
    const via = body.via == null ? 'web' : body.via;
    if (!VIAS.includes(via)) throw badRequest('field_invalid', { field: 'via' });
    metrics.beat(ctx.user.id, { module, opened: body.opened === true, seconds, via });
    ctx.res.writeHead(204, { 'Cache-Control': 'no-store' });
    ctx.res.end();
  });
  if (!admin) return;
  api.get('/api/admin/metrics', (ctx) => {
    requireAdmin(ctx);
    const weeks = int(ctx.query?.get('weeks') ?? 8, { field: 'weeks', min: 1, max: 52 });
    if (!METRIC_SPANS.includes(weeks)) throw badRequest('field_invalid', { field: 'weeks', options: METRIC_SPANS });
    const lang = String(ctx.query?.get('lang') || 'en').slice(0, 2).toLowerCase();
    sendJson(ctx.res, 200, metrics.report({ weeks, lang, modules: modules() }));
  });
  api.get('/api/admin/metrics/ignored', (ctx) => {
    requireAdmin(ctx);
    sendJson(ctx.res, 200, { accounts: metrics.leftOut() });
  });
  api.put('/api/admin/metrics/ignored/:id', async (ctx) => {
    requireAdmin(ctx);
    const id = int(ctx.params.id, { field: 'id', min: 1 });
    const body = await readJson(ctx.req);
    if (typeof body?.ignored !== 'boolean') throw badRequest('field_invalid', { field: 'ignored' });
    if (!metrics.ignore(id, body.ignored)) throw notFound('user_not_found');
    audit?.record({ action: 'admin.metrics.ignore', actor: ctx.user, req: ctx.req, targetType: 'user', targetId: id, meta: { ignored: body.ignored } });
    sendJson(ctx.res, 200, { id, ignored: body.ignored, why: metrics.leftOut().find((u) => u.id === id)?.why ?? [] });
  });
}
