/**
 * Entitlements: the catalog, grants from every source, the most generous
 * answer, the barriers, and plans moved in from an app's own columns.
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
import { createEntitlements, importUserPlans, weekStart } from '../entitlements.js';
import { PLAN_CATALOGS, COMMON_FEATURES, pick } from '../plans.js';
import { HttpError } from '../http.js';
import { createSuite, SuiteConfigError } from '../app.js';

const DAY = 24 * 3600 * 1000;
const FEATURES = {
  'lists.max': { type: 'limit', default: null, label: 'more lists', aliases: ['listas_max'] },
  sharing: { type: 'flag', default: true, label: 'sharing lists', aliases: ['compartir'] },
  attachments: { type: 'flag', default: true, label: 'attaching files', aliases: ['adjuntos'] },
  mcp: { type: 'flag', default: true, label: 'using the app from an assistant' },
};
const PLANS = {
  free: { name: 'Free', features: { 'lists.max': 3, attachments: false, mcp: false } },
  plus: { name: 'Plus', features: { 'lists.max': 10, mcp: true } },
  pro: { name: 'Pro', features: {} },
};

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-entitlements-'));
  const database = openDatabase({ dataDir: dir, name: 'test' });
  t.after(() => { database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  database.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, role TEXT, plan TEXT, plan_expires_at TEXT)');
  database.run("INSERT INTO users (id, username, role) VALUES (1, 'ada', 'user'), (2, 'root', 'admin'), (3, 'eve', 'user')");
  migrate(database, SUITE_MIGRATIONS, { scope: 'suite', log: () => {} });
  return database;
}
const ada = { id: 1, role: 'user' };
const root = { id: 2, role: 'admin' };

test('the catalog is validated: a typo stops the start instead of leaving a barrier open', (t) => {
  const database = setup(t);
  const bad = createEntitlements({ database, appId: 'tasks', features: FEATURES, plansJson: JSON.stringify({
    free: { name: 'Free', adjunto: false }, 'Bad Id': {}, pro: { name: 'Pro', 'lists.max': -1, sharing: 'yes' },
  }), defaultPlanOverride: 'gold' });
  assert.ok(bad.errors.some((e) => /"adjunto" is nothing that can be limited/.test(e)));
  assert.ok(bad.errors.some((e) => /Bad Id/.test(e)));
  assert.ok(bad.errors.some((e) => /"lists.max" must be a whole number/.test(e)));
  assert.ok(bad.errors.some((e) => /"sharing" must be true or false/.test(e)));
  assert.ok(bad.errors.some((e) => /default plan "gold"/.test(e)));
  assert.ok(createEntitlements({ database, appId: 'x', features: FEATURES, plansJson: '{nope' }).errors[0].startsWith('PLANS is not valid JSON'));
  const ok = createEntitlements({ database, appId: 'tasks', features: FEATURES, plans: PLANS, plansJson: '' });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.describe().defaultPlan, 'free');
  assert.equal(ok.describe().several, true);
});

test('without a catalog: one plan, everything allowed (the open-source default)', (t) => {
  const database = setup(t);
  const e = createEntitlements({ database, appId: 'tasks', features: FEATURES, plansJson: '' });
  assert.deepEqual(e.errors, []);
  assert.equal(e.can(ada, 'attachments'), true);
  assert.equal(e.limit(ada, 'lists.max'), null);
  assert.equal(e.describe().several, false);
});

test('the old flat PLANS of Tasks, with its Spanish keys, still reads', (t) => {
  const database = setup(t);
  const e = createEntitlements({ database, appId: 'tasks', features: FEATURES, plansJson: JSON.stringify({
    free: { nombre: 'Gratis', listas_max: 5, adjuntos: false }, pro: { nombre: 'Pro' },
  }) });
  assert.deepEqual(e.errors, []);
  assert.equal(e.of(ada).plan.name, 'Gratis');
  assert.equal(e.limit(ada, 'lists.max'), 5);
  assert.equal(e.can(ada, 'attachments'), false);
});

test('the old plan id "gratis" in PLANS or DEFAULT_PLAN stops the start, naming "free"', (t) => {
  const database = setup(t);
  const inPlans = createEntitlements({ database, appId: 'tasks', features: FEATURES, plansJson: JSON.stringify({
    gratis: { name: 'Free' }, pro: { name: 'Pro' },
  }), defaultPlanOverride: '' });
  assert.deepEqual(inPlans.errors, ['PLANS: the plan "gratis" is called "free" now; rename it']);

  // Without PLANS too, and only that error: not also "not in the catalog".
  const asDefault = createEntitlements({
    database, appId: 'tasks', features: FEATURES, plans: { free: { name: 'Free' } }, plansJson: '', defaultPlanOverride: 'gratis',
  });
  assert.deepEqual(asDefault.errors, ['DEFAULT_PLAN: the plan "gratis" is called "free" now; set DEFAULT_PLAN=free']);

  const renamed = createEntitlements({ database, appId: 'tasks', features: FEATURES, plansJson: JSON.stringify({
    free: { name: 'Free' }, pro: { name: 'Pro' },
  }), defaultPlanOverride: 'free' });
  assert.deepEqual(renamed.errors, []);
});

test('grants: a window, the most generous wins, the admin is never limited', (t) => {
  const database = setup(t);
  let now = Date.parse('2026-03-01T12:00:00Z');
  const e = createEntitlements({ database, appId: 'tasks', features: FEATURES, plans: PLANS, plansJson: '', clock: () => now });
  assert.equal(e.of(ada).plan.id, 'free');
  assert.equal(e.limit(ada, 'lists.max'), 3);
  assert.equal(e.limit(root, 'lists.max'), null, 'the admin');
  assert.equal(e.can(root, 'attachments'), true);

  // A subscription for a month, and a one-off purchase of attachments for life.
  e.grant({ subjectId: 1, plan: 'plus', source: 'stripe', externalRef: 'sub_1', endsAt: new Date(now + 30 * DAY).toISOString() });
  e.grant({ subjectId: 1, feature: 'tasks.attachments', value: true, source: 'stripe', externalRef: 'order_9' });
  let entitled = e.of(ada);
  assert.equal(entitled.plan.id, 'plus');
  assert.ok(entitled.ends);
  assert.equal(entitled.features['lists.max'], 10);
  assert.equal(entitled.features.attachments, true, 'bought separately');
  assert.equal(e.can(ada, 'mcp'), true);

  // A gift of 50 lists and the admin's own limit of 5: the most generous wins.
  e.grant({ subjectId: 1, feature: 'lists.max', value: 50, source: 'promo' });
  e.grant({ subjectId: 1, feature: 'lists.max', value: 5, source: 'admin' });
  assert.equal(e.limit(ada, 'lists.max'), 50);

  // Rows for another app, or for a plan that no longer exists, are ignored
  // (grant() refuses to write them; a central service might).
  assert.throws(() => e.grant({ subjectId: 1, feature: 'next.projects.max', value: 999, source: 'remote' }),
    (err) => err.code === 'feature_unknown');
  const stamp = new Date(now).toISOString();
  database.run(`INSERT INTO entitlement_grants (subject_type, subject_id, feature, value, source, starts_at, created_at)
    VALUES ('user', 1, 'next.projects.max', '999', 'remote', ?, ?)`, stamp, stamp);
  database.run("INSERT INTO entitlement_grants (subject_type, subject_id, plan, source, starts_at, created_at) VALUES ('user', 1, 'gold', 'remote', ?, ?)",
    stamp, stamp);
  assert.equal(e.of(ada).plan.id, 'plus');

  // The subscription lapses on its own; the lifetime purchase stays.
  now += 31 * DAY;
  entitled = e.of(ada);
  assert.equal(entitled.plan.id, 'free');
  assert.equal(entitled.features.attachments, true);
  assert.equal(entitled.features.mcp, false);

  // Cancelled at the provider: revoked by its reference.
  assert.equal(e.revoke({ source: 'stripe', externalRef: 'order_9' }), 1);
  assert.equal(e.can(ada, 'attachments'), false);
});

test('PLANS=cronum-work: the suite’s catalog, read for the features the app has', (t) => {
  const database = setup(t);
  const features = { ...pick(COMMON_FEATURES, ['retention.days', 'assign', 'mcp', 'mcp.calls_per_day']), 'lists.max': FEATURES['lists.max'] };
  const e = createEntitlements({ database, appId: 'tasks', features, plansJson: 'cronum-work' });
  assert.deepEqual(e.errors, []);
  assert.deepEqual(e.describe().plans.map((p) => [p.id, p.name]), [['free', 'Free'], ['pro', 'Pro'], ['team', 'Team']]);
  assert.equal(e.describe().defaultPlan, 'free');
  assert.deepEqual(e.of(ada).features, { 'retention.days': 90, assign: false, mcp: true, 'mcp.calls_per_day': 100, 'lists.max': 20 });
  e.grant({ subjectId: 1, plan: 'pro', source: 'paddle' });
  assert.deepEqual(e.of(ada).features, { 'retention.days': null, assign: true, mcp: true, 'mcp.calls_per_day': 1000, 'lists.max': null });

  // A feature the catalog doesn't set would be left unlimited: the start stops instead.
  const loose = createEntitlements({ database, appId: 'x', features: { ...features, 'boards.max': { type: 'limit' } }, plansJson: 'cronum-work' });
  assert.ok(loose.errors.some((m) => /plan "free" says nothing of "boards.max"/.test(m)));
  // The message names every catalog there is.
  assert.ok(createEntitlements({ database, appId: 'x', features, plansJson: 'no-such-catalog' }).errors[0]
    .includes(`is no catalog of the suite (${Object.keys(PLAN_CATALOGS).join(', ')})`));
  assert.match(createEntitlements({ database, appId: 'x', features, plansJson: 'cronum-work', defaultPlanOverride: 'gratis' }).errors[0],
    /DEFAULT_PLAN=free/, 'an old DEFAULT_PLAN stops the start, naming the new one');
});

test('the catalogs an install names, and their plans, keep their names', () => {
  assert.deepEqual(Object.keys(PLAN_CATALOGS), ['cronum-work', 'cronum-per-group', 'cronum-per-seat'],
    'installs set these in PLANS: renaming one stops them');
  const named = (catalog) => Object.entries(PLAN_CATALOGS[catalog]).map(([id, plan]) => [id, plan.name]);
  assert.deepEqual(named('cronum-work'), [['free', 'Free'], ['pro', 'Pro'], ['team', 'Team']], 'grants keep the plan ids');
  assert.deepEqual(named('cronum-per-group'), [['free', 'Free'], ['pro', 'Pro']], 'grants keep the plan ids');
  assert.deepEqual(named('cronum-per-seat'), [['free', 'Free'], ['org', 'Team'], ['pro', 'Pro']], 'grants keep the plan ids');
});

test('a PLANS that names no catalog says that alone', (t) => {
  const database = setup(t);
  // With no plans of the app's own, it used to add a second message, about the plans' shape.
  assert.deepEqual(createEntitlements({ database, appId: 'x', features: { 'lists.max': FEATURES['lists.max'] }, plansJson: 'no-such-catalog' }).errors,
    ['PLANS "no-such-catalog" is no catalog of the suite (cronum-work, cronum-per-group, cronum-per-seat) and no JSON']);
});

/** The features an app on this catalog declares (labels and defaults are the app's). */
const PER_SEAT_FEATURES = {
  ...pick(COMMON_FEATURES, ['mcp']),
  'capture.native': { type: 'flag', default: false },
  'links.max': { type: 'limit', default: 0 },
  'track.days': { type: 'limit', default: 30 },
  'viewers.max': { type: 'limit', default: null },
};

