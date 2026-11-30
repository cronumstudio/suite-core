/**
 * An app on the suite: the configuration checked as a whole, and a small app
 * made with createSuite() and createApp(), used over real HTTP.
 *
 *   npm test
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './remote-provider.js';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { resolveConfig } from '../config.js';
import { createSuite, createApp, SuiteConfigError, healthOf } from '../app.js';
import { openDatabase } from '../db.js';
import { fakeWorkos } from '../tools/test-kit.mjs';

const PRODUCT = {
  app: { id: 'demo', name: 'Demo', port: 3999, languages: ['en', 'es'], color: '#3A4660' },
  accounts: { minPasswordLength: 8 },
  features: { 'notes.max': { type: 'limit', default: null, label: 'more notes' } },
};

test('the configuration: defaults, the environment, and every mistake named', () => {
  const plain = resolveConfig(PRODUCT, { DATA_DIR: '/data' });
  assert.deepEqual(plain.errors, []);
  assert.equal(plain.install.baseUrl, 'http://localhost:3999');
  assert.equal(plain.install.dbPath, path.join('/data', 'demo.db'));
  assert.equal(plain.sessions.cookieName, 'demo_sid');
  assert.equal(plain.tokens.prefix, 'mcp_');
  assert.equal(plain.install.trustProxy, 'false', 'no proxy is trusted unless someone says so');
  assert.equal(plain.install.secureCookies, false);
  assert.equal(plain.install.mcpOAuth, true);
  assert.deepEqual(plain.modules, { oauth: true, mcp: true, admin: true, organizations: false, billing: false, live: false, push: false, uploads: false, devices: false, notices: false, adminMcp: false, origins: false, metrics: false });
  assert.deepEqual(plain.devices, { prefix: null, redirectUris: [], idleDays: 90 }, 'no phone connects unless the app says how');

  const hosted = resolveConfig({ ...PRODUCT, trustProxy: true }, {
    BASE_URL: 'https://demo.example/', PORT: '8080', AUTH_PROVIDER: 'workos',
    WORKOS_API_KEY: 'sk', WORKOS_CLIENT_ID: 'client', WORKOS_AUTHKIT_DOMAIN: 'auth.example', HOT_RELOAD: 'true',
    NODE_ENV: 'production',
  });
  assert.deepEqual(hosted.errors, []);
  assert.equal(hosted.install.baseUrl, 'https://demo.example');
  assert.equal(hosted.install.port, 8080);
  assert.equal(hosted.install.secureCookies, true, 'HTTPS means secure cookies');
  assert.equal(hosted.install.trustProxy, 'true', 'the product’s default when TRUST_PROXY is unset');
  assert.equal(hosted.install.mcpOAuth, false, 'with WorkOS, AuthKit is the authorization server');
  assert.equal(hosted.install.hotReload, true);
  // Without an audience, a token AuthKit issued for another app of the environment would open this MCP.
  // Nor would anyone administer it without ADMIN_EMAIL (audit work-srv-10).
  assert.deepEqual(hosted.warnings, [
    'ADMIN_EMAIL is not set: with AUTH_PROVIDER=workos it is the verified address that administers, and without it nobody who signs in becomes an administrator',
    'WORKOS_MCP_AUDIENCE is not set: MCP tokens issued for another app of the same WorkOS environment are accepted here. Set it to https://demo.example/mcp, with that resource in WorkOS',
  ]);
  const bound = resolveConfig(PRODUCT, {
    BASE_URL: 'https://demo.example', AUTH_PROVIDER: 'workos', WORKOS_API_KEY: 'sk', WORKOS_CLIENT_ID: 'client',
    WORKOS_AUTHKIT_DOMAIN: 'auth.example', WORKOS_MCP_AUDIENCE: 'https://demo.example/mcp', ADMIN_EMAIL: 'admin@demo.example',
  });
  assert.deepEqual(bound.warnings, [], 'with the audience and the admin set nothing is said');
  assert.equal(resolveConfig({ ...PRODUCT, trustProxy: true }, { TRUST_PROXY: '' }).install.trustProxy, 'true',
    'an empty TRUST_PROXY, as compose passes it, leaves the product’s default');

  // An old name is not an alias: it would keep the install on it forever without anyone knowing.
  const oldNames = resolveConfig(PRODUCT, {
    PUBLIC_URL: 'https://legacy.example', PUERTO: '8080', PORT_HOST: '8080', RECARGA_EN_CALIENTE: 'true',
  });
  assert.deepEqual(oldNames.errors, [
    'RECARGA_EN_CALIENTE is no longer read: rename it to HOT_RELOAD',
    'PORT_HOST is no longer read: rename it to HOST_PORT',
    'PUERTO is no longer read: rename it to HOST_PORT',
    'PUBLIC_URL is no longer read: rename it to BASE_URL',
  ]);
  assert.equal(oldNames.install.baseUrl, 'http://localhost:3999', 'PUBLIC_URL does not set the address');
  assert.equal(oldNames.install.hotReload, false);
  const leftOver = resolveConfig(PRODUCT, { BASE_URL: 'https://new.example', PUBLIC_URL: 'https://old.example' });
  assert.deepEqual(leftOver.errors, ['PUBLIC_URL is no longer read: rename it to BASE_URL'], 'even next to the new one');
  assert.deepEqual(resolveConfig(PRODUCT, { PUBLIC_URL: '' }).errors, [], 'an empty one, as compose passes it, is nothing');

  // In production, a missing address would half-work on a localhost guess.
  assert.deepEqual(resolveConfig(PRODUCT, { NODE_ENV: 'production' }).errors,
    ['BASE_URL is required in production: the public address, e.g. https://app.example.com']);

  const wrong = resolveConfig({
    app: { id: 'Demo App', languages: ['es', 'xx'] }, modules: { organisations: true, mcp: 'yes' },
    accounts: { signup: 'public', minPasswordLength: 4 }, sessions: { cookieName: 'Demo SID' }, plan: {},
  }, { AUTH_PROVIDER: 'workos', BILLING_PROVIDER: 'stripe', PORT: 'eighty' });
  const said = wrong.errors.join('\n');
  for (const piece of ['"plan" is not a setting', 'app.id', 'xx not among', 'English goes first',
    'modules.organisations is not a module', 'modules.mcp must be true or false', 'accounts.signup "public": use admin, invite or open',
    'minPasswordLength', 'sessions.cookieName', 'PORT "eighty"', 'these are missing: WORKOS_API_KEY',
    'BILLING_PROVIDER is set, but this app has modules.billing off']) {
    assert.ok(said.includes(piece), `names: ${piece}\n${said}`);
  }
  assert.equal(plain.app.color, '#3A4660');
  assert.equal(plain.app.icon, '/icons/favicon.svg', 'the icon every app publishes');
  assert.equal(resolveConfig({ app: { id: 'demo' } }, {}).app.color, null, 'no colour: the page keeps ink');
  for (const [app, piece] of [
    [{ color: '3A4660' }, 'app.color'], [{ color: '#3A466' }, 'app.color'], [{ color: 'navy' }, 'app.color'],
    [{ icon: 'icons/favicon.svg' }, 'app.icon'], [{ icon: '//cdn.example/icon.svg' }, 'app.icon'],
    [{ icon: 'https://cdn.example/icon.svg' }, 'app.icon'], [{ icon: '/icons/a"b.svg' }, 'app.icon'],
  ]) {
    const said = resolveConfig({ ...PRODUCT, app: { ...PRODUCT.app, ...app } }, {}).errors.join('\n');
    assert.ok(said.includes(piece), `${JSON.stringify(app)} is refused: ${said}`);
  }
  assert.deepEqual(resolveConfig({ ...PRODUCT, app: { ...PRODUCT.app, icon: '/icons/favicon.svg?v=2' } }, {}).errors, []);
  const unknownProvider = resolveConfig(PRODUCT, { AUTH_PROVIDER: 'ldap' });
  assert.equal(unknownProvider.install.authProvider, 'local');
  assert.match(unknownProvider.warnings[0], /AUTH_PROVIDER="ldap" is not known/);
  const billing = resolveConfig({ ...PRODUCT, modules: { billing: true } }, { BILLING_PROVIDER: 'remote', BILLING_SECRET: 'short' });
  assert.match(billing.errors.join(), /BILLING_SECRET/);
});

test('app.accent: the accent’s steps for the pages the suite draws, checked, and written after the colour', async () => {
  const { appStyle } = await import('../brand.js');
  const accent = { light: '#2B3550', dark: '#A4B0CC', onDark: '#10131A' };
  const given = resolveConfig({ ...PRODUCT, app: { ...PRODUCT.app, accent } }, {});
  assert.deepEqual(given.errors, []);
  assert.deepEqual(given.app.accent, accent);
  assert.notEqual(given.app.accent, accent, 'a copy of its own');
  assert.equal(resolveConfig(PRODUCT, {}).app.accent, null, 'none unless the app gives it');
  for (const [value, message] of [
    ['navy', 'app.accent: an object ({ light, on, dark, onDark }), each a colour as #RRGGBB'],
    [{ lite: '#000000' }, 'app.accent.lite is not a setting (light, on, dark, onDark)'],
    [{ dark: '#ABC' }, 'app.accent.dark: a colour as #RRGGBB'],
  ]) {
    assert.deepEqual(resolveConfig({ ...PRODUCT, app: { ...PRODUCT.app, accent: value } }, {}).errors, [message], JSON.stringify(value));
  }
  assert.deepEqual(resolveConfig({ ...PRODUCT, app: { id: 'demo', name: 'Demo', accent } }, {}).errors,
    ['app.accent needs app.color: the pages the suite draws write them together']);

  // Without an accent the attribute is exactly what it was; with one, its steps follow the colour.
  assert.equal(appStyle('#3A4660'), ' style="--app: #3A4660; --app-on: #FFFFFF"');
  assert.equal(appStyle('#3A4660', accent),
    ' style="--app: #3A4660; --app-on: #FFFFFF; --app-accent: #2B3550; --app-accent-dark: #A4B0CC; --app-on-dark: #10131A"');
  assert.equal(appStyle('#3A4660', { on: '#16130E' }), ' style="--app: #3A4660; --app-on: #16130E"', 'the text on the colour, given');
  assert.equal(appStyle('#3A4660', { light: '"><script>', dark: 'red' }), ' style="--app: #3A4660; --app-on: #FFFFFF"',
    'only colours as #RRGGBB reach the attribute');
  assert.equal(appStyle(null, accent), '', 'no colour, no style');
});

test('rateLimits: every limit the limiter has, from its own list (audit sc-host-6)', async () => {
  const { DEFAULT_LIMITS } = await import('../rate-limit.js');
  const plain = resolveConfig(PRODUCT, {});
  assert.deepEqual(plain.rateLimits, { ...DEFAULT_LIMITS }, 'the same defaults, written once');
  const tuned = resolveConfig({ ...PRODUCT, rateLimits: { billing: 20, devicesRefused: 3, ip: 120 } }, {});
  assert.deepEqual(tuned.errors, [], 'billing and devicesRefused can be set, as the limiter says');
  assert.deepEqual([tuned.rateLimits.billing, tuned.rateLimits.devicesRefused, tuned.rateLimits.ip, tuned.rateLimits.account], [20, 3, 120, 10]);
  assert.deepEqual(resolveConfig({ ...PRODUCT, rateLimits: { lunch: 2, billing: 0 } }, {}).errors,
    ['rateLimits.billing must be a whole number', 'rateLimits.lunch is not a limit']);
});

test('/health reads the file: broken underneath an open database, 503 (audit work-srv-1)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-health-'));
  const file = path.join(dir, 'demo.db');
  const database = openDatabase({ path: file });
  t.after(() => { database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  database.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT)');
  database.run("INSERT INTO notes (text) VALUES ('kept')");
  database.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const versionOf = () => ({ app: '1.0.0', version: '1.0.0', built: null });
  assert.deepEqual(healthOf(database, versionOf), [200, { ok: true, version: { app: '1.0.0', version: '1.0.0', built: null } }]);
  fs.writeFileSync(file, Buffer.alloc(8192, 0x41));
  assert.equal(database.get('SELECT 1 AS one').one, 1, 'what it asked before still answers');
  assert.deepEqual(healthOf(database, versionOf), [503, { ok: false }]);
  assert.deepEqual(healthOf(openDatabase({ path: ':memory:' }), versionOf)[0], 200, 'a database in memory has no file to read');
});

test('the first administrator never gets a password from an example', (t) => {
  for (const example of ['change-this-password', 'cambia-esta-clave']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-admin-'));
    const lines = [];
    const suite = createSuite({
      config: PRODUCT, env: { DATA_DIR: dir, PORT: '0', ADMIN_PASSWORD: example, BASE_URL: 'http://127.0.0.1' },
      log: (line) => lines.push(line), exitOnError: false,
    });
    t.after(() => { suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    suite.ensureAdmin();
    assert.ok(lines.some((l) => l.includes('ADMIN_PASSWORD holds an example value')), example);
    assert.equal(suite.accounts.verify('admin', example), null, `${example} does not open the account`);
    assert.ok(lines.some((l) => l.includes('a random password was')), 'a random one is printed instead');
  }
});

test('a configuration that can’t run doesn’t start, and says why', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-app-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const quiet = { log: () => {}, exitOnError: false };
  assert.throws(() => createSuite({ config: { app: { id: 'x' } }, env: { DATA_DIR: dir }, ...quiet }),
    (err) => err instanceof SuiteConfigError && err.errors.some((e) => e.includes('app.id')));
  assert.throws(() => createSuite({
    config: PRODUCT, env: { DATA_DIR: dir, PLANS: '{"free": {"name": "Free", "note.max": 1}}' }, ...quiet,
  }), (err) => err instanceof SuiteConfigError && /PLANS/.test(err.message) && /note\.max/.test(err.message));
});

test('a PLANS that names no catalog stops the start, with that one message', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-app-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.throws(() => createSuite({
    config: { app: { id: 'demo', name: 'Demo' } },
    env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', PLANS: 'no-such-catalog' },
    log: () => {}, exitOnError: false,
  }), (err) => err instanceof SuiteConfigError
    && err.message.includes('is no catalog of the suite (cronum-work, cronum-per-group, cronum-per-seat) and no JSON')
    && !/must be an object/.test(err.message));
});

test('an app made of the suite: sign-in, profile, admin, its own routes, MCP, static files', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-app-'));
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir);
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!DOCTYPE html><title>Demo</title>');
  fs.mkdirSync(path.join(publicDir, 'i18n'));
  fs.writeFileSync(path.join(publicDir, 'i18n', 'en.json'), JSON.stringify({ errors: { not_found: 'Gone.' }, notes: { title: 'Notes' } }));
  const lines = [];
  const suite = createSuite({
    config: PRODUCT,
    env: { DATA_DIR: dir, PORT: '0', ADMIN_PASSWORD: 'root-password', BASE_URL: 'http://127.0.0.1' },
    migrations: [{ version: 1, name: 'notes', up: (d) => d.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, user_id INTEGER, text TEXT)') }],
    log: (line) => lines.push(line), exitOnError: false,
  });
  const app = createApp({
    suite, publicDir, version: '1.2.3', handleSignals: false, log: (line) => lines.push(line),
    routes: (api) => {
      api.get('/api/notes', (ctx) => {
        if (!ctx.user) throw Object.assign(new Error('no'), { status: 401 });
        ctx.res.writeHead(200, { 'Content-Type': 'application/json' });
        ctx.res.end(JSON.stringify(suite.database.all('SELECT text FROM notes WHERE user_id = ?', ctx.user.id)));
      });
      api.post('/api/me/password', () => {});   // the suite's answers first: this never runs
    },
    mcp: {
      instructions: 'Keep notes.',
      tools: [{
        name: 'add_note', title: 'Add a note', description: 'Adds a note',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
        handler: (user, args) => {
          suite.database.run('INSERT INTO notes (user_id, text) VALUES (?, ?)', user.id, args.text);
          return { content: [{ type: 'text', text: 'Saved.' }] };
        },
      }],
    },
  });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.ok(lines.includes('[demo] admin user created: "admin"'));

  let cookie = '';
  const call = async (method, pathname, body, headers = {}) => {
    const res = await fetch(base + pathname, {
      method, redirect: 'manual',
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const set = (res.headers.getSetCookie?.() || []).find((c) => c.startsWith('demo_sid='));
    if (set) cookie = set.split(';')[0];
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, data, headers: res.headers };
  };

  // Health, version, security headers.
  const health = await call('GET', '/health');
  assert.equal(health.data.ok, true);
  assert.equal(health.data.version.app, '1.2.3');
  assert.equal(health.data.uptime, undefined, 'when the process started is nobody’s business');
  assert.equal(health.data.version.version, (await call('GET', '/version')).data.version, 'the fingerprint /version gives');
  assert.ok(health.headers.get('content-security-policy'));
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
  assert.match((await call('GET', '/js/app-version.js')).data, /export const APP_NAME_VERSION = '1\.2\.3'/);

  // Signing in, with the brake and the log.
  assert.equal((await call('POST', '/api/auth/login', { username: 'admin', password: 'wrong' })).data.error, 'bad_credentials');
  const signedIn = await call('POST', '/api/auth/login', { username: 'admin', password: 'root-password' });
  assert.equal(signedIn.data.user.username, 'admin');
  assert.equal(signedIn.data.user.password_hash, undefined);
  assert.equal((await call('GET', '/api/auth/me')).data.user.role, 'admin');
  assert.equal((await call('GET', '/api/auth/config')).data.provider, 'local');
  assert.equal((await call('POST', '/api/me/password', { current_password: 'nope', password: 'a-new-password' })).data.error,
    'wrong_password', 'the suite’s route answers, not the app’s one on the same path');

  // A write with the cookie from another site is refused.
  assert.equal((await call('POST', '/api/me/tokens', { name: 'x' }, { Origin: 'https://evil.example' })).data.error, 'cross_site_request');

  // The suite's routes, then the app's.
  const token = await call('POST', '/api/me/tokens', { name: 'Claude' });
  assert.equal(token.status, 201);
  assert.equal((await call('GET', '/api/me/entitlements')).data.unlimited, true);
  assert.equal((await call('GET', '/api/admin/users')).data.users.length, 1);
  assert.equal((await call('GET', '/api/orgs')).status, 404, 'organizations are off');
  assert.equal((await call('GET', '/api/notes')).status, 200);
  const wrongMethod = await call('PUT', '/api/me/tokens');
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.headers.get('allow'), 'GET, POST');
  assert.equal((await call('GET', '/api/nothing-here')).data.error, 'not_found');

  // The MCP endpoint, with an API token.
  const rpc = async (method, params) => (await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token.data.token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })).json();
  assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).result.serverInfo.name, 'demo');
  assert.equal((await rpc('tools/call', { name: 'add_note', arguments: { text: 'Buy bread' } })).result.content[0].text, 'Saved.');
  assert.deepEqual((await call('GET', '/api/notes')).data, [{ text: 'Buy bread' }]);
  const unauthenticated = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(unauthenticated.status, 401);
  assert.match(unauthenticated.headers.get('www-authenticate'), /resource_metadata=/, 'the built-in OAuth is offered');
  assert.equal((await call('GET', '/.well-known/oauth-authorization-server')).status, 200);

  // The catalogs: the suite's texts with the app's over them, in the app's shape.
  const catalog = await call('GET', '/i18n/en.json');
  assert.equal(catalog.data.errors.not_found, 'Gone.');
  assert.equal(catalog.data.errors.username_taken, 'That username is already taken.');
  assert.equal(catalog.data.notes.title, 'Notes');
  const again = await fetch(`${base}/i18n/en.json`, { headers: { 'If-None-Match': catalog.headers.get('etag') } });
  assert.equal(again.status, 304);
  assert.equal((await call('GET', '/i18n/es.json')).data['errors.not_found'], 'No encontrado.', 'no file of its own: the suite’s');
  // What no page of the app shows stays out: the admin panel's, the e-mails', the connect page's;
  // the admin panel and the connect page ask for them all (`?all`).
  const spanish = (await call('GET', '/i18n/es.json')).data;
  assert.equal(spanish['admin.title'], undefined);
  assert.equal(Object.keys(spanish).some((key) => /^(mail|oauth)\./.test(key)), false);
  assert.equal(typeof spanish['admin.usage.off'], 'string', 'what Settings shows of usage stays');
  const whole = await call('GET', '/i18n/es.json?all');
  assert.equal(typeof whole.data['admin.title'], 'string');
  assert.ok(Object.keys(whole.data).some((key) => key.startsWith('oauth.')));
  assert.notEqual(whole.headers.get('etag'), (await call('GET', '/i18n/es.json')).headers.get('etag'));
  assert.equal((await call('GET', '/i18n/fr.json')).status, 404, 'not a language of this app');
  // `?en`: the language with English under it, the one catalog the kit's i18n.js asks for (0.285.0).
  // Every key reads as English then the language read, one key at a time; the plain one stays as it was.
  const lookup = (dict, key) => dict[key] ?? key.split('.').reduce((node, part) => node?.[part], dict);
  const english = (await call('GET', '/i18n/en.json')).data;
  const under = await call('GET', '/i18n/es.json?en');
  assert.equal(under.status, 200);
  assert.equal(under.data['$meta.fallback'], 'en', 'it says so');
  assert.equal(lookup(under.data, 'notes.title'), 'Notes', 'what Spanish lacks, English’s');
  assert.equal(lookup(under.data, 'errors.not_found'), 'No encontrado.', 'what Spanish has, Spanish’s');
  const keys = (dict, prefix = '') => Object.entries(dict).flatMap(([k, v]) => (v && typeof v === 'object' && !('other' in v) && !('one' in v) ? keys(v, `${prefix}${k}.`) : [`${prefix}${k}`]));
  for (const key of new Set([...keys(english), ...keys(spanish)])) {
    assert.deepEqual(lookup(under.data, key), lookup(spanish, key) ?? lookup(english, key), key);
  }
  assert.equal(spanish['$meta.fallback'], undefined, 'the plain catalog says nothing of English');
  assert.equal(spanish['notes.title'], undefined, 'and has none of it');
  const underAgain = await fetch(`${base}/i18n/es.json?en`, { headers: { 'If-None-Match': under.headers.get('etag') } });
  assert.equal(underAgain.status, 304);
  assert.notEqual(under.headers.get('etag'), (await call('GET', '/i18n/es.json')).headers.get('etag'));
  const wholeUnder = (await call('GET', '/i18n/es.json?all&en')).data;
  assert.equal(wholeUnder['admin.title'], whole.data['admin.title'], '`?all` with English under it');
  assert.equal(lookup(wholeUnder, 'notes.title'), 'Notes');
  assert.deepEqual((await call('GET', '/i18n/en.json?en')).data, english, 'English is English');
  assert.equal((await call('GET', '/i18n/fr.json?en')).status, 404, 'not a language of this app, either way');
  // Nothing else under /i18n/ reaches the static files: a case-insensitive disk (Windows, macOS)
  // would answer these with the app's raw en.json, without the suite's texts.
  for (const other of ['/i18n/xx.json', '/i18n/EN.json', '/I18N/en.json', '/i18n/en.json.', '/i18n/en.json::$DATA',
    '/i18n./en.json', '/i18n%5Cen.json', '//i18n/en.json', '/i18n/', '/i18n/en.json/']) {
    assert.equal((await call('GET', other)).status, 404, other);
  }

  // The suite's pages: the admin panel and the web kit it is made of.
  const panel = await call('GET', '/admin');
  assert.equal(panel.status, 200);
  assert.match(panel.headers.get('content-type'), /text\/html/);
  assert.match(panel.data, /<script type="module" src="\/suite\/admin\.js"><\/script>/);
  assert.match(panel.data, /<html lang="en" data-app="demo" style="--app: #3A4660; --app-on: #FFFFFF">/,
    'the product’s colour is the panel’s accent');
  assert.match(panel.data, /<link rel="icon" href="\/icons\/favicon\.svg" type="image\/svg\+xml">/);
  assert.match(panel.data, /<footer class="kit-signature">\s*<a class="cronum-sig" href="https:\/\/cronumstudio\.com"[\s\S]*<strong>Cronum Studio<\/strong>/);
  assert.doesNotMatch(panel.data, /\{\{/, 'every placeholder filled');
  const kitCss = await (await fetch(`${base}/suite/kit.css`)).text();
  assert.match(kitCss, /--kit-accent: var\(--app-accent, var\(--app, #16130E\)\)/);
  assert.doesNotMatch(kitCss, /#4A1478/i, 'no eggplant: the brand dropped it');
  assert.doesNotMatch(kitCss, /@import|url\(|https?:/, 'nothing from elsewhere');
  const tokensCss = await (await fetch(`${base}/suite/tokens.css`)).text();
  assert.deepEqual([...tokensCss.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1]).filter((u) => !/^fonts\/[\w-]+\.woff2$/.test(u)), [],
    'the fonts are the suite’s own files, never Google’s');
  assert.equal((await fetch(`${base}/suite/fonts/geist-latin.woff2`)).headers.get('content-type'), 'font/woff2');
  assert.doesNotMatch(panel.data.replace(/<script[^>]*src="[^"]+"[^>]*><\/script>/g, ''), /<script/,
    'no inline script: the CSP allows none');
  const kit = await fetch(`${base}/suite/admin.js`);
  assert.equal(kit.status, 200);
  assert.match(kit.headers.get('content-type'), /text\/javascript/);
  // fetch() would tidy "../" away before sending: a raw request keeps it.
  const escape = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: '/suite/..%2Fpackage.json' }, (res) => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(escape, 404, 'never outside the kit');
  assert.deepEqual((await call('GET', '/api/auth/config')).data.app,
    { id: 'demo', name: 'Demo', languages: ['en', 'es'], modules: { organizations: false, billing: false, data: false, mcp: true } },
    'its /mcp answers: its pages offer the AI connector');

  // The OAuth screens, dressed by the suite: the yolk page with the app's icon, name and colour.
  const consent = await call('GET', '/oauth/authorize');
  assert.equal(consent.status, 400, 'no client: the error screen');
  assert.match(consent.headers.get('content-security-policy'), /default-src 'self'/);
  assert.match(consent.data, /<html lang="en" data-app="demo" style="--app: #3A4660; --app-on: #FFFFFF">/);
  assert.match(consent.data, /<title>[^<]+ · Demo<\/title>/);
  assert.match(consent.data, /<img src="\/icons\/favicon\.svg" alt="" width="44" height="44"><span>Demo<\/span>/);
  assert.match(consent.data, /<link rel="stylesheet" href="\/suite\/oauth\.css">/);
  assert.match(consent.data, /<script src="\/suite\/theme\.js"><\/script>/);
  assert.match(consent.data, /class="cronum-sig" href="https:\/\/cronumstudio\.com"[^>]*>[\s\S]*<strong>Cronum Studio<\/strong>/);
  assert.doesNotMatch(consent.data, /data-theme=/, 'the admin chose no theme: the browser’s');
  for (const [, url] of consent.data.matchAll(/<(?:link|script|img)\b[^>]*\b(?:href|src)="([^"]*)"/g)) {
    assert.match(url, /^\/[^/]/, `${url}: nothing loaded from elsewhere`);
  }
  suite.database.run("UPDATE users SET theme = 'dark' WHERE username = 'admin'");
  assert.match((await call('GET', '/oauth/authorize')).data, /<html lang="en" data-app="demo" data-theme="dark"/,
    'the person’s own theme from the first paint');
  const sheet = await fetch(`${base}/suite/oauth.css`);
  assert.equal(sheet.status, 200);
  assert.match(sheet.headers.get('content-type'), /text\/css/);
  const css = await sheet.text();
  assert.doesNotMatch(css, /@import|url\(|https?:/, 'no fonts or images from elsewhere: the CSP allows none');
  assert.doesNotMatch(css, /#4A1478/i, 'no eggplant on yolk');
  assert.equal((await fetch(`${base}/suite/theme.js`)).status, 200);

  // Static files, the SPA's paths, and discovery paths that are not served.
  assert.match((await call('GET', '/')).data, /<title>Demo<\/title>/);
  assert.match((await call('GET', '/projects/12')).data, /<title>Demo<\/title>/);
  assert.equal((await call('GET', '/missing.png')).status, 404);
  // Only what an OAuth client looks for says so; any other /.well-known/ is a plain not_found (prod-10).
  assert.deepEqual((await call('GET', '/.well-known/openid-configuration')).data, { error: 'not_found' });
  assert.deepEqual((await call('GET', '/.well-known/change-password')).data, { error: 'not_found' });
  // An install that names nobody to write to (no SECURITY_CONTACT, no ADMIN_EMAIL) has no security.txt:
  // never somebody else's address.
  assert.deepEqual((await call('GET', '/.well-known/security.txt')).data, { error: 'not_found' });
  // `/api` itself is JSON, and a dotfile's path is no page of the app's (prod-9). An app that doesn't
  // name its client routes keeps every other path as its page, as before.
  assert.deepEqual([(await call('GET', '/api')).status, (await call('GET', '/api')).data], [404, { error: 'not_found' }]);
  for (const dotted of ['/.env', '/.git/config', '/x/.hidden']) {
    const answer = await call('GET', dotted);
    assert.deepEqual([answer.status, answer.data], [404, 'Not found'], dotted);
  }

  // Signing out.
  assert.equal((await call('POST', '/api/auth/logout')).data.ok, true);
  assert.equal((await call('GET', '/api/auth/me')).data.user, null);
});

test('a sign-in through WorkOS is in the log with the address it came from', async (t) => {
  const workos = await fakeWorkos({ accounts: { user_ana: { id: 'user_ana', email: 'ana@example.com', email_verified: true } } });
  t.after(workos.close);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-app-'));
  const suite = createSuite({
    config: PRODUCT,
    env: {
      DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', AUTH_PROVIDER: 'workos', WORKOS_API_KEY: workos.apiKey,
      WORKOS_CLIENT_ID: workos.clientId, WORKOS_AUTHKIT_DOMAIN: workos.url, WORKOS_API_URL: workos.url,
    },
    log: () => {}, exitOnError: false,
  });
  const app = createApp({ suite, version: '1.0.0', handleSignals: false, log: () => {} });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  const ana = await workos.signIn(`http://127.0.0.1:${server.address().port}`, 'user_ana', { app: 'demo' });
  assert.ok(ana.cookie, 'signed in');
  const [entry] = suite.audit.list({ action: 'auth.login', exact: true });
  assert.deepEqual(entry.meta, { provider: 'workos' });
  assert.match(entry.ip, /127\.0\.0\.1/, 'where from, as a password’s sign-in says it');
});

test('an app without an MCP shows AI clients nothing to follow, nor its pages a connector; with one, all as before', async (t) => {
  // A fake AuthKit on this machine: its metadata only, to see whether anyone is sent to it.
  let asked = 0;
  const authkit = http.createServer((req, res) => {
    asked += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ issuer: `http://127.0.0.1:${authkit.address().port}` }));
  });
  await new Promise((resolve) => authkit.listen(0, '127.0.0.1', resolve));
  t.after(() => authkit.close());
  const AUTHKIT = `http://127.0.0.1:${authkit.address().port}`;
  const tools = [{
    name: 'list_notes', title: 'List notes', description: 'Lists the notes',
    inputSchema: { type: 'object', properties: {} },
    handler: () => ({ content: [{ type: 'text', text: '[]' }] }),
  }];

  const start = async ({ modules = {}, mcp = { tools } } = {}) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-mcp-'));
    // A page of its own, as every app has: its fallback answers the paths it doesn't know.
    const publicDir = path.join(dir, 'public');
    fs.mkdirSync(publicDir);
    fs.writeFileSync(path.join(publicDir, 'index.html'), '<!DOCTYPE html><title>Demo</title>');
    const suite = createSuite({
      config: { ...PRODUCT, modules },
      env: {
        DATA_DIR: dir, PORT: '0', BASE_URL: 'https://demo.example', AUTH_PROVIDER: 'workos', WORKOS_API_KEY: 'sk_test',
        WORKOS_CLIENT_ID: 'client', WORKOS_AUTHKIT_DOMAIN: AUTHKIT, WORKOS_MCP_AUDIENCE: 'https://demo.example/mcp',
      },
      log: () => {}, exitOnError: false,
    });
    const app = createApp({ suite, publicDir, version: '1.0.0', handleSignals: false, log: () => {}, mcp });
    const server = await app.listen();
    t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const base = `http://127.0.0.1:${server.address().port}`;
    return async (method, pathname, headers = {}, body = undefined) => {
      const res = await fetch(base + pathname, { method, redirect: 'manual', headers, body });
      const text = await res.text();
      let data = text;
      try { data = JSON.parse(text); } catch { /* not JSON */ }
      return { status: res.status, data, headers: res.headers };
    };
  };
  const METADATA = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp'];

  // Off (the app's tools given or not): the generic JSON 404 everywhere an AI client looks.
  for (const mcp of [{ tools }, null]) {
    const call = await start({ modules: { mcp: false }, mcp });
    for (const pathname of METADATA) {
      const answer = await call('GET', pathname);
      assert.equal(answer.status, 404, pathname);
      assert.equal(answer.data.error, 'No OAuth here: use a Bearer token', `${pathname}: JSON, never the app`);
      assert.equal(answer.headers.get('www-authenticate'), null, pathname);
    }
    assert.equal((await call('OPTIONS', '/.well-known/oauth-protected-resource/mcp')).status, 404, 'no preflight either');
    for (const [method, pathname] of [['GET', '/mcp'], ['POST', '/mcp'], ['GET', '/mcp/sse'], ['DELETE', '/mcp']]) {
      const endpoint = await call(method, pathname, { 'Content-Type': 'application/json' }, method === 'POST' ? '{}' : undefined);
      assert.equal(endpoint.status, 404, `${method} ${pathname}: no /mcp`);
      assert.deepEqual(endpoint.data, { error: 'not_found' }, `${method} ${pathname}: JSON, never the app's page`);
      assert.equal(endpoint.headers.get('www-authenticate'), null, 'and no challenge that would open AuthKit');
    }
    assert.match((await call('GET', '/some/view')).data, /<title>Demo<\/title>/, 'the app’s own paths still fall back to its page');
    assert.equal((await call('GET', '/api/auth/config')).data.app.modules.mcp, false, 'its pages offer no AI connector');
    const login = await call('GET', '/auth/login');
    assert.equal(login.status, 302, 'signing in on the web is the same');
    assert.equal(new URL(login.headers.get('location')).pathname, '/user_management/authorize');
  }
  assert.equal(asked, 0, 'nobody was sent to AuthKit for metadata');

  // On, as every app has it today: the metadata, the challenge and the flag.
  const call = await start();
  const resource = await call('GET', '/.well-known/oauth-protected-resource/mcp');
  assert.equal(resource.status, 200);
  assert.equal(resource.data.resource, 'https://demo.example/mcp');
  assert.deepEqual(resource.data.authorization_servers, [AUTHKIT]);
  assert.equal((await call('GET', '/.well-known/oauth-protected-resource')).status, 200);
  assert.equal((await call('OPTIONS', '/.well-known/oauth-protected-resource/mcp')).status, 204);
  const server = await call('GET', '/.well-known/oauth-authorization-server');
  assert.equal(server.status, 200);
  assert.equal(server.data.issuer, AUTHKIT, 'AuthKit’s own, relayed');
  assert.equal(asked, 1);
  const endpoint = await call('POST', '/mcp', { 'Content-Type': 'application/json' });
  assert.equal(endpoint.status, 401);
  assert.equal(endpoint.headers.get('www-authenticate'),
    'Bearer resource_metadata="https://demo.example/.well-known/oauth-protected-resource/mcp"');
  assert.equal((await call('GET', '/api/auth/config')).data.app.modules.mcp, true);
  // On, but the app brings no tools: no /mcp answers, so its pages offer no connector. The switch
  // is what turns the MCP off: without it the WorkOS metadata is still served, as before 0.65.0.
  const toolless = await start({ mcp: null });
  assert.equal((await toolless('GET', '/api/auth/config')).data.app.modules.mcp, false);
  assert.equal((await toolless('GET', '/.well-known/oauth-protected-resource/mcp')).status, 200,
    'leaving out the tools is not turning the MCP off: modules.mcp: false is');
  assert.match((await toolless('GET', '/mcp')).data, /<title>Demo<\/title>/, 'and its /mcp is the page, as before');
});

