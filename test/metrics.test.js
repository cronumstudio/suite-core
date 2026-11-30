/**
 * How much the app is used (metrics.js): the page's beat and its counters, the figures by week for
 * the accounts and each module (from the counters, the audit log and the modules' own answers),
 * who is left out of them, and the routes: the beat for whoever is signed in, the figures for the
 * admin only. The page's side is in web-metrics-beat.test.js.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../db.js';
import { migrate } from '../migrate.js';
import { SUITE_MIGRATIONS } from '../schema.js';
import { createAccounts } from '../accounts.js';
import { createAudit } from '../audit.js';
import { createMetrics, labelIn, weeksTo, USAGE_DAYS_KEPT, BEAT_SECONDS_MAX } from '../metrics.js';
import { createSuite, createApp } from '../app.js';

function setup(t, { testEmails = 'martin+*@example.com' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-metrics-'));
  const database = openDatabase({ dataDir: dir, name: 'test' });
  t.after(() => { database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  migrate(database, SUITE_MIGRATIONS, { scope: 'suite', log: () => {} });
  // A Wednesday: this week is the one of Monday 23 November.
  const clock = { now: Date.parse('2026-11-25T10:00:00Z') };
  const accounts = createAccounts({ database, clock: () => clock.now });
  const audit = createAudit({ database, clock: () => clock.now });
  const lines = [];
  const metrics = createMetrics({ database, accounts, testEmails, clock: () => clock.now, log: (line) => lines.push(line) });
  accounts.whenRemoved((userId) => metrics.forget(userId));
  const made = (username, at, extra = {}) => {
    const saved = clock.now;
    clock.now = Date.parse(at);
    const user = accounts.create({ username, email: `${username}@example.com`, ...extra });
    clock.now = saved;
    return user;
  };
  return { database, accounts, audit, metrics, clock, lines, made };
}

test('labels in the administrator’s language: a text as it is, an object by language, else English', () => {
  assert.equal(labelIn('Tasks', 'es'), 'Tasks');
  assert.equal(labelIn({ en: 'Tasks', es: 'Tareas' }, 'es'), 'Tareas');
  assert.equal(labelIn({ en: 'Tasks', es: 'Tareas' }, 'de'), 'Tasks');
  assert.equal(labelIn({ fr: 'Tâches' }, 'de'), 'Tâches');
  assert.equal(labelIn(null, 'es'), '');
  assert.equal(labelIn(7, 'es'), '7');
});

test('the weeks shown: Mondays (UTC), the oldest first and this one last', () => {
  assert.deepEqual(weeksTo(Date.parse('2026-11-25T10:00:00Z'), 4), ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23']);
  assert.deepEqual(weeksTo(Date.parse('2026-11-30T00:30:00Z'), 2), ['2026-11-23', '2026-11-30']);
});

test('a beat adds to the day’s counters of that person, module and way in, within what a beat and a day may hold', (t) => {
  const { database, metrics, made, clock } = setup(t);
  const ana = made('ana', '2026-11-01T09:00:00Z');
  metrics.beat(ana.id, { module: 'tasks', opened: true, seconds: 0 });
  metrics.beat(ana.id, { module: 'tasks', seconds: 60 });
  metrics.beat(ana.id, { module: 'tasks', seconds: 9999 });
  metrics.beat(ana.id, { module: 'tasks', seconds: 30, via: 'app' });
  metrics.beat(ana.id, { module: 'notes', seconds: 0 });   // nothing to tell: nothing written
  const rows = database.all('SELECT module, via, opens, seconds FROM usage_days ORDER BY module, via');
  assert.deepEqual(rows.map((r) => ({ ...r })), [
    { module: 'tasks', via: 'app', opens: 0, seconds: 30 },
    { module: 'tasks', via: 'web', opens: 1, seconds: 60 + BEAT_SECONDS_MAX },
  ]);
  // The next day is a row of its own.
  clock.now = Date.parse('2026-11-26T08:00:00Z');
  metrics.beat(ana.id, { module: 'tasks', opened: true });
  assert.equal(database.get("SELECT COUNT(*) AS n FROM usage_days WHERE day = '2026-11-26'").n, 1);
  // A day holds a day at most, whatever is told.
  for (let i = 0; i < 800; i += 1) metrics.beat(ana.id, { module: 'notes', seconds: BEAT_SECONDS_MAX });
  assert.equal(database.get("SELECT seconds FROM usage_days WHERE module = 'notes'").seconds, 24 * 3600);
});

test('the figures by week: accounts made and active, each module’s opens, minutes, assistants’ calls and what was made; administrators and tests left out', (t) => {
  const { metrics, made, audit, accounts, lines, clock } = setup(t);
  const ana = made('ana', '2026-11-03T09:00:00Z');
  const bea = made('bea', '2026-11-24T09:00:00Z');
  const tester = made('tester', '2026-11-24T09:00:00Z', { email: 'martin+prueba@example.com' });
  const root = made('root', '2026-10-01T09:00:00Z', { role: 'admin' });
  // This week: Ana in Tasks on the web and in the app, Bea in Notes; the tester and the admin too.
  for (const who of [ana, tester, root]) metrics.beat(who.id, { module: 'tasks', opened: true, seconds: 120 });
  metrics.beat(ana.id, { module: 'tasks', seconds: 60, via: 'app' });
  metrics.beat(bea.id, { module: 'notes', opened: true, seconds: 30 });
  metrics.beat(bea.id, { module: 'today', opened: true, seconds: 30 });
  // Last week: Ana's assistant in Tasks, twice, and one of the host's own tools; Ana signed in.
  clock.now = Date.parse('2026-11-18T12:00:00Z');
  audit.record({ action: 'mcp.tool', actor: ana.id, meta: { tool: 'add_task', module: 'tasks' } });
  audit.record({ action: 'mcp.tool', actor: ana.id, meta: { tool: 'list_tasks', module: 'tasks' } });
  audit.record({ action: 'mcp.tool', actor: ana.id, meta: { tool: 'calendar' } });
  audit.record({ action: 'mcp.tool', actor: tester.id, meta: { tool: 'add_task', module: 'tasks' } });
  audit.record({ action: 'auth.login', actor: ana.id });
  clock.now = Date.parse('2026-11-25T10:00:00Z');

  const asked = [];
  const tasks = {
    mount: 'tasks', name: 'Tasks',
    metrics: (options) => {
      asked.push(options);
      return {
        made: {
          label: { en: 'Tasks created', es: 'Tareas creadas' },
          rows: [
            { user_id: ana.id, day: '2026-11-17', count: 3 }, { user_id: ana.id, day: '2026-11-24', count: 2 },
            { user_id: bea.id, day: '2026-11-25', count: 1 }, { user_id: tester.id, day: '2026-11-24', count: 50 },
            { user_id: ana.id, day: '2026-01-05', count: 9 },   // before the weeks shown
          ],
        },
        figures: [{ label: { en: 'Done', es: 'Hechas' }, value: 4, hint: { en: 'in these weeks', es: 'en estas semanas' } }],
        tables: [{ title: { en: 'Lists', es: 'Listas' }, columns: [{ en: 'Kind', es: 'Tipo' }, 'n'], rows: [[{ en: 'Shared', es: 'Compartidas' }, 2], ['x', null]] }],
      };
    },
  };
  const broken = { mount: 'notes', name: 'Notes', metrics: () => { throw new Error('no table'); } };
  const report = metrics.report({
    weeks: 4, lang: 'es',
    modules: [tasks, broken, { mount: 'projects', name: 'Projects', metrics: null }, { mount: 'today', name: null, page: true, metrics: null }],
  });

  assert.deepEqual(report.weeks, ['2026-11-02', '2026-11-09', '2026-11-16', '2026-11-23']);
  assert.equal(report.excluded, 2, 'the admin and the test account');
  assert.equal(report.since, '2026-11-25');
  // What the module was asked: from the first Monday, without the left out, in Spanish.
  assert.equal(asked[0].since, '2026-11-02T00:00:00.000Z');
  assert.deepEqual(asked[0].excluded.sort(), [tester.id, root.id].sort());
  assert.equal(asked[0].lang, 'es');

  assert.equal(report.accounts.total, 2);
  const byWeek = Object.fromEntries(report.accounts.weeks.map((w) => [w.week, w]));
  assert.deepEqual(byWeek['2026-11-02'], { week: '2026-11-02', made: 1, active: 0, web: 0, app: 0, mcp: 0, signins: 0 });
  assert.deepEqual(byWeek['2026-11-16'], { week: '2026-11-16', made: 0, active: 1, web: 0, app: 0, mcp: 1, signins: 1 });
  assert.deepEqual(byWeek['2026-11-23'], { week: '2026-11-23', made: 1, active: 2, web: 2, app: 1, mcp: 0, signins: 0 });

  const [t1, n1, p1, d1] = report.modules;
  assert.equal(t1.made_label, 'Tareas creadas');
  assert.deepEqual(t1.figures, [{ label: 'Hechas', value: 4, hint: 'en estas semanas' }]);
  assert.deepEqual(t1.tables, [{ title: 'Listas', hint: null, columns: ['Tipo', 'n'], rows: [['Compartidas', 2], ['x', null]] }]);
  const tw = Object.fromEntries(t1.weeks.map((w) => [w.week, w]));
  assert.deepEqual(tw['2026-11-23'], { week: '2026-11-23', people: 1, opens: 1, minutes: 3, calls: 0, callers: 0, made: 3, makers: 2, active: 2 });
  assert.deepEqual(tw['2026-11-16'], { week: '2026-11-16', people: 0, opens: 0, minutes: 0, calls: 2, callers: 1, made: 3, makers: 1, active: 1 });
  // A module that fails says so, and its counters still show.
  assert.equal(n1.failed, true);
  assert.match(lines.join('\n'), /\[metrics\] notes: no table/);
  assert.equal(n1.weeks.at(-1).people, 1);
  assert.deepEqual([p1.failed, p1.made_label, p1.weeks.at(-1).active], [false, null, 0]);
  // The host's page, as a module of the figures, and the host's own tools apart.
  assert.deepEqual([d1.page, d1.name, d1.weeks.at(-1).opens], [true, null, 1]);
  assert.equal(report.host.weeks.find((w) => w.week === '2026-11-16').calls, 1);

  // An account that goes takes its counters with it.
  accounts.remove(bea.id);
  assert.equal(metrics.report({ weeks: 4, modules: [] }).accounts.weeks.at(-1).web, 1);
});

test('accounts the administrator leaves out: out of every figure with why, back in with all they did, gone with the account', (t) => {
  const { database, accounts, metrics, made } = setup(t);
  const ana = made('ana', '2026-11-24T09:00:00Z');
  const bea = made('bea', '2026-11-24T09:00:00Z', { role: 'admin' });
  const tester = made('tester', '2026-11-24T09:00:00Z', { email: 'martin+1@example.com' });
  metrics.beat(ana.id, { module: 'tasks', opened: true, seconds: 60 });
  const opens = () => metrics.report({ weeks: 4, modules: [{ mount: 'tasks', name: 'Tasks' }] }).modules[0].weeks.at(-1).opens;
  assert.equal(opens(), 1);
  assert.deepEqual(metrics.leftOut().map((u) => [u.username, u.why]), [['bea', ['admin']], ['tester', ['test']]]);

  assert.equal(metrics.ignore(ana.id, true), true);
  assert.equal(metrics.ignore(bea.id, true), true);
  assert.equal(metrics.ignore(ana.id, true), true, 'twice is once');
  assert.equal(metrics.ignore(9999, true), false, 'no such account');
  assert.deepEqual(metrics.leftOut().map((u) => [u.username, u.why]), [['ana', ['chosen']], ['bea', ['admin', 'chosen']], ['tester', ['test']]]);
  assert.equal(opens(), 0, 'left out of the figures');
  assert.equal(metrics.report({ weeks: 4 }).excluded, 3);
  assert.equal(database.get('SELECT COUNT(*) AS n FROM usage_days WHERE user_id = ?', ana.id).n, 1, 'its counters still kept');

  metrics.ignore(ana.id, false);
  assert.equal(opens(), 1, 'back in, with what it did');
  metrics.ignore(bea.id, false);
  assert.deepEqual(metrics.leftOut().find((u) => u.id === bea.id).why, ['admin'], 'an administrator stays out');

  metrics.ignore(ana.id, true);
  accounts.remove(ana.id);
  assert.equal(database.get('SELECT COUNT(*) AS n FROM metrics_ignored').n, 0);
});

test('counters older than the days kept go', (t) => {
  const { database, metrics, made, clock } = setup(t);
  const ana = made('ana', '2025-01-01T09:00:00Z');
  clock.now = Date.parse('2025-06-01T10:00:00Z');
  metrics.beat(ana.id, { module: 'tasks', opened: true });
  clock.now = Date.parse('2026-06-01T10:00:00Z');
  metrics.beat(ana.id, { module: 'tasks', opened: true });
  clock.now += (USAGE_DAYS_KEPT - 365 + 1) * 24 * 3600 * 1000;
  assert.equal(metrics.sweep(), 1);
  assert.deepEqual(database.all('SELECT day FROM usage_days').map((r) => r.day), ['2026-06-01']);
});

test('an app that counts its use: the beat for whoever is signed in, the figures for the admin, the tab in its config', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-metrics-app-'));
  const suite = createSuite({
    config: { app: { id: 'demo', name: 'Demo', languages: ['en'] }, accounts: { minPasswordLength: 8 }, modules: { metrics: true, adminMcp: true } },
    env: { DATA_DIR: dir, PORT: '0', ADMIN_PASSWORD: 'root-password', BASE_URL: 'http://127.0.0.1', ADMIN_MCP_TEST_EMAILS: 'tester+*@example.com' },
    log: () => {}, exitOnError: false,
  });
  const app = createApp({ suite, version: '1.0.0', handleSignals: false, log: () => {} });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = async (username, password) => {
    let cookie = '';
    const call = async (method, pathname, body) => {
      const res = await fetch(base + pathname, {
        method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = (res.headers.getSetCookie?.() || []).find((c) => c.startsWith('demo_sid='));
      if (set) cookie = set.split(';')[0];
      const text = await res.text();
      let data = text;
      try { data = JSON.parse(text); } catch { /* text */ }
      return { status: res.status, data };
    };
    if (username) assert.equal((await call('POST', '/api/auth/login', { username, password })).status, 200);
    return call;
  };
  suite.accounts.create({ username: 'ana', password: 'ana-password', email: 'ana@example.com' });
  suite.accounts.create({ username: 'tester', password: 'tester-password', email: 'tester+1@example.com' });
  const admin = await as('admin', 'root-password');
  const ana = await as('ana', 'ana-password');
  const tester = await as('tester', 'tester-password');
  const nobody = await as(null);

  assert.equal((await admin('GET', '/api/auth/config')).data.app.modules.metrics, true, 'the admin’s panel has its tab');
  // The beat: the app's own name only, seconds a number, the way in one of two.
  assert.equal((await ana('POST', '/api/metrics/beat', { module: 'demo', opened: true, seconds: 42 })).status, 204);
  assert.equal((await tester('POST', '/api/metrics/beat', { module: 'demo', opened: true, seconds: 42 })).status, 204);
  assert.equal((await ana('POST', '/api/metrics/beat', { module: 'tasks', opened: true })).status, 400);
  assert.equal((await ana('POST', '/api/metrics/beat', { module: 'demo', seconds: -1 })).status, 400);
  assert.equal((await ana('POST', '/api/metrics/beat', { module: 'demo', via: 'fax' })).status, 400);
  assert.equal((await nobody('POST', '/api/metrics/beat', { module: 'demo', opened: true })).status, 401);

  // The figures: the admin's alone, for the spans the panel offers.
  assert.equal((await ana('GET', '/api/admin/metrics')).status, 403);
  assert.equal((await admin('GET', '/api/admin/metrics?weeks=5')).status, 400);
  const { status, data } = await admin('GET', '/api/admin/metrics?weeks=4&lang=es');
  assert.equal(status, 200);
  assert.equal(data.weeks.length, 4);
  assert.deepEqual(data.modules.map((m) => [m.mount, m.weeks.at(-1).opens, m.weeks.at(-1).minutes]), [['demo', 1, 1]], 'the tester left out');
  assert.equal(data.accounts.total, 1);
  assert.equal(data.excluded, 2);

  // Ana left out by the admin, and back in: the admin's alone, in the activity log.
  const anaId = suite.accounts.byUsername('ana').id;
  assert.equal((await ana('PUT', `/api/admin/metrics/ignored/${anaId}`, { ignored: true })).status, 403);
  assert.equal((await admin('PUT', `/api/admin/metrics/ignored/${anaId}`, { ignored: 'yes' })).status, 400);
  assert.equal((await admin('PUT', '/api/admin/metrics/ignored/9999', { ignored: true })).status, 404);
  const put = await admin('PUT', `/api/admin/metrics/ignored/${anaId}`, { ignored: true });
  assert.deepEqual([put.status, put.data], [200, { id: anaId, ignored: true, why: ['chosen'] }]);
  assert.equal((await ana('GET', '/api/admin/metrics/ignored')).status, 403);
  const listed = await admin('GET', '/api/admin/metrics/ignored');
  assert.deepEqual(listed.data.accounts.map((u) => [u.username, u.why]), [['admin', ['admin']], ['ana', ['chosen']], ['tester', ['test']]]);
  assert.deepEqual((await admin('GET', '/api/admin/metrics?weeks=4')).data.modules[0].weeks.at(-1).opens, 0);
  assert.deepEqual({ ...suite.database.get(`SELECT action, target_id, meta FROM audit_log WHERE action = 'admin.metrics.ignore'`) },
    { action: 'admin.metrics.ignore', target_id: String(anaId), meta: '{"ignored":true}' });
  assert.equal((await admin('PUT', `/api/admin/metrics/ignored/${anaId}`, { ignored: false })).data.why.length, 0);
  assert.equal((await admin('GET', '/api/admin/metrics?weeks=4')).data.modules[0].weeks.at(-1).opens, 1);
});