test('PLANS=cronum-per-seat: Free, Team for an organization paid per seat, and Pro for one person', (t) => {
  const database = setup(t);
  const e = createEntitlements({ database, appId: 'demo', features: PER_SEAT_FEATURES, plansJson: 'cronum-per-seat',
    organizationsOf: (user) => (user.id === 3 ? [7] : []) });
  assert.deepEqual(e.errors, []);
  assert.deepEqual(e.describe().plans.map((p) => [p.id, p.name]), [['free', 'Free'], ['org', 'Team'], ['pro', 'Pro']]);
  assert.equal(e.describe().defaultPlan, 'free');
  const free = { mcp: false, 'capture.native': false, 'links.max': 0, 'track.days': 1, 'viewers.max': 0 };
  const pro = { mcp: false, 'capture.native': true, 'links.max': 1, 'track.days': 30, 'viewers.max': 30 };
  assert.deepEqual(e.of(ada).features, free);
  assert.equal(e.can(ada, 'capture.native'), false, 'Pro’s only');
  assert.equal(e.can(root, 'capture.native'), true, 'the admin is never limited');

  // The organization's plan reaches every member, viewers too: each person gets what Free gives,
  // the plan shown is Team, and the seats are the grant's.
  e.grant({ subjectType: 'organization', subjectId: 7, plan: 'org', quantity: 4, source: 'paddle', externalRef: 'sub_team' });
  const member = { id: 3, role: 'user' };
  assert.deepEqual(e.of(member).features, free);
  assert.equal(e.of(member).plan.name, 'Team');
  assert.equal(e.seatsOf(7), 4);

  // Pro on top: the more generous plan, shown as such; MCP stays off in every plan.
  e.grant({ subjectId: 3, plan: 'pro', source: 'stores', externalRef: 'store_1' });
  assert.deepEqual(e.of(member).features, pro);
  assert.equal(e.of(member).plan.id, 'pro');
  assert.equal(e.can(member, 'mcp'), false);

  // The two catalogs know nothing of each other's keys: no plan of one gives anything in the other.
  const work = createEntitlements({ database, appId: 'demo', features: PER_SEAT_FEATURES, plansJson: 'cronum-work' });
  assert.ok(work.errors.some((m) => /plan "free" says nothing of "capture.native"/.test(m)));
  const lists = createEntitlements({ database, appId: 'tasks', features: { 'lists.max': FEATURES['lists.max'] }, plansJson: 'cronum-per-seat' });
  assert.ok(lists.errors.some((m) => /PLANS "cronum-per-seat": plan "free" says nothing of "lists.max"/.test(m)));
  assert.ok(lists.errors.some((m) => /plan "pro" says nothing of "lists.max"/.test(m)));
});

