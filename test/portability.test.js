/**
 * Copies of an account and of a whole install (portability.js): what goes in
 * someone's copy and what stays because it is shared; a whole install moved
 * into a clean one with its accounts mapped by email, created or left out,
 * keeping shares, numbers, dates, the trash, circular references and every
 * attachment byte for byte; "replace"; and a copy that isn't trusted —another
 * app's, a newer one, crafted columns, an HTML file posing as a photo, one
 * applied twice—. Last, the routes over real HTTP.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import zlib from 'node:zlib';
import os from 'node:os';
import path from 'node:path';
import { createSuite, createApp } from '../app.js';
import { createZipWriter, openZip } from '../zip.js';
import { describeData, selectRows, ownership, jsonOfRows, withImportCeiling, importedPrefs } from '../portability.js';
import { resolveConfig, CLOUDFLARE_IMPORT_MB } from '../config.js';
import { Readable, PassThrough } from 'node:stream';
import { openDatabase } from '../db.js';
import { SUITE_MIGRATIONS } from '../schema.js';
import { runDataCli } from '../tools/data-cli.js';

const PRODUCT = {
  app: { id: 'demo', name: 'Demo', port: 3999, languages: ['en', 'es'] },
  modules: { uploads: true, live: true },
  accounts: { minPasswordLength: 8 },
  features: { attachments: { type: 'flag', default: true, label: 'attachments' } },
  plans: { free: { name: 'Free', features: { attachments: false } }, full: { name: 'Full', features: {} } },
  defaultPlan: 'full',
};

/** A small app with what makes copies hard: groups, shares, numbers, trash, a tree, circles, files. */
const MIGRATIONS = [{
  version: 1,
  name: 'demo',
  up: (d) => d.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL, password_hash TEXT, role TEXT NOT NULL DEFAULT 'user',
      avatar_color TEXT NOT NULL DEFAULT '#000000', prefs TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    CREATE TABLE groups (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL);
    CREATE TABLE lists (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      group_id INTEGER REFERENCES groups(id) ON DELETE SET NULL, name TEXT NOT NULL, next_number INTEGER NOT NULL DEFAULT 1,
      settings TEXT NOT NULL DEFAULT '{}');
    CREATE TABLE shares (id INTEGER PRIMARY KEY AUTOINCREMENT, list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, UNIQUE (list_id, user_id));
    CREATE TABLE list_prefs (list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, enabled INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (list_id, user_id));
    CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
      parent_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE, title TEXT NOT NULL, number INTEGER,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL, created_at TEXT NOT NULL, deleted_at TEXT);
    CREATE TABLE files (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
      user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, path TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      mime TEXT NOT NULL, size INTEGER NOT NULL);
    CREATE TABLE branches (id INTEGER PRIMARY KEY AUTOINCREMENT, list_id INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
      parent_id INTEGER REFERENCES branches(id) ON DELETE SET NULL, fork_entry_id INTEGER REFERENCES entries(id) ON DELETE SET NULL,
      name TEXT);
    CREATE TABLE entries (id INTEGER PRIMARY KEY AUTOINCREMENT, branch_id INTEGER NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
      merged_branch_id INTEGER REFERENCES branches(id) ON DELETE SET NULL, text TEXT NOT NULL);
  `),
}];

const DATA = {
  tables: {
    groups: { refs: { user_id: 'users' } },
    lists: { refs: { owner_id: 'users', group_id: 'groups' } },
    shares: { refs: { list_id: 'lists', user_id: 'users' } },
    list_prefs: { refs: { list_id: 'lists', user_id: 'users' } },
    tasks: { refs: { list_id: 'lists', parent_id: 'tasks', created_by: 'users' } },
    files: { refs: { task_id: 'tasks', user_id: 'users' }, file: { path: 'path', folder: 'user_id', feature: 'attachments' } },
    branches: { refs: { list_id: 'lists', parent_id: 'branches', fork_entry_id: 'entries' } },
    entries: { refs: { branch_id: 'branches', merged_branch_id: 'branches' } },
  },
  users: {
    columns: ['avatar_color'],
    prefs: (prefs, { ids, current }) => ({
      ...(current || {}), ...prefs,
      default_list: prefs.default_list ? ids('lists', prefs.default_list) : current?.default_list ?? null,
    }),
  },
};

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(Array.from({ length: 3000 }, (_, i) => (i * 31) % 256))]);
const PDF = Buffer.from('%PDF-1.7\n1 0 obj << >> endobj\n%%EOF\n');
const HTML = Buffer.from('<!DOCTYPE html><script>alert(document.cookie)</script>');

/** An install of the demo app in its own folder; every new account gets a "Welcome" group, like Tasks' first lists. */
function install(t, env = {}, migrations = MIGRATIONS, config = PRODUCT) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-data-'));
  let suite = null;
  suite = createSuite({
    config, migrations, log: () => {}, exitOnError: false,
    env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', ...env },
    hooks: { onUserCreated: (user) => suite.database.run('INSERT INTO groups (user_id, name) VALUES (?, ?)', user.id, 'Welcome') },
  });
  t.after(() => { suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const portability = suite.portabilityFor(DATA, { version: '1.0.0' });
  const events = [];
  const publish = suite.live.publish;
  suite.live.publish = (event) => { events.push(event); return publish(event); };
  return { dir, suite, portability, db: suite.database, events };
}

/** Stores a file the way the app would, and returns its row values. */
function attach(box, userId, bytes, name) {
  const relative = `${userId}/${Math.random().toString(36).slice(2, 10)}-${name}`;
  const absolute = box.suite.uploads.resolve(relative);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, bytes);
  return relative;
}

/**
 * The source install: ana (admin, with an email) owns a list shared with ben,
 * with numbered tasks, a step, one in the trash, one ben added, a photo and a
 * PDF, and branches that point at each other; ben owns a list shared with ana
 * with a task ana added; carl has nothing.
 */
function seedSource(box) {
  const { suite, db } = box;
  // Quiet: the welcome group of new accounts would only blur the counts of the source.
  const ana = suite.accounts.create({ username: 'ana', displayName: 'Ana', role: 'admin', email: 'ana@example.com' }, { quiet: true });
  const ben = suite.accounts.create({ username: 'ben', displayName: 'Ben' }, { quiet: true });
  const carl = suite.accounts.create({ username: 'carl', displayName: 'Carl', email: 'carl@example.com' }, { quiet: true });
  db.run("UPDATE users SET avatar_color = '#ff0000', created_at = '2025-01-02T03:04:05.000Z' WHERE id = ?", ana.id);
  const group = db.run("INSERT INTO groups (user_id, name) VALUES (?, 'Home')", ana.id).lastInsertRowid;
  const l1 = db.run("INSERT INTO lists (owner_id, group_id, name, next_number, settings) VALUES (?, ?, 'Shopping', 5, '{\"numbers\":true}')", ana.id, group).lastInsertRowid;
  const l2 = db.run("INSERT INTO lists (owner_id, name, next_number) VALUES (?, 'Garden', 2)", ben.id).lastInsertRowid;
  db.run('INSERT INTO shares (list_id, user_id) VALUES (?, ?)', l1, ben.id);
  db.run('INSERT INTO shares (list_id, user_id) VALUES (?, ?)', l2, ana.id);
  db.run('INSERT INTO list_prefs (list_id, user_id, enabled) VALUES (?, ?, 0)', l1, ben.id);
  db.run('INSERT INTO list_prefs (list_id, user_id, enabled) VALUES (?, ?, 1)', l1, ana.id);
  const task = (list, title, number, by, extra = {}) => db.run(`INSERT INTO tasks (list_id, parent_id, title, number, created_by, created_at, deleted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, list, extra.parent ?? null, title, number, by, extra.at ?? '2026-02-03T10:00:00.000Z', extra.deleted ?? null).lastInsertRowid;
  const t1 = task(l1, 'Bread', 1, ana.id);
  task(l1, 'Wholemeal', 2, ana.id, { parent: t1 });
  const t3 = task(l1, 'Milk', 3, ben.id);
  task(l1, 'Old thing', 4, ana.id, { deleted: '2026-03-01T00:00:00.000Z' });
  task(l2, 'Roses', 1, ana.id);
  const photo = attach(box, ana.id, JPEG, 'bread.jpg');
  const receipt = attach(box, ben.id, PDF, 'receipt.pdf');
  db.run("INSERT INTO files (task_id, user_id, path, name, mime, size) VALUES (?, ?, ?, 'bread.jpg', 'image/jpeg', ?)", t1, ana.id, photo, JPEG.length);
  db.run("INSERT INTO files (task_id, user_id, path, name, mime, size) VALUES (?, ?, ?, 'receipt.pdf', 'application/pdf', ?)", t3, ben.id, receipt, PDF.length);
  const main = db.run("INSERT INTO branches (list_id, name) VALUES (?, 'main')", l1).lastInsertRowid;
  const e1 = db.run("INSERT INTO entries (branch_id, text) VALUES (?, 'started')", main).lastInsertRowid;
  const side = db.run("INSERT INTO branches (list_id, parent_id, fork_entry_id, name) VALUES (?, ?, ?, 'side')", l1, main, e1).lastInsertRowid;
  db.run("INSERT INTO entries (branch_id, text) VALUES (?, 'on the side')", side);
  db.run("INSERT INTO entries (branch_id, merged_branch_id, text) VALUES (?, ?, 'merged')", main, side);
  db.run('UPDATE users SET prefs = ? WHERE id = ?', JSON.stringify({ default_list: l1, lang: 'es' }), ana.id);
  db.run('UPDATE users SET prefs = ? WHERE id = ?', JSON.stringify({ default_list: l2 }), ben.id);
  db.run("INSERT INTO entitlement_grants (subject_type, subject_id, plan, source, starts_at, created_at) VALUES ('user', ?, 'full', 'admin', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')", ben.id);
  return { ana, ben, carl, l1, l2, photo, receipt };
}

async function exportTo(box, file, options) {
  const job = box.portability.prepareExport(options);
  return job.write(fs.createWriteStream(file));
}

async function readZip(t, file) {
  const zip = await openZip(file);
  t.after(() => zip.close());
  const json = async (name) => JSON.parse((await zip.read(name)).toString('utf8'));
  return { zip, json };
}

const rejectsWith = (promise, code) => assert.rejects(promise, (err) => {
  assert.equal(err.code, code, `${err.code}: ${err.message} ${JSON.stringify(err.extra || {})}`);
  return true;
});

/* --------------------------------- the model --------------------------------- */

