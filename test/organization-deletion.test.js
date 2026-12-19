/**
 * A group deleted for good from its routes (0.362.0): by an owner after their password, or by the
 * admin; the app's rows of it first, inside the deletion's transaction; never while it pays for a
 * subscription that would go on renewing.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSuite, createApp } from '../app.js';
import { registerBillingProvider } from '../providers.js';
import { ID, SECRET, fakeBilling, delivery } from './fake-provider.js';

// BILLING_PROVIDER=fakepay for createSuite. Each test file runs in a process of its own: it stays here.
registerBillingProvider(fakeBilling);

const DAY = 24 * 3600 * 1000;
const PRODUCTS = { 'desk-yearly': { plan: 'pro', kind: 'subscription', for: 'organization', price: 'price_desk_yearly' } };
const PLANS = { free: { name: 'Free', features: {} }, pro: { name: 'Pro', features: {} } };

/** A stand-in for the payment provider's API: what it was asked. */
async function providerApi(t) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      calls.push([req.method, req.url, body ? JSON.parse(body) : null]);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: { id: req.url.split('/')[2] } }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { calls, url: `http://127.0.0.1:${server.address().port}` };
}

/**
 * An app with groups (a kind it manages, `family`), plans and payments, a table of its own that
 * points at a group, and its hook that deletes those rows when `cleanUp` says so.
 */
