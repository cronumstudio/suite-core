/**
 * Confirmed addresses (accounts.js): an address has one confirmed owner, and only that owner counts.
 * An address merely typed into a profile neither blocks its owner, nor tells whether it has an
 * account, nor links its owner's sign-ins at a provider to whoever typed it. Then the first
 * administrator's ADMIN_EMAIL, confirmed (app.js ensureAdmin), and why a provider's sign-in was
 * refused, as the log says it (oidc.js).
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
import { createSuite, createApp } from '../app.js';
import { resolveConfig } from '../config.js';

const quiet = { log: () => {} };

function accountsOf(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-confirmed-'));
  const database = openDatabase({ dataDir: dir, name: 'test' });
  t.after(() => { database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  migrate(database, SUITE_MIGRATIONS, { scope: 'suite', ...quiet });
  return { database, accounts: createAccounts({ database }) };
}

test('an address someone only typed in neither blocks its owner nor says it has an account', (t) => {
  const { accounts } = accountsOf(t);
  const mallory = accounts.create({ username: 'mallory', password: 'mallory-password' });
  const victim = accounts.create({ username: 'victim', password: 'victim-password' });

  accounts.update(mallory.id, { email: 'victim@example.com' });
  const owned = accounts.update(victim.id, { email: 'Victim@example.com' });
  assert.equal(owned.email, 'victim@example.com', 'the owner adds their own address all the same');

  // Confirmed by its owner (an admin vouching for it here), it is taken from whoever only typed it.
  accounts.update(victim.id, { emailVerified: true });
  assert.equal(accounts.byId(mallory.id).email, null);
  assert.ok(accounts.byId(victim.id).email_verified_at);

  // From then on it is refused to anyone else, and can't be confirmed for another account.
  assert.throws(() => accounts.update(mallory.id, { email: 'victim@example.com' }), { code: 'email_taken' });
  const other = accounts.create({ username: 'other', password: 'other-password', email: 'victim@example.com' });
  assert.throws(() => accounts.update(other.id, { emailVerified: true }), { code: 'email_taken' });
  assert.equal(accounts.confirmedHolder('VICTIM@example.com').id, victim.id);
  assert.equal(accounts.confirmedHolder('victim@example.com', victim.id), null);
});

test('a provider’s sign-in is linked only to an account that confirmed the address, or one with no password here', (t) => {
  const { accounts } = accountsOf(t);
  accounts.create({ username: 'root', password: 'root-password', role: 'admin' });
  const mallory = accounts.create({ username: 'mallory', password: 'mallory-password' });
  accounts.update(mallory.id, { email: 'boss@example.com' });
  const signIn = (subject, email, options = {}) => accounts.fromIdentity(
    { provider: 'oidc:idp.example', subject, email, emailVerified: true }, { adminEmail: 'boss@example.com', signup: 'admin', ...options });

  // The admin email: the first administrator, never the account that typed the address in.
  const boss = signIn('sub-boss', 'boss@example.com');
  assert.notEqual(boss.id, mallory.id);
  assert.equal(boss.username, 'root');
  assert.equal(accounts.byId(mallory.id).email, null, 'confirmed by the provider: taken from the one who typed it');

  // Anyone else's typed address: a new account (with sign-up open), not the squatter's.
  const eve = accounts.create({ username: 'eve', password: 'eve-password' });
  accounts.update(eve.id, { email: 'zoe@example.com' });
  const zoe = signIn('sub-zoe', 'zoe@example.com', { signup: 'open' });
  assert.notEqual(zoe.id, eve.id);

  // An account the admin made for someone, with no password here, is still theirs to take.
  const made = accounts.create({ username: 'carl', email: 'carl@example.com' });
  assert.equal(signIn('sub-carl', 'carl@example.com').id, made.id);
  // So is one whose address was confirmed here.
  const dana = accounts.create({ username: 'dana', password: 'dana-password', email: 'dana@example.com', emailVerified: true });
  assert.equal(signIn('sub-dana', 'dana@example.com').id, dana.id);
});

test('why a provider’s sign-in was kept out: no verified email, linked under another id, or no account', (t) => {
  const { accounts } = accountsOf(t);
  const options = { adminEmail: 'boss@example.com', signup: 'admin' };
  const reason = (identity) => {
    try {
      accounts.fromIdentity({ provider: 'oidc:idp.example', ...identity }, options);
    } catch (err) {
      assert.equal(err.code, 'signup_closed');
      return err.reason;
    }
    return 'let in';
  };
  assert.equal(reason({ subject: 'a', email: 'boss@example.com', emailVerified: false }), 'email_not_verified');
  assert.equal(reason({ subject: 'b', email: 'nobody@example.com', emailVerified: true }), 'no_account');
  const zoe = accounts.create({ username: 'zoe', email: 'zoe@example.com' });
  accounts.linkIdentity(zoe.id, 'oidc:idp.example', 'old-sub', { email: 'zoe@example.com' });
  assert.equal(reason({ subject: 'new-sub', email: 'zoe@example.com', emailVerified: true }), 'linked_under_another_subject');
});

test('OIDC with SIGNUP=invite: said at the start that it works as admin', () => {
  const product = { app: { id: 'demo', name: 'Demo', port: 3999 } };
  const env = { AUTH_PROVIDER: 'oidc', SIGNUP: 'invite', OIDC_ISSUER: 'https://idp.example', OIDC_CLIENT_ID: 'demo', BASE_URL: 'https://demo.example' };
  const said = (config) => config.warnings.some((line) => line.includes('SIGNUP is "invite"') && line.includes('AUTH_PROVIDER=oidc'));
  const config = resolveConfig(product, env);
  assert.ok(said(config), config.warnings.join('\n'));
  assert.ok(!said(resolveConfig(product, { ...env, AUTH_PROVIDER: 'local' })), 'with local accounts invitations are made');
});

/* ------------------------------- the first administrator ------------------------------ */