test('the declaration is checked against the database: a mistake stops the start', () => {
  const database = openDatabase({ path: ':memory:' });
  MIGRATIONS[0].up(database);
  assert.doesNotThrow(() => describeData(database, DATA));
  assert.throws(() => describeData(database, { tables: { nothing: { refs: { user_id: 'users' } } } }), /no such table/);
  // A nullable reference to a later table is fine: it is set once that table is in.
  assert.doesNotThrow(() => describeData(database, { tables: { lists: { refs: { owner_id: 'users', group_id: 'groups' } }, groups: { refs: { user_id: 'users' } } } }));
  assert.throws(() => describeData(database, {
    tables: { lists: { refs: { owner_id: 'users' } }, entries: { refs: { branch_id: 'branches' } }, branches: { refs: { list_id: 'lists' } } },
  }), /entries\.branch_id points at branches.*must allow NULL/);
  assert.throws(() => describeData(database, { tables: { lists: { refs: { group_id: 'groups' } }, groups: { refs: { user_id: 'users' } } } }),
    /NOT NULL reference/);
  assert.throws(() => describeData(database, { tables: { groups: { refs: { user_id: 'users' } } }, users: { columns: ['password_hash'] } }),
    /not one of the app's own columns/);
  assert.throws(() => describeData(database, {
    tables: { lists: { refs: { owner_id: 'users' } }, tasks: { refs: { list_id: 'lists' } }, files: { refs: { task_id: 'tasks', user_id: 'users' }, file: { folder: 'task_id' } } },
  }), /file.folder/);
  // A renamed table says the names it had: never one declared now, nor another's.
  assert.throws(() => describeData(database, { tables: { groups: { refs: { user_id: 'users' } }, lists: { was: 'groups', refs: { owner_id: 'users' } } } }),
    /lists\.was: "groups" is a table declared now/);
  assert.throws(() => describeData(database, { tables: { groups: { was: 'teams', refs: { user_id: 'users' } }, lists: { was: ['teams'], refs: { owner_id: 'users' } } } }),
    /"teams" is groups's old name too/);
  assert.throws(() => describeData(database, { tables: { groups: { was: 'Bad Name', refs: { user_id: 'users' } } } }), /is not a table's name/);
  database.close();
});

test('a table’s JSON written a slice at a time says what JSON.stringify’s does, compact and a row a line', async () => {
  const rows = Array.from({ length: 4321 }, (_, i) => ({
    id: i + 1, title: i % 7 ? `Task ${i}` : 'two\nlines, "quoted" \\ and ✓ ünïcode', done: i % 3 === 0 ? 1 : 0, at: i % 5 ? null : '2026-11-13T10:00:00Z',
    ...(i % 11 === 0 ? { blob: { $blob: 'AAEC' } } : {}), score: i / 3,
  }));
  rows.push({});
  const map = (row) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== 'done'));
  const lines = (await jsonOfRows(rows, map)).split('\n');
  assert.deepEqual([lines[0], lines.at(-1), lines.length], ['[', ']', rows.length + 2]);
  assert.equal(lines.join(''), JSON.stringify(rows.map(map)), 'nothing but the line ends is added');
  assert.equal(await jsonOfRows(rows.slice(0, 2)), `[\n${JSON.stringify(rows[0])},\n${JSON.stringify(rows[1])}\n]`);
  assert.equal(await jsonOfRows([]), '[]');
  // Others are answered while a big one is written.
  let answered = false;
  setImmediate(() => { answered = true; });
  await jsonOfRows(rows);
  assert.ok(answered);
});

test('an export read on its own connection lets others in, writes the same copy, and is of one moment', async (t) => {
  const box = install(t);
  const s = seedSource(box);
  // Enough tasks for it to pause in the middle of a table, not only between tables.
  box.db.tx(() => {
    for (let i = 0; i < 4500; i++) box.db.run('INSERT INTO tasks (list_id, title, created_at) VALUES (?, ?, ?)', s.l1, `Task ${i}`, '2026-02-01T00:00:00Z');
  });
  const read = async (job, name) => {
    const file = path.join(box.dir, `${name}.zip`);
    await job.write(fs.createWriteStream(file));
    const { json } = await readZip(t, file);
    const manifest = await json('manifest.json');
    return { manifest, tasks: await json('data/tasks.json'), users: await json('data/users.json'), lists: await json('data/lists.json') };
  };
  for (const options of [{ scope: 'account', userId: s.ana.id }, { scope: 'install' }]) {
    const at = read(box.portability.prepareExport(options), `sync-${options.scope}`);
    // While it reads, someone else is answered, and what they write isn't in the copy.
    let answered = 0;
    let wrote = false;
    const other = setImmediate(function again() {
      answered += 1;
      if (!wrote) {
        box.db.run("INSERT INTO tasks (list_id, title, created_at) VALUES (?, 'written meanwhile', '2026-03-01T00:00:00Z')", s.l1);
        box.db.run("UPDATE lists SET name = 'Renamed meanwhile' WHERE id = ?", s.l1);
        wrote = true;
      }
    });
    const job = await box.portability.prepareExportAsync(options);
    clearImmediate(other);
    assert.ok(answered >= 1, `${options.scope}: someone else was answered while it read`);
    const before = await at;
    const after = await read(job, `async-${options.scope}`);
    assert.deepEqual(after.manifest.tables, before.manifest.tables, `${options.scope}: the same rows`);
    assert.deepEqual(after.tasks, before.tasks, `${options.scope}: the same tasks`);
    assert.deepEqual(after.users, before.users);
    assert.ok(!after.tasks.some((task) => task.title === 'written meanwhile'), 'what came in later is not in it');
    assert.ok(after.lists.some((list) => list.name === 'Shopping'), 'what changed later is as it was');
    box.db.run("DELETE FROM tasks WHERE title = 'written meanwhile'");
    box.db.run("UPDATE lists SET name = 'Shopping' WHERE id = ?", s.l1);
  }
});

test('a copy’s tables are a row a line, with the references to what stays out emptied, and one made indented still comes in', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  // A step of hers under a task in Ben's list, and a branch forked from an entry of his: neither is hers to take.
  const theirs = source.db.get('SELECT id FROM tasks WHERE list_id = ?', s.l2).id;
  const step = Number(source.db.run("INSERT INTO tasks (list_id, parent_id, title, created_at) VALUES (?, ?, 'Under his', '2026-02-01T00:00:00Z')", s.l1, theirs).lastInsertRowid);
  const now = path.join(source.dir, 'now.zip');
  await exportTo(source, now, { scope: 'install' });
  const own = path.join(source.dir, 'own.zip');
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });
  const { zip, json } = await readZip(t, own);
  assert.equal((await json('data/tasks.json')).find((row) => row.id === step).parent_id, null);
  for (const { name } of zip.entries.filter((e) => e.name.startsWith('data/'))) {
    const lines = (await zip.read(name)).toString('utf8').split('\n');
    assert.equal(lines.length, JSON.parse(lines.join('')).length + 2, name);
    for (const line of lines.slice(1, -1)) assert.doesNotThrow(() => JSON.parse(line.replace(/,$/, '')), `${name}: ${line}`);
  }

  // As copies were written before: every value on a line of its own.
  const before = await tamper(now, path.join(source.dir, 'before.zip'), (name, bytes) => (name.endsWith('.json')
    ? JSON.stringify(JSON.parse(bytes.toString('utf8')), null, 1) : bytes));
  const everything = (box) => Object.fromEntries(Object.keys(DATA.tables).map((table) => [table, box.db.all(`SELECT * FROM ${table}`).map((row) => ({ ...row, path: undefined }))]));
  const targets = [];
  for (const file of [now, before]) {
    const target = install(t);
    await target.portability.applyFile(file, { mode: 'install' });
    targets.push(everything(target));
  }
  assert.ok(targets[0].tasks.length && targets[0].entries.length);
  assert.deepEqual(targets[1], targets[0]);
});

test('a copy made before a table was renamed comes in under its new name', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const file = path.join(source.dir, 'ana.zip');
  await exportTo(source, file, { scope: 'account', userId: s.ana.id });

  // The same app a release later: its groups are its collections now.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-data-'));
  const suite = createSuite({
    config: PRODUCT, log: () => {}, exitOnError: false, env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1' },
    migrations: [...MIGRATIONS, { version: 2, name: 'collections', up: (d) => d.exec('ALTER TABLE groups RENAME TO collections') }],
  });
  t.after(() => { suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { groups, ...rest } = DATA.tables;
  const renamed = {
    ...DATA,
    tables: { collections: { ...groups, was: ['groups'] }, ...rest, lists: { refs: { owner_id: 'users', group_id: 'collections' } } },
  };
  const portability = suite.portabilityFor(renamed, { version: '2.0.0' });
  const me = suite.accounts.create({ username: 'ana', displayName: 'Ana', role: 'user' }, { quiet: true });
  const plan = await portability.planFile(file, { mode: 'account', user: me });
  assert.equal(plan.copy.tables.collections, 1);
  await portability.applyFile(file, { mode: 'account', user: me });
  const home = suite.database.get("SELECT * FROM collections WHERE name = 'Home'");
  assert.equal(home.user_id, me.id);
  assert.equal(suite.database.get("SELECT group_id FROM lists WHERE name = 'Shopping'").group_id, home.id, 'and what pointed at it, still does');
  assert.deepEqual(portability.schemaVersions(), { app: 2, suite: SUITE_MIGRATIONS.length });
});

test('whose rows: required references decide, optional ones are emptied, shares stay behind', () => {
  const database = openDatabase({ path: ':memory:' });
  MIGRATIONS[0].up(database);
  const model = describeData(database, DATA);
  const rows = {
    groups: [{ id: 1, user_id: 1, name: 'A' }],
    lists: [{ id: 10, owner_id: 1, group_id: 1, name: 'mine' }, { id: 11, owner_id: 2, group_id: null, name: 'theirs' }],
    shares: [{ id: 5, list_id: 10, user_id: 2 }, { id: 6, list_id: 11, user_id: 1 }],
    list_prefs: [], files: [], entries: [], branches: [],
    tasks: [{ id: 100, list_id: 10, created_by: 2, title: 'x' }, { id: 101, list_id: 11, created_by: 1, title: 'y' }],
  };
  const { kept, leftOut } = selectRows(model, (name) => rows[name], (id) => id === 1, { account: 1 });
  assert.deepEqual(kept.get('lists').map((r) => r.id), [10]);
  assert.deepEqual(kept.get('shares'), []);
  assert.deepEqual(kept.get('tasks'), [{ id: 100, list_id: 10, created_by: null, title: 'x' }], 'who added it is someone else: emptied');
  // Their list shared with her and hers shared with them, and what she added to their list;
  // their list itself isn't hers to miss.
  assert.deepEqual(leftOut, { shares: 2, tasks: 1 });
  database.close();
});

/* ------------------------------ someone's copy ------------------------------- */

test('someone’s copy takes their lists with everything in them, and says what stays because it is shared', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const file = path.join(source.dir, 'ana.zip');
  const manifest = await exportTo(source, file, { scope: 'account', userId: s.ana.id });
  const { json, zip } = await readZip(t, file);

  assert.equal(manifest.format, 'cronum-suite-export');
  assert.deepEqual([manifest.scope, manifest.app.id, manifest.app.version, manifest.account.username], ['account', 'demo', '1.0.0', 'ana']);
  assert.deepEqual(manifest.schema, { app: 1, suite: SUITE_MIGRATIONS.length });
  assert.deepEqual(await json('manifest.json'), manifest);

  const users = await json('data/users.json');
  assert.equal(users.length, 1);
  assert.equal(users[0].username, 'ana');
  assert.equal(users[0].avatar_color, '#ff0000', 'the app’s own columns travel');
  assert.equal('password_hash' in users[0], false, 'never a password');

  const lists = await json('data/lists.json');
  assert.deepEqual(lists.map((l) => l.name), ['Shopping'], 'the list shared with her is not hers');
  const tasks = await json('data/tasks.json');
  assert.deepEqual(tasks.map((x) => [x.title, x.number]), [['Bread', 1], ['Wholemeal', 2], ['Milk', 3], ['Old thing', 4]]);
  assert.equal(tasks.find((x) => x.title === 'Milk').created_by, null, 'who added it isn’t in her copy');
  assert.ok(tasks.find((x) => x.title === 'Old thing').deleted_at, 'the trash travels');
  assert.equal(zip.has('data/shares.json'), false, 'shares stay with the people');
  assert.deepEqual((await json('data/list_prefs.json')).map((p) => p.user_id), [s.ana.id], 'her own setting, not ben’s');
  assert.deepEqual(manifest.left_out, { shares: 2, list_prefs: 1, tasks: 1 });

  const files = await json('data/files.json');
  assert.deepEqual(files.map((f) => f.name), ['bread.jpg', 'receipt.pdf'], 'what is in her list, whoever attached it');
  assert.equal(files[1].user_id, null);
  assert.deepEqual(await zip.read(`files/${s.photo}`), JPEG);
  assert.deepEqual(await zip.read(`files/${s.receipt}`), PDF);
  assert.deepEqual(manifest.files, { count: 2, bytes: JPEG.length + PDF.length, missing: 0 });
  assert.equal(zip.has('suite/grants.json'), false, 'plans are the install’s');
});

test('someone’s copy goes into another install as new data of the account that imports it', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const file = path.join(source.dir, 'ana.zip');
  await exportTo(source, file, { scope: 'account', userId: s.ana.id });

  const target = install(t);
  // Ids here are taken already: nothing of the copy may land on them.
  const other = target.suite.accounts.create({ username: 'zoe', displayName: 'Zoe' });
  target.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Zoe list')", other.id);
  const me = target.suite.accounts.create({ username: 'ana.cloud', displayName: 'Ana C', email: 'ana@cloud.example', role: 'user' });
  // Her account here speaks Italian, in Rome: a module's copy doesn't change that for all of it.
  target.db.run('UPDATE users SET prefs = ? WHERE id = ?', JSON.stringify({ lang: 'it', tz: 'Europe/Rome' }), me.id);

  const plan = await target.portability.planFile(file, { mode: 'account', user: me });
  assert.deepEqual(plan.copy.tables, { groups: 1, lists: 1, list_prefs: 1, tasks: 4, files: 2, branches: 2, entries: 3 });
  assert.deepEqual(plan.replace, { groups: 1 }, 'what she has now: the welcome group');
  assert.deepEqual(plan.copy.left_out, { shares: 2, list_prefs: 1, tasks: 1 });

  const result = await target.portability.applyFile(file, { mode: 'account', user: me });
  assert.deepEqual(result.imported.tables, { groups: 1, lists: 1, list_prefs: 1, tasks: 4, files: 2, branches: 2, entries: 3 });
  assert.equal(result.imported.files, 2);
  assert.deepEqual(result.accounts, [{ source: s.ana.id, user_id: me.id, username: 'ana.cloud', created: false }]);

  const db = target.db;
  const list = db.get("SELECT * FROM lists WHERE name = 'Shopping'");
  assert.equal(list.owner_id, me.id);
  assert.equal(list.next_number, 5, 'the next number goes on where it was');
  assert.equal(list.settings, '{"numbers":true}');
  assert.equal(db.get('SELECT name FROM groups WHERE id = ?', list.group_id).name, 'Home');
  const tasks = db.all('SELECT * FROM tasks WHERE list_id = ? ORDER BY number', list.id);
  assert.deepEqual(tasks.map((x) => [x.title, x.number]), [['Bread', 1], ['Wholemeal', 2], ['Milk', 3], ['Old thing', 4]]);
  assert.equal(tasks[1].parent_id, tasks[0].id, 'the step hangs from its new parent');
  assert.equal(tasks[0].created_by, me.id);
  assert.equal(tasks[2].created_by, null);
  assert.equal(tasks[0].created_at, '2026-02-03T10:00:00.000Z', 'dates as they were');
  assert.equal(tasks[3].deleted_at, '2026-03-01T00:00:00.000Z');

  const [main, side] = db.all('SELECT * FROM branches WHERE list_id = ? ORDER BY id', list.id);
  const entries = db.all('SELECT * FROM entries WHERE branch_id IN (?, ?) ORDER BY id', main.id, side.id);
  assert.equal(side.parent_id, main.id);
  assert.equal(side.fork_entry_id, entries[0].id, 'a reference to a later table, set once both exist');
  assert.equal(entries[2].merged_branch_id, side.id);

  const files = db.all('SELECT f.* FROM files f JOIN tasks x ON x.id = f.task_id WHERE x.list_id = ? ORDER BY f.id', list.id);
  assert.equal(files.length, 2);
  assert.match(files[0].path, new RegExp(`^${me.id}/[\\w-]{11}-bread\\.jpg$`));
  assert.match(files[1].path, /^shared\/[\w-]{11}-receipt\.pdf$/, 'whoever attached it isn’t here');
  assert.deepEqual(fs.readFileSync(target.suite.uploads.resolve(files[0].path)), JPEG, 'byte for byte');
  assert.deepEqual(fs.readFileSync(target.suite.uploads.resolve(files[1].path)), PDF);
  assert.deepEqual([files[0].mime, files[0].size], ['image/jpeg', JPEG.length]);

  const after = target.suite.accounts.byId(me.id);
  assert.deepEqual([after.username, after.email, after.role], ['ana.cloud', 'ana@cloud.example', 'user'], 'who she is here stays');
  assert.deepEqual([after.display_name, after.avatar_color], ['Ana', '#ff0000'], 'her preferences come');
  assert.deepEqual(JSON.parse(after.prefs), { default_list: list.id, lang: 'it', tz: 'Europe/Rome' }, 'ids in the preferences, translated; her language and zone, hers');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM lists WHERE name = 'Zoe list'").n, 1, 'nothing else touched');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM groups WHERE user_id = ?', me.id).n, 2, 'added, not replaced');
  assert.ok(target.events.some((e) => e.event === 'resync' && e.audience?.includes(me.id)), 'her open tabs reload');
  assert.deepEqual(fs.readdirSync(path.join(target.dir, 'imports')), [], 'nothing staged is left behind');

  await rejectsWith(target.portability.applyFile(file, { mode: 'account', user: me }), 'import_already_applied');
  const again = await target.portability.planFile(file, { mode: 'account', user: me });
  assert.ok(again.copy.applied_at, 'the plan says it was applied');
});