async function serve(t, { billing = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-org-deletion-'));
  const api = await providerApi(t);
  const heard = [];
  const app$ = { cleanUp: true };
  let suite = null;
  suite = createSuite({
    config: {
      app: { id: 'demo', name: 'Demo', languages: ['en'] }, accounts: { minPasswordLength: 8 },
      modules: { organizations: true, billing: true }, organizations: { kinds: { family: { managed: true } } },
      plans: PLANS, products: PRODUCTS, billing,
    },
    env: {
      DATA_DIR: dir, PORT: '0', ADMIN_PASSWORD: 'root-password', BASE_URL: 'http://127.0.0.1',
      BILLING_PROVIDER: ID, FAKEPAY_SECRET: SECRET, FAKEPAY_API_BASE: api.url,
    },
    hooks: {
      onOrganizationDeleted: ({ organization, reason, by }) => {
        heard.push([organization.id, reason, by]);
        if (app$.cleanUp) suite.database.run('DELETE FROM desk_notes WHERE organization_id = ?', organization.id);
      },
    },
    log: () => {}, exitOnError: false,
  });
  // What the app keeps of a group, with no cascade: only its hook deletes it.
  suite.database.exec(`CREATE TABLE desk_notes (id INTEGER PRIMARY KEY,
    organization_id INTEGER NOT NULL REFERENCES organizations(id), body TEXT)`);
  const app = createApp({ suite, version: '1.0.0', handleSignals: false, log: () => {} });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;

  /** A browser signed in as `username`. */
  const as = async (username, password = `${username}-password`) => {
    let cookie = '';
    const call = async (method, pathname, body) => {
      const res = await fetch(base + pathname, {
        method, headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = (res.headers.getSetCookie?.() || []).find((c) => c.startsWith('demo_sid='));
      if (set) cookie = set.split(';')[0];
      return { status: res.status, data: await res.json().catch(() => null) };
    };
    assert.equal((await call('POST', '/api/auth/login', { username, password })).status, 200);
    return call;
  };
  const person = (username) => suite.accounts.create({ username, password: `${username}-password` });
  /** The provider's word about a group's subscription, signed, through the webhook. */
  const notify = async (id, organizationId, { sub = 'sub_01desk', status = 'active', ending = undefined } = {}) => {
    const { body, headers } = delivery({
      id, type: 'subscription', occurredAt: new Date().toISOString(), customer: `ctm_${sub}`,
      subject: { type: 'organization', id: organizationId }, ref: sub, product: 'desk-yearly', status,
      periodEnd: new Date(Date.now() + 365 * DAY).toISOString(), quantity: 3, ending,
    });
    const res = await fetch(`${base}/api/billing/webhook`, { method: 'POST', body, headers });
    return (await res.json()).outcomes;
  };
  /** Until `calls` requests reached the provider's stand-in, or a while. */
  const settle = async (calls) => {
    for (const until = Date.now() + 5000; api.calls.length < calls && Date.now() < until;) {
      await new Promise((resolve) => { setTimeout(resolve, 20); });
    }
  };
  const count = (sql, ...params) => Number(suite.database.get(sql, ...params).n);
  return { suite, as, person, notify, settle, count, heard, app$, api };
}

test('an owner deletes a group for good after their password: the app’s rows of it first, then its members, invitations and plan', async (t) => {
  const { suite, as, person, count, heard, app$ } = await serve(t);
  const [ada, bob, eve, dan] = ['ada', 'bob', 'eve', 'dan'].map(person);
  const desk = suite.organizations.create({ name: 'Desk', ownerId: ada.id });
  suite.organizations.addMember(desk.id, bob.id, 'admin');
  suite.organizations.addMember(desk.id, eve.id, 'member');
  suite.organizations.invite(desk.id, { role: 'member', invitedBy: ada.id });
  suite.entitlements.grant({ subjectType: 'organization', subjectId: desk.id, plan: 'pro', quantity: 5, source: 'admin' });
  suite.database.run("INSERT INTO desk_notes (organization_id, body) VALUES (?, 'a'), (?, 'b')", desk.id, desk.id);
  const left = () => ({
    members: count('SELECT COUNT(*) AS n FROM memberships WHERE organization_id = ?', desk.id),
    invitations: count('SELECT COUNT(*) AS n FROM invitations WHERE organization_id = ?', desk.id),
    grants: count("SELECT COUNT(*) AS n FROM entitlement_grants WHERE subject_type = 'organization' AND subject_id = ?", desk.id),
    notes: count('SELECT COUNT(*) AS n FROM desk_notes WHERE organization_id = ?', desk.id),
  });
  const whole = { members: 3, invitations: 1, grants: 1, notes: 2 };

  const adaWeb = await as('ada');
  const gone = (call, body) => call('DELETE', `/api/orgs/${desk.id}`, body);
  // Only an owner; who is not in it doesn't even see it.
  assert.deepEqual((await gone(await as('bob'), { confirm: true, password: 'bob-password' })).data, { error: 'organization_role' });
  assert.deepEqual((await gone(await as('eve'), { confirm: true, password: 'eve-password' })).data, { error: 'organization_role' });
  assert.equal((await gone(await as('dan'), { confirm: true, password: 'dan-password' })).status, 404);
  // Asked as deleting the account is: said, and the password again.
  assert.deepEqual((await gone(adaWeb)).data, { error: 'confirm_required' });
  assert.deepEqual((await gone(adaWeb, { confirm: true })).data, { error: 'wrong_password' });
  assert.deepEqual((await gone(adaWeb, { confirm: true, password: 'not-hers-at-all' })).data, { error: 'wrong_password' });
  assert.deepEqual(left(), whole);

  // The app's rows still point at the group: the deletion is undone whole, and says why.
  app$.cleanUp = false;
  const refused = await gone(adaWeb, { confirm: true, password: 'ada-password' });
  assert.deepEqual([refused.status, refused.data], [409, { error: 'organization_in_use' }]);
  assert.equal(suite.organizations.exists(desk.id), true);
  assert.deepEqual(left(), whole);

  // With the app's hook deleting them, everything goes, and every account stays.
  app$.cleanUp = true;
  assert.deepEqual((await gone(adaWeb, { confirm: true, password: 'ada-password' })).data, { ok: true });
  assert.equal(suite.organizations.exists(desk.id), false);
  assert.deepEqual(left(), { members: 0, invitations: 0, grants: 0, notes: 0 });
  assert.deepEqual(heard.at(-1), [desk.id, 'deleted', ada.id]);
  assert.ok([ada, bob, eve, dan].every((p) => suite.accounts.byId(p.id)));
  assert.equal((await (await as('bob'))('GET', `/api/orgs/${desk.id}`)).status, 404);
  const entry = suite.audit.list({ action: 'org.delete' })[0];
  assert.deepEqual([entry.actor_user_id, entry.target_id, entry.meta], [ada.id, String(desk.id), { kind: null, reason: 'deleted' }]);

  // A kind the app manages goes through the app's own screens.
  const home = suite.organizations.create({ name: 'Home', kind: 'family', ownerId: ada.id });
  const managed = await adaWeb('DELETE', `/api/orgs/${home.id}`, { confirm: true, password: 'ada-password' });
  assert.deepEqual([managed.status, managed.data], [403, { error: 'organization_managed', kind: 'family' }]);
  assert.equal(suite.organizations.exists(home.id), true);
});

test('the admin deletes a group from /admin › Groups, a kind the app manages too', async (t) => {
  const { suite, as, person, count, heard } = await serve(t);
  const ada = person('ada');
  const home = suite.organizations.create({ name: 'Home', kind: 'family', ownerId: ada.id });
  suite.database.run("INSERT INTO desk_notes (organization_id, body) VALUES (?, 'a')", home.id);
  const root = await as('admin', 'root-password');

  assert.equal((await (await as('ada'))('DELETE', `/api/admin/organizations/${home.id}`)).status, 403);
  assert.deepEqual((await root('DELETE', '/api/admin/organizations/999')).data, { error: 'organization_not_found' });
  assert.deepEqual((await root('DELETE', `/api/admin/organizations/${home.id}`)).data, { ok: true });
  assert.equal(suite.organizations.exists(home.id), false);
  assert.equal(count('SELECT COUNT(*) AS n FROM desk_notes'), 0);
  assert.deepEqual(heard, [[home.id, 'deleted', suite.accounts.byUsername('admin').id]]);
  assert.ok(suite.accounts.byId(ada.id), 'the owner’s account stays');
});

test('a group that pays for a subscription that renews waits for it to end; cancelled or stopped, it goes', async (t) => {
  const { suite, as, person, notify, settle, api } = await serve(t);
  const ada = person('ada');
  const adaWeb = await as('ada');
  const root = await as('admin', 'root-password');
  const gone = (desk) => adaWeb('DELETE', `/api/orgs/${desk.id}`, { confirm: true, password: 'ada-password' });

  // Paid, renewing: neither its owner nor the admin can delete it, and nothing was asked of the password.
  const desk = suite.organizations.create({ name: 'Desk', ownerId: ada.id });
  assert.deepEqual(await notify('evt_1', desk.id), ['granted']);
  assert.equal(suite.billing.organizationRenews(desk.id), true);
  const refused = await adaWeb('DELETE', `/api/orgs/${desk.id}`);
  assert.deepEqual([refused.status, refused.data], [409, { error: 'organization_paying' }]);
  assert.deepEqual((await root('DELETE', `/api/admin/organizations/${desk.id}`)).data, { error: 'organization_paying' });
  assert.equal(suite.organizations.exists(desk.id), true);

  // The payer cancelled it for the period's end at the provider: it renews no more, so it goes.
  await notify('evt_2', desk.id, { ending: true });
  assert.equal(suite.billing.organizationRenews(desk.id), false);
  assert.deepEqual((await gone(desk)).data, { ok: true });

  // The app stopped another one's renewal: it goes too.
  const team = suite.organizations.create({ name: 'Team', ownerId: ada.id });
  await notify('evt_3', team.id, { sub: 'sub_01team' });
  assert.deepEqual((await gone(team)).data, { error: 'organization_paying' });
  await suite.billing.stopOrganization(team.id);
  await settle(1);
  assert.equal(suite.billing.organizationRenews(team.id), false);
  assert.deepEqual((await root('DELETE', `/api/admin/organizations/${team.id}`)).data, { ok: true });
  assert.deepEqual(api.calls, [['POST', '/subscriptions/sub_01team/cancel', { at: 'period_end' }]]);

  // One ended for good doesn't renew either.
  const club = suite.organizations.create({ name: 'Club', ownerId: ada.id });
  await notify('evt_4', club.id, { sub: 'sub_01club' });
  await notify('evt_5', club.id, { sub: 'sub_01club', status: 'canceled' });
  assert.deepEqual((await gone(club)).data, { ok: true });
});

test('where a deleted group’s renewals stop, a paying group goes at once and its subscription is stopped', async (t) => {
  const { suite, as, person, notify, settle, api } = await serve(t, { billing: { stopOnOrganizationDeleted: true } });
  const ada = person('ada');
  const desk = suite.organizations.create({ name: 'Desk', ownerId: ada.id });
  await notify('evt_1', desk.id);
  const answer = await (await as('ada'))('DELETE', `/api/orgs/${desk.id}`, { confirm: true, password: 'ada-password' });
  assert.deepEqual(answer.data, { ok: true });
  await settle(1);
  assert.deepEqual(api.calls, [['POST', '/subscriptions/sub_01desk/cancel', { at: 'period_end' }]]);
});