async function start(t, dir, env) {
  const lines = [];
  const suite = createSuite({
    config: { app: { id: 'demo', name: 'Demo', port: 3999, languages: ['en'] } },
    env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', ...env },
    log: (line) => lines.push(String(line)), exitOnError: false,
  });
  const app = createApp({ suite, version: '1.0.0', handleSignals: false, log: () => {} });
  const server = await app.listen();
  const stop = async () => { await app.close(); suite.database.close(); };
  return { suite, lines, stop, base: `http://127.0.0.1:${server.address().port}` };
}

test('ADMIN_EMAIL is confirmed for the first administrator, so a forgotten password reaches it', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-seeded-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ADMIN_PASSWORD: 'root-password-1', ADMIN_EMAIL: 'Root@example.com', MAIL_PROVIDER: 'log' };

  const first = await start(t, dir, env);
  const admin = first.suite.accounts.byUsername('admin');
  assert.equal(admin.email, 'root@example.com');
  assert.ok(admin.email_verified_at, 'whoever runs the server vouches for it');
  const forgot = await fetch(`${first.base}/api/auth/forgot`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ login: 'root@example.com' }),
  });
  assert.equal(forgot.status, 200);
  assert.ok(first.lines.some((line) => line.includes('[mail] to root@example.com')), 'the link is sent');

  // An install whose admin was made before, unconfirmed: confirmed at its next start, once.
  first.suite.database.run('UPDATE users SET email_verified_at = NULL WHERE id = ?', admin.id);
  first.suite.database.run("DELETE FROM app_meta WHERE key = 'suite.admin_email_confirmed'");
  const other = first.suite.accounts.create({ username: 'other', password: 'other-password', email: 'other@example.com' });
  await first.stop();
  const second = await start(t, dir, env);
  assert.ok(second.suite.accounts.byId(admin.id).email_verified_at);
  assert.ok(!second.suite.accounts.byId(other.id).email_verified_at, 'nobody else’s');
  // Without mail, the accounts left unconfirmed are said at the start.
  assert.ok(second.lines.some((line) => line.includes('1 account has an email nobody confirmed')), second.lines.join('\n'));
  // Taken back later by an administrator, it stays so.
  second.suite.accounts.update(admin.id, { emailVerified: false });
  await second.stop();
  const third = await start(t, dir, env);
  assert.equal(third.suite.accounts.byId(admin.id).email_verified_at, null);
  await third.stop();
});