test('“replace” deletes what the account had first —and its files—, never what is shared with it', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const file = path.join(source.dir, 'ana.zip');
  await exportTo(source, file, { scope: 'account', userId: s.ana.id });

  const target = install(t);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  const friend = target.suite.accounts.create({ username: 'friend', displayName: 'Friend' });
  const mine = target.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Old mine')", me.id).lastInsertRowid;
  const theirs = target.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Friend list')", friend.id).lastInsertRowid;
  target.db.run('INSERT INTO shares (list_id, user_id) VALUES (?, ?)', theirs, me.id);
  const task = target.db.run("INSERT INTO tasks (list_id, title, created_at) VALUES (?, 'old', '2026-01-01T00:00:00Z')", mine).lastInsertRowid;
  const oldPhoto = attach(target, me.id, JPEG, 'old.jpg');
  target.db.run("INSERT INTO files (task_id, user_id, path, name, mime, size) VALUES (?, ?, ?, 'old.jpg', 'image/jpeg', 10)", task, me.id, oldPhoto);

  const result = await target.portability.applyFile(file, { mode: 'account', user: me, replace: true });
  assert.deepEqual(result.replaced, { files: 1, tasks: 1, lists: 1, groups: 1 });
  assert.deepEqual(target.db.all('SELECT name FROM lists WHERE owner_id = ?', me.id).map((l) => l.name), ['Shopping']);
  assert.equal(target.db.get('SELECT COUNT(*) AS n FROM shares WHERE user_id = ?', me.id).n, 1, 'the friend’s list is still shared with her');
  assert.equal(fs.existsSync(target.suite.uploads.resolve(oldPhoto)), false, 'the old photo left the disk');
  assert.deepEqual(target.db.all('SELECT name FROM groups WHERE user_id = ?', me.id).map((g) => g.name), ['Home']);
});

/** The app's rule, as Tasks has it: a shared list passes to whoever it is shared with. */
const passingLists = (box, handedOver = []) => ({
  ...DATA,
  shared: (userId) => box.db.all(`SELECT name FROM lists l WHERE owner_id = ?
    AND EXISTS (SELECT 1 FROM shares s WHERE s.list_id = l.id)`, userId).map((l) => l.name),
  handOver: (userId) => {
    for (const list of box.db.all('SELECT id FROM lists WHERE owner_id = ?', userId)) {
      const heir = box.db.get('SELECT user_id FROM shares WHERE list_id = ? ORDER BY id LIMIT 1', list.id);
      if (!heir) continue;
      box.db.run('UPDATE lists SET owner_id = ? WHERE id = ?', heir.user_id, list.id);
      box.db.run('DELETE FROM shares WHERE list_id = ? AND user_id = ?', list.id, heir.user_id);
      handedOver.push(list.id);
    }
  },
});

test('“replace” passes on what the person shares, says so first, and their copy comes back as theirs alone', async (t) => {
  const box = install(t);
  const s = seedSource(box);
  const file = path.join(box.dir, 'ana.zip');
  await exportTo(box, file, { scope: 'account', userId: s.ana.id });
  // What the team wrote after the copy was made.
  box.db.run("INSERT INTO tasks (list_id, title, created_at) VALUES (?, 'After the copy', '2026-06-01T00:00:00Z')", s.l1);
  const handedOver = [];
  const erasedFor = [];
  const portability = box.suite.portabilityFor(passingLists(box, handedOver), { version: '1.0.0', onErased: (user) => erasedFor.push(user.id) });

  const plan = await portability.planFile(file, { mode: 'account', user: s.ana });
  assert.deepEqual(plan.shared, ['Shopping'], 'the plan names what will pass on');
  assert.deepEqual(handedOver, [], 'and a plan moves nothing');

  box.events.length = 0;
  const result = await portability.applyFile(file, { mode: 'account', user: s.ana, replace: true });
  assert.deepEqual(handedOver, [s.l1], 'Shopping is Ben’s now, before anything is emptied');
  assert.equal(box.db.get('SELECT owner_id FROM lists WHERE id = ?', s.l1).owner_id, s.ben.id);
  assert.ok(box.db.get("SELECT 1 AS here FROM tasks WHERE list_id = ? AND title = 'After the copy'", s.l1), 'with what the team wrote since');
  assert.ok(fs.existsSync(box.suite.uploads.resolve(s.photo)), 'and its photo');
  const hers = box.db.all('SELECT id, name FROM lists WHERE owner_id = ?', s.ana.id);
  assert.deepEqual(hers.map((l) => l.name), ['Shopping'], 'she gets her copy');
  assert.notEqual(hers[0].id, s.l1);
  assert.equal(box.db.get('SELECT COUNT(*) AS n FROM shares WHERE list_id = ?', hers[0].id).n, 0, 'not shared with anyone');
  assert.equal(result.replaced.lists, undefined, 'nothing of hers was left to empty but the group');
  // She and whoever shares with her resync: a list has a new owner. Carl, who shares nothing with her, is left alone.
  assert.deepEqual(box.events.filter((e) => e.event === 'resync').map((e) => [...e.audience].sort()), [[s.ana.id, s.ben.id].sort()]);
  assert.deepEqual(erasedFor, [s.ana.id], 'what keeps something of it elsewhere (a host’s links) is told');
});

test('a whole install’s copy brought back passes nothing on: the shares come with both ends', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const file = path.join(source.dir, 'install.zip');
  await exportTo(source, file, { scope: 'install' });
  const target = install(t);
  const handedOver = [];
  const portability = target.suite.portabilityFor(passingLists(target, handedOver), { version: '1.0.0' });
  const ana = target.suite.accounts.create({ username: 'ana', displayName: 'Ana', email: 'ana@example.com' }, { quiet: true });
  const ben = target.suite.accounts.create({ username: 'ben', displayName: 'Ben', email: 'ben@example.com' }, { quiet: true });
  target.db.run('UPDATE users SET email = NULL WHERE id = ?', ben.id);
  const list = target.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Old')", ana.id).lastInsertRowid;
  target.db.run('INSERT INTO shares (list_id, user_id) VALUES (?, ?)', list, ben.id);
  const decisions = [{ source: s.ana.id, action: 'map', user_id: ana.id, replace: true }];
  await portability.applyFile(file, { mode: 'install', decisions });
  assert.deepEqual(handedOver, []);
});

test('`after`: with every row in, inside the transaction, the app learns the new ids', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const oldTask = source.db.get("SELECT id FROM tasks WHERE title = 'Milk'").id;
  source.db.run("INSERT INTO entries (branch_id, text) SELECT id, ? FROM branches WHERE name = 'main'", `see task ${oldTask}`);
  const file = path.join(source.dir, 'ana.zip');
  await exportTo(source, file, { scope: 'account', userId: s.ana.id });

  const target = install(t);
  // Ids here that aren't the copy's.
  const other = target.suite.accounts.create({ username: 'other', displayName: 'Other' }, { quiet: true });
  const filler = target.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Filler')", other.id).lastInsertRowid;
  for (let n = 0; n < 7; n++) target.db.run("INSERT INTO tasks (list_id, title, created_at) VALUES (?, 'x', '2026-01-01T00:00:00Z')", filler);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' }, { quiet: true });
  const seen = {};
  const portability = target.suite.portabilityFor({
    ...DATA,
    after({ ids, rows, mode, user }) {
      seen.mode = mode;
      seen.user = user.id;
      seen.brought = rows('entries').length;
      const update = target.db.db.prepare('UPDATE entries SET text = ? WHERE id = ?');
      for (const id of rows('entries')) {
        const { text } = target.db.get('SELECT text FROM entries WHERE id = ?', id);
        update.run(text.replace(/task (\d+)/, (_, old) => `task ${ids('tasks', old)}`), id);
      }
      seen.missing = ids('tasks', 999999);
    },
  }, { version: '1.0.0' });
  await portability.applyFile(file, { mode: 'account', user: me });
  const here = target.db.get("SELECT id FROM tasks WHERE title = 'Milk'");
  assert.notEqual(here.id, oldTask, 'a new id, or this proves nothing');
  assert.ok(target.db.get('SELECT 1 AS here FROM entries WHERE text = ?', `see task ${here.id}`));
  assert.deepEqual(seen, { mode: 'account', user: me.id, brought: 4, missing: null });

  // A hook that fails undoes the import: it runs before the commit.
  const failing = target.suite.portabilityFor({ ...DATA, after() { throw new Error('no'); } }, { version: '1.0.0' });
  const next = target.suite.accounts.create({ username: 'next', displayName: 'Next' }, { quiet: true });
  await assert.rejects(failing.applyFile(file, { mode: 'account', user: next }), /no/);
  assert.equal(target.db.get('SELECT COUNT(*) AS n FROM lists WHERE owner_id = ?', next.id).n, 0);
});

test('erasing one’s data: what others share passes on first, then goes what the copy would take, files too', (t) => {
  const box = install(t);
  const s = seedSource(box);
  // The app's rule, as Tasks has it: a shared list passes to whoever it is shared with.
  const handedOver = [];
  const portability = box.suite.portabilityFor({
    ...DATA,
    handOver: (userId) => {
      for (const list of box.db.all('SELECT id FROM lists WHERE owner_id = ?', userId)) {
        const heir = box.db.get('SELECT user_id FROM shares WHERE list_id = ? ORDER BY id LIMIT 1', list.id);
        if (!heir) continue;
        box.db.run('UPDATE lists SET owner_id = ? WHERE id = ?', heir.user_id, list.id);
        box.db.run('DELETE FROM shares WHERE list_id = ? AND user_id = ?', list.id, heir.user_id);
        handedOver.push(list.id);
      }
    },
  }, { version: '1.0.0' });
  const mine = box.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Private')", s.ana.id).lastInsertRowid;
  const task = box.db.run("INSERT INTO tasks (list_id, title, created_at) VALUES (?, 'secret', '2026-01-01T00:00:00Z')", mine).lastInsertRowid;
  const photo = attach(box, s.ana.id, JPEG, 'secret.jpg');
  box.db.run("INSERT INTO files (task_id, user_id, path, name, mime, size) VALUES (?, ?, ?, 'secret.jpg', 'image/jpeg', 10)", task, s.ana.id, photo);
  box.events.length = 0;

  const { erased } = portability.erase(s.ana);
  assert.deepEqual(handedOver, [s.l1], 'Shopping, shared with ben, is his now');
  assert.equal(box.db.get('SELECT owner_id FROM lists WHERE id = ?', s.l1).owner_id, s.ben.id);
  assert.equal(box.db.get('SELECT COUNT(*) AS n FROM tasks WHERE list_id = ?', s.l1).n, 4, 'with everything in it');
  assert.ok(fs.existsSync(box.suite.uploads.resolve(s.photo)), 'and its photo');
  assert.equal(box.db.get('SELECT COUNT(*) AS n FROM lists WHERE id = ?', mine).n, 0, 'her own list is gone');
  assert.equal(fs.existsSync(box.suite.uploads.resolve(photo)), false, 'and its photo left the disk');
  assert.deepEqual(erased, { files: 1, tasks: 1, lists: 1, groups: 1 });
  assert.equal(box.db.get('SELECT group_id FROM lists WHERE id = ?', s.l1).group_id, null, 'out of her group, which went');
  assert.equal(box.db.get('SELECT COUNT(*) AS n FROM shares WHERE list_id = ? AND user_id = ?', s.l2, s.ana.id).n, 1,
    'ben’s Garden is still shared with her: what others share is left alone');
  assert.ok(box.suite.accounts.byId(s.ana.id), 'the account stays');
  // She and Ben resync, a list changed hands; Carl shares nothing with her and is left alone.
  assert.deepEqual(box.events.map((e) => [e.event, [...e.audience].sort()]), [['resync', [s.ana.id, s.ben.id].sort()]]);
  assert.equal(box.suite.audit.list({ action: 'data.erase' })[0].meta.rows, 4);
});