test('PLANS=cronum-per-seat: what an organization owns is read by its own plan, what a person owns by theirs', (t) => {
  const database = setup(t);
  const now = Date.parse('2026-12-01T09:00:00Z');
  // Organization 7: Eve, with Pro of her own, and Bo, with none.
  const eve = { id: 3, role: 'user' };
  const bo = { id: 4, role: 'user' };
  const e = createEntitlements({
    database, appId: 'demo', clock: () => now, plansJson: 'cronum-per-seat',
    features: {
      ...PER_SEAT_FEATURES,
      insights: { type: 'flag', default: false },
      'org.links.max': { type: 'limit', default: 0 },
      'org.viewers.max': { type: 'limit', default: 0 },
      'org.track.days': { type: 'limit', default: 0 },
      'org.insights': { type: 'flag', default: false },
    },
    organizationsOf: (user) => ([eve.id, bo.id].includes(user.id) ? [7] : []),
    organizationExists: (id) => id === 7,
  });
  assert.deepEqual(e.errors, []);
  const nothingOwned = { 'org.links.max': 0, 'org.viewers.max': 0, 'org.track.days': 0, 'org.insights': false };
  const free = { mcp: false, 'capture.native': false, 'links.max': 0, 'track.days': 1, 'viewers.max': 0, insights: false, ...nothingOwned };
  const pro = { ...free, 'capture.native': true, 'links.max': 1, 'track.days': 30, 'viewers.max': 30, insights: true };
  const team = { ...free, 'org.links.max': null, 'org.viewers.max': 200, 'org.track.days': 90, 'org.insights': true };
  assert.deepEqual(PLAN_CATALOGS['cronum-per-seat'].free.features, free, 'every key of the catalog, and no other');
  assert.deepEqual(PLAN_CATALOGS['cronum-per-seat'].pro.features, pro, 'Pro, one person’s, gives nothing an organization owns');
  assert.deepEqual(PLAN_CATALOGS['cronum-per-seat'].org.features, team);

  assert.deepEqual(e.of(ada).features, free);
  assert.deepEqual(e.ofOrganization(7).features, free, 'with no grant of its own, an organization has Free: nothing of its own to share');

  // A member's Pro is theirs: the analysis of what they share, and nothing for the organization.
  e.grant({ subjectId: eve.id, plan: 'pro', source: 'stores', externalRef: 'store_1' });
  assert.deepEqual(e.of(eve).features, pro);
  assert.equal(e.can(eve, 'insights'), true);
  assert.deepEqual(e.ofOrganization(7), { plan: { id: 'free', name: 'Free' }, ends: null, features: free, unlimited: false });

  // The organization's plan: what it owns, read by its own grant, with no limit on how many,
  // 200 people following each at once, 90 days kept and the analysis.
  e.grant({ subjectType: 'organization', subjectId: 7, plan: 'org', quantity: 4, source: 'paddle', externalRef: 'sub_team' });
  assert.deepEqual(e.ofOrganization(7), { plan: { id: 'org', name: 'Team' }, ends: null, features: team, unlimited: false });
  assert.equal(e.cutoffOrganization(7, 'org.track.days'), new Date(now - 90 * DAY).toISOString());
  assert.equal(e.seatsOf(7), 4);

  // What a member owns stays at their own plan's: Free's for Bo, with no analysis, Pro's for Eve.
  for (const key of Object.keys(free).filter((k) => !k.startsWith('org.'))) {
    assert.equal(e.of(bo).features[key], free[key], `Bo: ${key}`);
    assert.equal(e.of(eve).features[key], pro[key], `Eve: ${key}`);
  }
  assert.equal(e.can(bo, 'insights'), false);
  assert.deepEqual([e.of(bo).plan.name, e.of(eve).plan.name], ['Team', 'Pro']);

  // An organization that isn't there, or was archived, owns nothing to share, whatever grant it kept.
  e.grant({ subjectType: 'organization', subjectId: 8, plan: 'org', quantity: 2, source: 'paddle', externalRef: 'sub_gone' });
  assert.deepEqual(e.ofOrganization(8).features, free);
});

test('the suite’s catalog: every plan sets every feature, and each one gives at least what the one before it', () => {
  // Cronum Work's apps share every common feature; another catalog sets the ones its app declares.
  for (const key of Object.keys(COMMON_FEATURES)) assert.ok(key in PLAN_CATALOGS['cronum-work'].free.features, `cronum-work: ${key}`);
  for (const [name, plans] of Object.entries(PLAN_CATALOGS)) {
    const ids = Object.keys(plans);
    const keys = Object.keys(plans[ids[0]].features);
    for (const id of ids) {
      for (const key of keys.filter((k) => COMMON_FEATURES[k])) {
        const value = plans[id].features[key];
        assert.ok(COMMON_FEATURES[key].type === 'flag' ? typeof value === 'boolean' : value === null || (Number.isInteger(value) && value >= 0),
          `${name}/${id}: ${key} is a ${COMMON_FEATURES[key].type}`);
      }
    }
    // A key read only on what an organization owns (`org.`) is no step up from one plan to the
    // next: a person's plan gives nothing there, whatever its place. Free, the first, never does.
    const owned = (key) => key.startsWith('org.');
    for (let i = 1; i < ids.length; i++) {
      const [before, after] = [plans[ids[i - 1]].features, plans[ids[i]].features];
      assert.deepEqual(Object.keys(after).sort(), [...keys].sort(), `${name}/${ids[i]} sets the same features`);
      for (const key of keys.filter((k) => !owned(k))) {
        const more = typeof before[key] === 'boolean' ? (!before[key] || after[key])
          : after[key] === null || (before[key] !== null && after[key] >= before[key]);
        assert.ok(more, `${name}: ${ids[i]} gives no less ${key} than ${ids[i - 1]}`);
      }
    }
    for (const key of keys.filter(owned)) {
      assert.ok([0, false].includes(plans[ids[0]].features[key]), `${name}/${ids[0]}: ${key} gives nothing`);
    }
  }
  assert.throws(() => pick(COMMON_FEATURES, ['nope']), /not a common feature/);
});

/** The features an app on this catalog declares (labels and defaults are the app's). */
const PER_GROUP_FEATURES = {
  ...pick(COMMON_FEATURES, ['mcp', 'mcp.calls_per_day']),
  'routines.max': { type: 'limit', default: null },
  'history.days': { type: 'limit', default: null },
  'devices.per_child': { type: 'limit', default: null },
  live: { type: 'flag', default: true },
  'summary.days': { type: 'limit', default: null },
  'runner.views': { type: 'flag', default: true },
};
const PER_GROUP_FREE = {
  mcp: true, 'mcp.calls_per_day': 100, 'routines.max': 5, 'history.days': 7, 'devices.per_child': 1,
  live: false, 'summary.days': 0, 'runner.views': false,
};
const PER_GROUP_PRO = {
  mcp: true, 'mcp.calls_per_day': 1000, 'routines.max': null, 'history.days': null, 'devices.per_child': null,
  live: true, 'summary.days': 14, 'runner.views': true,
};