test('security.txt names the install’s contact; an app that names its routes answers any other path with a 404 page (prod-9, prod-10)', async (t) => {
  // SECURITY_CONTACT: an address of its own, a bare email as mailto:, a mistake said; empty, the
  // install's administrator (ADMIN_EMAIL), and with neither nobody: never the suite's authors.
  const contact = (value, adminEmail = '') => {
    const config = resolveConfig(PRODUCT, { DATA_DIR: os.tmpdir(), SECURITY_CONTACT: value, ADMIN_EMAIL: adminEmail });
    return [config.install.securityContact, config.warnings.some((w) => w.startsWith('SECURITY_CONTACT'))];
  };
  assert.deepEqual(contact(''), [null, false]);
  assert.deepEqual(contact('', 'admin@example.com'), ['mailto:admin@example.com', false]);
  assert.deepEqual(contact('', 'not an email'), [null, false]);
  assert.deepEqual(contact('security@example.com', 'admin@example.com'), ['mailto:security@example.com', false]);
  assert.deepEqual(contact('mailto:security@example.com'), ['mailto:security@example.com', false]);
  assert.deepEqual(contact('https://example.com/security'), ['https://example.com/security', false]);
  assert.deepEqual(contact('call us', 'admin@example.com'), ['mailto:admin@example.com', true]);
  assert.deepEqual(contact('call us'), [null, true]);
  const { securityTxt } = await import('../app.js');
  assert.equal(securityTxt({ contact: 'mailto:a@example.com', baseUrl: 'https://x.example', now: Date.parse('2026-11-14T15:00:00Z') }),
    'Contact: mailto:a@example.com\nExpires: 2027-11-13T00:00:00.000Z\nPreferred-Languages: en, es\nCanonical: https://x.example/.well-known/security.txt\n');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-routes-'));
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(path.join(publicDir, 'calendar'), { recursive: true });
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!DOCTYPE html><title>Demo</title>');
  fs.writeFileSync(path.join(publicDir, 'calendar', 'index.html'), '<!DOCTYPE html><title>Calendar</title>');
  const suite = createSuite({
    config: PRODUCT, env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', SECURITY_CONTACT: 'security@example.com' },
    log: () => {}, exitOnError: false,
  });
  const app = createApp({ suite, publicDir, version: '1.0.0', handleSignals: false, log: () => {}, clientRoutes: ['/', '/board'] });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (pathname, headers = {}) => {
    const res = await fetch(base + pathname, { redirect: 'manual', headers });
    return { status: res.status, type: res.headers.get('content-type'), location: res.headers.get('location'), text: await res.text(), res };
  };

  assert.match((await get('/.well-known/security.txt')).text, /^Contact: mailto:security@example\.com\n/);
  {
    const txt = await get('/.well-known/security.txt');
    assert.equal(txt.status, 200);
    assert.match(txt.type, /^text\/plain; charset=utf-8/);
    const expires = Date.parse(/Expires: (\S+)/.exec(txt.text)[1]);
    assert.ok(expires > Date.now() + 360 * 86400e3 && expires < Date.now() + 365 * 86400e3, 'a little under a year ahead');
  }
  assert.match((await get('/')).text, /<title>Demo<\/title>/);
  assert.match((await get('/board')).text, /<title>Demo<\/title>/, 'a route it names is its page');
  assert.match((await get('/calendar/')).text, /<title>Calendar<\/title>/);
  assert.deepEqual([(await get('/calendar?d=1')).status, (await get('/calendar?d=1')).location], [308, '/calendar/?d=1'],
    'a folder with its page, asked for without its slash, is that page');
  for (const pathname of ['/nope', '/nope/deep', '/board/12', '/suite/']) {
    const answer = await get(pathname);
    assert.equal(answer.status, 404, pathname);
    assert.match(answer.type, /^text\/html/, pathname);
    assert.match(answer.text, /<title>This page doesn’t exist<\/title>/, pathname);
    assert.match(answer.text, /<a class="kit-btn kit-btn--primary" href="\/">Go to the start<\/a>/, `${pathname}: the way back`);
    assert.equal(answer.res.headers.get('cache-control'), 'no-store');
    assert.ok(answer.res.headers.get('content-security-policy'), `${pathname}: with the security headers`);
  }
  const spanish = await get('/nope', { 'Accept-Language': 'es-ES,es;q=0.9' });
  assert.match(spanish.text, /<html lang="es"[^>]*>[\s\S]*<h1>Esta página no existe<\/h1>[\s\S]*>Ir al inicio<\/a>/, 'in the browser’s language');
  const missing = await get('/missing.png');
  assert.deepEqual([missing.status, missing.text], [404, 'Not found'], 'a file it hasn’t is no page');
  assert.equal((await get('/.env')).text, 'Not found');
  assert.deepEqual([(await get('/api')).status, JSON.parse((await get('/api')).text)], [404, { error: 'not_found' }]);
});