test('one person’s copy, plan and “replace” read the rows near them, not everybody’s', async (t) => {
  const box = install(t);
  const s = seedSource(box);
  // Many other people, each with a list of tasks: the rest of a busy install.
  for (let i = 0; i < 200; i++) {
    const other = box.suite.accounts.create({ username: `other${i}`, displayName: `Other ${i}` }, { quiet: true });
    const list = box.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Theirs')", other.id).lastInsertRowid;
    for (let n = 1; n <= 5; n++) {
      box.db.run("INSERT INTO tasks (list_id, title, number, created_by, created_at) VALUES (?, 'x', ?, ?, '2026-01-01T00:00:00Z')", list, n, other.id);
    }
  }
  let read = 0;
  const all = box.db.all;
  box.db.all = (...args) => { const rows = all.apply(box.db, args); read += rows.length; return rows; };
  t.after(() => { box.db.all = all; });

  const file = path.join(box.dir, 'ana.zip');
  const manifest = await exportTo(box, file, { scope: 'account', userId: s.ana.id });
  assert.deepEqual(manifest.left_out, { shares: 2, list_prefs: 1, tasks: 1 }, 'the same copy as before');
  assert.ok(read < 60, `rows read for her copy: ${read}`);

  // What "replace" would take from ben: the same as counting over the whole install.
  read = 0;
  const plan = await box.portability.planFile(file, { mode: 'account', user: s.ben });
  assert.ok(read < 60, `rows read for the plan: ${read}`);
  const everything = ownership(describeData(box.db, DATA), (name) => all.call(box.db, `SELECT * FROM "${name}"`));
  assert.deepEqual(plan.replace, everything.get(s.ben.id));
  assert.deepEqual(plan.replace, { lists: 1, tasks: 1 });
});

test('a plan that doesn’t allow attachments brings the copy without them', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const file = path.join(source.dir, 'ana.zip');
  await exportTo(source, file, { scope: 'account', userId: s.ana.id });
  // An install whose plan leaves attachments out.
  const target = install(t, { DEFAULT_PLAN: 'free' });
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  assert.equal(target.suite.entitlements.can(me, 'attachments'), false);
  const result = await target.portability.applyFile(file, { mode: 'account', user: me });
  assert.equal(result.imported.files, 0);
  assert.deepEqual(result.left_out.files, { missing: 0, refused: 0, too_large: 0, plan: 2 });
  assert.equal(result.imported.tables.tasks, 4, 'the rest comes all the same');
});

/* ------------------------------ the whole install ----------------------------- */

test('a whole install into a clean one: accounts by email, new or left out; shares, numbers, grants and files kept', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const file = path.join(source.dir, 'install.zip');
  const manifest = await exportTo(source, file, { scope: 'install' });
  assert.equal(manifest.users, 3);
  assert.deepEqual(manifest.files, { count: 2, bytes: JPEG.length + PDF.length, missing: 0 });

  // The cloud: Ana already signed in there (a welcome group was made for her), Ben not yet.
  const cloud = install(t, { AUTH_PROVIDER: 'workos', WORKOS_API_KEY: 'sk_test', WORKOS_CLIENT_ID: 'client', WORKOS_AUTHKIT_DOMAIN: 'auth.example' });
  const anaHere = cloud.suite.accounts.create({ username: 'ana.cloud', displayName: 'Ana Cloud', email: 'ANA@example.com' });

  const plan = await cloud.portability.planFile(file, { mode: 'install' });
  const choice = (name) => plan.accounts.find((a) => a.source.username === name).choice;
  assert.deepEqual(choice('ana'), { action: 'map', user_id: anaHere.id, replace: false }, 'the same email, whatever its case');
  assert.deepEqual(choice('ben'), { action: 'create', username: 'ben', email: null });
  assert.deepEqual(choice('carl'), { action: 'create', username: 'carl', email: 'carl@example.com' });
  assert.deepEqual(plan.targets.find((u) => u.id === anaHere.id).owns, { groups: 1 });
  assert.equal(plan.accounts.find((a) => a.source.username === 'ana').rows.lists, 1);

  // A decision wins over a default (Ben into Ana's account leaves Ana as a new one), but two decisions can't share an account.
  const yielded = await cloud.portability.planFile(file, { mode: 'install', decisions: [{ source: 'ben', user_id: anaHere.id }] });
  assert.deepEqual(yielded.accounts.find((a) => a.source.username === 'ana').choice, { action: 'create', username: 'ana', email: null });
  await rejectsWith(cloud.portability.applyFile(file, {
    mode: 'install', decisions: [{ source: 'ben', user_id: anaHere.id }, { source: 'ana', user_id: anaHere.id }],
  }), 'import_target_taken');
  await rejectsWith(cloud.portability.applyFile(file, {
    mode: 'install', decisions: [{ source: 'ben', create: { email: 'ana@example.com' } }],
  }), 'import_email_taken');

  const result = await cloud.portability.applyFile(file, {
    mode: 'install', user: anaHere,
    decisions: [{ source: 'ben', create: { email: 'Ben@Example.com' } }, { source: 'carl', skip: true }],
  });
  assert.deepEqual(result.skipped, ['carl']);
  assert.deepEqual(result.imported.accounts, { created: 1, mapped: 1 });
  assert.deepEqual(result.imported.tables, { groups: 1, lists: 2, shares: 2, list_prefs: 2, tasks: 5, files: 2, branches: 2, entries: 3 });
  assert.equal(result.imported.grants, 1);

  const db = cloud.db;
  const ben = db.get("SELECT * FROM users WHERE username = 'ben'");
  assert.equal(ben.email, 'ben@example.com');
  assert.equal(ben.email_verified_at, null, 'an address typed now isn’t confirmed');
  assert.equal(db.get('SELECT COUNT(*) AS n FROM groups WHERE user_id = ?', ben.id).n, 0, 'an imported account gets no welcome content');
  assert.equal(db.get("SELECT COUNT(*) AS n FROM users WHERE username = 'carl'").n, 0);
  assert.equal(ben.password_hash === null || ben.password_hash === '!', true, 'no password travels');

  const shopping = db.get("SELECT * FROM lists WHERE name = 'Shopping'");
  const garden = db.get("SELECT * FROM lists WHERE name = 'Garden'");
  assert.equal(shopping.owner_id, anaHere.id);
  assert.equal(garden.owner_id, ben.id);
  assert.deepEqual(db.all('SELECT list_id, user_id FROM shares ORDER BY list_id').map((r) => ({ ...r })),
    [{ list_id: shopping.id, user_id: ben.id }, { list_id: garden.id, user_id: anaHere.id }], 'shared between the same people');
  assert.deepEqual(db.all('SELECT user_id, enabled FROM list_prefs WHERE list_id = ? ORDER BY user_id', shopping.id).map((r) => ({ ...r })),
    [{ user_id: anaHere.id, enabled: 1 }, { user_id: ben.id, enabled: 0 }]);
  assert.equal(db.get("SELECT created_by FROM tasks WHERE title = 'Milk'").created_by, ben.id);
  assert.equal(db.get("SELECT created_by FROM tasks WHERE title = 'Roses'").created_by, anaHere.id);
  const receipt = db.get("SELECT * FROM files WHERE name = 'receipt.pdf'");
  assert.equal(receipt.user_id, ben.id);
  assert.match(receipt.path, new RegExp(`^${ben.id}/`));
  assert.deepEqual(fs.readFileSync(cloud.suite.uploads.resolve(receipt.path)), PDF);
  assert.equal(JSON.parse(db.get('SELECT prefs FROM users WHERE id = ?', ben.id).prefs).default_list, garden.id);
  assert.equal(db.get("SELECT COUNT(*) AS n FROM entitlement_grants WHERE subject_id = ? AND plan = 'full'", ben.id).n, 1);
  assert.equal(db.get("SELECT created_at FROM users WHERE id = ?", anaHere.id).created_at !== '2025-01-02T03:04:05.000Z', true,
    'an existing account keeps its own age');
  assert.deepEqual(db.all("SELECT action FROM audit_log WHERE action LIKE 'data.%'").map((a) => a.action), ['data.import']);
  assert.ok(cloud.events.some((e) => e.event === 'resync' && e.audience === null), 'everyone’s tabs reload');

  // The migration: when Ben signs in with WorkOS and that email, the account is his (workos-accounts.js).
  assert.equal(cloud.suite.accounts.unlinkedByEmail('workos', 'ben@example.com').id, ben.id);
  await rejectsWith(cloud.portability.applyFile(file, { mode: 'install', user: anaHere }), 'import_already_applied');
});

test('a whole install carries who pays: a renewal after the move reaches the same person under the new id', async (t) => {
  const source = install(t);
  seedSource(source);
  // A gap in the ids, as when an account is deleted: after the move the ids no longer match.
  const ghost = source.suite.accounts.create({ username: 'ghost', displayName: 'Ghost' }, { quiet: true });
  source.db.run('DELETE FROM users WHERE id = ?', ghost.id);
  const luis = source.suite.accounts.create({ username: 'luis', displayName: 'Luis', email: 'luis@example.com' }, { quiet: true });
  const at = '2026-05-01T10:00:00.000Z';
  source.db.run(`INSERT INTO billing_customers (subject_type, subject_id, provider, customer_id, created_at)
    VALUES ('user', ?, 'remote', 'cus_ANA', ?)`, luis.id, at);
  source.db.run(`INSERT INTO billing_subscriptions (provider, ref, subject_type, subject_id, product, status, period_end,
    occurred_at, updated_at) VALUES ('remote', 'sub_LUIS', 'user', ?, 'full-yearly', 'active', '2027-05-01T10:00:00.000Z', ?, ?)`,
  luis.id, at, at);
  source.db.run(`INSERT INTO entitlement_grants (subject_type, subject_id, plan, source, external_ref, starts_at, ends_at, created_at)
    VALUES ('user', ?, 'full', 'remote', 'sub_LUIS', ?, '2027-05-04T10:00:00.000Z', ?)`, luis.id, at, at);
  const file = path.join(source.dir, 'install.zip');
  await exportTo(source, file, { scope: 'install' });

  // Two people were already there: the copy's accounts come after them.
  const target = install(t);
  target.suite.accounts.create({ username: 'zoe', displayName: 'Zoe' });
  target.suite.accounts.create({ username: 'yan', displayName: 'Yan' });
  const result = await target.portability.applyFile(file, { mode: 'install' });
  assert.equal(target.db.get('SELECT username FROM users WHERE id = ?', luis.id).username, 'carl', 'Luis’s old id is Carl’s here');
  assert.equal(result.imported.billing, 2, 'the customer and the subscription');
  const luisHere = target.db.get("SELECT id FROM users WHERE username = 'luis'").id;
  assert.notEqual(luisHere, luis.id, 'renumbered');
  assert.equal(target.db.get("SELECT subject_id FROM billing_customers WHERE customer_id = 'cus_ANA'").subject_id, luisHere);
  assert.equal(target.db.get("SELECT subject_id FROM billing_subscriptions WHERE ref = 'sub_LUIS'").subject_id, luisHere);
  assert.equal(target.db.get("SELECT subject_id FROM entitlement_grants WHERE source = 'remote'").subject_id, luisHere, 'the paid plan moves too');

  // The renewal still says the old id, which here is someone else's: the customer decides.
  const { createBilling } = await import('../billing.js');
  const billing = createBilling({
    database: target.db, entitlements: target.suite.entitlements, log: () => {},
    provider: { id: 'remote', checkoutUrl: async () => '', portalUrl: async () => '', parseWebhook: async () => null },
    products: { 'full-yearly': { plan: 'full', kind: 'subscription' } },
  });
  assert.equal(billing.apply({
    id: 'evt_renewal', type: 'subscription', occurredAt: '2027-05-01T10:00:00.000Z', subject: { type: 'user', id: luis.id },
    customer: 'cus_ANA', ref: 'sub_LUIS', product: 'full-yearly', status: 'active', periodEnd: '2028-05-01T10:00:00.000Z',
  }), 'extended');
  assert.equal(target.db.get("SELECT COUNT(*) AS n FROM entitlement_grants WHERE source = 'remote' AND subject_id <> ?", luisHere).n, 0);
  assert.equal(billing.customerOf({ type: 'user', id: luis.id }), null, 'Carl doesn’t get the portal of that customer');
});

test('an account left out takes what is only theirs; what they shared with others loses them', async (t) => {
  const source = install(t);
  seedSource(source);
  const file = path.join(source.dir, 'install.zip');
  await exportTo(source, file, { scope: 'install' });
  const target = install(t);
  const result = await target.portability.applyFile(file, {
    mode: 'install', decisions: [{ source: 'ben', skip: true }, { source: 'carl', skip: true }],
  });
  assert.deepEqual(result.left_out.tables, { lists: 1, shares: 2, list_prefs: 1, tasks: 1 });
  const db = target.db;
  assert.deepEqual(db.all('SELECT name FROM lists').map((l) => l.name), ['Shopping']);
  assert.equal(db.get("SELECT created_by FROM tasks WHERE title = 'Milk'").created_by, null);
  assert.equal(db.get("SELECT user_id FROM files WHERE name = 'receipt.pdf'").user_id, null);
});

