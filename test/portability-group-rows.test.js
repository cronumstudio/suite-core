/**
 * Rows of an account or of a group (portability.js, a table's `owner`), a table keyed by its group,
 * and `copyKinds: []`: an app whose boards are each a person's or a help desk's moves its whole
 * install with every desk —its members, the invitation waiting, its seats, its boards and what
 * hangs from them— while someone's own copy of their data never carries a desk's.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSuite } from '../app.js';
import { openZip, createZipWriter } from '../zip.js';
import { describeData } from '../portability.js';
import { openDatabase } from '../db.js';
import { migrate } from '../migrate.js';
import { SUITE_MIGRATIONS } from '../schema.js';

const CONFIG = {
  app: { id: 'desk', name: 'Desk', port: 3997, languages: ['en', 'es'] },
  modules: { organizations: true },
  accounts: { minPasswordLength: 8 },
  features: {},
  plans: { free: { name: 'Free', features: {} }, team: { name: 'Team', features: {} } },
  defaultPlan: 'free',
  organizations: { roles: ['owner', 'admin', 'member', 'agent'], seatRoles: ['agent'] },
};

/**
 * A board is an account's (`owner_user_id`) or a desk's (`organization_id`, and then 0 in
 * `owner_user_id`, which names no account), never both. Its cards, who works on it, a desk's
 * profile keyed by the desk, and tags of an account or a desk whose account column may be NULL.
 */
const MIGRATIONS = [{
  version: 1,
  name: 'desk',
  up: (d) => d.exec(`
    CREATE TABLE desk_boards (id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_user_id INTEGER NOT NULL CHECK (owner_user_id >= 0),
      organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      CHECK ((owner_user_id = 0) = (organization_id IS NOT NULL)));
    CREATE TABLE desk_cards (id INTEGER PRIMARY KEY AUTOINCREMENT,
      board_id INTEGER NOT NULL REFERENCES desk_boards(id) ON DELETE CASCADE,
      assignee_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL, title TEXT NOT NULL);
    CREATE TABLE desk_board_agents (board_id INTEGER NOT NULL REFERENCES desk_boards(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, PRIMARY KEY (board_id, user_id));
    CREATE TABLE desk_profiles (organization_id INTEGER PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
      phone TEXT);
    CREATE TABLE desk_tags (id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      organization_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE, name TEXT NOT NULL);
  `),
}];

const DATA = {
  tables: {
    desk_boards: {
      refs: { owner_user_id: 'users', organization_id: 'organizations' },
      owner: { user: 'owner_user_id', organization: 'organization_id' },
    },
    desk_cards: { refs: { board_id: 'desk_boards', assignee_user_id: 'users' } },
    desk_board_agents: { refs: { board_id: 'desk_boards', user_id: 'users' } },
    desk_profiles: { refs: { organization_id: 'organizations' } },
    desk_tags: {
      refs: { user_id: 'users', organization_id: 'organizations' },
      owner: { user: 'user_id', organization: 'organization_id' },
    },
  },
  // Someone's own copy takes no desk: only the whole install's carries them.
  organizations: { copyKinds: [] },
};