test('app.accent on the pages the suite draws: the admin panel, the not-found page and the OAuth screens', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'suite-core-accent-'));
  const publicDir = path.join(dir, 'public');
  fs.mkdirSync(publicDir);
  fs.writeFileSync(path.join(publicDir, 'index.html'), '<!DOCTYPE html><title>Demo</title>');
  const accent = { light: '#2B3550', dark: '#A4B0CC', onDark: '#10131A' };
  const suite = createSuite({
    config: { ...PRODUCT, app: { ...PRODUCT.app, accent } }, env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1' },
    log: () => {}, exitOnError: false,
  });
  const app = createApp({ suite, publicDir, version: '1.0.0', handleSignals: false, log: () => {}, clientRoutes: ['/'] });
  const server = await app.listen();
  t.after(async () => { await app.close(); suite.database.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const style = ' style="--app: #3A4660; --app-on: #FFFFFF; --app-accent: #2B3550; --app-accent-dark: #A4B0CC; --app-on-dark: #10131A"';
  for (const pathname of ['/admin', '/nope', '/oauth/authorize']) {
    const html = await (await fetch(base + pathname, { redirect: 'manual' })).text();
    assert.ok(html.includes(`data-app="demo"${style}>`), `${pathname}: ${html.slice(0, 200)}`);
  }
});