test('a whole install’s copy can’t go into someone’s account, and an account’s can go into an install', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const whole = path.join(source.dir, 'install.zip');
  const own = path.join(source.dir, 'ana.zip');
  await exportTo(source, whole, { scope: 'install' });
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });
  const target = install(t);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  await rejectsWith(target.portability.planFile(whole, { mode: 'account', user: me }), 'import_wrong_scope');
  const result = await target.portability.applyFile(own, { mode: 'install', decisions: [{ source: 'ana', create: { username: 'ana2' } }] });
  assert.deepEqual(result.accounts.map((a) => [a.username, a.created]), [['ana2', true]]);
});

/* ------------------------------ a copy isn't trusted ------------------------------ */

/** Copies the zip at `from` into `to`, changing its entries with `edit(name, bytes) → bytes | null`. */
async function tamper(from, to, edit, extra = []) {
  const zip = await openZip(from);
  const out = createZipWriter(fs.createWriteStream(to));
  for (const { name } of zip.entries) {
    const bytes = edit(name, await zip.read(name));
    if (bytes) await out.add(name, bytes);
  }
  for (const [name, bytes] of extra) await out.add(name, bytes);
  await out.finish();
  await zip.close();
  return to;
}
const editJson = (wanted, change) => (name, bytes) => (name === wanted
  ? Buffer.from(JSON.stringify(change(JSON.parse(bytes.toString('utf8'))))) : bytes);

test('a copy that isn’t right is refused, and says why', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const dir = source.dir;
  const own = path.join(dir, 'ana.zip');
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });
  const target = install(t);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  const plan = (file) => target.portability.planFile(file, { mode: 'account', user: me });

  const text = path.join(dir, 'notes.txt');
  fs.writeFileSync(text, 'not a zip at all, just words');
  await rejectsWith(plan(text), 'zip_invalid');
  await rejectsWith(plan(await tamper(own, path.join(dir, 'a.zip'), (n, b) => (n === 'manifest.json' ? null : b))), 'import_not_export');
  await rejectsWith(plan(await tamper(own, path.join(dir, 'b.zip'), editJson('manifest.json', (m) => ({ ...m, app: { id: 'acme', name: 'Acme' } })))), 'import_other_app');
  await rejectsWith(plan(await tamper(own, path.join(dir, 'c.zip'), editJson('manifest.json', (m) => ({ ...m, schema: { app: 1, suite: 99 } })))), 'import_newer_version');
  await rejectsWith(plan(await tamper(own, path.join(dir, 'd.zip'), editJson('data/lists.json', (rows) => rows.map((r) => ({ ...r, owner_is_admin: 1 }))))), 'import_invalid_data');
  await rejectsWith(plan(await tamper(own, path.join(dir, 'e.zip'), editJson('data/tasks.json', (rows) => [...rows, rows[0]]))), 'import_invalid_data');
  await rejectsWith(plan(await tamper(own, path.join(dir, 'f.zip'), editJson('data/tasks.json', (rows) => rows.map((r) => ({ ...r, title: { $gt: '' } }))))), 'import_invalid_data');
  await rejectsWith(plan(await tamper(own, path.join(dir, 'g.zip'), (n, b) => b, [['data/sessions.json', '[]']])), 'import_invalid_data');
  await rejectsWith(plan(await tamper(own, path.join(dir, 'h.zip'), editJson('data/users.json', (rows) => [...rows, { ...rows[0], id: 99, username: 'eve' }]))), 'import_invalid_data');
});

test('a crafted copy can’t reach anything already here, nor plant a page on the app’s domain', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const own = path.join(source.dir, 'ana.zip');
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });
  const target = install(t);
  // So that ids here and in the copy don't happen to match: the copy's ids are its own anyway.
  target.suite.accounts.create({ username: 'first', displayName: 'First' });
  target.suite.accounts.create({ username: 'second', displayName: 'Second' });
  const victim = target.suite.accounts.create({ username: 'victim', displayName: 'Victim' });
  const victimList = target.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Private')", victim.id).lastInsertRowid;
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  assert.notEqual(victim.id, s.ana.id);

  const crafted = await tamper(own, path.join(source.dir, 'crafted.zip'), (name, bytes) => {
    // The "photo" is a web page, a task points at a list that isn't in the copy, a share hands the list to the victim.
    if (name === `files/${s.photo}`) return HTML;
    if (name === 'data/tasks.json') {
      const rows = JSON.parse(bytes.toString('utf8'));
      return Buffer.from(JSON.stringify([...rows, { ...rows[0], id: 999, list_id: 777, title: 'planted' }]));
    }
    if (name === 'data/users.json') {
      const [ana] = JSON.parse(bytes.toString('utf8'));
      return Buffer.from(JSON.stringify([{ ...ana, role: 'admin', username: 'root', email: 'x@example.com', avatar_color: null }]));
    }
    // Two rows share one file: each gets its own copy.
    if (name === 'data/files.json') {
      const rows = JSON.parse(bytes.toString('utf8'));
      const receipt = rows.find((r) => r.name === 'receipt.pdf');
      return Buffer.from(JSON.stringify([...rows, { ...receipt, id: 999 }]));
    }
    return bytes;
  }, [['data/shares.json', JSON.stringify([{ id: 1, list_id: s.l1, user_id: victim.id }])]]);
  const result = await target.portability.applyFile(crafted, { mode: 'account', user: me });
  assert.deepEqual(result.left_out.files, { missing: 0, refused: 1, too_large: 0, plan: 0 });
  assert.equal(result.imported.files, 2);
  assert.equal(target.db.get("SELECT COUNT(*) AS n FROM files WHERE name = 'bread.jpg'").n, 0, 'the page never became an attachment');
  const receipts = target.db.all("SELECT path FROM files WHERE name = 'receipt.pdf'");
  assert.equal(receipts.length, 2);
  for (const { path: stored } of receipts) assert.deepEqual(fs.readFileSync(target.suite.uploads.resolve(stored)), PDF);
  assert.equal(target.suite.accounts.byId(me.id).avatar_color, '#000000', 'an empty value keeps what the account had');
  assert.equal(target.db.get("SELECT COUNT(*) AS n FROM tasks WHERE title = 'planted'").n, 0, 'a reference outside the copy goes nowhere');
  assert.equal(target.db.get('SELECT COUNT(*) AS n FROM tasks WHERE list_id = ?', victimList).n, 0, 'nothing lands in the victim’s list');
  assert.equal(target.db.get('SELECT COUNT(*) AS n FROM shares').n, 0, 'nothing is shared with anyone here');
  assert.deepEqual(target.db.all('SELECT name FROM lists WHERE owner_id = ?', victim.id).map((l) => l.name), ['Private']);
  const after = target.suite.accounts.byId(me.id);
  assert.deepEqual([after.username, after.role, after.email], ['me', 'user', null], 'a copy never changes who someone is');
  const everything = fs.readdirSync(target.suite.uploads.dir, { recursive: true }).map(String);
  assert.ok(everything.every((f) => !f.endsWith('.html')), 'no page on disk');
});

test('what a copy brings stays within what the app’s screens accept', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const own = path.join(source.dir, 'ana.zip');
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });
  const huge = 'x'.repeat(200_000);
  const crafted = await tamper(own, path.join(source.dir, 'crafted.zip'), (name, bytes) => {
    if (name === 'data/lists.json') {
      return Buffer.from(JSON.stringify(JSON.parse(bytes.toString('utf8')).map((l) => ({ ...l, name: `${'🛒'.repeat(15)} and more` }))));
    }
    if (name === 'data/tasks.json') {
      return Buffer.from(JSON.stringify(JSON.parse(bytes.toString('utf8')).map((x, i) => (i ? x : { ...x, title: huge }))));
    }
    if (name === 'data/users.json') {
      const [ana] = JSON.parse(bytes.toString('utf8'));
      return Buffer.from(JSON.stringify([{ ...ana, avatar_color: 'url(javascript:1)' }]));
    }
    return bytes;
  });

  const target = install(t);
  const limited = target.suite.portabilityFor({
    ...DATA,
    tables: { ...DATA.tables, lists: { ...DATA.tables.lists, limits: { name: 21 } } },
    users: { ...DATA.users, limits: { avatar_color: /^#[0-9a-f]{6}$/i } },
  }, { version: '1.0.0' });
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  target.db.run("UPDATE users SET avatar_color = '#123456' WHERE id = ?", me.id);
  await limited.applyFile(crafted, { mode: 'account', user: me });

  const list = target.db.get('SELECT name FROM lists WHERE owner_id = ? AND id > 0 ORDER BY id DESC LIMIT 1', me.id);
  assert.equal(list.name, '🛒'.repeat(10), 'cut at the limit, never through an emoji');
  const longest = target.db.get('SELECT MAX(LENGTH(title)) AS n FROM tasks').n;
  assert.equal(longest, 100_000, 'text without a limit of its own is cut too');
  assert.equal(target.suite.accounts.byId(me.id).avatar_color, '#123456', 'a value without the shape keeps what the account had');

  assert.throws(() => target.suite.portabilityFor({ ...DATA, tables: { ...DATA.tables, lists: { ...DATA.tables.lists, limits: { nope: 3 } } } },
    { version: '1.0.0' }), /lists\.nope: a limit for a column that isn't there/);
});

test('a value of another type than its column’s is refused: no blob, number or text where the app reads another', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const own = path.join(source.dir, 'ana.zip');
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });
  const target = install(t);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  const strict = target.suite.portabilityFor({
    ...DATA,
    tables: { ...DATA.tables, groups: { ...DATA.tables.groups, limits: { name: /^[\w ]+$/ } } },
    users: { ...DATA.users, limits: { avatar_color: /^#[0-9a-f]{6}$/i } },
  }, { version: '1.0.0' });
  const plan = (file) => strict.planFile(file, { mode: 'account', user: me });
  const at = (name) => path.join(source.dir, name);
  const first = (table, change) => editJson(`data/${table}.json`, (rows) => rows.map((r, i) => (i ? r : { ...r, ...change })));

  // No table here has a BLOB column: a megabyte as a task's title, or as its number, was stored as it came.
  const megabyte = { $blob: Buffer.alloc(1024 * 1024, 0x41).toString('base64') };
  await rejectsWith(plan(await tamper(own, at('blob.zip'), first('tasks', { title: megabyte }))), 'import_invalid_data');
  await rejectsWith(plan(await tamper(own, at('blob-number.zip'), first('tasks', { number: megabyte }))), 'import_invalid_data');
  await rejectsWith(plan(await tamper(own, at('number.zip'), first('lists', { name: 42 }))), 'import_invalid_data');
  await rejectsWith(plan(await tamper(own, at('flag.zip'), first('tasks', { title: true }))), 'import_invalid_data');
  await rejectsWith(plan(await tamper(own, at('pattern.zip'), first('groups', { name: 7 }))), 'import_invalid_data');
  await rejectsWith(plan(await tamper(own, at('text.zip'), first('lists', { next_number: 'zzz' }))), 'import_invalid_data');

  // A number where an account's column takes a pattern hasn't its shape: the account keeps what it had.
  target.db.run("UPDATE users SET avatar_color = '#123456' WHERE id = ?", me.id);
  const color = await tamper(own, at('color.zip'), editJson('data/users.json', ([ana]) => [{ ...ana, avatar_color: 123456 }]));
  const result = await strict.applyFile(color, { mode: 'account', user: me });
  assert.equal(target.suite.accounts.byId(me.id).avatar_color, '#123456');
  // The rest of the copy, as the app wrote it, comes in whole: texts, numbers, NULLs and flags.
  assert.deepEqual(result.imported.tables, { groups: 1, lists: 1, list_prefs: 1, tasks: 4, files: 2, branches: 2, entries: 3 });
  const list = target.db.get("SELECT id, name, next_number, settings FROM lists WHERE owner_id = ? AND name = 'Shopping'", me.id);
  assert.deepEqual({ ...list, id: undefined }, { id: undefined, name: 'Shopping', next_number: 5, settings: '{"numbers":true}' });
  assert.deepEqual(target.db.all('SELECT title, number, parent_id IS NULL AS top FROM tasks WHERE list_id = ? ORDER BY number', list.id)
    .map((r) => [r.title, r.number, r.top]), [['Bread', 1, 1], ['Wholemeal', 2, 0], ['Milk', 3, 1], ['Old thing', 4, 1]]);
});

test('a blob travels in a BLOB column, and comes back byte for byte', async (t) => {
  const withThumbs = [...MIGRATIONS, { version: 2, name: 'thumbs', up: (d) => d.exec('ALTER TABLE tasks ADD COLUMN thumb BLOB') }];
  const source = install(t, {}, withThumbs);
  const s = seedSource(source);
  const thumb = Buffer.from([0, 1, 2, 250, 255]);
  source.db.run("UPDATE tasks SET thumb = ? WHERE title = 'Bread'", thumb);
  const own = path.join(source.dir, 'ana.zip');
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });
  const { json } = await readZip(t, own);
  assert.deepEqual((await json('data/tasks.json')).find((r) => r.title === 'Bread').thumb, { $blob: thumb.toString('base64') });

  const target = install(t, {}, withThumbs);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  await target.portability.applyFile(own, { mode: 'account', user: me });
  assert.deepEqual(Buffer.from(target.db.get("SELECT thumb FROM tasks WHERE title = 'Bread'").thumb), thumb);
});

