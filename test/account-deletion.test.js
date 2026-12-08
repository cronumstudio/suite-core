/**
 * Someone deleting their own account (account-deletion.js): asked from
 * Settings with the password (and the code), disabled at once and gone after
 * the install's days; signing in before then offers it back; the sweep deletes
 * it with every hook, and at the providers only where the install says so.
 * Over real HTTP, then the service on its own with providers that fail.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSuite, createApp } from '../app.js';
import { createAccountDeletion, deletionTicket, readDeletionTicket } from '../account-deletion.js';
import { createAccounts, usersSchema, accountDeletionSchema } from '../accounts.js';
import { openDatabase } from '../db.js';
import { totp, base32Decode } from '../two-factor.js';

const PRODUCT = {
  app: { id: 'demo', name: 'Demo', port: 3999, languages: ['en', 'es'] },
  accounts: { minPasswordLength: 8 },
};
const DAY = 24 * 60 * 60 * 1000;

async function serve(t, { product = PRODUCT, hooks = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-deletion-'));
  const suite = createSuite({
    config: product, hooks, log: () => {}, exitOnError: false,
    env: { DATA_DIR: dir, PORT: '0', ADMIN_PASSWORD: 'root-password', BASE_URL: 'http://127.0.0.1' },
    migrations: [{ version: 1, name: 'notes', up: (d) => d.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, text TEXT)') }],
  });
  const app = createApp({ suite, version: '1.0.0', handleSignals: false, log: () => {} });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  /** A browser: its own cookie. */
  const browser = () => {
    let cookie = '';
    return async (method, pathname, body) => {
      const res = await fetch(base + pathname, {
        method, redirect: 'manual',
        headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const set = (res.headers.getSetCookie?.() || []).find((c) => c.startsWith('demo_sid='));
      if (set) cookie = set.split(';')[0];
      return { status: res.status, data: await res.json().catch(() => null) };
    };
  };
  return { suite, browser };
}

test('deleting one’s own account: asked again, disabled at once, offered back, gone after its days', async (t) => {
  const removed = [];
  const { suite, browser } = await serve(t, { hooks: { onUserRemoved: (id) => removed.push(id) } });
  const ana = suite.accounts.create({ username: 'ana', displayName: 'Ana', password: 'ana-password', email: 'ana@example.com' });
  suite.database.run('INSERT INTO notes (user_id, text) VALUES (?, ?)', ana.id, 'mine');
  suite.tokens.create(ana.id, { name: 'Claude' });
  suite.database.run("INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, 'https://push.example/ana', 'k', 'a')", ana.id);

  const anaTab = browser();
  const phone = browser();
  assert.equal((await anaTab('POST', '/api/auth/login', { username: 'ana', password: 'ana-password' })).status, 200);
  assert.equal((await phone('POST', '/api/auth/login', { username: 'ana', password: 'ana-password' })).status, 200);
  assert.equal((await anaTab('GET', '/api/auth/config')).data.deletion_days, 30, 'the sign-in screen and Settings know the days');

  // Asked again: the word's confirmation, and the password of an account that has one here.
  assert.equal((await anaTab('POST', '/api/me/deletion', { password: 'ana-password' })).data.error, 'confirm_required');
  assert.equal((await anaTab('POST', '/api/me/deletion', { confirm: true, password: 'nope' })).data.error, 'wrong_password');
  assert.ok(suite.accounts.byId(ana.id).disabled_at == null, 'nothing happened yet');

  const before = Date.now();
  const asked = await anaTab('POST', '/api/me/deletion', { confirm: true, password: 'ana-password' });
  assert.equal(asked.status, 200);
  const when = Date.parse(asked.data.delete_after);
  assert.ok(when >= before + 30 * DAY - 1000 && when <= Date.now() + 30 * DAY + 1000, 'thirty days from now');
  const row = suite.accounts.byId(ana.id);
  assert.ok(row.disabled_at && row.delete_after, 'disabled, with the day it goes');
  assert.equal((await anaTab('GET', '/api/auth/me')).data.user, null, 'this browser is out');
  assert.equal((await phone('GET', '/api/auth/me')).data.user, null, 'and every other device');
  assert.equal(suite.database.get('SELECT COUNT(*) AS n FROM push_subscriptions WHERE user_id = ?', ana.id).n, 0,
    'no browser keeps getting its notices while it waits');
  assert.equal(suite.database.get('SELECT COUNT(*) AS n FROM notes WHERE user_id = ?', ana.id).n, 1, 'the data waits with it');
  const audit = suite.audit.list({ action: 'account.deletion' });
  assert.equal(audit[0].action, 'account.deletion.request');

  // The admin panel says when it goes.
  assert.equal(suite.accounts.publicUser(row).delete_after, new Date(when).toISOString());

  // Signing in again: no session, the offer to take it back.
  const back = browser();
  assert.equal((await back('POST', '/api/auth/login', { username: 'ana', password: 'wrong' })).data.error, 'bad_credentials',
    'a wrong password says nothing of it');
  const offer = await back('POST', '/api/auth/login', { username: 'ana', password: 'ana-password' });
  assert.equal(offer.data.deletion_pending, true);
  assert.equal(offer.data.delete_after, new Date(when).toISOString());
  assert.equal(offer.data.user, undefined);
  assert.equal((await back('GET', '/api/auth/me')).data.user, null);
  assert.equal((await back('POST', '/api/auth/restore', { ticket: `${offer.data.ticket}x` })).data.error, 'ticket_invalid');
  const restored = await back('POST', '/api/auth/restore', { ticket: offer.data.ticket });
  assert.equal(restored.data.user.username, 'ana');
  assert.equal((await back('GET', '/api/auth/me')).data.user.username, 'ana', 'signed in, as it was');
  assert.equal(suite.accounts.byId(ana.id).disabled_at, null);
  assert.equal(suite.accounts.byId(ana.id).delete_after, null);
  assert.equal((await back('POST', '/api/auth/restore', { ticket: offer.data.ticket })).data.error, 'ticket_invalid',
    'a ticket takes back an account waiting, once');

  // Asked again, and this time the days go by.
  await back('POST', '/api/me/deletion', { confirm: true, password: 'ana-password' });
  assert.equal(await suite.deletion.sweep(), 0, 'nothing is due yet');
  suite.database.run("UPDATE users SET delete_after = '2020-01-01T00:00:00.000Z' WHERE id = ?", ana.id);
  assert.equal(await suite.deletion.sweep(), 1);
  assert.equal(suite.accounts.byId(ana.id), null, 'gone');
  assert.deepEqual(removed, [ana.id], 'with every hook, as when the admin deletes it');
  assert.equal(suite.database.get('SELECT COUNT(*) AS n FROM notes').n, 0);
  assert.equal(suite.database.get('SELECT COUNT(*) AS n FROM api_tokens').n, 0);
  const gone = suite.audit.list({ action: 'account.delete' })[0];
  assert.deepEqual([gone.actor_user_id, gone.target_id, gone.meta], [null, String(ana.id), { requested: true }]);
  assert.equal((await back('POST', '/api/auth/login', { username: 'ana', password: 'ana-password' })).data.error, 'bad_credentials');
});

test('the last administrator can’t delete their account; the admin enabling one takes the deletion back', async (t) => {
  const { suite, browser } = await serve(t);
  const root = browser();
  await root('POST', '/api/auth/login', { username: 'admin', password: 'root-password' });
  assert.equal((await root('POST', '/api/me/deletion', { confirm: true, password: 'root-password' })).data.error, 'last_admin');
  assert.equal((await root('GET', '/api/auth/me')).data.user.username, 'admin', 'and stays signed in');

  const ben = suite.accounts.create({ username: 'ben', displayName: 'Ben', password: 'ben-password' });
  suite.accounts.requestDeletion(ben.id, { days: 30 });
  assert.equal((await root('GET', '/api/admin/users')).data.users.find((u) => u.id === ben.id).delete_after != null, true);
  await root('PATCH', `/api/admin/users/${ben.id}`, { disabled: false });
  const after = suite.accounts.byId(ben.id);
  assert.deepEqual([after.disabled_at, after.delete_after], [null, null]);
  // An account the admin disabled is not offered back: only one its owner asked to delete.
  suite.accounts.update(ben.id, { disabled: true });
  assert.equal((await browser()('POST', '/api/auth/login', { username: 'ben', password: 'ben-password' })).data.error, 'bad_credentials');
});

test('with a second step, the code too: to ask, and before the offer to take it back', async (t) => {
  const { suite, browser } = await serve(t);
  const cleo = suite.accounts.create({ username: 'cleo', displayName: 'Cleo', password: 'cleo-password' });
  const { secret } = suite.twoFactor.begin(cleo);
  const codeAt = (offset) => totp(base32Decode(secret), Math.floor(Date.now() / 30000) + offset);
  // A code from the app works once: the recovery codes do the rest.
  const recovery = suite.twoFactor.enable(cleo.id, codeAt(0));
  const tab = browser();
  const first = await tab('POST', '/api/auth/login', { username: 'cleo', password: 'cleo-password' });
  await tab('POST', '/api/auth/login/code', { challenge: first.data.challenge, code: codeAt(1) });
  assert.equal((await tab('POST', '/api/me/deletion', { confirm: true, password: 'cleo-password' })).data.error, 'code_invalid');
  assert.equal((await tab('POST', '/api/me/deletion', { confirm: true, password: 'cleo-password', code: recovery[0] })).status, 200);

  const back = browser();
  const again = await back('POST', '/api/auth/login', { username: 'cleo', password: 'cleo-password' });
  assert.equal(again.data.two_factor_required, true, 'the password alone doesn’t say it is waiting');
  const offer = await back('POST', '/api/auth/login/code', { challenge: again.data.challenge, code: recovery[1] });
  assert.equal(offer.data.deletion_pending, true);
  assert.equal((await back('POST', '/api/auth/restore', { ticket: offer.data.ticket })).data.user.username, 'cleo');
});

test('tickets: signed, for one account, for a quarter of an hour', () => {
  const sign = (v) => `sig(${v})`.replace(/[^\w]/g, '');
  const now = Date.parse('2026-10-09T10:00:00Z');
  const ticket = deletionTicket(sign, 7, () => now);
  assert.equal(readDeletionTicket(sign, ticket, () => now + 14 * 60 * 1000), 7);
  assert.throws(() => readDeletionTicket(sign, ticket, () => now + 16 * 60 * 1000), { code: 'ticket_expired' });
  assert.throws(() => readDeletionTicket(sign, ticket.replace(/^7\./, '8.'), () => now), { code: 'ticket_invalid' });
  assert.throws(() => readDeletionTicket(sign, 'nonsense', () => now), { code: 'ticket_invalid' });
});

test('at the providers only where the install says so; one that can’t be reached keeps the account for the next sweep', async () => {
  const database = openDatabase({ path: ':memory:' });
  usersSchema(database);
  accountDeletionSchema(database);
  let now = Date.parse('2026-10-09T10:00:00Z');
  const accounts = createAccounts({ database, clock: () => now });
  const calls = [];
  const billing = {
    enabled: true,
    stopRenewals: async (id) => { calls.push(['stop', id]); },
    keepRenewals: async (id) => { calls.push(['keep', id]); },
    endSubscriptions: async (id) => { calls.push(['end', id]); throw new Error('Paddle is down'); },
  };
  let idpDown = true;
  const idp = { deleteIdentity: async (id) => { calls.push(['identity', id]); if (idpDown) throw new Error('WorkOS does not answer'); } };
  const lines = [];
  const make = (more = {}) => createAccountDeletion({
    accounts, sign: (v) => v.length.toString(36), days: 30, idp, billing, clock: () => now, log: (l) => lines.push(l), ...more,
  });

  // Where other apps share the provider's accounts: here only.
  const shared = make();
  const dan = accounts.create({ username: 'dan', displayName: 'Dan' });
  await shared.request(dan);
  now += 31 * DAY;
  assert.equal(await shared.sweep(), 1);
  assert.deepEqual(calls, [], 'neither the subscriptions nor the identity are touched');

  // An install that bills alone, with apps that share its logins (Cronum Work): the subscriptions only.
  const billsAlone = make({ endSubscriptions: true });
  const fay = accounts.create({ username: 'fay', displayName: 'Fay' });
  await billsAlone.request(fay);
  assert.deepEqual(calls, [['stop', fay.id]], 'the subscriptions stop renewing when they ask');
  idpDown = false;
  now += 31 * DAY;
  assert.equal(await billsAlone.sweep(), 1);
  assert.equal(accounts.byId(fay.id), null);
  assert.deepEqual(calls.map(([what]) => what), ['stop', 'end'], 'their subscriptions end; the identity stays');
  calls.length = 0;
  idpDown = true;

  // Taken back, the subscriptions renew again; asked again, a subscription that can't be ended
  // doesn't keep the account.
  const eve = accounts.create({ username: 'eve', displayName: 'Eve' });
  await billsAlone.request(eve);
  assert.deepEqual(calls, [['stop', eve.id]], 'the subscriptions stop renewing when they ask');
  await billsAlone.restore(billsAlone.ticketFor(eve.id));
  assert.deepEqual(calls.at(-1), ['keep', eve.id], 'and renew again when they come back');
  await billsAlone.request(eve);
  now += 31 * DAY;
  assert.equal(await billsAlone.sweep(), 1);
  assert.equal(accounts.byId(eve.id), null);
  assert.deepEqual(calls.filter(([what]) => what !== 'stop' && what !== 'keep').map(([what]) => what),
    ['end'], 'a subscription that can’t be ended doesn’t keep the account');
  database.close();
});

test('a subscription that never stopped renewing keeps the account a week while the provider fails, then it goes all the same', async () => {
  const database = openDatabase({ path: ':memory:' });
  usersSchema(database);
  accountDeletionSchema(database);
  let now = Date.parse('2026-10-09T10:00:00Z');
  const accounts = createAccounts({ database, clock: () => now });
  let down = true;
  let stopped = false;
  const calls = [];
  const billing = {
    enabled: true,
    stopRenewals: async () => { calls.push('stop'); if (down) throw new Error('Paddle is down'); stopped = true; },
    keepRenewals: async () => {},
    endSubscriptions: async () => { calls.push('end'); if (down) throw new Error('Paddle is down'); },
    stillRenews: () => !stopped,
  };
  const lines = [];
  const deletion = createAccountDeletion({
    accounts, sign: (v) => v.length.toString(36), days: 30, billing, endSubscriptions: true,
    clock: () => now, log: (l) => lines.push(l),
  });
  const gil = accounts.create({ username: 'gil', displayName: 'Gil' });
  await deletion.request(gil);
  now += 31 * DAY;
  assert.equal(await deletion.sweep(), 0, 'it would go on charging an account no longer here');
  assert.ok(accounts.byId(gil.id), 'kept for the next sweep');
  assert.ok(lines.some((l) => l.includes(`#${gil.id}`) && l.includes('next sweep')));
  now += 5 * DAY;
  assert.equal(await deletion.sweep(), 0, 'still within the week past its day');
  now += 2 * DAY;
  assert.equal(await deletion.sweep(), 1, 'a week on, the deletion they asked for wins');
  assert.equal(accounts.byId(gil.id), null);
  assert.ok(lines.some((l) => l.includes(`#${gil.id}`) && l.includes('may still renew')), 'said loud');

  // One whose renewals were stopped when asked goes at once even if the end fails: it only lapses.
  down = false;
  const hal = accounts.create({ username: 'hal', displayName: 'Hal' });
  await deletion.request(hal);
  down = true;
  now += 31 * DAY;
  assert.equal(await deletion.sweep(), 1);
  assert.equal(accounts.byId(hal.id), null);
});

test('the sweep’s log says how many subscriptions ended with the account, never which', async () => {
  const database = openDatabase({ path: ':memory:' });
  usersSchema(database);
  accountDeletionSchema(database);
  let now = Date.parse('2026-11-11T10:00:00Z');
  const accounts = createAccounts({ database, clock: () => now });
  const recorded = [];
  const ida = accounts.create({ username: 'ida', displayName: 'Ida' });
  const jo = accounts.create({ username: 'jo', displayName: 'Jo' });
  const billing = { enabled: true, stopRenewals: async () => 1, keepRenewals: async () => 0, endSubscriptions: async (id) => (id === ida.id ? 2 : 0) };
  const deletion = createAccountDeletion({
    accounts, sign: (v) => v.length.toString(36), days: 30, billing, endSubscriptions: true,
    audit: { record: (entry) => recorded.push(entry) }, clock: () => now, log: () => {},
  });
  await deletion.request(ida);
  await deletion.request(jo);
  now += 31 * DAY;
  assert.equal(await deletion.sweep(), 2);
  assert.deepEqual(recorded.filter((e) => e.action === 'account.delete').map((e) => [e.targetId, e.meta]),
    [[ida.id, { requested: true, subscriptions_ended: 2 }], [jo.id, { requested: true }]]);
  database.close();
});

test('a ticket can’t be made from a copy of the database: the session secret kept there doesn’t sign it', async (t) => {
  const { suite, browser } = await serve(t);
  const ada = suite.accounts.create({ username: 'ada', displayName: 'Ada', password: 'ada-password' });
  suite.accounts.requestDeletion(ada.id);
  // What a copy of the database holds when SESSION_SECRET isn't set: the secret the sessions sign with.
  const kept = suite.database.getMeta('session_secret');
  assert.ok(kept, 'the generated secret is in app_meta');
  const forged = deletionTicket(suite.sessions.sign, ada.id);
  const tab = browser();
  assert.equal((await tab('POST', '/api/auth/restore', { ticket: forged })).data.error, 'ticket_invalid');
  assert.ok(suite.accounts.byId(ada.id).delete_after, 'still waiting to be deleted, and nobody signed in');
  assert.equal((await tab('GET', '/api/auth/me')).data.user, null);
  // Its owner, signing in, still gets one that works.
  const offer = await tab('POST', '/api/auth/login', { username: 'ada', password: 'ada-password' });
  assert.equal((await tab('POST', '/api/auth/restore', { ticket: offer.data.ticket })).data.user.username, 'ada');
});