test('PLANS=cronum-per-group: Free and Pro, granted to a group and reaching its members', (t) => {
  const database = setup(t);
  let now = Date.parse('2026-11-02T09:00:00Z');
  const group = 7;
  const eve = { id: 3, role: 'user' };   // a member of the group
  const e = createEntitlements({ database, appId: 'demo', features: PER_GROUP_FEATURES, plansJson: 'cronum-per-group',
    organizationsOf: (user) => (user.id === eve.id ? [group] : []), clock: () => now });
  assert.deepEqual(e.errors, []);
  assert.deepEqual(e.describe().plans.map((p) => [p.id, p.name]), [['free', 'Free'], ['pro', 'Pro']]);
  assert.equal(e.describe().defaultPlan, 'free');
  assert.deepEqual(e.of(ada).features, PER_GROUP_FREE);
  assert.throws(() => e.require(ada, 'routines.max', { current: 5 }), (err) => err.status === 402 && err.code === 'plan_limit');
  assert.equal(e.limit(ada, 'summary.days'), 0, '0 is read with limit(), never can()');
  assert.equal(e.can(ada, 'mcp'), true, 'the assistant’s connector is everyone’s');

  // Pro is the group's: granted to its organization, it reaches its members. A trial is that
  // grant with an end; past it, the group is on Free again.
  const trialEnds = new Date(now + 14 * DAY).toISOString();
  e.grant({ subjectType: 'organization', subjectId: group, plan: 'pro', source: 'trial', endsAt: trialEnds });
  assert.deepEqual(e.of(eve).features, PER_GROUP_PRO);
  assert.deepEqual([e.of(eve).plan.id, e.of(eve).ends], ['pro', trialEnds], 'what a notice of the trial’s last days reads');
  assert.deepEqual(e.of(ada).features, PER_GROUP_FREE, 'nobody outside the group');
  now += 15 * DAY;
  assert.deepEqual(e.of(eve).features, PER_GROUP_FREE);
  assert.equal(e.cutoff(eve, 'history.days'), null, 'Free’s 7 days count from the end of the trial');
  now += 7 * DAY;
  assert.equal(e.cutoff(eve, 'history.days'), new Date(now - 7 * DAY).toISOString());

  // cronum-work knows nothing of this catalog's keys, nor this one of Notes': `history.days`,
  // Notes' too with another meaning, never meets it, since an install reads the catalog it names.
  const work = createEntitlements({ database, appId: 'demo', features: PER_GROUP_FEATURES, plansJson: 'cronum-work' });
  assert.ok(work.errors.some((m) => /PLANS "cronum-work": plan "free" says nothing of "routines.max"/.test(m)));
  const notes = { 'notebooks.max': { type: 'limit' }, 'history.days': { type: 'limit' } };
  assert.ok(createEntitlements({ database, appId: 'notes', features: notes, plansJson: 'cronum-per-group' }).errors
    .some((m) => /PLANS "cronum-per-group": plan "free" says nothing of "notebooks.max"/.test(m)));
});

test('PLANS=cronum-per-group: an app with exactly the catalog’s keys starts, and one more stops it', (t) => {
  const dirs = [fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-per-group-')), fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-per-group-'))];
  let suite = null;
  t.after(() => { suite?.database.close(); for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true }); });
  const product = { app: { id: 'demo', name: 'Demo' }, modules: { organizations: true }, features: PER_GROUP_FEATURES };
  const env = (dir) => ({ DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', PLANS: 'cronum-per-group' });
  suite = createSuite({ config: product, env: env(dirs[0]), log: () => {}, exitOnError: false });

  // With the suite's own organizations: the group's Pro reaches its owner and the member invited in.
  const [owner, member] = ['ada', 'bob'].map((username) => suite.accounts.create({ username }));
  const home = suite.organizations.create({ name: 'Valdor', kind: 'family', ownerId: owner.id });
  suite.organizations.addMember(home.id, member.id, 'admin');
  assert.deepEqual(suite.entitlements.of(member).features, PER_GROUP_FREE);
  suite.entitlements.grant({ subjectType: 'organization', subjectId: home.id, plan: 'pro', source: 'paddle', externalRef: 'sub_1' });
  assert.deepEqual(suite.entitlements.of(owner).features, PER_GROUP_PRO);
  assert.deepEqual(suite.entitlements.of(member).features, PER_GROUP_PRO);

  // A key the catalog doesn't set would be left unlimited: the start stops, naming it.
  const more = { ...product, features: { ...PER_GROUP_FEATURES, 'extras.max': { type: 'limit', default: null } } };
  assert.throws(() => createSuite({ config: more, env: env(dirs[1]), log: () => {}, exitOnError: false }),
    (err) => err instanceof SuiteConfigError && /PLANS "cronum-per-group": plan "free" says nothing of "extras\.max"/.test(err.message));
});

