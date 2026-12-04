/**
 * Signing in with an OpenID Connect provider: a fake one on localhost (discovery,
 * keys, tokens, userinfo, sign-out) and an app made with createSuite() and
 * createApp(), used over real HTTP.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createSuite, createApp } from '../app.js';
import { createOidcClient, OidcUnavailable } from '../oidc.js';

const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const ec = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = (key, kid) => ({ ...key.export({ format: 'jwk' }), kid, use: 'sig' });

function sign(claims, { alg = 'RS256', kid = alg === 'ES256' ? 'e1' : 'k1', key } = {}) {
  const head = Buffer.from(JSON.stringify({ alg, kid, typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
  const input = Buffer.from(`${head}.${body}`);
  const signature = alg === 'ES256'
    ? crypto.sign('sha256', input, { key: key || ec.privateKey, dsaEncoding: 'ieee-p1363' })
    : crypto.sign('RSA-SHA256', input, key || rsa.privateKey);
  return `${head}.${body}.${signature.toString('base64url')}`;
}

/** The fake provider: what it will say about whoever signs in next, by code. */
async function startProvider(t) {
  const codes = new Map();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    for await (const chunk of req) body += chunk;
    const json = (status, data) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: P, authorization_endpoint: `${P}/authorize`, token_endpoint: `${P}/token`, jwks_uri: `${P}/jwks`,
        userinfo_endpoint: `${P}/userinfo`, end_session_endpoint: `${P}/logout`,
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
      });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [jwk(rsa.publicKey, 'k1'), jwk(ec.publicKey, 'e1')] });
    if (url.pathname === '/token') {
      const form = new URLSearchParams(body);
      const expected = `Basic ${Buffer.from('demo-client:demo-secret').toString('base64')}`;
      const entry = codes.get(form.get('code'));
      const challenge = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
      if (req.headers.authorization !== expected || !entry || entry.challenge !== challenge
        || entry.redirect !== form.get('redirect_uri')) return json(400, { error: 'invalid_grant' });
      codes.delete(form.get('code'));
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: P, aud: 'demo-client', sub: entry.sub, iat: now, exp: now + 300, nonce: entry.nonce,
        ...entry.claims, ...entry.override,
      };
      return json(200, { id_token: sign(claims, entry.signing), access_token: `at_${entry.sub}`, token_type: 'Bearer' });
    }
    if (url.pathname === '/userinfo') {
      const sub = String(req.headers.authorization || '').replace('Bearer at_', '');
      return json(200, { sub, ...(USERINFO[sub] || {}) });
    }
    return json(404, {});
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const P = `http://127.0.0.1:${server.address().port}`;
  t.after(() => server.close());
  return { P, codes };
}

const USERINFO = { 'u-ivy': { email: 'ivy@example.com', email_verified: true, name: 'Ivy' } };

