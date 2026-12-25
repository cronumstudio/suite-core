/**
 * Copies of a big table (portability.js): the whole install's and one person's, each made in a
 * process with little memory; one above what an import takes by default, back whole once the app's
 * declaration raises the limits; and those limits, checked at the start and used by everything
 * that brings a copy in, the app's routes and the command line.
 *
 *   npm test
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createApp } from '../app.js';
import { openDatabase } from '../db.js';
import { describeData } from '../portability.js';
import { runDataCli } from '../tools/data-cli.js';
import { openZip } from '../zip.js';
import { PRODUCT, MIGRATIONS, DATA, openInstall } from './fixtures/big-copy.js';

const MB = 1024 * 1024;
const ROWS = 100_000;
const FIXTURE = fileURLToPath(new URL('./fixtures/big-copy.js', import.meta.url));
/** What an account's import takes when the app says nothing. */
const DEFAULTS = { entry: 32 * MB, values: 2_000_000 };
/** What this app's accounts can hold, and so what their own copies may bring. */
const RAISED = { ...DATA, limits: { entry: { account: 64 * MB }, data: { account: 96 * MB }, values: { account: 4_000_000 } } };

let root;
let source;
before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-size-'));
  source = openInstall(path.join(root, 'source'));
  const ana = source.accounts.create({ username: 'ana', displayName: 'Ana', role: 'admin', email: 'ana@example.com' }, { quiet: true });
  const ben = source.accounts.create({ username: 'ben', displayName: 'Ben', email: 'ben@example.com' }, { quiet: true });
  const { db } = source.database;
  const insert = db.prepare(`INSERT INTO points (route_id, user_id, previous_id, at, latitude, longitude, altitude, speed, heading, accuracy,
    battery, steps, distance, climb, temperature, pressure, source, kind, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  source.database.tx(() => {
    const route = (user, name) => Number(source.database.run('INSERT INTO routes (user_id, name) VALUES (?, ?)', user.id, name).lastInsertRowid);
    // Ben's one point, which one of Ana's says it follows: in her copy, it follows none.
    insert.run(route(ben, 'Ben’s'), ben.id, null, '2026-01-01T00:00:00.000Z', 41, 2, ...Array(13).fill(null));
    let on = null;
    for (let i = 0; i < ROWS; i++) {
      if (i % 1000 === 0) on = route(ana, `Route ${i / 1000}`);
      const wave = (by, most) => Math.round((Math.sin(i / by) + 1) * most * 500) / 1000;
      insert.run(on, ana.id, i ? i + 1 : 1, new Date(1.7e12 + i * 1000).toISOString(), 41 + wave(997, 1), 2 + wave(613, 1), wave(301, 900), wave(41, 30), wave(29, 360),
        wave(17, 12), i % 100, i, wave(7, 40), wave(53, 9), wave(211, 35), wave(401, 1030), 'gps', i % 9 ? 'moving' : 'stopped', i % 50 ? null : `Stop ${i}: ✓ "ünïcode"\nand two lines`);
    }
  });
});
after(() => {
  source.database.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** The copy made in a process of its own that may hold 64 MB of JavaScript at most. */
const copies = new Map();
async function copyOf(scope, how) {
  const file = path.join(root, `${scope}-${how}.zip`);
  if (!copies.has(file)) {
    copies.set(file, promisify(execFile)(process.execPath, ['--max-old-space-size=64', FIXTURE, path.join(root, 'source'), file, scope, how]));
  }
  await copies.get(file);
  return file;
}

function target(t) {
  const dir = fs.mkdtempSync(path.join(root, 'target-'));
  const suite = openInstall(dir);
  t.after(() => { suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return suite;
}

const COLUMNS = `p.at, p.latitude, p.longitude, p.altitude, p.speed, p.heading, p.accuracy, p.battery, p.steps, p.distance, p.climb,
  p.temperature, p.pressure, p.source, p.kind, p.note, r.name AS route, u.username, q.at AS previous`;
/** Every point as someone sees it, whatever its id here: with its route, its owner and the one before. */
const points = (suite, where = '1') => suite.database.db.prepare(`SELECT ${COLUMNS} FROM points p JOIN routes r ON r.id = p.route_id
  JOIN users u ON u.id = p.user_id LEFT JOIN points q ON q.id = p.previous_id WHERE ${where} ORDER BY p.at`).iterate();
function assertSamePoints(came, were, { rows, owner = null, first = undefined }) {
  let n = 0;
  for (const row of came) {
    const was = were.next().value;
    if (owner) was.username = owner;
    if (n === 0 && first !== undefined) was.previous = first;
    n += 1;
    // As text: a hundred thousand deepEqual take longer than the copies.
    if (JSON.stringify(row) !== JSON.stringify(was)) assert.deepEqual(row, was);
  }
  assert.equal(n, rows);
  assert.equal(were.next().done, true);
}

test('a big table is exported a slice at a time: a process with 64 MB for its JavaScript makes every copy of it', async () => {
  const made = [['install', 'async'], ['install', 'sync'], ['account', 'async'], ['account', 'sync']];
  await Promise.all(made.map(([scope, how]) => copyOf(scope, how)));
  for (const [scope, how] of made) {
    const zip = await openZip(await copyOf(scope, how));
    try {
      const manifest = JSON.parse((await zip.read('manifest.json')).toString('utf8'));
      assert.equal(manifest.tables.points, scope === 'install' ? ROWS + 1 : ROWS, `${scope}, ${how}`);
      // Held whole, its text alone would be half of that memory, and its rows several times it.
      assert.ok(zip.sizeOf('data/points.json') > DEFAULTS.entry, `${zip.sizeOf('data/points.json')} bytes`);
    } finally {
      await zip.close();
    }
  }
});

test('a whole install’s copy made that way comes in as it was, row by row', async (t) => {
  const suite = target(t);
  const { imported } = await suite.portabilityFor(DATA, { version: '1.0.0' }).applyFile(await copyOf('install', 'async'), { mode: 'install' });
  assert.equal(imported.tables.points, ROWS + 1);
  assertSamePoints(points(suite), points(source), { rows: ROWS + 1 });
});

test('someone’s own copy above what an import takes comes back whole once the app raises the limits, and not before', async (t) => {
  const file = await copyOf('account', 'async');
  const zip = await openZip(file);
  const text = (await zip.read('data/points.json')).toString('utf8');
  await zip.close();
  assert.ok(Buffer.byteLength(text) > DEFAULTS.entry, 'above the bytes of a table');
  const columns = Object.keys(JSON.parse(text.slice(2, text.indexOf('\n', 2) - 1)));
  assert.ok(ROWS * (columns.length + 1) > DEFAULTS.values, 'and above the values');

  const suite = target(t);
  const me = suite.accounts.create({ username: 'me', displayName: 'Me' }, { quiet: true });
  const bring = (declaration) => suite.portabilityFor(declaration, { version: '1.0.0' }).applyFile(file, { mode: 'account', user: me, by: 'account' });
  const tooLarge = (err) => err.status === 413 && err.code === 'zip_too_large';
  await assert.rejects(bring(DATA), tooLarge);
  const { values, ...bytes } = RAISED.limits;
  await assert.rejects(bring({ ...RAISED, limits: bytes }), tooLarge, 'the bytes alone aren’t enough: its values are over too');
  await assert.rejects(bring({ ...RAISED, limits: { values } }), tooLarge, 'nor the values alone');
  assert.equal(suite.database.get('SELECT COUNT(*) AS n FROM points').n, 0);

  const { imported } = await bring(RAISED);
  assert.deepEqual(imported.tables, { routes: ROWS / 1000, points: ROWS });
  assertSamePoints(points(suite), points(source, "u.username = 'ana'"), { rows: ROWS, owner: 'me', first: null });
});

test('limits are checked at the start: a name that isn’t one, a number that isn’t, one that would change nothing', () => {
  const database = openDatabase({ path: ':memory:' });
  MIGRATIONS[0].up(database);
  const say = (limits) => describeData(database, { ...DATA, limits });
  assert.deepEqual(say(RAISED.limits).limits, RAISED.limits);
  assert.deepEqual(describeData(database, DATA).limits, {});
  assert.throws(() => say(64 * MB), /limits: an object/);
  assert.throws(() => say({ rows: { account: 5 } }), /limits\.rows is not a limit of an import \(upload, data, entry, values, files, organizations\)/);
  assert.throws(() => say({ entry: 64 * MB }), /limits\.entry: \{ account, install \}/);
  assert.throws(() => say({ entry: {} }), /limits\.entry: \{ account, install \}/);
  assert.throws(() => say({ values: { admin: 5 } }), /limits\.values\.admin/);
  for (const wrong of [0, -1, 1.5, Infinity, '5', null]) assert.throws(() => say({ values: { account: wrong } }), /limits\.values\.account: a whole number above zero/);
  assert.throws(() => say({ entry: { account: 96 * MB } }), /limits\.entry\.account \(\d+\) is more than limits\.data\.account/);
  assert.throws(() => say({ entry: { install: 1024 * MB }, data: { install: 2048 * MB } }), /limits\.entry\.install: at most \d+/);
  database.close();
});

test('the declaration’s limits: what it leaves out stays, the install’s is never under the account’s, and the install’s ceiling still wins', (t) => {
  const suite = target(t);
  const max = (limits, options = {}) => suite.portabilityFor({ ...DATA, ...(limits ? { limits } : {}) }, { version: '1.0.0', ...options }).max;
  const plain = max();
  assert.deepEqual([plain.entry, plain.data, plain.values], [
    { account: 32 * MB, install: 256 * MB }, { account: 64 * MB, install: 512 * MB }, { account: 2_000_000, install: 50_000_000 }]);
  assert.deepEqual(max(RAISED.limits), {
    ...plain, entry: { account: 64 * MB, install: 256 * MB }, data: { account: 96 * MB, install: 512 * MB }, values: { account: 4_000_000, install: 50_000_000 },
  });
  assert.deepEqual(max({ values: { account: 60_000_000 } }).values, { account: 60_000_000, install: 60_000_000 });
  assert.deepEqual(max({ values: { install: 90_000_000 } }).values, { account: 2_000_000, install: 90_000_000 });
  // Whoever makes the copies can still say so itself, over what the declaration does.
  assert.equal(max(RAISED.limits, { limits: { values: { account: 7 } } }).values.account, 7);

  const dir = fs.mkdtempSync(path.join(root, 'behind-'));
  const behind = openInstall(dir, { IMPORT_MAX_MB: '95' });
  t.after(() => behind.database.close());
  const { upload, entry } = behind.portabilityFor({ ...RAISED, limits: { ...RAISED.limits, upload: { account: 900 * MB } } }, { version: '1.0.0' }).max;
  assert.deepEqual([upload, entry.account], [{ account: 95 * MB, install: 95 * MB }, 64 * MB]);
});

test('the declaration’s limits reach everything that brings a copy in: the app’s routes and the command line', async (t) => {
  // Few rows, and limits so low that they are what decides.
  const few = target(t);
  const ana = few.accounts.create({ username: 'ana', displayName: 'Ana', password: 'ana-password', email: 'ana@example.com' }, { quiet: true });
  for (let i = 0; i < 20; i++) few.database.run('INSERT INTO routes (user_id, name) VALUES (?, ?)', ana.id, `Route ${i}`);
  const low = { ...DATA, limits: { values: { account: 40, install: 40 } } };
  const file = path.join(root, 'few.zip');
  const said = [];
  const cli = (declaration, ...argv) => runDataCli({ suite: few, declaration, version: '1.0.0', argv, log: () => {}, error: (line) => said.push(line) });
  assert.equal(await cli(low, 'export', file, '--account', 'ana'), 0);
  assert.equal(await cli(low, 'import', file, '--as', 'ana'), 1);
  assert.match(said.join('\n'), /zip_too_large/);
  assert.equal(await cli(DATA, 'import', file, '--as', 'ana'), 0);

  for (const [declaration, status] of [[low, 413], [DATA, 200]]) {
    const app = createApp({ suite: few, version: '1.0.0', handleSignals: false, log: () => {}, portable: declaration });
    const server = await app.listen();
    const base = `http://127.0.0.1:${server.address().port}`;
    const signedIn = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ username: 'ana', password: 'ana-password' }),
    });
    const cookie = signedIn.headers.getSetCookie().find((c) => c.startsWith('demo_sid=')).split(';')[0];
    const answer = await fetch(`${base}/api/me/import`, {
      method: 'POST', headers: { Cookie: cookie, Origin: base, 'Content-Type': 'application/zip' }, body: fs.readFileSync(file),
    });
    assert.equal(answer.status, status);
    await answer.arrayBuffer();
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
  }
});