test('someone’s own copy can’t fill the memory, the account’s row or the disk', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const own = path.join(source.dir, 'ana.zip');
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });
  const target = install(t);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  const plan = (file) => target.portability.planFile(file, { mode: 'account', user: me, by: 'account' });
  const at = (name) => path.join(source.dir, name);

  // A few kB that would parse into seven million objects, gigabytes of memory: counted first, never parsed.
  const empties = Buffer.from(`[${'{},'.repeat(7_000_000)}{}]`);
  const values = await tamper(own, at('values.zip'), (name, bytes) => (name === 'data/tasks.json' ? empties : bytes));
  assert.ok(fs.statSync(values).size < 256 * 1024, 'the upload itself is small');
  await rejectsWith(plan(values), 'zip_too_large');

  // The account's row is read on every request: its preferences and the app's columns stay small.
  const user = (change) => editJson('data/users.json', ([ana]) => [{ ...ana, ...change }]);
  await rejectsWith(plan(await tamper(own, at('prefs.zip'), user({ prefs: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }) }))), 'import_invalid_data');
  await rejectsWith(plan(await tamper(own, at('color.zip'), user({ avatar_color: '#'.repeat(2000) }))), 'import_invalid_data');

  // Attachments: no more on disk than about twice what was uploaded. Ten MB "photos" of zeros deflate to almost nothing.
  const blank = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(10 * 1024 * 1024)]);
  const swollen = await tamper(own, at('files.zip'), (name, bytes) => (name.startsWith('files/') ? blank : bytes));
  await rejectsWith(target.portability.applyFile(swollen, { mode: 'account', user: me, by: 'account' }), 'zip_too_large');
  // Rows that share one file each get a copy on disk: forty rows over one "photo" are forty photos.
  const shared = await tamper(own, at('shared.zip'), (name, bytes) => {
    if (name === `files/${s.photo}`) return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1024 * 1024)]);
    if (name === 'data/files.json') {
      const rows = JSON.parse(bytes.toString('utf8'));
      const photo = rows.find((r) => r.path === s.photo);
      return Buffer.from(JSON.stringify([...rows, ...Array.from({ length: 40 }, (_, i) => ({ ...photo, id: 5000 + i }))]));
    }
    return bytes;
  });
  assert.ok(fs.statSync(shared).size < 256 * 1024, 'the upload itself is small');
  await rejectsWith(target.portability.applyFile(shared, { mode: 'account', user: me, by: 'account' }), 'zip_too_large');
  // And no more of them than the ceiling says.
  const one = target.suite.portabilityFor(DATA, { version: '1.0.0', limits: { files: { account: 1 } } });
  await rejectsWith(one.applyFile(own, { mode: 'account', user: me, by: 'account' }), 'zip_too_large');
  assert.equal(target.db.get('SELECT COUNT(*) AS n FROM lists').n, 0, 'nothing came in');
  assert.deepEqual(fs.readdirSync(path.join(target.dir, 'imports')), [], 'nothing left staged');

  // A real copy passes every ceiling.
  const result = await target.portability.applyFile(own, { mode: 'account', user: me, by: 'account' });
  assert.equal(result.imported.files, 2);
});

test('an attachment that is left out is inflated once, however many rows name it', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const own = path.join(source.dir, 'ana.zip');
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });
  const target = install(t);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  // A megabyte of zeros is no photo: every row that names it is left out, and it is read only the first time.
  const junk = Buffer.alloc(1024 * 1024);
  const crafted = await tamper(own, path.join(source.dir, 'junk.zip'), (name, bytes) => {
    if (name === `files/${s.photo}`) return junk;
    if (name === 'data/files.json') {
      const rows = JSON.parse(bytes.toString('utf8'));
      const photo = rows.find((r) => r.path === s.photo);
      return Buffer.from(JSON.stringify([...rows, ...Array.from({ length: 50 }, (_, i) => ({ ...photo, id: 5000 + i }))]));
    }
    return bytes;
  });
  const crc32 = zlib.crc32;
  let inflated = 0;
  zlib.crc32 = (data, ...rest) => {
    if (data.length === junk.length) inflated += 1;
    return crc32(data, ...rest);
  };
  try {
    const result = await target.portability.applyFile(crafted, { mode: 'account', user: me, by: 'account' });
    assert.deepEqual(result.left_out.files, { missing: 0, refused: 51, too_large: 0, plan: 0 });
    assert.equal(result.imported.files, 1);
  } finally {
    zlib.crc32 = crc32;
  }
  assert.equal(inflated, 1);
});

test('what a copy’s attachments inflate to, kept or not, stays within about twice the upload', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const own = path.join(source.dir, 'ana.zip');
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });
  const target = install(t);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  // Thirty different megabytes of zeros, each named by a row of its own: none is kept, and all of them are refused unread past the budget.
  const junk = Buffer.alloc(1024 * 1024);
  const names = Array.from({ length: 30 }, (_, i) => `${s.ana.id}/junk-${i}.jpg`);
  const crafted = await tamper(own, path.join(source.dir, 'many.zip'), (name, bytes) => {
    if (name !== 'data/files.json') return bytes;
    const rows = JSON.parse(bytes.toString('utf8'));
    const photo = rows.find((r) => r.path === s.photo);
    return Buffer.from(JSON.stringify([...rows, ...names.map((p, i) => ({ ...photo, id: 6000 + i, path: p }))]));
  }, names.map((p) => [`files/${p}`, junk]));
  assert.ok(fs.statSync(crafted).size < 256 * 1024, 'the upload itself is small');
  await rejectsWith(target.portability.applyFile(crafted, { mode: 'account', user: me, by: 'account' }), 'zip_too_large');
  assert.equal(target.db.get('SELECT COUNT(*) AS n FROM lists').n, 0, 'nothing came in');
});

/* -------------------------------- command line -------------------------------- */

test('the command line: a whole install out, and in with emails given and an account left out', async (t) => {
  const source = install(t);
  seedSource(source);
  const file = path.join(source.dir, 'cli.zip');
  const out = [];
  const run = (box, ...argv) => runDataCli({
    suite: box.suite, declaration: DATA, version: '1.0.0', argv, log: (line) => out.push(line), error: (line) => out.push(`ERR ${line}`),
  });
  assert.equal(await run(source, 'export', file), 0);
  assert.match(out.join('\n'), /the whole install, 3 account\(s\)/);

  const cloud = install(t, { AUTH_PROVIDER: 'workos', WORKOS_API_KEY: 'sk_test', WORKOS_CLIENT_ID: 'client', WORKOS_AUTHKIT_DOMAIN: 'auth.example' });
  out.length = 0;
  assert.equal(await run(cloud, 'import', file, '--email', 'ben=ben@example.com', '--skip', 'carl'), 0);
  const shown = out.join('\n');
  assert.match(shown, /ben \(Ben, no email, \d+ of their own\)\n {4}→ a new account "ben" <ben@example.com>/);
  assert.match(shown, /carl .*\n {4}→ left out/);
  assert.match(shown, /Nothing done yet/);
  assert.equal(cloud.db.get('SELECT COUNT(*) AS n FROM lists').n, 0, 'only shown');

  out.length = 0;
  assert.equal(await run(cloud, 'import', file, '--email=ben=ben@example.com', '--skip', 'carl', '--apply'), 0);
  assert.match(out.join('\n'), /Imported: groups 1, lists 2, shares 2/);
  assert.equal(cloud.db.get("SELECT email FROM users WHERE username = 'ben'").email, 'ben@example.com');
  assert.equal(cloud.db.get("SELECT COUNT(*) AS n FROM users WHERE username = 'carl'").n, 0);

  out.length = 0;
  assert.equal(await run(cloud, 'import', file, '--apply'), 1, 'the same copy twice is refused');
  assert.match(out.join('\n'), /ALREADY IMPORTED HERE|Refused: import_already_applied/);
  out.length = 0;
  assert.equal(await run(cloud, 'import', file, '--bogus'), 2);
  assert.match(out.join('\n'), /--bogus is not an option/);
});

/* ----------------------------------- routes ----------------------------------- */