test('PLANS=cronum-per-group: what acts for a group with nobody behind it reads the group’s own plan', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-per-group-'));
  const suite = createSuite({
    config: { app: { id: 'demo', name: 'Demo' }, modules: { organizations: true }, features: PER_GROUP_FEATURES },
    env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', PLANS: 'cronum-per-group' }, log: () => {}, exitOnError: false,
  });
  t.after(() => { suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  // The group's owner administers the install and has Pro of their own: neither is the group's.
  const owner = suite.accounts.create({ username: 'ada', role: 'admin' });
  const home = suite.organizations.create({ name: 'Valdor', kind: 'family', ownerId: owner.id });
  suite.entitlements.grant({ subjectId: owner.id, plan: 'pro', source: 'admin' });
  assert.deepEqual(suite.entitlements.ofOrganization(home.id).features, PER_GROUP_FREE, 'what acts for the group, before any trial');
  assert.notEqual(suite.entitlements.cutoffOrganization(home.id, 'history.days'), null, 'Free’s 7 days, not the owner’s Pro');

  const ends = new Date(Date.now() + 14 * DAY).toISOString();
  suite.entitlements.grant({ subjectType: 'organization', subjectId: home.id, plan: 'pro', source: 'trial', endsAt: ends });
  assert.deepEqual(suite.entitlements.ofOrganization(home.id), { plan: { id: 'pro', name: 'Pro' }, ends, features: PER_GROUP_PRO, unlimited: false });
  assert.equal(suite.entitlements.cutoffOrganization(home.id, 'history.days'), null);
});

test('cutoff: what Free keeps 90 days counts them from when Pro ended', (t) => {
  const database = setup(t);
  let now = Date.parse('2026-03-01T12:00:00Z');
  const features = pick(COMMON_FEATURES, ['retention.days', 'assign']);
  const e = createEntitlements({ database, appId: 'tasks', features, plansJson: 'cronum-work', clock: () => now });
  const edge = (days) => new Date(now - days * DAY).toISOString();
  assert.equal(e.cutoff(ada, 'retention.days'), edge(90), 'always on Free: older than 90 days goes');
  assert.equal(e.cutoff(root, 'retention.days'), null, 'the admin keeps everything');
  assert.throws(() => e.cutoff(ada, 'assign'), /not a limit/);

  // Pro for a month: nothing goes while it lasts, nor for 90 days after it ends.
  e.grant({ subjectId: 1, plan: 'pro', source: 'paddle', externalRef: 'sub_1', endsAt: new Date(now + 30 * DAY).toISOString() });
  assert.equal(e.cutoff(ada, 'retention.days'), null);
  now += 31 * DAY;
  assert.equal(e.of(ada).plan.id, 'free');
  assert.equal(e.cutoff(ada, 'retention.days'), null, 'a day after Pro ended');
  now += 88 * DAY;
  assert.equal(e.cutoff(ada, 'retention.days'), null, '89 days after');
  now += 2 * DAY;
  assert.equal(e.cutoff(ada, 'retention.days'), edge(90), '91 days after: back to the plain 90 days');

  // Revoked (a cancellation, a refund) counts as its end too, and so does a single feature given for a while.
  e.grant({ subjectId: 1, plan: 'pro', source: 'paddle', externalRef: 'sub_2' });
  now += DAY;
  e.revoke({ source: 'paddle', externalRef: 'sub_2' });
  now += DAY;
  assert.equal(e.cutoff(ada, 'retention.days'), null, 'cancelled yesterday');
  now += 100 * DAY;
  e.grant({ subjectId: 1, feature: 'retention.days', value: 365, source: 'promo', endsAt: new Date(now + DAY).toISOString() });
  now += 2 * DAY;
  assert.equal(e.cutoff(ada, 'retention.days'), null, 'a year of keeping, ended yesterday');
  // Something less generous ending changes nothing.
  now += 100 * DAY;
  e.grant({ subjectId: 1, feature: 'retention.days', value: 30, source: 'admin', endsAt: new Date(now + DAY).toISOString() });
  now += 2 * DAY;
  assert.equal(e.cutoff(ada, 'retention.days'), edge(90));
});

test('countDaily: calls of the day per person, refused ones not counted, back the next day', (t) => {
  const database = setup(t);
  let now = Date.parse('2026-03-01T23:00:00Z');
  const features = pick(COMMON_FEATURES, ['mcp.calls_per_day']);
  const e = createEntitlements({ database, appId: 'tasks', features,
    plansJson: JSON.stringify({ free: { name: 'Free', 'mcp.calls_per_day': 2 }, plus: { name: 'Plus', 'mcp.calls_per_day': 1 }, pro: { name: 'Pro', 'mcp.calls_per_day': 5 } }),
    clock: () => now });
  assert.deepEqual(e.errors, []);
  assert.equal(e.countDaily(ada, 'mcp.calls_per_day').used, 1);
  assert.equal(e.countDaily(ada, 'mcp.calls_per_day').allowed, true);
  const spent = e.countDaily(ada, 'mcp.calls_per_day');
  assert.deepEqual(spent, { allowed: false, used: 2, limit: 2, plan: 'free', plan_name: 'Free', more: { id: 'pro', name: 'Pro', limit: 5 } },
    'the next plan with more, skipping one with less');
  assert.equal(e.countDaily(ada, 'mcp.calls_per_day').used, 2, 'a refused call is not counted');
  assert.equal(e.countDaily({ id: 3, role: 'user' }, 'mcp.calls_per_day').allowed, true, 'each person has their own');
  assert.deepEqual(e.countDaily(root, 'mcp.calls_per_day'), { allowed: true, used: 1, limit: null, plan: 'free', plan_name: 'Free', more: null },
    'without a limit, allowed and still counted');
  assert.equal(e.countDaily(root, 'mcp.calls_per_day').used, 2);

  now += 2 * 3600 * 1000;   // past midnight UTC
  assert.equal(e.countDaily(ada, 'mcp.calls_per_day').used, 1);
  assert.deepEqual(database.all('SELECT day FROM entitlement_usage WHERE user_id = 1').map((r) => r.day), ['2026-03-01', '2026-03-02'], 'yesterday is kept');
  assert.deepEqual(e.dailyUsage(1, 'mcp.calls_per_day', { days: 3 }),
    [{ day: '2026-02-28', used: 0 }, { day: '2026-03-01', used: 2 }, { day: '2026-03-02', used: 1 }], 'a day without calls at 0, today last');
  assert.equal(e.dailyUsage(1, 'mcp.calls_per_day').length, 30);
  // A month on, the first call of the day clears what the admin's Usage no longer shows.
  now += 30 * 24 * 3600 * 1000;
  e.countDaily(ada, 'mcp.calls_per_day');
  assert.deepEqual(database.all('SELECT day FROM entitlement_usage WHERE user_id = 1').map((r) => r.day), ['2026-04-01'], 'older than 30 days is cleared');
  e.grant({ subjectId: 1, plan: 'pro', source: 'paddle' });
  assert.deepEqual([e.countDaily(ada, 'mcp.calls_per_day').limit, e.countDaily(ada, 'mcp.calls_per_day').more], [5, null]);
});

test('countWeekly: calls of the week from Monday, kept by the day under the daily key, back on Monday', (t) => {
  const database = setup(t);
  let now = Date.parse('2026-03-04T10:00:00Z');   // a Wednesday
  const features = pick(COMMON_FEATURES, ['mcp.calls_per_week']);
  const e = createEntitlements({ database, appId: 'work', features,
    plansJson: JSON.stringify({ free: { name: 'Free', 'mcp.calls_per_week': 3 }, pro: { name: 'Pro', 'mcp.calls_per_week': 10 } }),
    clock: () => now });
  assert.deepEqual(e.errors, []);
  // Sunday's call, from the daily counts a host kept before it moved to the week, is last week's.
  database.run("INSERT INTO entitlement_usage (user_id, feature, day, used) VALUES (1, 'mcp.calls_per_day', '2026-03-01', 5)");
  database.run("INSERT INTO entitlement_usage (user_id, feature, day, used) VALUES (1, 'mcp.calls_per_day', '2026-03-02', 1)");
  assert.deepEqual(e.countWeekly(ada, 'mcp.calls_per_week'),
    { allowed: true, used: 2, limit: 3, plan: 'free', plan_name: 'Free', resets: '2026-03-09', more: { id: 'pro', name: 'Pro', limit: 10 } },
    'Monday’s call counts, Sunday’s doesn’t');
  now += DAY;
  assert.equal(e.countWeekly(ada, 'mcp.calls_per_week').used, 3);
  const refused = e.countWeekly(ada, 'mcp.calls_per_week');
  assert.deepEqual([refused.allowed, refused.used], [false, 3], 'at the limit, refused and not counted');
  assert.deepEqual(database.all("SELECT day, used FROM entitlement_usage WHERE user_id = 1 AND day >= '2026-03-02' ORDER BY day")
    .map((r) => [r.day, Number(r.used)]), [['2026-03-02', 1], ['2026-03-04', 1], ['2026-03-05', 1]]);
  assert.equal(database.get("SELECT COUNT(*) AS n FROM entitlement_usage WHERE feature = 'mcp.calls_per_week'").n, 0, 'no rows of its own');
  assert.deepEqual(e.dailyUsage(1, 'mcp.calls_per_week', { days: 3 }).map((d) => d.used), [0, 1, 1], 'its days read the daily rows');
  assert.deepEqual([...e.usedThisWeek([1, 2], 'mcp.calls_per_week')], [[1, 3], [2, 0]]);
  assert.deepEqual([...e.usedToday([1], 'mcp.calls_per_week')], [[1, 1]]);
  assert.deepEqual(e.better(ada, 'mcp.calls_per_week'), { id: 'pro', name: 'Pro', limit: 10 });

  now = Date.parse('2026-03-08T23:59:00Z');   // Sunday night: still this week
  assert.equal(e.countWeekly(ada, 'mcp.calls_per_week').allowed, false);
  now = Date.parse('2026-03-09T00:00:00Z');   // Monday 00:00 UTC
  assert.deepEqual([e.countWeekly(ada, 'mcp.calls_per_week').used, e.countWeekly(ada, 'mcp.calls_per_week').resets], [1, '2026-03-16']);

  e.grant({ subjectId: 1, plan: 'pro', source: 'paddle' });
  assert.equal(e.better(ada, 'mcp.calls_per_week'), null, 'nothing above the top plan');
  assert.deepEqual([e.countWeekly(ada, 'mcp.calls_per_week').limit, e.countWeekly(ada, 'mcp.calls_per_week').more], [10, null]);
  assert.throws(() => e.countWeekly(ada, 'mcp.calls_per_day'), /not declared|unknown|calls_per_day/);
});

test('weekStart: the Monday of a UTC day', () => {
  assert.deepEqual(['2026-03-02', '2026-03-04', '2026-03-08', '2026-03-09', '2027-01-01'].map(weekStart),
    ['2026-03-02', '2026-03-02', '2026-03-02', '2026-03-09', '2026-12-28']);
});

test('an organization’s plan covers its members', (t) => {
  const database = setup(t);
  const e = createEntitlements({ database, appId: 'tasks', features: FEATURES, plans: PLANS, plansJson: '',
    organizationsOf: (user) => (user.id === 3 ? [7] : []) });
  e.grant({ subjectType: 'organization', subjectId: 7, plan: 'pro', quantity: 5, source: 'stripe' });
  assert.equal(e.of({ id: 3, role: 'user' }).plan.id, 'pro', 'a member of household 7');
  assert.equal(e.of(ada).plan.id, 'free', 'not a member');
  assert.equal(e.of(ada, { organizationId: 7 }).plan.id, 'pro', 'acting inside the organization');
});

test('ends: when the shown plan lapses, never while one of its grants has no end; else the latest end', (t) => {
  const database = setup(t);
  const now = Date.parse('2026-11-02T09:00:00Z');
  const at = (days) => new Date(now + days * DAY).toISOString();
  const e = createEntitlements({ database, appId: 'tasks', features: FEATURES, plans: PLANS, plansJson: '', clock: () => now,
    organizationsOf: (user) => (user.id === ada.id ? [7] : []) });
  // Pro for good, and then a family's trial of Pro (a later grant): Pro never lapses for Ada.
  e.grant({ subjectId: ada.id, plan: 'pro', source: 'admin' });
  e.grant({ subjectType: 'organization', subjectId: 7, plan: 'pro', source: 'trial', endsAt: at(14) });
  assert.deepEqual([e.of(ada).plan.id, e.of(ada).ends], ['pro', null], 'not "Pro until" the trial’s end');
  assert.deepEqual([e.ofOrganization(7).plan.id, e.ofOrganization(7).ends], ['pro', at(14)], 'the family’s own Pro does end');

  // Two grants of one plan that both end: the later end, whichever grant came last.
  const eve = { id: 3, role: 'user' };
  e.grant({ subjectId: eve.id, plan: 'plus', source: 'stripe', externalRef: 'sub_long', endsAt: at(30) });
  e.grant({ subjectId: eve.id, plan: 'plus', source: 'promo', endsAt: at(10) });
  assert.deepEqual([e.of(eve).plan.id, e.of(eve).ends], ['plus', at(30)]);
  // A higher plan for a while over a lower one for good: the shown plan is the higher, until its end.
  e.grant({ subjectId: eve.id, plan: 'plus', source: 'admin' });
  e.grant({ subjectId: eve.id, plan: 'pro', source: 'promo', endsAt: at(5) });
  assert.deepEqual([e.of(eve).plan.id, e.of(eve).ends], ['pro', at(5)]);
});

/** A family's catalog (the test's own: the suite's may come in another version). */
const FAMILY_FEATURES = {
  'routines.max': { type: 'limit', default: null },
  'history.days': { type: 'limit', default: null },
  live: { type: 'flag', default: true },
};
const FAMILY_FREE = { 'routines.max': 5, 'history.days': 7, live: false };
const FAMILY_PRO = { 'routines.max': null, 'history.days': null, live: true };

test('ofOrganization: a family’s own plan by its own grants, for what acts with no person behind it', (t) => {
  const database = setup(t);
  let now = Date.parse('2026-11-02T09:00:00Z');
  const at = (days) => new Date(now + days * DAY).toISOString();
  const eve = { id: 3, role: 'user' };
  // Family 7: Eve and the instance admin. Family 8: Ada. Family 9 was archived.
  const e = createEntitlements({
    database, appId: 'demo', features: FAMILY_FEATURES, plansJson: '', clock: () => now,
    plans: { free: { name: 'Free', features: FAMILY_FREE }, pro: { name: 'Pro', features: FAMILY_PRO } },
    organizationsOf: (user) => ({ [eve.id]: [7], [root.id]: [7], [ada.id]: [8] }[user.id] || []),
    organizationExists: (id) => [7, 8].includes(id),
  });
  const free = { plan: { id: 'free', name: 'Free' }, ends: null, features: FAMILY_FREE, unlimited: false };
  assert.deepEqual(e.ofOrganization(7), free, 'no grant: the default plan');
  assert.deepEqual(e.of(null, { organizationId: 7 }).features, { 'routines.max': null, 'history.days': null, live: true },
    'what nobody asking got before: the declared defaults, no limits at all');

  // Neither a member's own Pro nor the instance admin's "no limits" reaches the family's plan.
  e.grant({ subjectId: eve.id, plan: 'pro', source: 'admin' });
  assert.equal(e.of(eve).plan.id, 'pro');
  assert.equal(e.of(root, { organizationId: 7 }).unlimited, true);
  e.grant({ subjectType: 'organization', subjectId: 8, plan: 'pro', source: 'paddle', externalRef: 'sub_8' });
  assert.deepEqual(e.ofOrganization(7), free, 'nor another family’s');
  assert.equal(e.ofOrganization(8).plan.id, 'pro');

  // A trial: Pro until its end, and then Free, nothing kept from it but what cutoff counts.
  e.grant({ subjectType: 'organization', subjectId: 7, plan: 'pro', source: 'trial', endsAt: at(14) });
  const trialEnds = at(14);
  assert.deepEqual(e.ofOrganization(7), { plan: { id: 'pro', name: 'Pro' }, ends: trialEnds, features: FAMILY_PRO, unlimited: false });
  assert.equal(e.cutoffOrganization(7, 'history.days'), null, 'nothing goes while Pro lasts');
  now += 15 * DAY;
  assert.deepEqual(e.ofOrganization(7), free, 'the trial is over');
  assert.equal(e.cutoffOrganization(7, 'history.days'), null, 'Free’s 7 days count from the trial’s end');
  assert.equal(e.cutoff(eve, 'history.days'), null, 'Eve’s own Pro keeps hers');
  now += 7 * DAY;
  assert.equal(e.cutoffOrganization(7, 'history.days'), new Date(now - 7 * DAY).toISOString(), 'then what is older than 7 days goes');
  assert.equal(e.cutoff(eve, 'history.days'), null, 'a member’s own plan never says when the family’s things go');
  assert.throws(() => e.cutoffOrganization(7, 'live'), /cutoffOrganization: "live" is not a limit/);
  assert.throws(() => e.cutoffOrganization(7, 'teleport'), /Unknown feature/);

  // Bought: the subscription's Pro, which ends with its period; a lapsed trial changes nothing of it.
  e.grant({ subjectType: 'organization', subjectId: 7, plan: 'pro', source: 'paddle', externalRef: 'sub_7', endsAt: at(368) });
  assert.deepEqual([e.ofOrganization(7).plan.id, e.ofOrganization(7).ends], ['pro', at(368)]);
  assert.equal(e.cutoffOrganization(7, 'history.days'), null);

  // A group that isn't there, or was archived with its grants: the default plan, never an error.
  e.grant({ subjectType: 'organization', subjectId: 9, plan: 'pro', source: 'paddle', externalRef: 'sub_9' });
  assert.deepEqual(e.ofOrganization(9), free, 'archived');
  assert.equal(e.cutoffOrganization(9, 'history.days'), new Date(now - 7 * DAY).toISOString());
  for (const nobody of [99, null, undefined, 0, -7, 7.5, true, '', 'seven']) assert.deepEqual(e.ofOrganization(nobody), free, String(nobody));
  assert.equal(e.ofOrganization('7').plan.id, 'pro', 'the digits of a route’s parameter');

  // Left out, organizationExists checks nothing: every id's grants count (createSuite gives one).
  const unchecked = createEntitlements({ database, appId: 'demo', features: FAMILY_FEATURES, plansJson: '', clock: () => now,
    plans: { free: { name: 'Free', features: FAMILY_FREE }, pro: { name: 'Pro', features: FAMILY_PRO } } });
  assert.equal(unchecked.ofOrganization(9).plan.id, 'pro');

  // A group that isn't there, whose Pro ended yesterday: its days count from now, not from that end,
  // since nothing it held counts any more.
  e.grant({ subjectType: 'organization', subjectId: 10, plan: 'pro', source: 'paddle', externalRef: 'sub_10', endsAt: at(1) });
  now += 2 * DAY;
  assert.equal(e.cutoffOrganization(10, 'history.days'), new Date(now - 7 * DAY).toISOString());
  assert.equal(unchecked.cutoffOrganization(10, 'history.days'), null, 'where existence isn\'t checked, the ended Pro still keeps it');
});

test('of(person, { organizationId }) is unchanged by ofOrganization: the person’s, their groups’ and the one in context', (t) => {
  const database = setup(t);
  const e = createEntitlements({ database, appId: 'tasks', features: FEATURES, plans: PLANS, plansJson: '',
    organizationsOf: (user) => (user.id === 3 ? [7] : []), organizationExists: () => false });
  const eve = { id: 3, role: 'user' };
  e.grant({ subjectType: 'organization', subjectId: 7, plan: 'plus', source: 'stripe' });
  e.grant({ subjectType: 'organization', subjectId: 8, plan: 'pro', source: 'stripe' });
  e.grant({ subjectId: ada.id, feature: 'attachments', value: true, source: 'promo' });
  assert.equal(e.of(eve).plan.id, 'plus', 'a member of 7, even where organizationExists says no: of() never asks it');
  assert.equal(e.of(eve, { organizationId: 8 }).plan.id, 'pro', 'acting inside 8');
  assert.equal(e.of(ada, { organizationId: 7 }).plan.id, 'plus');
  assert.equal(e.of(ada, { organizationId: 7 }).features.attachments, true, 'with the person’s own grants');
  assert.equal(e.of(root, { organizationId: 7 }).unlimited, true);
  assert.deepEqual(e.of(null, { organizationId: 7 }).features, { 'lists.max': null, sharing: true, attachments: true, mcp: true });
});

test('the barriers: 402 with what the interface and the assistant need', (t) => {
  const database = setup(t);
  const e = createEntitlements({ database, appId: 'tasks', features: FEATURES, plans: PLANS, plansJson: '' });
  assert.throws(() => e.require(ada, 'attachments'),
    (err) => err instanceof HttpError && err.status === 402 && err.code === 'plan_feature'
      && err.extra.feature === 'attachments' && err.extra.plan === 'free');
  assert.throws(() => e.require(ada, 'lists.max', { current: 3 }),
    (err) => err.code === 'plan_limit' && err.extra.limit === 3 && err.extra.current === 3);
  e.require(ada, 'lists.max', { current: 2 });
  e.require(ada, 'sharing');
  assert.throws(() => e.can(ada, 'teleport'), /Unknown feature/);
  assert.equal(e.allows(ada, { name: 'list_lists' }), true, 'tools without a feature are always allowed');
  assert.equal(e.allows(ada, { name: 'list_lists', feature: 'mcp' }),
    'The Free plan does not include using the app from an assistant.');
  assert.equal(e.allows(root, { name: 'list_lists', feature: 'mcp' }), true);
});

test('the admin sets a plan: the previous admin grant ends, a subscription is left alone', (t) => {
  const database = setup(t);
  const e = createEntitlements({ database, appId: 'tasks', features: FEATURES, plans: PLANS, plansJson: '' });
  e.grant({ subjectId: 1, plan: 'plus', source: 'stripe', externalRef: 'sub_2' });
  e.setPlan(1, 'pro', { endsAt: '2099-01-01T00:00:00Z' });
  e.setPlan(1, 'plus');
  const active = e.grantsOf('user', 1).filter((g) => !g.revoked_at);
  assert.deepEqual(active.map((g) => [g.plan, g.source]).sort(), [['plus', 'admin'], ['plus', 'stripe']]);
  e.setPlan(1, null);
  assert.equal(e.grantsOf('user', 1).filter((g) => !g.revoked_at && g.source === 'admin').length, 0);
  assert.throws(() => e.setPlan(1, 'gold'), (err) => err.code === 'plan_unknown');
});

test('sourceOf: the default plan never passes for a grant, even when it is the same plan', (t) => {
  const database = setup(t);
  const now = Date.parse('2026-10-21T09:00:00Z');
  const at = (days) => new Date(now + days * DAY).toISOString();
  // DEFAULT_PLAN=pro: everyone reads Pro, and nobody has it of their own.
  const e = createEntitlements({ database, appId: 'tasks', features: FEATURES, plans: PLANS, plansJson: '',
    defaultPlanOverride: 'pro', clock: () => now, organizationsOf: (user) => (user.id === 3 ? [7] : []) });
  assert.equal(e.of(ada).plan.id, 'pro');
  assert.deepEqual(e.sourceOf(ada), { kind: 'default' });
  assert.deepEqual(e.sourceOf(root), { kind: 'unlimited' });
  // A lower plan given under a higher default leaves the default shown, and it says so.
  e.setPlan(ada.id, 'plus', { note: 'beta' });
  assert.deepEqual(e.sourceOf(ada), { kind: 'default' });

  // The admin's Pro, for good and with its reason: the same plan, now given.
  e.setPlan(ada.id, 'pro', { note: 'founder' });
  assert.deepEqual(e.sourceOf(ada), { kind: 'admin', ends: null, note: 'founder' });
  e.setPlan(ada.id, 'pro', { endsAt: at(30) });
  assert.deepEqual(e.sourceOf(ada), { kind: 'admin', ends: at(30), note: null });
  // Two grants of one plan: the one that keeps it longest.
  e.grant({ subjectId: ada.id, plan: 'pro', source: 'paddle', externalRef: 'sub_1', endsAt: at(60) });
  assert.deepEqual(e.sourceOf(ada), { kind: 'subscription', provider: 'paddle', ends: at(60), note: null });

  // A group's subscription covers a member: where it is paid, and that it is the group's.
  const eve = { id: 3, role: 'user' };
  e.grant({ subjectType: 'organization', subjectId: 7, plan: 'pro', source: 'stripe', externalRef: 'sub_7' });
  assert.deepEqual(e.sourceOf(eve), { kind: 'subscription', provider: 'stripe', ends: null, note: null, organization_id: 7 });
  // Taking the plan back returns to the default, and says so again.
  e.setPlan(ada.id, null);
  e.revoke({ source: 'paddle', externalRef: 'sub_1' });
  assert.deepEqual(e.sourceOf(ada), { kind: 'default' });
  assert.deepEqual(Object.keys(e.of(ada)), ['plan', 'ends', 'features', 'unlimited'], 'of() keeps its shape');
});

test('plans moved in from the users table of an app (Tasks)', (t) => {
  const database = setup(t);
  database.run("UPDATE users SET plan = 'pro', plan_expires_at = '2099-12-31 23:59:59' WHERE id = 1");
  database.run("UPDATE users SET plan = 'plus' WHERE id = 3");
  assert.equal(database.tx(() => importUserPlans(database)), 2);
  const e = createEntitlements({ database, appId: 'tasks', features: FEATURES, plans: PLANS, plansJson: '' });
  assert.equal(e.of(ada).plan.id, 'pro');
  assert.equal(e.of(ada).ends, '2099-12-31T23:59:59.000Z');
  assert.equal(e.of({ id: 3, role: 'user' }).plan.id, 'plus');
});

test('the early access: its plan for everyone until its date, the default from then on, with nothing to change', (t) => {
  const database = setup(t);
  const clock = { now: Date.parse('2026-12-30T12:00:00Z') };
  const e = createEntitlements({
    database, appId: 'tasks', features: FEATURES, plans: PLANS, defaultPlan: 'free', plansJson: null, defaultPlanOverride: null,
    earlyAccess: { plan: 'pro', until: '2026-12-31T00:00:00.000Z' }, clock: () => clock.now,
  });
  assert.deepEqual(e.errors, []);
  assert.equal(e.of(ada).plan.id, 'pro', 'during the early access');
  assert.equal(e.of(ada).ends, null, 'the default plan, not a grant with an end');
  assert.equal(e.of(ada).features['lists.max'], null);
  assert.deepEqual(e.sourceOf(ada), { kind: 'default' });
  assert.equal(e.describe().defaultPlan, 'pro');
  clock.now = Date.parse('2026-12-31T00:00:00Z');
  assert.equal(e.of(ada).plan.id, 'free', 'from its date on, the default again');
  assert.equal(e.of(ada).features['lists.max'], 3);
  assert.equal(e.describe().defaultPlan, 'free');
  // A grant still counts over it, both before and after.
  e.setPlan(ada.id, 'plus', { endsAt: '2027-06-01T00:00:00Z' });
  assert.equal(e.of(ada).plan.id, 'plus');

  const wrong = createEntitlements({
    database, appId: 'tasks', features: FEATURES, plans: PLANS, plansJson: null, defaultPlanOverride: null,
    earlyAccess: { plan: 'gold', until: '2026-12-31T00:00:00.000Z' },
  });
  assert.match(wrong.errors.join(), /EARLY_ACCESS_PLAN: the plan "gold" is not in the catalog/);
});

test('the early access kept past its end: one grant each, never twice, and what Free drops counts from there', (t) => {
  const database = setup(t);
  const clock = { now: Date.parse('2026-11-26T10:00:00Z') };
  const features = { 'retention.days': { type: 'limit', default: null } };
  const plans = { free: { name: 'Free', features: { 'retention.days': 90 } }, pro: { name: 'Pro', features: { 'retention.days': null } } };
  const e = createEntitlements({
    database, appId: 'tasks', features, plans, plansJson: null, defaultPlanOverride: null,
    earlyAccess: { plan: 'pro', until: '2026-11-27T00:00:00.000Z' }, clock: () => clock.now,
  });
  const person = (id, created_at, role = 'user') => ({ id, role, created_at });
  const ada = person(1, '2026-10-01T09:00:00.000Z');
  const eve = person(3, '2026-11-20T09:00:00.000Z');
  const root = person(2, '2026-01-01T09:00:00.000Z', 'admin');
  const everyone = [ada, root, eve];
  const END = '2026-12-31T22:59:59.000Z';

  assert.deepEqual(e.earlyAccessState(everyone), { plan: 'pro', until: '2026-11-27T00:00:00.000Z', over: false, accounts: 2, kept: 0, left: 2 });
  assert.deepEqual(e.keepEarlyAccess(everyone, { endsAt: END, note: 'beta' }), { added: 2, moved: 0 });
  assert.deepEqual(e.grantsOf('user', root.id), [], 'the instance admin needs none');
  const [given] = e.grantsOf('user', ada.id);
  assert.deepEqual([given.plan, given.source, given.ends_at, given.note], ['pro', 'admin', END, 'beta']);
  assert.equal(e.earlyAccessState(everyone).left, 0);

  assert.deepEqual(e.keepEarlyAccess(everyone, { endsAt: END }), { added: 0, moved: 0 }, 'again: nothing');
  assert.equal(e.grantsOf('user', ada.id).length, 1);

  // An account taken off by hand stays off; one that joined since gets it, the next time.
  e.revoke({ id: e.grantsOf('user', eve.id)[0].id });
  const late = person(4, '2026-11-26T23:00:00.000Z');
  assert.deepEqual(e.keepEarlyAccess([...everyone, late], { endsAt: END }), { added: 1, moved: 0 });
  assert.equal(e.grantsOf('user', eve.id).length, 1, 'never a second one');

  // Another date moves those still standing, and only them.
  assert.deepEqual(e.keepEarlyAccess([...everyone, late], { endsAt: '2027-01-15T22:59:59.000Z' }), { added: 0, moved: 2 });
  assert.equal(e.grantsOf('user', eve.id)[0].ends_at, END, 'not the one taken off');
  assert.deepEqual(e.keepEarlyAccess([...everyone, late], { endsAt: END }), { added: 0, moved: 2 });

  // Never an end that doesn't reach past the early access.
  assert.throws(() => e.keepEarlyAccess(everyone, { endsAt: '2026-11-26T23:00:00.000Z' }), (err) => err.code === 'field_invalid' && err.extra?.field === 'ends_at');
  assert.throws(() => e.keepEarlyAccess(everyone, { endsAt: 'soon' }), (err) => err.code === 'field_invalid');

  // The early access over: whoever has the grant keeps the plan, whoever joins after it is on Free and is never given one.
  clock.now = Date.parse('2026-11-27T10:00:00Z');
  const fresh = person(5, '2026-11-27T09:00:00.000Z');
  assert.equal(e.of(ada).plan.id, 'pro');
  assert.equal(e.of(fresh).plan.id, 'free');
  assert.deepEqual(e.keepEarlyAccess([...everyone, late, fresh], { endsAt: END }), { added: 0, moved: 0 });
  assert.deepEqual(e.grantsOf('user', fresh.id), []);
  assert.equal(e.earlyAccessState(everyone).over, true);

  // The grant over: nothing goes for those 90 days; after them, what is older.
  assert.equal(e.cutoff(ada, 'retention.days'), null, 'Pro: nothing goes');
  clock.now = Date.parse('2027-01-01T00:00:00Z');
  assert.equal(e.of(ada).plan.id, 'free');
  assert.equal(e.cutoff(ada, 'retention.days'), null, 'the first day on Free');
  clock.now = Date.parse('2027-03-31T22:00:00Z');
  assert.equal(e.cutoff(ada, 'retention.days'), null, 'the last day of the 90');
  clock.now = Date.parse('2027-04-01T00:00:00Z');
  assert.equal(e.cutoff(ada, 'retention.days'), new Date(clock.now - 90 * DAY).toISOString());

  const none = createEntitlements({ database, appId: 'tasks', features, plans, plansJson: null, defaultPlanOverride: null });
  assert.equal(none.earlyAccessState(everyone), null);
  assert.throws(() => none.keepEarlyAccess(everyone, { endsAt: END }), (err) => err.status === 404);
});

test('an account that goes takes what its limits counted with it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-usage-gone-'));
  const suite = createSuite({
    config: { app: { id: 'tasks', name: 'Tasks' }, features: pick(COMMON_FEATURES, ['mcp.calls_per_week']) },
    env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', PLANS: 'cronum-work' }, log: () => {}, exitOnError: false,
  });
  t.after(() => { suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const ana = suite.accounts.create({ username: 'ana' });
  const bob = suite.accounts.create({ username: 'bob' });
  for (const who of [ana, bob, ana]) suite.entitlements.countWeekly(who, 'mcp.calls_per_week');
  const rows = (user) => suite.database.get('SELECT COUNT(*) AS n FROM entitlement_usage WHERE user_id = ?', user.id).n;
  assert.deepEqual([rows(ana), rows(bob)], [1, 1]);
  suite.accounts.remove(ana.id);
  assert.deepEqual([rows(ana), rows(bob)], [0, 1], 'only hers');
});