function install(t, { declaration = DATA } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-grouprows-'));
  const suite = createSuite({
    config: CONFIG, migrations: MIGRATIONS, log: () => {}, exitOnError: false,
    env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1' },
  });
  t.after(() => { suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const portability = suite.portabilityFor(declaration, { version: '1.0.0' });
  return { dir, suite, portability, db: suite.database, organizations: suite.organizations };
}

const count = (db, sql, ...params) => Number(db.get(`SELECT COUNT(*) AS n FROM ${sql}`, ...params).n);

/**
 * The source: a desk owned by Ana, with Ben as an agent and Cleo as a member, an invitation still
 * waiting, five seats until a date; the desk's board with two cards (one Ben's), Ben working on it,
 * its profile and a tag. Ana and Ben each have a board of their own, a card and a tag.
 */
function seed(box) {
  const { suite, db, organizations } = box;
  const make = (username) => suite.accounts.create({ username, displayName: username, email: `${username}@example.com` }, { quiet: true });
  const ana = make('ana');
  const ben = make('ben');
  const cleo = make('cleo');
  const desk = organizations.create({ name: 'Help desk', ownerId: ana.id });
  db.run(`INSERT INTO entitlement_grants (subject_type, subject_id, plan, quantity, source, starts_at, ends_at, created_at, note)
    VALUES ('organization', ?, 'team', 5, 'admin', '2026-12-01T00:00:00.000Z', '2027-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z', 'five seats')`,
  desk.id);
  organizations.addMember(desk.id, ben.id, 'agent');
  organizations.addMember(desk.id, cleo.id, 'member');
  const pending = organizations.invite(desk.id, { role: 'agent', email: 'dora@example.com', invitedBy: ana.id });
  const board = (owner, organizationId, name) => Number(db.run(
    'INSERT INTO desk_boards (owner_user_id, organization_id, name) VALUES (?, ?, ?)', owner, organizationId, name).lastInsertRowid);
  const shared = board(0, desk.id, 'Support');
  const anas = board(ana.id, null, 'Ana’s');
  const bens = board(ben.id, null, 'Ben’s');
  db.run('INSERT INTO desk_cards (board_id, assignee_user_id, title) VALUES (?, ?, ?)', shared, ben.id, 'Printer');
  db.run('INSERT INTO desk_cards (board_id, assignee_user_id, title) VALUES (?, NULL, ?)', shared, 'Wi-Fi');
  db.run('INSERT INTO desk_cards (board_id, assignee_user_id, title) VALUES (?, ?, ?)', anas, ana.id, 'Groceries');
  db.run('INSERT INTO desk_cards (board_id, assignee_user_id, title) VALUES (?, ?, ?)', bens, ben.id, 'Bike');
  db.run('INSERT INTO desk_board_agents (board_id, user_id) VALUES (?, ?)', shared, ben.id);
  db.run('INSERT INTO desk_profiles (organization_id, phone) VALUES (?, ?)', desk.id, '+00 000 000');
  db.run('INSERT INTO desk_tags (user_id, organization_id, name) VALUES (NULL, ?, ?)', desk.id, 'urgent');
  db.run('INSERT INTO desk_tags (user_id, organization_id, name) VALUES (?, NULL, ?)', ben.id, 'mine');
  return { ana, ben, cleo, desk, pending, shared, anas, bens };
}

async function exportTo(box, file, options) {
  return box.portability.prepareExport(options).write(fs.createWriteStream(file));
}

async function readZip(t, file) {
  const zip = await openZip(file);
  t.after(() => zip.close());
  return { zip, json: async (name) => JSON.parse((await zip.read(name)).toString('utf8')) };
}

/** Copies the zip at `from` into `to`, changing its JSON entries with `edits[name](value)` and adding `extra`. */
async function rewrite(from, to, edits, extra = {}) {
  const zip = await openZip(from);
  const out = createZipWriter(fs.createWriteStream(to));
  for (const { name } of zip.entries) {
    const bytes = await zip.read(name);
    await out.add(name, edits[name] ? Buffer.from(JSON.stringify(edits[name](JSON.parse(bytes.toString('utf8'))))) : bytes);
  }
  for (const [name, value] of Object.entries(extra)) await out.add(name, Buffer.from(JSON.stringify(value)));
  await out.finish();
  await zip.close();
  return to;
}

test('a table owned by an account or a group, and one keyed by its group, are checked at the start', () => {
  const database = openDatabase({ path: ':memory:' });
  MIGRATIONS[0].up(database);
  migrate(database, SUITE_MIGRATIONS, { scope: 'suite', log: () => {} });
  const roles = CONFIG.organizations.roles;
  const errors = (declaration) => {
    try { describeData(database, declaration, { organizationRoles: roles }); return []; } catch (err) { return err.message.split('\n').slice(1).map((l) => l.trim()); }
  };
  assert.deepEqual(errors(DATA), [], 'the shape of an app with boards of a person or a desk');
  const model = describeData(database, DATA, { organizationRoles: roles });
  assert.deepEqual(model.byName.get('desk_boards').owner, { user: 'owner_user_id', organization: 'organization_id' });
  assert.equal(model.byName.get('desk_profiles').onePer, 'organization_id', 'a table keyed by its group has one row per group');
  assert.equal(model.organizations.copyKinds.size, 0, 'copyKinds: [] is no kind');

  const boards = (spec) => ({ tables: { desk_boards: { refs: { owner_user_id: 'users', organization_id: 'organizations' }, ...spec } } });
  assert.deepEqual(errors(boards({ owner: ['owner_user_id', 'organization_id'] })), [
    'desk_boards.owner: { user: a column of refs that points at users, organization: one that points at organizations }',
  ]);
  assert.deepEqual(errors(boards({ owner: { user: 'organization_id', organization: 'owner_user_id' } })), [
    'desk_boards.owner: { user: a column of refs that points at users, organization: one that points at organizations }',
  ]);
  assert.deepEqual(errors({ tables: { desk_cards: {
    refs: { board_id: 'desk_boards', assignee_user_id: 'users' }, owner: { user: 'assignee_user_id', organization: 'board_id' },
  } } }).filter((e) => e.startsWith('desk_cards.owner')), [
    'desk_cards.owner: { user: a column of refs that points at users, organization: one that points at organizations }',
  ]);
  // Without `owner`, a board of a desk (0 in its account column) belongs to nobody a copy brings.
  assert.deepEqual(errors(boards({})), []);
  assert.equal(describeData(database, boards({}), { organizationRoles: roles }).byName.get('desk_boards').owner, null);
  assert.deepEqual(errors({ tables: { desk_tags: { refs: { user_id: 'users', organization_id: 'organizations' } } } }), [
    'desk_tags: it needs a NOT NULL reference to users, to organizations or to an earlier table, or whose rows they are can\'t be told',
  ], 'two optional references say whose a row is only as a pair');
  assert.deepEqual(errors({ ...DATA, organizations: { copyKinds: [], mapOntoOwn: ['family'] } }), [
    'organizations.mapOntoOwn: "family" is not one of organizations.copyKinds',
  ]);
  assert.deepEqual(errors({ ...DATA, organizations: { copyKinds: 'none' } }), [
    'organizations.copyKinds: a list of kinds, such as [\'family\'], [] for none, or left out for every one',
  ]);
});

test('a whole install moves every desk: its members, the invitation waiting, its seats, its boards and what hangs from them', async (t) => {
  const source = install(t);
  const s = seed(source);
  const file = path.join(source.dir, 'install.zip');
  const manifest = await exportTo(source, file, { scope: 'install' });
  assert.equal(manifest.organizations, 1);
  const { json } = await readZip(t, file);
  assert.deepEqual((await json('suite/invitations.json')).map((i) => [i.email, i.role, typeof i.token_hash]),
    [['dora@example.com', 'agent', 'string']], 'the link’s hash, never the link');
  assert.ok(!JSON.stringify(await json('suite/invitations.json')).includes(s.pending.token));

  // The target has people and a desk already: every id of the copy is someone else's here.
  const target = install(t);
  for (const name of ['xia', 'yan', 'zed', 'quinn']) target.suite.accounts.create({ username: name, displayName: name });
  const theirs = target.organizations.create({ name: 'Theirs', ownerId: target.suite.accounts.byUsername('xia').id });
  target.db.run('INSERT INTO desk_boards (owner_user_id, organization_id, name) VALUES (0, ?, ?)', theirs.id, 'Their board');
  target.db.run('INSERT INTO desk_profiles (organization_id, phone) VALUES (?, ?)', theirs.id, '+11 111 111');

  const result = await target.portability.applyFile(file, { mode: 'install' });
  assert.deepEqual(result.imported.organizations, { created: 1, mapped: 0 });
  assert.equal(result.imported.memberships, 3);
  assert.equal(result.imported.invitations, 1);
  assert.equal(result.imported.grants, 1);

  const db = target.db;
  const id = (username) => target.suite.accounts.byUsername(username).id;
  const desk = db.get("SELECT * FROM organizations WHERE name = 'Help desk'");
  assert.notEqual(desk.id, s.desk.id, 'renumbered');
  assert.deepEqual(target.organizations.membersOf(desk.id).map((m) => [m.username, m.role]),
    [['ana', 'owner'], ['ben', 'agent'], ['cleo', 'member']]);
  const grant = db.get("SELECT * FROM entitlement_grants WHERE subject_type = 'organization' AND subject_id = ?", desk.id);
  assert.deepEqual([grant.plan, grant.quantity, grant.ends_at, grant.note], ['team', 5, '2027-12-01T00:00:00.000Z', 'five seats']);
  assert.equal(target.suite.entitlements.seatsOf(desk.id), 5, 'the seats, under its id here');
  assert.equal(target.organizations.seatsTaken(desk.id), 1);

  // The desk's board: still nobody's account, now the desk's id here, with its cards and its agent.
  const board = db.get("SELECT * FROM desk_boards WHERE name = 'Support'");
  assert.deepEqual([board.owner_user_id, board.organization_id], [0, desk.id]);
  assert.deepEqual(db.all('SELECT title, assignee_user_id FROM desk_cards WHERE board_id = ? ORDER BY title', board.id)
    .map((c) => [c.title, c.assignee_user_id]), [['Printer', id('ben')], ['Wi-Fi', null]]);
  assert.deepEqual(db.all('SELECT user_id FROM desk_board_agents WHERE board_id = ?', board.id).map((r) => r.user_id), [id('ben')]);
  assert.equal(db.get('SELECT phone FROM desk_profiles WHERE organization_id = ?', desk.id).phone, '+00 000 000');
  assert.equal(db.get('SELECT phone FROM desk_profiles WHERE organization_id = ?', theirs.id).phone, '+11 111 111', 'theirs untouched');
  assert.deepEqual({ ...db.get("SELECT user_id, organization_id FROM desk_tags WHERE name = 'urgent'") }, { user_id: null, organization_id: desk.id });
  // And each person's own, as before.
  assert.deepEqual({ ...db.get("SELECT owner_user_id, organization_id FROM desk_boards WHERE name = 'Ana’s'") },
    { owner_user_id: id('ana'), organization_id: null });
  assert.deepEqual({ ...db.get("SELECT user_id, organization_id FROM desk_tags WHERE name = 'mine'") }, { user_id: id('ben'), organization_id: null });
  assert.equal(count(db, 'desk_boards'), 4);

  // The link Dora was sent opens the desk here, in a seat.
  const dora = target.suite.accounts.create({ username: 'dora', displayName: 'Dora' });
  assert.equal(target.organizations.accept(s.pending.token, dora.id).id, desk.id);
  assert.equal(target.organizations.roleOf(desk.id, dora.id), 'agent');
  assert.equal(target.organizations.seatsTaken(desk.id), 2);
});

test('a desk whose every member is left out stays behind with its boards; one row of nobody never comes in', async (t) => {
  const source = install(t);
  const s = seed(source);
  const file = path.join(source.dir, 'install.zip');
  await exportTo(source, file, { scope: 'install' });
  // A board with neither an account nor a desk, written by hand into the copy.
  const forged = await rewrite(file, path.join(source.dir, 'forged.zip'), {
    'data/desk_boards.json': (rows) => [...rows, { id: 999, owner_user_id: 0, organization_id: null, name: 'Nobody’s' }],
  });
  const target = install(t);
  const decisions = ['ana', 'ben', 'cleo'].map((source) => ({ source, skip: true }));
  await target.portability.applyFile(forged, { mode: 'install', decisions });
  assert.equal(count(target.db, 'organizations'), 0, 'nobody of the desk came, so it stays behind');
  assert.equal(count(target.db, 'desk_boards'), 0);
  assert.equal(count(target.db, 'desk_profiles'), 0);
  assert.equal(count(target.db, 'desk_tags'), 0);
  assert.ok(s.desk.id);

  const again = install(t);
  await again.portability.applyFile(forged, { mode: 'install' });
  assert.equal(count(again.db, "desk_boards WHERE name = 'Nobody’s'"), 0);
  assert.equal(count(again.db, 'desk_boards'), 3);
});

test('someone’s own copy never carries a desk: not its board, its cards, its agents, its profile nor its tags', async (t) => {
  const source = install(t);
  const s = seed(source);
  const file = path.join(source.dir, 'ben.zip');
  const manifest = await exportTo(source, file, { scope: 'account', userId: s.ben.id });
  assert.equal(manifest.organizations, undefined);
  const { zip, json } = await readZip(t, file);
  assert.equal(zip.has('data/organizations.json'), false);
  assert.equal(zip.has('data/memberships.json'), false);
  assert.deepEqual((await json('data/desk_boards.json')).map((b) => b.name), ['Ben’s']);
  assert.deepEqual((await json('data/desk_cards.json')).map((c) => c.title), ['Bike'], 'not the desk’s card assigned to him');
  assert.equal(zip.has('data/desk_board_agents.json') ? (await json('data/desk_board_agents.json')).length : 0, 0);
  assert.equal(zip.has('data/desk_profiles.json') ? (await json('data/desk_profiles.json')).length : 0, 0);
  assert.deepEqual((await json('data/desk_tags.json')).map((r) => r.name), ['mine']);
  // The desk's card assigned to him, and his place on its board, are counted as shared, as ever.
  assert.equal(manifest.left_out?.desk_cards, 1);
  assert.equal(manifest.left_out?.desk_board_agents, 1);

  // Erasing his data leaves the desk whole: his own board goes, the desk's stays.
  const erased = source.portability.erase(source.suite.accounts.byId(s.ben.id));
  assert.ok(erased);
  assert.deepEqual(source.db.all('SELECT name FROM desk_boards ORDER BY id').map((b) => b.name), ['Support', 'Ana’s']);
  assert.equal(count(source.db, 'desk_cards WHERE board_id = ?', s.shared), 2);
  assert.equal(count(source.db, 'desk_board_agents'), 1);
  assert.equal(count(source.db, 'desk_tags WHERE organization_id = ?', s.desk.id), 1);
  assert.equal(source.organizations.roleOf(s.desk.id, s.ben.id), 'agent');

  // A copy written to look like it carries the desk brings none of it into someone's account.
  const ana = path.join(source.dir, 'ana.zip');
  await exportTo(source, ana, { scope: 'account', userId: s.ana.id });
  const forged = await rewrite(ana, path.join(source.dir, 'forged.zip'), {
    'data/desk_boards.json': (rows) => [...rows, { id: 777, owner_user_id: 0, organization_id: 55, name: 'Forged desk board' }],
    'data/desk_tags.json': (rows) => [...rows, { id: 778, user_id: null, organization_id: 55, name: 'forged' }],
  }, {
    'data/organizations.json': [{ id: 55, slug: 'forged', name: 'Forged', kind: null, settings: '{}', branding: '{}', created_at: '2026-01-01T00:00:00.000Z', archived_at: null }],
    'data/memberships.json': [{ organization_id: 55, user_id: s.ana.id, role: 'owner', invited_by: null, joined_at: '2026-01-01T00:00:00.000Z' }],
  });
  const target = install(t);
  const me = target.suite.accounts.create({ username: 'me', displayName: 'Me' });
  const result = await target.portability.applyFile(forged, { mode: 'account', user: me });
  assert.equal(count(target.db, 'organizations'), 0, 'no group is made from someone’s own copy');
  assert.deepEqual(target.db.all('SELECT name, owner_user_id FROM desk_boards').map((b) => [b.name, b.owner_user_id]), [['Ana’s', me.id]]);
  assert.equal(count(target.db, "desk_tags WHERE name = 'forged'"), 0);
  assert.ok(result.imported);
});

test('a group’s row keyed by the group is found again: a second module’s copy of the same run doesn’t write it twice', async (t) => {
  // The boards' module and the profiles' module of one install, moving one after the other.
  const BOARDS = { tables: { desk_boards: DATA.tables.desk_boards, desk_cards: DATA.tables.desk_cards }, organizations: { copyKinds: [] } };
  const PROFILES = { tables: { desk_profiles: DATA.tables.desk_profiles }, organizations: { copyKinds: [] } };
  const source = install(t);
  seed(source);
  const boards = path.join(source.dir, 'boards.zip');
  const profiles = path.join(source.dir, 'profiles.zip');
  const run = 'run-of-both-modules-0001';
  await source.suite.portabilityFor(BOARDS).prepareExport({ scope: 'install', run }).write(fs.createWriteStream(boards));
  await source.suite.portabilityFor(PROFILES).prepareExport({ scope: 'install', run }).write(fs.createWriteStream(profiles));
  const target = install(t);
  await target.suite.portabilityFor(BOARDS).applyFile(boards, { mode: 'install' });
  const desk = target.db.get("SELECT id FROM organizations WHERE name = 'Help desk'");
  // The app made the desk's row itself in between: the copy's is that one.
  target.db.run('INSERT INTO desk_profiles (organization_id, phone) VALUES (?, NULL)', desk.id);
  const result = await target.suite.portabilityFor(PROFILES).applyFile(profiles, { mode: 'install' });
  assert.deepEqual(result.imported.organizations, { created: 0, mapped: 1 });
  assert.equal(count(target.db, 'desk_profiles'), 1);
  assert.equal(result.merged.desk_profiles, 1);
});