test('the routes: someone’s own data down and up, the whole install for the admin only, nobody else’s pending import', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-data-http-'));
  const suite = createSuite({
    config: PRODUCT, migrations: MIGRATIONS, log: () => {}, exitOnError: false,
    env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', ADMIN_PASSWORD: 'root-password' },
  });
  const app = createApp({ suite, version: '1.0.0', handleSignals: false, log: () => {}, portable: DATA });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const ana = suite.accounts.create({ username: 'ana', displayName: 'Ana', password: 'ana-password' });
  const ben = suite.accounts.create({ username: 'ben', displayName: 'Ben', password: 'ben-password' });
  suite.database.run("INSERT INTO lists (owner_id, name, next_number) VALUES (?, 'Mine', 3)", ana.id);

  const signIn = async (username, password) => {
    const res = await fetch(`${base}/api/auth/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200);
    return res.headers.getSetCookie().find((c) => c.startsWith('demo_sid=')).split(';')[0];
  };
  const asAna = await signIn('ana', 'ana-password');
  const asBen = await signIn('ben', 'ben-password');
  const asAdmin = await signIn('admin', 'root-password');
  const call = (cookie, method, pathname, body, type = 'application/json') => fetch(base + pathname, {
    method, headers: { Cookie: cookie, Origin: base, ...(body !== undefined ? { 'Content-Type': type } : {}) },
    body: body === undefined ? undefined : type === 'application/json' ? JSON.stringify(body) : body,
  });

  assert.equal((await fetch(`${base}/api/me/export`)).status, 401);
  const download = await call(asAna, 'GET', '/api/me/export');
  assert.equal(download.status, 200);
  assert.equal(download.headers.get('content-type'), 'application/zip');
  assert.match(download.headers.get('content-disposition'), /attachment; filename="demo-ana-\d{4}-\d\d-\d\d\.zip"/);
  const zip = Buffer.from(await download.arrayBuffer());
  assert.equal(zip.subarray(0, 2).toString(), 'PK');

  assert.equal((await call(asAna, 'GET', '/api/admin/export')).status, 403, 'the whole install is the admin’s');
  const whole = await call(asAdmin, 'GET', '/api/admin/export');
  assert.equal(whole.status, 200);
  await whole.arrayBuffer();

  // Ben brings in Ana's copy (she gave it to him): first what it would do, then doing it.
  const upload = await call(asBen, 'POST', '/api/me/import', zip, 'application/zip');
  assert.equal(upload.status, 200);
  const plan = await upload.json();
  assert.equal(plan.mode, 'account');
  assert.deepEqual(plan.copy.tables, { lists: 1 });
  assert.match(plan.import_id, /^[\w-]{24}$/);
  assert.equal((await call(asAna, 'POST', `/api/me/import/${plan.import_id}`, {})).status, 404, 'someone else’s upload is never found');
  assert.equal((await call(asAdmin, 'POST', `/api/admin/import/${plan.import_id}`, {})).status, 404, 'nor under the other mode');
  const applied = await call(asBen, 'POST', `/api/me/import/${plan.import_id}`, { replace: false });
  assert.equal(applied.status, 200);
  assert.deepEqual((await applied.json()).imported.tables, { lists: 1 });
  assert.equal(suite.database.get("SELECT owner_id FROM lists WHERE name = 'Mine' AND owner_id = ?", ben.id).owner_id, ben.id);
  assert.equal((await call(asBen, 'POST', `/api/me/import/${plan.import_id}`, {})).status, 404, 'an applied upload is gone');

  const again = await (await call(asBen, 'POST', '/api/me/import', zip, 'application/zip')).json();
  assert.ok(again.copy.applied_at);
  assert.equal((await call(asBen, 'DELETE', `/api/me/import/${again.import_id}`)).status, 204);
  assert.equal((await call(asBen, 'POST', '/api/me/import', Buffer.from('nope'), 'application/zip')).status, 400);
  assert.equal((await call(asBen, 'POST', '/api/admin/import', zip, 'application/zip')).status, 403);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'imports')), [], 'no upload left waiting');

  const config = await (await fetch(`${base}/api/auth/config`)).json();
  assert.equal(config.app.modules.data, true);

  // Erasing one's data: said so, with the password, and only one's own.
  assert.equal((await (await call(asBen, 'POST', '/api/me/erase', { password: 'ben-password' })).json()).error, 'confirm_required');
  assert.equal((await (await call(asBen, 'POST', '/api/me/erase', { confirm: true, password: 'nope' })).json()).error, 'wrong_password');
  const erased = await call(asBen, 'POST', '/api/me/erase', { confirm: true, password: 'ben-password' });
  assert.deepEqual((await erased.json()).erased, { lists: 1 });
  assert.equal(suite.database.get('SELECT COUNT(*) AS n FROM lists WHERE owner_id = ?', ben.id).n, 0);
  assert.equal(suite.database.get('SELECT COUNT(*) AS n FROM lists WHERE owner_id = ?', ana.id).n, 1, 'Ana’s list is hers');
  assert.equal((await call(asBen, 'GET', '/api/auth/me')).status, 200, 'and Ben is still signed in');

  // From the panel, a copy never makes an admin by itself: its admin comes in as a
  // plain user unless whoever applies it says otherwise for that account.
  const install = Buffer.from(await (await call(asAdmin, 'GET', '/api/admin/export')).arrayBuffer());
  const roles = async (decisions) => {
    const opened = await (await call(asAdmin, 'POST', '/api/admin/import', install, 'application/zip')).json();
    const done = await (await call(asAdmin, 'POST', `/api/admin/import/${opened.import_id}`, { accounts: decisions })).json();
    return Object.fromEntries(done.accounts.filter((a) => a.created).map((a) => [a.username, suite.accounts.byId(a.user_id).role]));
  };
  const plain = await roles([{ source: 'admin', create: { username: 'admin-copy' } }]);
  assert.equal(plain['admin-copy'], 'user', 'the copy\'s admin comes in as a user');
  suite.database.run("DELETE FROM data_imports");
  const chosen = await roles([{ source: 'admin', create: { username: 'admin-again', role: 'admin' } }]);
  assert.equal(chosen['admin-again'], 'admin', 'unless the admin asks for it');

  // Opening copies is braked per account: ben runs out, ana doesn't.
  const statuses = [];
  for (let i = 0; i < 10; i++) statuses.push((await call(asBen, 'POST', '/api/me/import', Buffer.from('nope'), 'application/zip')).status);
  assert.equal(statuses.at(-1), 429, statuses.join(' '));
  assert.equal((await call(asAna, 'POST', '/api/me/import', Buffer.from('nope'), 'application/zip')).status, 400);
});

test('what stands before the server cuts big requests: the import takes no more than the install says, and says how much', async (t) => {
  const MB = 1024 * 1024;
  // Behind Cloudflare (trustProxy), below its 100 MB; IMPORT_MAX_MB says otherwise; a mistake stops the start.
  const config = (product, env = {}) => resolveConfig({ ...PRODUCT, ...product }, { DATA_DIR: os.tmpdir(), ...env });
  assert.equal(config({ trustProxy: 'cloudflare' }).install.importMaxMb, CLOUDFLARE_IMPORT_MB);
  assert.ok(CLOUDFLARE_IMPORT_MB < 100);
  assert.equal(config({}).install.importMaxMb, null, 'elsewhere, the suite’s own ceilings');
  assert.equal(config({ trustProxy: 'cloudflare' }, { IMPORT_MAX_MB: '300' }).install.importMaxMb, 300);
  assert.equal(config({}, { TRUST_PROXY: 'cloudflare' }).install.importMaxMb, CLOUDFLARE_IMPORT_MB);
  assert.match(config({}, { IMPORT_MAX_MB: '95.5' }).errors.join(' '), /IMPORT_MAX_MB "95\.5" is not a whole number/);

  // The lower ceiling wins, for someone's copy and the whole install's; nothing given, nothing changes.
  assert.deepEqual(withImportCeiling({}, 95).upload, { account: 95 * MB, install: 95 * MB });
  assert.deepEqual(withImportCeiling({ upload: { account: 10 * MB } }, 95).upload, { account: 10 * MB, install: 95 * MB });
  const own = { data: 1 };
  assert.equal(withImportCeiling(own, null), own);

  const { suite, portability } = install(t, { IMPORT_MAX_MB: '1' });
  assert.equal(portability.max.upload.account, MB);
  assert.equal(portability.max.upload.install, MB);
  const ana = suite.accounts.create({ username: 'ana', displayName: 'Ana', password: 'ana-password' });
  const big = Readable.from([Buffer.alloc(MB), Buffer.alloc(MB)]);
  await assert.rejects(portability.receive(big, { mode: 'account', user: ana }), (err) => {
    assert.deepEqual([err.status, err.code, err.extra], [413, 'file_too_large', { max_mb: 1 }], 'the sentence Settings has, with the size');
    return true;
  });

  // Settings knows it before sending anything (GET /api/auth/config).
  const app = createApp({ suite, version: '1.0.0', handleSignals: false, log: () => {}, portable: DATA });
  const server = await app.listen();
  t.after(() => app.close());
  const answer = await (await fetch(`http://127.0.0.1:${server.address().port}/api/auth/config`)).json();
  assert.deepEqual(answer.app.imports, { max_bytes: MB });
});

/* ------------------------------ data checks ------------------------------ */

/** The copy at `file` again, with `extra` entries added: as someone would pad it by hand. */
async function padded(file, target, extra) {
  const source = await openZip(file);
  const writer = createZipWriter(fs.createWriteStream(target));
  try {
    for (const { name } of source.entries) await writer.add(name, await source.read(name));
    for (const [name, bytes] of Object.entries(extra)) await writer.add(name, bytes, { compress: false });
    await writer.finish();
  } finally {
    await source.close();
  }
}

test('pending imports: one per person and mode, nothing the copy doesn’t name, a ceiling on the folder', async (t) => {
  const MB = 1024 * 1024;
  const box = install(t);
  const s = seedSource(box);
  const file = path.join(box.dir, 'ana.zip');
  await exportTo(box, file, { scope: 'account', userId: s.ana.id });
  const imports = path.join(box.dir, 'imports');
  const zips = () => fs.readdirSync(imports).filter((n) => n.endsWith('.zip')).sort();
  const send = (from = file, user = s.ana, portability = box.portability) => portability.receive(fs.createReadStream(from), { mode: 'account', user });

  // Three uploads in a row leave one waiting: the last; the first ones are gone.
  const first = await send();
  await send();
  const third = await send();
  assert.deepEqual(zips(), [`${third.import_id}.zip`]);
  await rejectsWith(box.portability.apply(first.import_id, { mode: 'account', user: s.ana }), 'import_not_found');
  // Someone else's waits next to it.
  const bens = await send(file, s.ben);
  assert.equal(zips().length, 2);
  box.portability.discard(bens.import_id, { mode: 'account', user: s.ben });

  // A copy carrying bytes none of its rows names is refused, and nothing of it waits.
  const fat = path.join(box.dir, 'padded.zip');
  await padded(file, fat, { 'files/padding.bin': Buffer.alloc(5 * MB) });
  await assert.rejects(send(fat), (err) => err.code === 'import_invalid_data' && err.extra.reason === 'unreferenced');
  assert.deepEqual(zips(), [`${third.import_id}.zip`]);
  // A little is let through (a zip made again elsewhere).
  const tidy = path.join(box.dir, 'tidy.zip');
  await padded(file, tidy, { '__MACOSX/._manifest.json': Buffer.alloc(200) });
  assert.ok((await send(tidy)).import_id);

  // With the folder past its ceiling, an account's upload waits for later; the install's doesn't.
  const tight = box.suite.portabilityFor(DATA, { version: '1.0.0', limits: { pending: 1 } });
  await rejectsWith(send(file, s.ben, tight), 'data_busy');
  assert.ok((await tight.receive(fs.createReadStream(file), { mode: 'install', user: s.ana }).catch((err) => err)).code !== 'data_busy');
});

test('uploads that start together reserve their room in the pending folder before a byte comes in', async (t) => {
  const MB = 1024 * 1024;
  const box = install(t);
  const s = seedSource(box);
  const file = path.join(box.dir, 'ana.zip');
  await exportTo(box, file, { scope: 'account', userId: s.ana.id });
  const bytes = fs.readFileSync(file);
  // Room for one upload of the most an account may send, not for two.
  const tight = box.suite.portabilityFor(DATA, { version: '1.0.0', limits: { pending: 3 * MB, upload: { account: 2 * MB } } });
  const slow = new PassThrough();
  const first = tight.receive(slow, { mode: 'account', user: s.ana });
  await rejectsWith(tight.receive(Readable.from([bytes]), { mode: 'account', user: s.ben }), 'data_busy');
  // An upload that says its size takes only that.
  const sized = Object.assign(Readable.from([bytes]), { headers: { 'content-length': String(bytes.length) } });
  assert.ok((await tight.receive(sized, { mode: 'account', user: s.carl })).import_id);
  slow.end(bytes);
  assert.ok((await first).import_id);
  // Once it is on disk, only what it really takes counts.
  assert.ok((await tight.receive(Readable.from([bytes]), { mode: 'account', user: s.ben })).import_id);
});

test('the whole install’s copy carries the addresses that asked for no more invitations', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  source.db.run("INSERT INTO mail_suppressions (email, created_at) VALUES ('quiet@example.com', '2026-11-01T00:00:00.000Z')");
  const file = path.join(source.dir, 'all.zip');
  await exportTo(source, file, { scope: 'install' });
  const { json, zip } = await readZip(t, file);
  assert.deepEqual(await json('suite/mail-suppressions.json'), [{ email: 'quiet@example.com', created_at: '2026-11-01T00:00:00.000Z' }]);
  // Someone's own copy never carries them.
  const mine = path.join(source.dir, 'ana.zip');
  await exportTo(source, mine, { scope: 'account', userId: s.ana.id });
  assert.equal((await readZip(t, mine)).zip.has('suite/mail-suppressions.json'), false);
  assert.ok(zip.has('suite/mail-suppressions.json'));

  const target = install(t);
  target.suite.accounts.create({ username: 'root', displayName: 'Root', role: 'admin' }, { quiet: true });
  target.db.run("INSERT INTO mail_suppressions (email, created_at) VALUES ('quiet@example.com', '2026-10-01T00:00:00.000Z')");
  await target.portability.applyFile(file, { mode: 'install' });
  assert.deepEqual(target.db.all('SELECT email, created_at FROM mail_suppressions').map((r) => ({ ...r })),
    [{ email: 'quiet@example.com', created_at: '2026-10-01T00:00:00.000Z' }], 'one already here stays as it was');
});

test('a host’s modules brought in one run, without organizations: each account and each plan once', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const at = '2026-11-01T00:00:00.000Z';
  // Ben has no email: by email alone, each module's copy made him again (ben2, ben3…).
  source.db.run(`INSERT INTO entitlement_grants (subject_type, subject_id, plan, source, starts_at, created_at)
    VALUES ('user', ?, 'pro', 'admin', ?, ?)`, s.ben.id, at, at);
  const OTHER = { tables: { groups: { refs: { user_id: 'users' } } } };
  const first = path.join(source.dir, 'first.zip');
  const second = path.join(source.dir, 'second.zip');
  const job = source.portability.prepareExport({ scope: 'install' });
  const manifest = await job.write(fs.createWriteStream(first));
  assert.ok(manifest.source.install && manifest.source.export);
  await exportTo({ ...source, portability: source.suite.portabilityFor(OTHER, { version: '1.0.0' }) }, second, { scope: 'install', run: manifest.source.export });

  const target = install(t);
  target.suite.accounts.create({ username: 'root', displayName: 'Root', role: 'admin' }, { quiet: true });
  await target.portability.applyFile(first, { mode: 'install' });
  const grantsOf = () => target.db.all("SELECT g.plan FROM entitlement_grants g JOIN users u ON u.id = g.subject_id WHERE g.subject_type = 'user' AND u.username = 'ben' ORDER BY g.plan").map((g) => g.plan);
  const once = grantsOf();
  assert.deepEqual(once, ['full', 'pro']);
  await target.suite.portabilityFor(OTHER, { version: '1.0.0' }).applyFile(second, { mode: 'install' });
  assert.deepEqual(target.db.all("SELECT username FROM users WHERE username LIKE 'ben%'").map((u) => u.username), ['ben']);
  assert.deepEqual(grantsOf(), once, 'the second module’s copy gives no plan again');
  // A copy of another run of that install is refused before anything is written.
  const later = path.join(source.dir, 'later.zip');
  await exportTo(source, later, { scope: 'install' });
  await rejectsWith(target.portability.applyFile(later, { mode: 'install' }), 'import_install_again');
});

test('a column dropped since says so, and old copies that carry it still come in', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const file = path.join(source.dir, 'ana.zip');
  await exportTo(source, file, { scope: 'account', userId: s.ana.id });
  const old = path.join(source.dir, 'old.zip');
  await rewrite(file, old, { 'data/lists.json': (rows) => rows.map((r) => ({ ...r, gone_col: 7 })) });
  const target = install(t);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  await rejectsWith(target.portability.planFile(old, { mode: 'account', user: me }), 'import_invalid_data');
  const lists = { ...DATA.tables.lists, dropped: ['gone_col'] };
  const declared = target.suite.portabilityFor({ ...DATA, tables: { ...DATA.tables, lists } }, { version: '1.0.0' });
  await declared.applyFile(old, { mode: 'account', user: me });
  assert.throws(() => target.suite.portabilityFor({ ...DATA, tables: { ...DATA.tables, lists: { ...lists, dropped: ['name'] } } }), /dropped: "name" is still a column/);
});

/** The copy at `from` again, each JSON entry named in `edits` changed by it. */
async function rewrite(from, to, edits) {
  const zip = await openZip(from);
  const out = createZipWriter(fs.createWriteStream(to));
  for (const { name } of zip.entries) {
    const bytes = await zip.read(name);
    await out.add(name, edits[name] ? Buffer.from(JSON.stringify(edits[name](JSON.parse(bytes.toString('utf8'))))) : bytes);
  }
  await out.finish();
  await zip.close();
  return to;
}

/* --------------------------- one row of preferences, the plan --------------------------- */

/**
 * Two modules of one host on the demo's tables, each with its keys of the one users.prefs: the
 * first keeps a list's id among them (`default_list`), the second a word (`sort`). `day` stands for
 * the host's own keys (its daily summary), `lang` and `tz` are the whole account's.
 */
const LISTS_DATA = {
  tables: { groups: DATA.tables.groups, lists: DATA.tables.lists },
  users: {
    prefs: { defaults: { default_list: null, view: 'list' } },
    remap: (prefs, { ids }) => ({ ...prefs, default_list: prefs.default_list ? ids('lists', prefs.default_list) : null }),
  },
};
const SORT_DATA = { tables: { groups: DATA.tables.groups }, users: { prefs: { defaults: { sort: 'updated' } } } };