test('OIDC: sign-in, accounts linked by verified email, tokens checked, sign-out', async (t) => {
  const { P, codes } = await startProvider(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-oidc-'));
  const suite = createSuite({
    config: { app: { id: 'demo', name: 'Demo', languages: ['en', 'es'] } },
    env: {
      DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', AUTH_PROVIDER: 'oidc', SIGNUP: 'open', ADMIN_EMAIL: 'ada@example.com',
      OIDC_ISSUER: `${P}/`, OIDC_CLIENT_ID: 'demo-client', OIDC_CLIENT_SECRET: 'demo-secret', OIDC_NAME: 'Authentik',
    },
    log: () => {}, exitOnError: false,
  });
  const app = createApp({ suite, handleSignals: false, log: () => {} });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;

  // The device connect page's "another account" asks the provider to sign in again; nothing else does.
  const login = async (search) => new URL((await fetch(`${base}/auth/login${search}`, { redirect: 'manual' })).headers.get('location'));
  assert.equal((await login('?prompt=login')).searchParams.get('prompt'), 'login');
  assert.equal((await login('')).searchParams.has('prompt'), false);
  assert.equal((await login('?prompt=none')).searchParams.has('prompt'), false);

  const signIn = async (claims, { returnTo = null, override = {}, signing = {}, state = null } = {}) => {
    const out = await fetch(`${base}/auth/login${returnTo ? `?return=${encodeURIComponent(returnTo)}` : ''}`, { redirect: 'manual' });
    const target = new URL(out.headers.get('location'));
    const cookie = out.headers.get('set-cookie').split(';')[0];
    const code = `c-${crypto.randomUUID()}`;
    codes.set(code, {
      sub: claims.sub, claims, override, signing, nonce: target.searchParams.get('nonce'),
      challenge: target.searchParams.get('code_challenge'), redirect: target.searchParams.get('redirect_uri'),
    });
    const back = await fetch(`${base}/auth/callback?code=${code}&state=${state ?? target.searchParams.get('state')}`,
      { redirect: 'manual', headers: { Cookie: cookie } });
    const session = (back.headers.getSetCookie?.() || []).find((c) => c.startsWith('demo_sid='))?.split(';')[0] || null;
    return { out, target, cookie, back, location: back.headers.get('location'), session };
  };
  const api = async (method, pathname, session, body) => {
    const res = await fetch(base + pathname, {
      method, headers: { ...(session ? { Cookie: session } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  // Beside it, what Settings › About says of the code (about.js, test/about.test.js).
  const { about, signup_url: signupUrl, ...authConfig } = (await api('GET', '/api/auth/config')).data;
  assert.deepEqual(authConfig, {
    provider: 'oidc', name: 'Authentik', signup: null, mail: false, password_min: null, two_factor: false, deletion_days: 30,
    app: { id: 'demo', name: 'Demo', languages: ['en', 'es'], modules: { organizations: false, billing: false, data: false, mcp: false } },
  });
  assert.deepEqual([typeof about.source, signupUrl], ['string', null]);
  assert.equal((await api('POST', '/api/auth/login', null, { username: 'x', password: 'y' })).data.error, 'password_login_disabled');

  // Going to the provider: PKCE, a state and a nonce.
  const ada = await signIn({ sub: 'u-ada', email: 'Ada@Example.com', email_verified: true, name: 'Ada Lovelace', preferred_username: 'ada' });
  assert.equal(ada.target.origin + ada.target.pathname, `${P}/authorize`);
  assert.equal(ada.target.searchParams.get('client_id'), 'demo-client');
  assert.equal(ada.target.searchParams.get('redirect_uri'), `http://127.0.0.1/auth/callback`);
  assert.equal(ada.target.searchParams.get('scope'), 'openid email profile');
  assert.equal(ada.target.searchParams.get('code_challenge_method'), 'S256');
  assert.match(ada.out.headers.get('set-cookie'), /HttpOnly/);
  assert.match(ada.out.headers.get('set-cookie'), /Path=\/auth/);

  // Back: an account, administrator because of ADMIN_EMAIL, and a session.
  assert.equal(ada.location, '/');
  const me = (await api('GET', '/api/auth/me', ada.session)).data.user;
  assert.equal(me.username, 'ada');
  assert.equal(me.display_name, 'Ada Lovelace');
  assert.equal(me.role, 'admin');
  assert.equal(me.email, 'ada@example.com');
  const again = await signIn({ sub: 'u-ada', email: 'ada@example.com', email_verified: true });
  assert.equal((await api('GET', '/api/auth/me', again.session)).data.user.id, me.id, 'the same account every time');
  // In the log with where it came from, as a password's sign-in is.
  const logins = suite.audit.list({ actorId: me.id, action: 'auth.login', exact: true });
  assert.equal(logins.length, 2);
  assert.deepEqual(logins[0].meta, { provider: 'oidc' });
  assert.match(logins[0].ip, /127\.0\.0\.1/);

  // Someone the admin had created before: linked by their verified email.
  const bob = suite.accounts.create({ username: 'bob', email: 'bob@example.com' });
  const bobIn = await signIn({ sub: 'u-bob', email: 'bob@example.com', email_verified: true, name: 'Bob' });
  assert.equal((await api('GET', '/api/auth/me', bobIn.session)).data.user.id, bob.id);
  assert.deepEqual(suite.accounts.identitiesOf(bob.id).map((i) => i.provider), [`oidc:${new URL(P).host}`]);

  // An unverified email takes nobody's account.
  const eve = await signIn({ sub: 'u-eve', email: 'bob@example.com', email_verified: false, preferred_username: 'eve' });
  const eveUser = (await api('GET', '/api/auth/me', eve.session)).data.user;
  assert.notEqual(eveUser.id, bob.id);
  assert.equal(eveUser.email, null);
  assert.equal(eveUser.username, 'eve');

  // ES256 tokens too; and an email only the userinfo endpoint gives.
  const dan = await signIn({ sub: 'u-dan', email: 'dan@example.com', email_verified: true }, { signing: { alg: 'ES256' } });
  assert.equal((await api('GET', '/api/auth/me', dan.session)).data.user.email, 'dan@example.com');
  const ivy = await signIn({ sub: 'u-ivy' });
  assert.equal((await api('GET', '/api/auth/me', ivy.session)).data.user.email, 'ivy@example.com');

  // Whatever doesn't add up, nobody gets in.
  for (const [what, options] of Object.entries({
    'another nonce': { override: { nonce: 'replayed' } },
    'another audience': { override: { aud: 'another-client' } },
    'another issuer': { override: { iss: 'https://evil.example' } },
    expired: { override: { exp: Math.floor(Date.now() / 1000) - 600 } },
    'a key it doesn’t publish': { signing: { key: stranger.privateKey } },
    'a state from elsewhere': { state: 'made-up' },
  })) {
    const attempt = await signIn({ sub: 'u-mal', email: 'mal@example.com', email_verified: true }, options);
    assert.equal(attempt.location, '/?auth_error=failed', what);
    assert.equal(attempt.session, null, what);
  }
  assert.equal(suite.accounts.byIdentity(`oidc:${new URL(P).host}`, 'u-mal'), null);
  // A malformed state cookie is a failed sign-in, not a 500 that anyone could send.
  for (const broken of ['demo_oidc=%E0%A4%A', 'demo_oidc_abcdefgh=%E0%A4%A']) {
    const back = await fetch(`${base}/auth/callback?code=x&state=abcdefghijk`, { redirect: 'manual', headers: { Cookie: broken } });
    assert.equal(back.status, 302, broken);
    assert.equal(back.headers.get('location'), '/?auth_error=failed', broken);
  }
  // Each sign-in its own cookie, for 30 minutes.
  assert.match(ada.out.headers.getSetCookie()[0], /^demo_oidc_[\w-]{8}=[^;]+; Max-Age=1800; Path=\/auth/);

  // A disabled account stays out.
  suite.accounts.update(bob.id, { disabled: true });
  assert.equal((await signIn({ sub: 'u-bob', email: 'bob@example.com', email_verified: true })).location, '/?auth_error=disabled');
  suite.accounts.update(bob.id, { disabled: false });

  // Back where it started, but only within this app.
  assert.equal((await signIn({ sub: 'u-ada' }, { returnTo: '/oauth/authorize?x=1' })).location, '/oauth/authorize?x=1');
  assert.equal((await signIn({ sub: 'u-ada' }, { returnTo: 'https://evil.example/' })).location, '/');
  assert.equal((await signIn({ sub: 'u-ada' }, { returnTo: '//evil.example/' })).location, '/');

  // Signing out also closes the provider's session.
  const out = await api('POST', '/api/auth/logout', again.session);
  const logout = new URL(out.data.logout_url);
  assert.equal(logout.origin + logout.pathname, `${P}/logout`);
  assert.equal(logout.searchParams.get('client_id'), 'demo-client');
  assert.equal(logout.searchParams.get('post_logout_redirect_uri'), 'http://127.0.0.1/');

  // The built-in OAuth for the MCP: whoever isn't signed in is sent to the provider.
  const client = await (await fetch(`${base}/oauth/register`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_name: 'Client', redirect_uris: ['https://client.example/callback'], token_endpoint_auth_method: 'none' }),
  })).json();
  const query = new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: 'https://client.example/callback', state: 's1',
    code_challenge: crypto.createHash('sha256').update('v'.repeat(43)).digest('base64url'), code_challenge_method: 'S256',
    resource: 'http://127.0.0.1/mcp',
  });
  const consent = await (await fetch(`${base}/oauth/authorize?${query}`)).text();
  assert.match(consent, /Sign in with Authentik/);
  assert.match(consent, /href="\/auth\/login\?return=%2Foauth%2Fauthorize%3F/);
  assert.doesNotMatch(consent, /name="password"/, 'no password of its own');
  const signedIn = await (await fetch(`${base}/oauth/authorize?${query}`, { headers: { Cookie: ada.session } })).text();
  assert.match(signedIn, /@ada/, 'with a session, just the permission');
});

test('OIDC with SIGNUP=admin: only the admin email, accounts the admin made and invited addresses get in', async (t) => {
  const { P, codes } = await startProvider(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-oidc-closed-'));
  const lines = [];
  const suite = createSuite({
    config: { app: { id: 'demo', name: 'Demo', languages: ['en'] } },
    env: {
      DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', AUTH_PROVIDER: 'oidc', ADMIN_EMAIL: 'ada@example.com',
      OIDC_ISSUER: `${P}/`, OIDC_CLIENT_ID: 'demo-client', OIDC_CLIENT_SECRET: 'demo-secret',
    },
    log: (line) => lines.push(String(line)), exitOnError: false,
  });
  assert.equal(suite.config.accounts.signup, 'admin', 'the default');
  const app = createApp({ suite, handleSignals: false, log: () => {} });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const signIn = async (claims) => {
    const out = await fetch(`${base}/auth/login`, { redirect: 'manual' });
    const target = new URL(out.headers.get('location'));
    const code = `c-${crypto.randomUUID()}`;
    codes.set(code, {
      sub: claims.sub, claims, override: {}, signing: {}, nonce: target.searchParams.get('nonce'),
      challenge: target.searchParams.get('code_challenge'), redirect: target.searchParams.get('redirect_uri'),
    });
    const back = await fetch(`${base}/auth/callback?code=${code}&state=${target.searchParams.get('state')}`,
      { redirect: 'manual', headers: { Cookie: out.headers.get('set-cookie').split(';')[0] } });
    const session = (back.headers.getSetCookie?.() || []).find((c) => c.startsWith('demo_sid='))?.split(';')[0] || null;
    return { location: back.headers.get('location'), session };
  };
  const provider = `oidc:${new URL(P).host}`;
  const users = () => suite.database.get('SELECT COUNT(*) AS n FROM users').n;
  const invite = (email, { role = 'user', expires = '2999-01-01T00:00:00.000Z' } = {}) => suite.database.run(`INSERT INTO account_tokens
    (purpose, email, role, token_hash, created_at, expires_at) VALUES ('invite', ?, ?, ?, '2026-01-01T00:00:00.000Z', ?)`,
  email, role, crypto.randomUUID(), expires).lastInsertRowid;

  // The admin email gets the first account, an administrator.
  const ada = await signIn({ sub: 'u-ada', email: 'ada@example.com', email_verified: true });
  assert.equal(ada.location, '/');
  assert.equal(suite.accounts.byIdentity(provider, 'u-ada').role, 'admin');

  // Anyone else the provider lets in: no account, no session, and the sign-in page says why.
  const before = users();
  for (const claims of [
    { sub: 'u-mal', email: 'mal@example.com', email_verified: true },
    { sub: 'u-nil' },
    { sub: 'u-una', email: 'una@example.com', email_verified: false },
  ]) {
    const out = await signIn(claims);
    assert.deepEqual([out.location, out.session], ['/?auth_error=signup_closed', null], claims.sub);
    assert.equal(suite.accounts.byIdentity(provider, claims.sub), null, claims.sub);
  }
  assert.equal(users(), before);
  // The log says why: no account for that verified email, or no verified email at all.
  const refusals = lines.filter((line) => line.startsWith('[oidc] someone without an account'));
  assert.equal(refusals.length, 3);
  assert.match(refusals[0], /made by the administrator in \/admin/);
  assert.match(refusals[1], /email_verified/);
  assert.match(refusals[2], /email_verified/);

  // An account the admin made with an email: linked by it, as before.
  const bob = suite.accounts.create({ username: 'bob', email: 'bob@example.com' });
  const bobIn = await signIn({ sub: 'u-bob', email: 'bob@example.com', email_verified: true });
  assert.equal(bobIn.location, '/');
  assert.equal(suite.accounts.byIdentity(provider, 'u-bob').id, bob.id);

  // An invitation waiting for the address: an account with its role, and the invitation used up.
  const id = invite('cat@example.com', { role: 'admin' });
  assert.equal((await signIn({ sub: 'u-cat', email: 'cat@example.com', email_verified: false })).location, '/?auth_error=signup_closed',
    'only a verified email claims it');
  const cat = await signIn({ sub: 'u-cat', email: 'Cat@Example.com', email_verified: true });
  assert.equal(cat.location, '/');
  assert.equal(suite.accounts.byIdentity(provider, 'u-cat').role, 'admin');
  assert.ok(suite.database.get('SELECT used_at FROM account_tokens WHERE id = ?', id).used_at);
  assert.equal((await signIn({ sub: 'u-cat2', email: 'cat@example.com', email_verified: true })).location, '/?auth_error=signup_closed',
    'used once');
  // One that expired lets nobody in.
  invite('dee@example.com', { expires: '2020-01-01T00:00:00.000Z' });
  assert.equal((await signIn({ sub: 'u-dee', email: 'dee@example.com', email_verified: true })).location, '/?auth_error=signup_closed');
});

test('OIDC: a phone’s connect page that sent to the sign-in gets the browser straight back from the callback', async (t) => {
  const { P, codes } = await startProvider(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-oidc-connect-'));
  const BACK = 'com.example.work:/auth';
  const suite = createSuite({
    config: {
      app: { id: 'demo', name: 'Demo' }, modules: { devices: true },
      devices: { prefix: 'workdev_', redirectUris: [BACK], connectPage: true },
    },
    env: {
      DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', AUTH_PROVIDER: 'oidc', SIGNUP: 'open',
      OIDC_ISSUER: `${P}/`, OIDC_CLIENT_ID: 'demo-client', OIDC_CLIENT_SECRET: 'demo-secret',
    },
    log: () => {}, exitOnError: false,
  });
  const app = createApp({ suite, handleSignals: false, log: () => {} });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const ask = {
    code_challenge: crypto.createHash('sha256').update('v'.repeat(43)).digest('base64url'), state: 'st-1',
    redirect_uri: BACK, name: 'Ana’s phone', platform: 'android',
  };
  /** The connect page without a session, then the provider and its callback, with the cookies a browser would send. */
  const connectAndSignIn = async (sub, { returnTo = null, connect = true } = {}) => {
    let connectCookie = '';
    if (connect) {
      const page = await fetch(`${base}/devices/connect?${new URLSearchParams(ask)}`, { redirect: 'manual' });
      assert.equal(page.headers.get('location'), '/auth/login');
      connectCookie = page.headers.getSetCookie().find((c) => c.startsWith('demo_connect=')).split(';')[0];
      assert.match(page.headers.getSetCookie().join(), /demo_connect=.+; Max-Age=1800;/, 'thirty minutes to sign in');
    }
    const out = await fetch(`${base}/auth/login${returnTo ? `?return=${encodeURIComponent(returnTo)}` : ''}`, { redirect: 'manual' });
    const target = new URL(out.headers.get('location'));
    const code = `c-${crypto.randomUUID()}`;
    codes.set(code, {
      sub, claims: { sub, email: `${sub}@example.com`, email_verified: true }, override: {}, signing: {},
      nonce: target.searchParams.get('nonce'), challenge: target.searchParams.get('code_challenge'),
      redirect: target.searchParams.get('redirect_uri'),
    });
    const cookie = [out.headers.get('set-cookie').split(';')[0], connectCookie].filter(Boolean).join('; ');
    const back = await fetch(`${base}/auth/callback?code=${code}&state=${target.searchParams.get('state')}`,
      { redirect: 'manual', headers: { Cookie: cookie } });
    return { location: back.headers.get('location'), cookies: back.headers.getSetCookie() };
  };

  // Straight to the page with the request, never by `/`, where a service worker can answer instead.
  const back = await connectAndSignIn('u-ana');
  assert.match(back.location, /^\/devices\/connect\?code_challenge=/);
  assert.deepEqual(Object.fromEntries(new URL(back.location, base).searchParams), ask);
  assert.ok(back.cookies.some((c) => /^demo_connect=; Max-Age=0/.test(c)), 'the cookie cleared');
  assert.ok(back.cookies.some((c) => c.startsWith('demo_sid=')), 'signed in');
  // Without the cookie, `/` as always; a sign-in that began elsewhere goes back there, cookie or not.
  assert.equal((await connectAndSignIn('u-ana', { connect: false })).location, '/');
  const elsewhere = await connectAndSignIn('u-ana', { returnTo: '/oauth/authorize?x=1' });
  assert.equal(elsewhere.location, '/oauth/authorize?x=1');
  assert.ok(!elsewhere.cookies.some((c) => c.startsWith('demo_connect=')), 'the cookie left for later');
});

test('OIDC: where someone comes from rides with the sign-in to the account made at its end, in no cookie of its own', async (t) => {
  const { P, codes } = await startProvider(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-oidc-origins-'));
  const suite = createSuite({
    config: { app: { id: 'demo', name: 'Demo', languages: ['en'] }, modules: { origins: true } },
    env: {
      DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', AUTH_PROVIDER: 'oidc', SIGNUP: 'open', ADMIN_EMAIL: 'ada@example.com',
      OIDC_ISSUER: `${P}/`, OIDC_CLIENT_ID: 'demo-client', OIDC_CLIENT_SECRET: 'demo-secret',
    },
    log: () => {}, exitOnError: false,
  });
  const app = createApp({ suite, handleSignals: false, log: () => {} });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;

  /** A whole sign-in: `/auth/login<search>`, the provider, and back. → the cookies set on the way out, and the session. */
  const signIn = async (claims, search = '', headers = {}) => {
    const out = await fetch(`${base}/auth/login${search}`, { redirect: 'manual', headers });
    const target = new URL(out.headers.get('location'));
    const set = out.headers.getSetCookie();
    const code = `c-${crypto.randomUUID()}`;
    codes.set(code, {
      sub: claims.sub, claims, override: {}, signing: {}, nonce: target.searchParams.get('nonce'),
      challenge: target.searchParams.get('code_challenge'), redirect: target.searchParams.get('redirect_uri'),
    });
    const back = await fetch(`${base}/auth/callback?code=${code}&state=${target.searchParams.get('state')}`,
      { redirect: 'manual', headers: { Cookie: set.map((c) => c.split(';')[0]).join('; ') } });
    const session = (back.headers.getSetCookie?.() || []).find((c) => c.startsWith('demo_sid='))?.split(';')[0] || null;
    return { set, target, session, location: back.headers.get('location') };
  };
  const origin = (email) => {
    const row = suite.database.get(`SELECT o.src, o.referrer, o.entry FROM account_origins o JOIN users u ON u.id = o.user_id
      WHERE u.email = ?`, email);
    return row ? { ...row } : null;
  };

  // The admin first: a link's tag and the site before, as the website's links say them.
  const ada = await signIn({ sub: 'u-ada', email: 'ada@example.com', email_verified: true, name: 'Ada' },
    '?signup=1&src=Reddit-MCP&via=https%3A%2F%2Fwww.reddit.com%2Fr%2Fmcp%2F');
  assert.deepEqual(origin('ada@example.com'), { src: 'reddit-mcp', referrer: 'reddit.com', entry: 'web' });
  // The sign-in's cookie carries only what the sign-in needs: the origin waited on the server.
  assert.ok(ada.set.every((c) => c.split(';')[0].split('=')[1].split('.').length === 4), ada.set.join(' | '));
  // Nothing new is kept in the browser: the sign-in's own cookies and no other, and the provider is told nothing of it.
  assert.deepEqual(ada.set.map((c) => c.split('=')[0]).filter((name) => !name.startsWith('demo_oidc')), []);
  assert.ok(ada.set.every((c) => /HttpOnly/.test(c) && /Path=\/auth/.test(c) && /Max-Age=1800/.test(c)));
  assert.doesNotMatch(ada.target.href, /reddit/i);

  // The kit's sign-in sends the page it was on: its tag counts, and they go back to that page.
  const bob = await signIn({ sub: 'u-bob', email: 'bob@example.com', email_verified: true },
    `?via=news.ycombinator.com&return=${encodeURIComponent('/?settings=plan&ref=producthunt')}`);
  assert.deepEqual(origin('bob@example.com'), { src: 'producthunt', referrer: 'news.ycombinator.com', entry: 'web' });
  assert.equal(bob.location, '/?settings=plan&ref=producthunt');
  // Straight to the sign-in from another site: its domain from the request, never its page.
  await signIn({ sub: 'u-cat', email: 'cat@example.com', email_verified: true }, '?signup=1', { Referer: 'https://chatgpt.com/c/abc-123' });
  assert.deepEqual(origin('cat@example.com'), { src: null, referrer: 'chatgpt.com', entry: 'web' });
  // Nothing said: how the account was made, and no more. What is no tag is none.
  await signIn({ sub: 'u-dan', email: 'dan@example.com', email_verified: true }, '?src=%3Cscript%3E&via=not%20a%20site');
  assert.deepEqual(origin('dan@example.com'), { src: null, referrer: null, entry: 'web' });

  // Signing in again with another link changes nothing: the first origin stays.
  await signIn({ sub: 'u-ada', email: 'ada@example.com', email_verified: true }, '?src=later&via=example.org');
  assert.deepEqual(origin('ada@example.com'), { src: 'reddit-mcp', referrer: 'reddit.com', entry: 'web' });

  // The admin reads an account's origin; nobody else.
  const get = async (pathname, session) => {
    const res = await fetch(base + pathname, { headers: session ? { Cookie: session } : {} });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const bobId = suite.database.get("SELECT id FROM users WHERE email = 'bob@example.com'").id;
  const seen = (await get(`/api/admin/users/${bobId}/origin`, ada.session)).data;
  assert.deepEqual({ ...seen.origin, at: typeof seen.origin.at }, { src: 'producthunt', referrer: 'news.ycombinator.com', entry: 'web', at: 'string' });
  assert.deepEqual(seen.payments, []);
  assert.equal((await get(`/api/admin/users/${bobId}/origin`, bob.session)).status, 403);
  assert.equal((await get(`/api/admin/users/${bobId}/origin`)).status, 401);
  assert.equal((await get('/api/admin/users/999/origin', ada.session)).status, 404);
});

test('OIDC: an app that keeps no origins carries nothing with its sign-in and has no route for them', async (t) => {
  const { P, codes } = await startProvider(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-oidc-no-origins-'));
  const suite = createSuite({
    config: { app: { id: 'demo', name: 'Demo', languages: ['en'] } },
    env: {
      DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', AUTH_PROVIDER: 'oidc', SIGNUP: 'open', ADMIN_EMAIL: 'ada@example.com',
      OIDC_ISSUER: `${P}/`, OIDC_CLIENT_ID: 'demo-client', OIDC_CLIENT_SECRET: 'demo-secret',
    },
    log: () => {}, exitOnError: false,
  });
  const app = createApp({ suite, handleSignals: false, log: () => {} });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const out = await fetch(`${base}/auth/login?src=reddit-mcp&via=reddit.com`, { redirect: 'manual' });
  const target = new URL(out.headers.get('location'));
  const value = decodeURIComponent(out.headers.getSetCookie()[0].split(';')[0].split('=')[1]);
  assert.equal(value.split('.').length, 4, 'state, verifier, nonce and the way back: as before');
  const code = `c-${crypto.randomUUID()}`;
  codes.set(code, {
    sub: 'u-ada', claims: { sub: 'u-ada', email: 'ada@example.com', email_verified: true }, override: {}, signing: {},
    nonce: target.searchParams.get('nonce'), challenge: target.searchParams.get('code_challenge'), redirect: target.searchParams.get('redirect_uri'),
  });
  const back = await fetch(`${base}/auth/callback?code=${code}&state=${target.searchParams.get('state')}`,
    { redirect: 'manual', headers: { Cookie: out.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') } });
  const session = back.headers.getSetCookie().find((c) => c.startsWith('demo_sid=')).split(';')[0];
  assert.equal(suite.database.get('SELECT COUNT(*) AS n FROM account_origins').n, 0);
  assert.equal((await fetch(`${base}/api/admin/users/1/origin`, { headers: { Cookie: session } })).status, 404);
});

test('OIDC: a new account goes to the page of the terms before the app, and the box posted from the sign-in skips it', async (t) => {
  const { P, codes } = await startProvider(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-oidc-terms-'));
  const suite = createSuite({
    config: { app: { id: 'demo', name: 'Demo', languages: ['en'] } },
    env: {
      DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', AUTH_PROVIDER: 'oidc', SIGNUP: 'open',
      OIDC_ISSUER: `${P}/`, OIDC_CLIENT_ID: 'demo-client', OIDC_CLIENT_SECRET: 'demo-secret',
      TERMS_URL: 'https://example.com/terms', PRIVACY_URL: 'https://example.com/privacy', TERMS_VERSION: '2026-12-08',
    },
    log: () => {}, exitOnError: false,
  });
  const app = createApp({ suite, handleSignals: false, log: () => {} });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const signIn = async (sub, search, init = {}) => {
    const out = await fetch(`${base}/auth/login${search}`, { redirect: 'manual', ...init });
    const target = new URL(out.headers.get('location'));
    const code = `c-${crypto.randomUUID()}`;
    codes.set(code, {
      sub, claims: { sub, email: `${sub}@example.com`, email_verified: true }, override: {}, signing: {},
      nonce: target.searchParams.get('nonce'), challenge: target.searchParams.get('code_challenge'), redirect: target.searchParams.get('redirect_uri'),
    });
    const back = await fetch(`${base}/auth/callback?code=${code}&state=${target.searchParams.get('state')}`,
      { redirect: 'manual', headers: { Cookie: out.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') } });
    return back.headers.get('location');
  };
  const accepted = (sub) => suite.database.get('SELECT terms_version FROM users WHERE email = ?', `${sub}@example.com`).terms_version;
  assert.equal(await signIn('ivy', `?return=${encodeURIComponent('/lists/')}`), `/auth/terms?return=${encodeURIComponent('/lists/')}`);
  assert.equal(accepted('ivy'), null);
  const posted = await signIn('jo', '?return=%2Flists%2F', {
    method: 'POST', body: 'terms=1', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
  });
  assert.equal(posted, '/lists/');
  assert.equal(accepted('jo'), '2026-12-08');
});

test('OIDC: a provider that doesn’t answer, and a configuration that is missing', async () => {
  // A port that was just free: nothing listens there any more.
  const gone = http.createServer();
  await new Promise((resolve) => gone.listen(0, '127.0.0.1', resolve));
  const { port } = gone.address();
  await new Promise((resolve) => gone.close(resolve));
  const client = createOidcClient({ issuer: `http://127.0.0.1:${port}`, clientId: 'x' });
  // With the reason in the message: "fetch failed" alone leaves the log saying nothing.
  await assert.rejects(client.authorizationUrl({ redirectUri: 'x', state: 's', challenge: 'c', nonce: 'n' }),
    (err) => err instanceof OidcUnavailable && /ECONNREFUSED/.test(err.message));
  assert.deepEqual(createOidcClient({ issuer: '', clientId: '' }).missingConfig(), ['OIDC_ISSUER', 'OIDC_CLIENT_ID']);
});