test('one row of preferences for every module: a copy changes only its app’s keys, the ids among them translated', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const row = { default_list: s.l1, view: 'board', sort: 'name', day: { morning: true }, lang: 'es', tz: 'Europe/Madrid' };
  source.db.run('UPDATE users SET prefs = ? WHERE id = ?', JSON.stringify(row), s.ana.id);
  const lists = path.join(source.dir, 'lists.zip');
  const sorts = path.join(source.dir, 'sorts.zip');
  await exportTo({ ...source, portability: source.suite.portabilityFor(LISTS_DATA, { version: '1.0.0' }) }, lists, { scope: 'account', userId: s.ana.id });
  await exportTo({ ...source, portability: source.suite.portabilityFor(SORT_DATA, { version: '1.0.0' }) }, sorts, { scope: 'account', userId: s.ana.id });

  const target = install(t);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  const mine = target.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Mine')", me.id).lastInsertRowid;
  const here = { default_list: mine, sort: 'manual', day: { evening: true }, lang: 'it', tz: 'Europe/Rome', other: 1 };
  target.db.run('UPDATE users SET prefs = ? WHERE id = ?', JSON.stringify(here), me.id);
  const prefsOf = () => JSON.parse(target.db.get('SELECT prefs FROM users WHERE id = ?', me.id).prefs);

  await target.suite.portabilityFor(LISTS_DATA, { version: '1.0.0' }).applyFile(lists, { mode: 'account', user: me });
  const shopping = target.db.get("SELECT id FROM lists WHERE name = 'Shopping' AND owner_id = ?", me.id).id;
  assert.deepEqual(prefsOf(), { ...here, default_list: shopping, view: 'board' },
    'its keys, the list’s id translated; another module’s, the host’s and the account’s stay as they are here');
  await target.suite.portabilityFor(SORT_DATA, { version: '1.0.0' }).applyFile(sorts, { mode: 'account', user: me });
  assert.deepEqual(prefsOf(), { ...here, default_list: shopping, view: 'board', sort: 'name' },
    'the second module’s copy, which carries the first one’s keys too, leaves them as that import translated them');
});

test('an account a copy makes starts from the copy’s row of preferences, its app’s keys as `remap` gives them', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const row = { default_list: s.l1, view: 'board', sort: 'name', day: { morning: true }, lang: 'es', tz: 'Europe/Madrid' };
  source.db.run('UPDATE users SET prefs = ? WHERE id = ?', JSON.stringify(row), s.ana.id);
  const file = path.join(source.dir, 'install.zip');
  await exportTo({ ...source, portability: source.suite.portabilityFor(LISTS_DATA, { version: '1.0.0' }) }, file, { scope: 'install' });

  const target = install(t);
  const seen = [];
  const remap = (prefs, context) => {
    seen.push({ current: context.current, created: context.created });
    return LISTS_DATA.users.remap(prefs, context);
  };
  const declared = { ...LISTS_DATA, users: { ...LISTS_DATA.users, remap } };
  await target.suite.portabilityFor(declared, { version: '1.0.0' }).applyFile(file, { mode: 'install' });
  const shopping = target.db.get("SELECT id FROM lists WHERE name = 'Shopping'").id;
  assert.deepEqual(JSON.parse(target.db.get("SELECT prefs FROM users WHERE username = 'ana'").prefs), { ...row, default_list: shopping });
  assert.ok(seen.length && seen.every((c) => c.current === null && c.created === true), 'nothing of theirs is here yet');
});

test('users.prefs is the app’s preferences or a function of the copy’s, remap goes with the first; planLimit says a feature and a count', () => {
  const database = openDatabase({ path: ':memory:' });
  MIGRATIONS[0].up(database);
  const tables = { groups: { refs: { user_id: 'users' } } };
  const own = (prefs) => [...describeData(database, { tables, users: { prefs } }).ownPrefs].sort();
  assert.deepEqual(own({ defaults: { sort: 'updated', lang: 'auto', tz: null } }), ['sort'], 'never the account’s language or zone');
  assert.deepEqual(own({ parts: [{ defaults: { a: 1 } }, { defaults: { b: 2 }, normalize: () => ({}) }] }), ['a', 'b'], 'a combined hook, each part’s');
  assert.deepEqual(own({ defaults: {}, normalize: () => ({}) }), [], 'none of its own');
  assert.doesNotThrow(() => describeData(database, { tables, users: { prefs: { defaults: { sort: 'x' } }, remap: (p) => p } }));
  assert.equal(describeData(database, { tables, users: { prefs: (p) => p } }).ownPrefs, null, 'a function, as before');
  assert.throws(() => describeData(database, { tables, users: { prefs: 'sort' } }), /users\.prefs: the app's preferences/);
  assert.throws(() => describeData(database, { tables, users: { remap: (p) => p } }), /users\.remap: with users\.prefs/);
  assert.throws(() => describeData(database, { tables, users: { prefs: (p) => p, remap: (p) => p } }), /users\.remap: .*not a function/);
  assert.throws(() => describeData(database, { tables, planLimit: { feature: 'lists.max' } }), /planLimit: \{ feature/);
  assert.doesNotThrow(() => describeData(database, { tables, planLimit: { feature: 'lists.max', count: () => 0 } }));

  // What an import writes, on its own: the app's keys over the row here, or over the copy's for an account it makes.
  const model = describeData(database, { tables, users: { prefs: { defaults: { sort: 'x' } }, remap: (p) => ({ ...p, sort: `${p.sort}!` }) } });
  const copy = JSON.stringify({ sort: 'name', other: 1, lang: 'es' });
  assert.deepEqual(JSON.parse(importedPrefs(model, { copy, current: '{"sort":"x","mine":2,"lang":"it"}' })), { sort: 'name!', mine: 2, lang: 'it' });
  assert.deepEqual(JSON.parse(importedPrefs(model, { copy, created: true })), { sort: 'name!', other: 1, lang: 'es' });
  assert.equal(importedPrefs(describeData(database, { tables }), { copy }), null, 'without either, they don’t travel');
  const asBefore = describeData(database, { tables, users: { prefs: (p, { current }) => ({ ...current, ...p }) } });
  assert.deepEqual(JSON.parse(importedPrefs(asBefore, { copy, current: { mine: 2, lang: 'it' } })), { sort: 'name', other: 1, mine: 2, lang: 'it' }, 'a function, as before');
});

/**
 * The demo's product with plans that limit lists and storage, attachments on in each: by default no
 * room for a file and one list, and a grant gives more (the most generous of the plans one has).
 */
const LIMITED = {
  ...PRODUCT,
  features: {
    ...PRODUCT.features,
    'lists.max': { type: 'limit', default: null, label: 'lists' },
    'storage.mb': { type: 'limit', default: null, label: 'storage (MB)' },
  },
  plans: {
    tight: { name: 'Tight', features: { 'storage.mb': 0, 'lists.max': 1 } },
    roomy: { name: 'Roomy', features: { 'storage.mb': 100, 'lists.max': 1 } },
    full: { name: 'Full', features: {} },
  },
  defaultPlan: 'tight',
};

test('someone’s own import keeps to their plan: its storage, the app’s check, then planLimit; the admin’s, to none', async (t) => {
  const source = install(t);
  const s = seedSource(source);
  const own = path.join(source.dir, 'ana.zip');
  const whole = path.join(source.dir, 'install.zip');
  await exportTo(source, own, { scope: 'account', userId: s.ana.id });

  const target = install(t, {}, MIGRATIONS, LIMITED);
  const steps = [];
  target.suite.countStorage((userId) => {
    steps.push('storage');
    return target.db.get('SELECT COALESCE(SUM(size), 0) AS n FROM files WHERE user_id = ?', userId).n;
  });
  const count = (userId) => {
    steps.push('count');
    return target.db.get('SELECT COUNT(*) AS n FROM lists WHERE owner_id = ?', userId).n;
  };
  const declared = { ...DATA, planLimit: { feature: 'lists.max', count }, check: () => { steps.push('check'); } };
  const portability = target.suite.portabilityFor(declared, { version: '1.0.0' });
  const person = (name, plan, email = null) => {
    const user = target.suite.accounts.create({ username: name, displayName: name, email });
    if (plan) target.suite.entitlements.grant({ subjectId: user.id, plan });
    return target.suite.accounts.byId(user.id);
  };
  const listsOf = (user) => target.db.get('SELECT COUNT(*) AS n FROM lists WHERE owner_id = ?', user.id).n;
  const refusal = (user) => portability.applyFile(own, { mode: 'account', user }).then(() => null, (err) => err);

  const tight = person('tight', null);
  const full = await refusal(tight);
  assert.equal(full?.code, 'plan_limit');
  assert.deepEqual([full.status, full.extra.feature, full.extra.plan], [402, 'storage.mb', 'tight'], 'the copy’s photo counted');
  assert.equal(listsOf(tight), 0, 'nothing of it came in');

  const roomy = person('roomy', 'roomy');
  target.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Had')", roomy.id);
  steps.length = 0;
  const many = await refusal(roomy);
  assert.deepEqual([many?.status, many?.code, many?.extra], [402, 'plan_limit', { feature: 'lists.max', limit: 1, current: 2, plan: 'roomy', plan_name: 'Roomy' }],
    'their lists counted with the copy’s, as the app’s screens answer it');
  assert.equal(listsOf(roomy), 1);
  assert.deepEqual(steps, ['storage', 'check', 'count'], 'the storage, then what the app checks, then the count');
  steps.length = 0;
  assert.equal(await refusal(person('free', 'full')), null, 'a plan without limits lets it in');
  assert.deepEqual(steps, ['check'], 'nothing to count against');

  // An app without files asks nothing of the storage, whatever the plan allows.
  const noFiles = { tables: { groups: DATA.tables.groups, lists: DATA.tables.lists }, planLimit: { feature: 'lists.max', count } };
  const listsFile = path.join(source.dir, 'lists.zip');
  await exportTo({ ...source, portability: source.suite.portabilityFor(noFiles, { version: '1.0.0' }) }, listsFile, { scope: 'account', userId: s.ana.id });
  steps.length = 0;
  await target.suite.portabilityFor(noFiles, { version: '1.0.0' }).applyFile(listsFile, { mode: 'account', user: person('tight2', null) });
  assert.deepEqual(steps, ['count']);

  // The administrator's import of the whole install keeps to no one's plan, as before.
  await exportTo(source, whole, { scope: 'install' });
  const anaHere = person('ana.here', 'roomy', 'ana@example.com');
  target.db.run("INSERT INTO lists (owner_id, name) VALUES (?, 'Had')", anaHere.id);
  steps.length = 0;
  await portability.applyFile(whole, { mode: 'install' });
  assert.equal(listsOf(anaHere), 2);
  assert.deepEqual(steps, []);
});

test('a public page’s link never travels, without the app saying so: copies made before come in with the page off', async (t) => {
  const PAGES = [...MIGRATIONS, {
    version: 2,
    name: 'pages',
    up: (d) => d.exec(`CREATE TABLE pages (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL, public_token TEXT UNIQUE, public_since TEXT)`),
  }];
  const declared = { tables: { pages: { refs: { owner_id: 'users' } } } };
  const source = install(t, {}, PAGES);
  const ana = source.suite.accounts.create({ username: 'ana', displayName: 'Ana' }, { quiet: true });
  const token = 'a-page-link';
  source.db.run("INSERT INTO pages (owner_id, title, public_token, public_since) VALUES (?, 'Open', ?, '2026-11-01T00:00:00.000Z')", ana.id, token);
  const file = path.join(source.dir, 'pages.zip');
  await exportTo({ ...source, portability: source.suite.portabilityFor(declared, { version: '1.0.0' }) }, file, { scope: 'account', userId: ana.id });
  const { json } = await readZip(t, file);
  assert.deepEqual(Object.keys((await json('data/pages.json'))[0]).sort(), ['id', 'owner_id', 'title'], 'neither the token nor since when');

  // A copy made before, with the link in it, comes in twice into one install: off, and without a clash.
  const old = await rewrite(file, path.join(source.dir, 'old.zip'), {
    'data/pages.json': (rows) => rows.map((r) => ({ ...r, public_token: token, public_since: '2026-11-01T00:00:00.000Z' })),
  });
  const target = install(t, {}, PAGES);
  const here = target.suite.portabilityFor(declared, { version: '1.0.0' });
  for (const name of ['one', 'two']) {
    await here.applyFile(old, { mode: 'account', user: target.suite.accounts.create({ username: name, displayName: name }) });
  }
  assert.deepEqual(target.db.all('SELECT title, public_token, public_since FROM pages').map((r) => ({ ...r })),
    [{ title: 'Open', public_token: null, public_since: null }, { title: 'Open', public_token: null, public_since: null }]);

  // Said as well, it is the same; with other columns of its own, added to them.
  const omitted = (spec) => [...describeData(target.db, { tables: { pages: { refs: { owner_id: 'users' }, ...spec } } }).byName.get('pages').omit.keys()].sort();
  assert.deepEqual(omitted({}), ['public_since', 'public_token']);
  assert.deepEqual(omitted({ omit: ['public_token'] }), ['public_since', 'public_token']);
  assert.deepEqual(omitted({ omit: { title: 'Untitled' } }), ['public_since', 'public_token', 'title']);
  // A link that can't be left out (NOT NULL without a default) is the app's mistake, said at the start.
  const database = openDatabase({ path: ':memory:' });
  MIGRATIONS[0].up(database);
  database.exec('CREATE TABLE locked (id INTEGER PRIMARY KEY, owner_id INTEGER NOT NULL REFERENCES users(id), public_token TEXT NOT NULL)');
  assert.throws(() => describeData(database, { tables: { locked: { refs: { owner_id: 'users' } } } }), /locked\.omit: public_token is NOT NULL without a default/);
});
