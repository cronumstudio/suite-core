/**
 * Built-in OAuth 2.1 authorization server for an app's MCP endpoint.
 *
 * Part of the shared suite code: it imports nothing from the app. Whatever is
 * the app's own —its database, how a user signs in, what a session is, its
 * texts and its page layout— is handed in by `createOAuthServer`.
 *
 * Without it, connecting Claude or ChatGPT meant creating a token in Settings
 * and pasting it. With it, pasting the MCP URL is enough: the client discovers
 * this server, the user signs in with their usual account, says yes, and
 * that's it. Manual tokens keep working alongside.
 *
 * It is a small and deliberately narrow server, just what Claude and ChatGPT
 * need:
 *
 * · Only the authorization code grant with PKCE S256. No implicit, password or
 *   client_credentials grants.
 * · Clients by CIMD (their client_id is the URL of their metadata document,
 *   which Claude prefers) or by dynamic registration (RFC 7591) as fallback.
 * · Opaque tokens, stored only as a hash and bound to this app's /mcp. Access
 *   tokens last an hour; refresh tokens rotate on every use, and a used one
 *   showing up again revokes the whole grant.
 */
import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { createTexts } from './i18n.js';
import { escapeHtml } from './brand.js';
import { sendJson } from './http.js';
import { isPublicAddress } from './uploads.js';

/** Tables the app has to create (they are plain SQLite and idempotent). */
export const OAUTH_SCHEMA = `
-- Clients registered through DCR (RFC 7591). CIMD clients are not stored:
-- their id is a URL and their metadata is read from there.
CREATE TABLE IF NOT EXISTS oauth_clients (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  client_id     TEXT NOT NULL UNIQUE,
  secret_hash   TEXT,                    -- empty: public client (PKCE only)
  name          TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,           -- JSON
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at  TEXT
);

-- A permission given: this user let this application in. It is what Settings
-- lists, and what gets revoked.
CREATE TABLE IF NOT EXISTS oauth_grants (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL,
  client_id     TEXT NOT NULL,
  client_name   TEXT NOT NULL,
  redirect_host TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_oauth_grants_user ON oauth_grants(user_id);

-- Access and refresh tokens of each grant, only their hash. A refresh token
-- already exchanged is marked instead of deleted: if it shows up again,
-- someone copied it, and the whole grant is revoked.
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id   INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL,              -- 'access' | 'refresh'
  expires_at TEXT NOT NULL,
  used_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_grant ON oauth_tokens(grant_id);
`;

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_DAYS = 60;
/** A refresh token already exchanged, kept to tell a copy of it coming back. */
const USED_REFRESH_KEPT_DAYS = 7;
const CODE_TTL_MS = 5 * 60 * 1000;

const METADATA_PATH = '/.well-known/oauth-protected-resource';
const AS_METADATA_PATH = '/.well-known/oauth-authorization-server';

/** The tables of the app's own server (OAUTH_SCHEMA); a second server beside it has its own. */
export const OAUTH_TABLES = Object.freeze({ clients: 'oauth_clients', grants: 'oauth_grants', tokens: 'oauth_tokens' });

/**
 * What the administrator's confirmation answers with, as the consent screen says it (oauth.<key>).
 * Anything else is no confirmation's and goes on as an error.
 */
const CONFIRM_ERRORS = Object.freeze({
  wrong_password: 'badPassword', code_invalid: 'badCode', too_many_attempts: 'tooManyAttempts',
  reauth_required: 'reauthNeeded', admin_confirm_required: 'badPassword', provider_unavailable: 'unavailable',
});

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const CORS = { 'Access-Control-Allow-Origin': '*' };

/** Fields of an authorization request, whether it comes by GET or POST. */
const REQUEST_FIELDS = [
  'response_type', 'client_id', 'redirect_uri', 'state',
  'code_challenge', 'code_challenge_method', 'scope', 'resource',
];

/* --------------------------------- helpers --------------------------------- */

/**
 * How the values made here start: access and refresh tokens, client ids and
 * secrets. No other kind of token may start the same way (config.js checks
 * devices.prefix against them), or the MCP would take it for one of these.
 */
export const OAUTH_PREFIXES = Object.freeze({ access: 'mcpat_', refresh: 'mcprt_', client: 'oc_', secret: 'ocs_' });

const randomValue = (prefix) => `${prefix}${crypto.randomBytes(32).toString('base64url')}`;
const hash = (value) => crypto.createHash('sha256').update(String(value)).digest('base64url');
const parseUrl = (text) => { try { return new URL(text); } catch { return null; } };
const sqlTime = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);

/**
 * A problem a person has to read (on the consent or error screen). It carries
 * a code, not a sentence: the app's texts say it in each person's language,
 * under `oauth.error.<code>`.
 */
export class OAuthScreenError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function readBody(req, max = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > max) { reject(new Error('body_too_large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readForm(req) {
  const raw = await readBody(req);
  const type = String(req.headers['content-type'] || '');
  if (type.includes('application/json')) {
    try {
      return new Map(Object.entries(JSON.parse(raw || '{}')).map(([k, v]) => [k, String(v)]));
    } catch { return new Map(); }
  }
  return new Map(new URLSearchParams(raw));
}

/** Errors for machines follow RFC 6749: fixed English descriptions are fine. */
function oauthError(res, status, error, description, extra = {}) {
  sendJson(res, status, { error, ...(description ? { error_description: description } : {}) },
    { ...CORS, ...extra });
}

/* ------------------------------ redirect URIs ------------------------------ */

/**
 * An acceptable redirect URI when registering: https; http only towards the
 * same machine (RFC 8252); or a native app's own scheme. Never javascript:,
 * data: or the like.
 */
function acceptableRedirect(text) {
  const u = parseUrl(text);
  if (!u || u.hash) return false;
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') return LOOPBACK.has(u.hostname);
  return /^[a-z][a-z0-9+.-]*:$/.test(u.protocol)
    && !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:']
      .includes(u.protocol);
}

/**
 * Whether `requested` is one of the registered ones. Exact, except for
 * loopback ones, where the port doesn't count: a desktop app opens a free one
 * each time (RFC 8252 §7.3). Claude Code declares http://localhost/callback
 * and uses whichever port it gets.
 */
function registeredRedirect(registered, requested) {
  if (registered.includes(requested)) return true;
  const r = parseUrl(requested);
  if (!r || r.protocol !== 'http:' || !LOOPBACK.has(r.hostname)) return false;
  return registered.some((one) => {
    const u = parseUrl(one);
    return u && u.protocol === 'http:' && u.hostname === r.hostname
      && u.pathname === r.pathname && u.search === r.search;
  });
}

/**
 * One GET of a client's document, connected to the addresses that were checked: the name is not
 * looked up again, as uploads.js openUrl does, so a resolver that answers a public address for the
 * check and another one a moment later (DNS rebinding) changes nothing. The URL keeps its name, so
 * the Host header and the TLS certificate are the site's. No redirects, `timeoutMs` for everything,
 * at most `maxBytes`. → the body, or an OAuthScreenError.
 */
function readPinned(url, addresses, { timeoutMs, maxBytes }) {
  const client = url.protocol === 'https:' ? https : http;
  const [first] = addresses;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, body) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(body);
    };
    const unreachable = () => finish(new OAuthScreenError('client_document_unreachable'));
    const req = client.request(url, {
      method: 'GET',
      // No pool: a socket kept from another request was checked for another name.
      agent: false,
      headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', 'User-Agent': 'suite-core (OAuth client document)' },
      // Node asks with `all` when it may try several families: every address given was checked.
      lookup: (_host, options, done) => (options?.all ? done(null, addresses) : done(null, first.address, first.family)),
    }, (res) => {
      // A redirect is refused too: where it points was never checked.
      if (res.statusCode < 200 || res.statusCode >= 300) {
        res.destroy();
        unreachable();
        return;
      }
      const chunks = [];
      let size = 0;
      res.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          res.destroy();
          finish(new OAuthScreenError('client_document_invalid'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => finish(null, Buffer.concat(chunks)));
      res.on('error', unreachable);
      res.on('close', () => { if (!res.complete) unreachable(); });
    });
    const timer = setTimeout(() => { req.destroy(); unreachable(); }, timeoutMs);
    req.on('error', unreachable);
    req.end();
  });
}

/* --------------------------------- server ---------------------------------- */

/**
 * @param {object} options
 * @param {string} options.baseUrl    public URL of the app (the issuer); /mcp is the resource
 * @param {string} options.appName    shown to the user and in the metadata
 * @param {boolean} [options.enabled]
 * @param {boolean} [options.allowPrivateCimd]  tests only: read CIMD documents from local hosts
 * @param {Function} [options.cimdLookup]  tests only: how a CIMD document's host name is resolved
 *   (dns.lookup's signature, with `{ all: true }`)
 * @param {{all, get, run}} options.db
 * @param {object} options.users
 *   login(username, password) → user | null; fromRequest(req) → user | null;
 *   byId(id) → user | null; handle(user) → how the consent screen names them
 * @param {object} options.sessions
 *   open(res, userId, { req }) opens a browser session, noting its device; tokenFrom(req) → session token | null;
 *   sign(value) → a keyed signature (for the consent CSRF)
 * @param {object} options.limits
 *   checkLogin(req, name), loginFailed(req, name), loginSucceeded(req, name),
 *   allowRegistration(req) → {allowed, retryAfter?}
 * @param {(req, user) => {lang: string, t: Function}} [options.texts]
 *   the screens' texts; by default the suite's own (i18n/), in the user's or
 *   the browser's language. `createTexts({ catalogs })` overrides some keys.
 * @param {({lang, title, body, theme}) => string} options.page  full HTML around a body; `theme` is
 *   the person's own choice, 'light' or 'dark', when known (oauth-page.js is the suite's)
 * @param {object} [options.externalSignIn]  when people sign in elsewhere (an OIDC provider):
 *   { name, url(returnTo) }. The consent screen then offers "Sign in with <name>", which comes
 *   back to the same request, instead of asking for a username and a password.
 * @param {object} [options.secondStep]  a code after the password, for whoever turned it on
 *   (two-factor.js): required(user) → bool; challengeFor(userId) → a signed challenge;
 *   userOf(challenge) → the user who passed the password, or null (throws when it expired);
 *   pass(req, userId, code) → throws an HttpError (code_invalid, too_many_attempts).
 *
 * A second server beside the app's, for another endpoint than /mcp (the administrator's connector,
 * admin-mcp.js), says where it is and keeps its own tables, so that nothing it gives opens the
 * app's /mcp and nothing of the app's opens it:
 * @param {string} [options.resourcePath]  the endpoint its tokens open ('/mcp')
 * @param {string} [options.routes]        where its authorize, token, register and revoke are ('/oauth')
 * @param {string} [options.issuerPath]    its issuer after the base URL ('': the app itself); its
 *   metadata is at /.well-known/oauth-authorization-server<issuerPath> (RFC 8414)
 * @param {{clients, grants, tokens}} [options.tables]  OAUTH_TABLES by default
 * @param {number} [options.refreshDays]   how long a refresh token lasts (60 days)
 * @param {object} [options.adminsOnly]  only an administrator may give permission, and only after
 *   confirming who they are again: ask(user) → what the screen asks for ('password', 'password_code'
 *   or 'session': a sign-in again elsewhere; null: nothing), confirm(req, user, form) → throws an
 *   HttpError (wrong_password, code_invalid, reauth_required…), again(returnTo) → where to sign in
 *   again. Someone signed in who isn't one sees why and gets no code; their tokens open nothing.
 * @param {Function} [options.whenGranted]  ({ grantId, userId, clientName, req }) once a code becomes a grant
 */
export function createOAuthServer({
  baseUrl, appName, enabled = true, allowPrivateCimd = false, cimdLookup = dns.lookup,
  db, users, sessions, limits, texts = createTexts(), page, externalSignIn = null, secondStep = null,
  resourcePath = '/mcp', routes = '/oauth', issuerPath = '', tables = OAUTH_TABLES, refreshDays = REFRESH_TTL_DAYS,
  adminsOnly = null, whenGranted = null,
  log = console.log,
}) {
  const BASE_URL = String(baseUrl).replace(/\/$/, '');
  const ISSUER = `${BASE_URL}${issuerPath}`;
  const RESOURCE = `${BASE_URL}${resourcePath}`;
  const T = tables;
  /** The app's own server answers every path it always answered; a second one, only its own. */
  const own = resourcePath === '/mcp' && routes === '/oauth' && !issuerPath;
  const RESOURCE_METADATA = `${METADATA_PATH}${resourcePath}`;
  const AS_METADATA = `${AS_METADATA_PATH}${issuerPath}`;
  const AUTHORIZE = `${routes}/authorize`;
  /** Whether someone may give this server permission at all. */
  const admitted = (user) => !adminsOnly || (user?.role === 'admin' && !user.disabled_at);

  /** Authorization codes in flight, by hash. They last minutes: memory is plenty. */
  const codes = new Map();

  /* ----------------------------- clients -------------------------------- */

  const isCimdClient = (clientId) => /^https:\/\//.test(clientId)
    || (allowPrivateCimd && /^http:\/\//.test(clientId));

  /** CIMD documents already read: an hour, and at most a couple hundred. */
  const documents = new Map();
  const DOCUMENT_TTL_MS = 3600 * 1000;
  /** One that couldn't be read, a minute: asking again at once fetches nothing. */
  const FAILED_DOCUMENT_TTL_MS = 60 * 1000;
  const MAX_DOCUMENT_BYTES = 64 * 1024;

  /**
   * A CIMD client's metadata, read from its URL. Only trusted if the document
   * itself claims to be that client_id: that is what ties the name shown to
   * the domain it comes from. Not fetched from private addresses, or this
   * server could be used to peek into the home network on behalf of whoever
   * made up a client_id.
   */
  async function cimdDocument(clientId, req = null) {
    const cached = documents.get(clientId);
    if (cached?.client && Date.now() - cached.at < DOCUMENT_TTL_MS) return cached.client;
    if (cached?.failure && Date.now() - cached.at < FAILED_DOCUMENT_TTL_MS) throw new OAuthScreenError(cached.failure);
    // Anyone may make up a client_id: each one this server goes out to read counts against
    // their address, as a registration does, so it can't be used to send requests elsewhere.
    const allowed = req && limits?.allowRegistration ? limits.allowRegistration(req) : { allowed: true };
    if (!allowed.allowed) throw new OAuthScreenError('client_document_unreachable');
    try {
      const client = await readCimdDocument(clientId);
      if (documents.size > 200) documents.delete(documents.keys().next().value);
      documents.set(clientId, { client, at: Date.now() });
      return client;
    } catch (error) {
      if (error instanceof OAuthScreenError) {
        if (documents.size > 200) documents.delete(documents.keys().next().value);
        documents.set(clientId, { failure: error.code, at: Date.now() });
      }
      throw error;
    }
  }

  async function readCimdDocument(clientId) {

    const u = parseUrl(clientId);
    if (!u || u.hash || u.username || u.password || u.pathname === '/') {
      throw new OAuthScreenError('client_document_url');
    }
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (!allowPrivateCimd) {
      if (u.protocol !== 'https:') throw new OAuthScreenError('client_document_https');
      if (net.isIP(host)) throw new OAuthScreenError('client_document_ip');
    }
    // Every address the name has is checked, and the request goes to those, not to a new lookup:
    // one inside a network among public ones is enough to refuse.
    const addresses = net.isIP(host) ? [{ address: host, family: net.isIP(host) }]
      : await Promise.resolve().then(() => cimdLookup(host, { all: true })).catch(() => []);
    if (!Array.isArray(addresses) || !addresses.length) {
      throw new OAuthScreenError(allowPrivateCimd ? 'client_document_unreachable' : 'client_document_private');
    }
    if (!allowPrivateCimd && addresses.some((a) => !isPublicAddress(a.address))) {
      throw new OAuthScreenError('client_document_private');
    }

    const body = await readPinned(u, addresses, { timeoutMs: 5000, maxBytes: MAX_DOCUMENT_BYTES });
    let doc;
    try { doc = JSON.parse(body.toString('utf8')); } catch {
      throw new OAuthScreenError('client_document_invalid');
    }

    if (doc?.client_id !== clientId) throw new OAuthScreenError('client_document_mismatch');
    if (!Array.isArray(doc.redirect_uris) || !doc.redirect_uris.length
      || !doc.redirect_uris.every((r) => typeof r === 'string' && acceptableRedirect(r))) {
      throw new OAuthScreenError('client_document_invalid');
    }
    if (doc.token_endpoint_auth_method && doc.token_endpoint_auth_method !== 'none') {
      throw new OAuthScreenError('client_document_invalid');
    }
    const client = {
      client_id: clientId,
      name: String(doc.client_name || u.hostname).slice(0, 100),
      redirect_uris: doc.redirect_uris,
      public: true,
      verified: true,            // the name comes from the client_id's domain
    };
    return client;
  }

  /** The client by its id, from CIMD or from registration. Throws if unknown. */
  async function findClient(clientId, req = null) {
    if (!clientId) throw new OAuthScreenError('client_missing');
    if (isCimdClient(clientId)) return cimdDocument(clientId, req);
    const row = db.get(`SELECT * FROM ${T.clients} WHERE client_id = ?`, clientId);
    if (!row) throw new OAuthScreenError('client_unknown');
    return {
      client_id: row.client_id,
      name: row.name,
      redirect_uris: JSON.parse(row.redirect_uris),
      public: !row.secret_hash,
      secret_hash: row.secret_hash,
      verified: false,           // the name was chosen by whoever registered
    };
  }

  /* ----------------------------- metadata ------------------------------- */

  const serverMetadata = () => ({
    issuer: ISSUER,
    authorization_endpoint: `${BASE_URL}${AUTHORIZE}`,
    token_endpoint: `${BASE_URL}${routes}/token`,
    registration_endpoint: `${BASE_URL}${routes}/register`,
    revocation_endpoint: `${BASE_URL}${routes}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  });

  /* --------------------------- registration ----------------------------- */

  async function register(req, res) {
    const allowed = limits.allowRegistration(req);
    if (!allowed.allowed) {
      oauthError(res, 429, 'temporarily_unavailable', 'Too many registrations from this address',
        { 'Retry-After': String(allowed.retryAfter) });
      return;
    }
    let data;
    try { data = JSON.parse((await readBody(req)) || '{}'); } catch { data = null; }
    if (!data || typeof data !== 'object') {
      oauthError(res, 400, 'invalid_client_metadata', 'The body must be JSON');
      return;
    }
    const redirects = data.redirect_uris;
    if (!Array.isArray(redirects) || !redirects.length || redirects.length > 10
      || !redirects.every((r) => typeof r === 'string' && r.length <= 500 && acceptableRedirect(r))) {
      oauthError(res, 400, 'invalid_redirect_uri',
        'redirect_uris must be https, loopback or native app URIs');
      return;
    }
    const method = data.token_endpoint_auth_method || 'client_secret_basic';
    if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) {
      oauthError(res, 400, 'invalid_client_metadata', `token_endpoint_auth_method "${method}" is not supported`);
      return;
    }
    const grantTypes = data.grant_types || ['authorization_code'];
    if (!Array.isArray(grantTypes)
      || !grantTypes.every((g) => ['authorization_code', 'refresh_token'].includes(g))) {
      oauthError(res, 400, 'invalid_client_metadata', 'Only authorization_code and refresh_token');
      return;
    }
    const responseTypes = data.response_types || ['code'];
    if (!Array.isArray(responseTypes) || responseTypes.some((r) => r !== 'code')) {
      oauthError(res, 400, 'invalid_client_metadata', 'Only response_type "code"');
      return;
    }

    const clientId = randomValue(OAUTH_PREFIXES.client);
    const secret = method === 'none' ? null : randomValue(OAUTH_PREFIXES.secret);
    const name = String(data.client_name || '').trim().slice(0, 100) || 'Unnamed application';
    db.run(
      `INSERT INTO ${T.clients} (client_id, secret_hash, name, redirect_uris) VALUES (?, ?, ?, ?)`,
      clientId, secret ? hash(secret) : null, name, JSON.stringify(redirects),
    );
    sendJson(res, 201, {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_name: name,
      redirect_uris: redirects,
      grant_types: grantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: method,
    }, CORS);
  }

  /* --------------------------- authorization ---------------------------- */

  /**
   * Checks client and redirect URI. Until they match, an error must NOT be
   * sent back to the client: the URI could be an attacker's. It is shown on
   * screen and that's it.
   */
  async function checkClient(p, req = null) {
    let client;
    try { client = await findClient(p.get('client_id'), req); } catch (err) {
      if (err instanceof OAuthScreenError) return { failure: err.code };
      throw err;
    }
    const redirect = p.get('redirect_uri')
      || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : null);
    if (!redirect || !registeredRedirect(client.redirect_uris, redirect)) {
      return { failure: 'redirect_not_registered' };
    }
    return { client, redirect };
  }

  /**
   * What is wrong with the rest of the request, as [OAuth error, description].
   * It is shown on screen, not sent to the redirect URI: anyone can register a
   * client with their own redirect (or publish a CIMD document), and a link to
   * /oauth/authorize with a wrong response_type would otherwise bounce the
   * person, with no click of theirs, from this domain to that one (RFC 9700
   * §4.11.2, "authorization server as open redirector"). Claude and ChatGPT
   * always send these right; only "Cancel", a person's own click, goes back.
   */
  function checkRequest(p) {
    if (p.get('response_type') !== 'code') return ['unsupported_response_type', 'Only response_type=code'];
    if (!p.get('code_challenge') || p.get('code_challenge_method') !== 'S256') {
      return ['invalid_request', 'PKCE with code_challenge_method=S256 is required'];
    }
    if (!/^[\w-]{43,128}$/.test(p.get('code_challenge'))) return ['invalid_request', 'Invalid code_challenge'];
    const resource = p.get('resource');
    if (resource && resource.replace(/\/$/, '') !== RESOURCE) {
      return ['invalid_target', `The resource must be ${RESOURCE}`];
    }
    return null;
  }

  function redirectBack(res, redirect, params) {
    const target = new URL(redirect);
    for (const [k, v] of Object.entries(params)) if (v != null && v !== '') target.searchParams.set(k, v);
    target.searchParams.set('iss', ISSUER);
    res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
    res.end();
  }

  /** The consent CSRF: ties the session to this very request. */
  const csrfFor = (req, p) => sessions.sign(['client_id', 'redirect_uri', 'code_challenge']
    .reduce((acc, k) => `${acc}|${p.get(k) ?? ''}`, sessions.tokenFrom(req) || ''));

  /**
   * The consent screen's CSP. `form-action` has to allow the redirect URI: the
   * browser applies it to the redirect that follows the form submission too,
   * and without it "Allow" would never arrive.
   */
  function screenCsp(redirect) {
    const u = parseUrl(redirect);
    const target = !u ? '' : (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : u.protocol;
    return [
      "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self'",
      `form-action 'self' ${target}`.trim(), "frame-ancestors 'none'", "base-uri 'none'", "object-src 'none'",
    ].join('; ');
  }

  /**
   * A translated sentence as HTML: the text is escaped, and the values are
   * inserted already escaped and, where it helps, in bold.
   */
  const htmlText = (t, key, vars = {}) => {
    const marks = {};
    const placeholders = Object.fromEntries(Object.keys(vars).map((k, i) => {
      marks[`\u0000${i}\u0000`] = vars[k];
      return [k, `\u0000${i}\u0000`];
    }));
    let out = escapeHtml(t(key, { app: appName, ...placeholders }));
    for (const [mark, value] of Object.entries(marks)) out = out.split(escapeHtml(mark)).join(value);
    return out;
  };
  const strong = (text) => `<strong>${escapeHtml(text)}</strong>`;

  /** The person's own theme, when they chose one: the page follows it from the first paint. */
  const themeOf = (user) => (user?.theme === 'light' || user?.theme === 'dark' ? user.theme : null);

  function screen(res, status, { lang, title, body, redirect = null, theme = null }) {
    res.setHeader('Content-Security-Policy', screenCsp(redirect));
    res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(page({ lang, title, body, theme }));
  }

  function errorScreen(req, res, code, vars = {}) {
    const user = users.fromRequest(req);
    const { lang, t } = texts(req, user);
    screen(res, 400, {
      lang,
      theme: themeOf(user),
      title: t('oauth.cannotConnect'),
      body: `<h1>${htmlText(t, 'oauth.cannotConnect')}</h1>
<p class="oauth__text">${htmlText(t, `oauth.error.${code}`, vars)}</p>
<p class="oauth__text">${htmlText(t, 'oauth.goBack')}</p>`,
    });
  }

  /** The authorization request again, to come back to it after signing in elsewhere. */
  const requestQuery = (p) => new URLSearchParams(REQUEST_FIELDS.filter((k) => p.get(k) != null).map((k) => [k, p.get(k)])).toString();

  /**
   * The consent screen. Signed in, it only asks for permission; if not, for a
   * username and password too; with `challenge` (the password passed and a
   * second step is on), for the code from the person's app. With `adminsOnly`, a signed-in
   * administrator is told what they give, and asked what `confirm` says ('password',
   * 'password_code', or 'session': a link to sign in again, back to this very request).
   */
  function consentScreen(req, res, p, { client, redirect }, { user = null, error = null, challenge = null, confirm = null } = {}) {
    const { lang, t } = texts(req, user);
    const again = user && confirm === 'session' && adminsOnly?.again ? adminsOnly.again(`${AUTHORIZE}?${requestQuery(p)}`) : null;
    const confirmation = !user || !adminsOnly ? '' : `<p class="oauth__warning">${htmlText(t, 'oauth.admin.notice')}</p>
${confirm === 'password' || confirm === 'password_code' ? `<p class="oauth__text">${htmlText(t, 'oauth.admin.confirm')}</p>
<label class="field"><span>${htmlText(t, 'oauth.password')}</span>
<input name="admin_password" type="password" autocomplete="current-password" required autofocus></label>` : ''}
${confirm === 'password_code' ? `<label class="field"><span>${htmlText(t, 'oauth.code')}</span>
<input name="admin_code" autocomplete="one-time-code" inputmode="numeric" required autocapitalize="none" spellcheck="false"></label>` : ''}
${again ? `<p class="oauth__text">${htmlText(t, 'oauth.admin.session')}</p>
<p class="oauth__text"><a class="btn" href="${escapeHtml(again)}">${htmlText(t, 'oauth.admin.signInAgain')}</a></p>` : ''}`;
    const target = parseUrl(redirect);
    const loopback = target && target.protocol === 'http:' && LOOPBACK.has(target.hostname);
    const redirectHost = target ? (target.host || target.protocol) : redirect;
    const origin = client.verified ? parseUrl(client.client_id)?.hostname : null;
    const hidden = REQUEST_FIELDS
      .map((k) => (p.get(k) != null ? `<input type="hidden" name="${k}" value="${escapeHtml(p.get(k))}">` : ''))
      .join('\n');
    const who = origin ? `${strong(client.name)} (${escapeHtml(origin)})` : strong(client.name);

    screen(res, 200, {
      lang,
      title: t('oauth.connectTitle', { app: appName }),
      redirect,
      theme: themeOf(user),
      body: `<h1>${htmlText(t, 'oauth.connectTitle')}</h1>
<p class="oauth__text">${htmlText(t, 'oauth.wants', { client: who })}</p>
${client.verified ? '' : `<p class="oauth__text oauth__note">${htmlText(t, 'oauth.unverified')}</p>`}
<p class="oauth__text">${htmlText(t, 'oauth.returnTo', { host: strong(redirectHost) })}</p>
${loopback ? `<p class="oauth__warning">${htmlText(t, 'oauth.loopback')}</p>` : ''}
${error ? `<p class="oauth__error" role="alert">${htmlText(t, `oauth.${error}`)}</p>` : ''}
<form class="oauth__form" method="post" action="${escapeHtml(AUTHORIZE)}">
${hidden}
${user
    ? `<input type="hidden" name="csrf" value="${escapeHtml(csrfFor(req, p))}">
<p class="oauth__text">${htmlText(t, 'oauth.signedInAs', { user: strong(users.handle(user)) })}</p>
${confirmation}`
    : challenge ? `<input type="hidden" name="challenge" value="${escapeHtml(challenge)}">
<label class="field"><span>${htmlText(t, 'oauth.code')}</span>
<input name="code" autocomplete="one-time-code" required autocapitalize="none" spellcheck="false" autofocus></label>
<p class="oauth__text oauth__note">${htmlText(t, 'oauth.codeHint')}</p>`
      : externalSignIn ? '' : `<label class="field"><span>${htmlText(t, 'oauth.username')}</span>
<input name="username" autocomplete="username" required autocapitalize="none" spellcheck="false"></label>
<label class="field"><span>${htmlText(t, 'oauth.password')}</span>
<input name="password" type="password" autocomplete="current-password" required></label>`}
<div class="oauth__actions">
${!user && !challenge && externalSignIn
    ? `<a class="btn btn--primary" href="${escapeHtml(externalSignIn.url(`${AUTHORIZE}?${requestQuery(p)}`))}">${htmlText(t, 'oauth.signInWith', { provider: externalSignIn.name })}</a>`
    : `<button class="btn btn--primary" type="submit" name="decision" value="allow">${htmlText(t, user ? 'oauth.allow' : challenge ? 'oauth.verifyAndAllow' : 'oauth.signInAndAllow')}</button>`}
<button class="btn" type="submit" name="decision" value="cancel" formnovalidate>${htmlText(t, 'oauth.cancel')}</button>
</div>
</form>`,
    });
  }

  async function authorize(req, res, url) {
    const p = req.method === 'POST' ? await readForm(req) : url.searchParams;
    const checked = await checkClient(p, req);
    if (checked.failure) {
      errorScreen(req, res, checked.failure);
      return;
    }
    const { client, redirect } = checked;
    const bad = checkRequest(p);
    if (bad) {
      errorScreen(req, res, 'request_invalid', { reason: escapeHtml(`${bad[0]}: ${bad[1]}`) });
      return;
    }

    let user = users.fromRequest(req);
    // Signed in as someone who may not give it: why, and no button to press.
    if (user && !admitted(user)) {
      errorScreen(req, res, 'admin_only');
      return;
    }
    if (req.method === 'GET') {
      consentScreen(req, res, p, checked, { user, confirm: user && adminsOnly ? await adminsOnly.ask(user) : null });
      return;
    }

    // Without a session the form has no token to prove it is this screen's: a page of another
    // site could post someone else's name and password and leave this browser signed in to that
    // account (login CSRF). Browsers say where a form comes from: only this site's is taken.
    if (!user && !fromThisSite(req)) {
      errorScreen(req, res, 'request_expired');
      return;
    }

    if (p.get('decision') !== 'allow') {
      redirectBack(res, redirect, {
        error: 'access_denied', error_description: 'The user did not give permission', state: p.get('state'),
      });
      return;
    }

    if (user) {
      // With the session open the password isn't asked again, but the form has
      // to come from the screen that was shown, not from another page.
      const csrf = p.get('csrf') || '';
      const expected = csrfFor(req, p);
      if (csrf.length !== expected.length
        || !crypto.timingSafeEqual(Buffer.from(csrf), Buffer.from(expected))) {
        errorScreen(req, res, 'request_expired');
        return;
      }
      // An open session is not enough to hand an assistant the administrator's powers: who they
      // are, again (their password and code, or a sign-in again), as /admin asks before changing
      // someone's identity. A stolen cookie alone gets no token here.
      if (adminsOnly) {
        try {
          await adminsOnly.confirm(req, user, p);
        } catch (err) {
          const error = CONFIRM_ERRORS[err?.code];
          if (!error) throw err;
          log(`[oauth] user #${user.id} not confirmed for "${client.name}": ${err.code}`);
          consentScreen(req, res, p, checked, { user, error, confirm: await adminsOnly.ask(user) });
          return;
        }
      }
    } else if (externalSignIn) {
      // Signing in happens at the provider: back to the screen, with its link.
      consentScreen(req, res, p, checked);
      return;
    } else if (secondStep && p.get('challenge') != null) {
      // The second step: the password passed on the screen before.
      let pending = null;
      try { pending = secondStep.userOf(p.get('challenge')); } catch { pending = null; }
      if (!pending) {
        consentScreen(req, res, p, checked, { error: 'signInAgain' });
        return;
      }
      try {
        secondStep.pass(req, pending.id, p.get('code') || '');
      } catch (err) {
        const error = err?.code === 'too_many_attempts' ? 'tooManyAttempts' : 'badCode';
        consentScreen(req, res, p, checked, { challenge: p.get('challenge'), error });
        return;
      }
      user = pending;
      if (!admitted(user)) {
        errorScreen(req, res, 'admin_only');
        return;
      }
      sessions.open(res, user.id, { req });
    } else {
      const name = p.get('username') || '';
      if (!limits.checkLogin(req, name).allowed) {
        consentScreen(req, res, p, checked, { error: 'tooManyAttempts' });
        return;
      }
      user = users.login(name, p.get('password') || '');
      if (!user) {
        limits.loginFailed(req, name);
        consentScreen(req, res, p, checked, { error: 'badCredentials' });
        return;
      }
      limits.loginSucceeded(req, name);
      // The password was right, but this server isn't theirs to open: said before any second step.
      if (!admitted(user)) {
        errorScreen(req, res, 'admin_only');
        return;
      }
      // With a second step on, the password only earns the screen that asks for the code.
      if (secondStep?.required(user)) {
        consentScreen(req, res, p, checked, { challenge: secondStep.challengeFor(user.id) });
        return;
      }
      // The browser session is opened on the way, as when signing in to the app.
      sessions.open(res, user.id, { req });
    }

    if (!client.verified) {
      db.run(`UPDATE ${T.clients} SET last_used_at = datetime('now') WHERE client_id = ?`, client.client_id);
    }
    const code = randomValue('');
    codes.set(hash(code), {
      userId: user.id,
      clientId: client.client_id,
      name: client.name,
      redirect,
      explicitRedirect: !!p.get('redirect_uri'),
      challenge: p.get('code_challenge'),
      scope: p.get('scope') || '',
      expires: Date.now() + CODE_TTL_MS,
      grantId: null,
    });
    log(`[oauth] user #${user.id} gives permission to "${client.name}"`);
    redirectBack(res, redirect, { code, state: p.get('state') });
  }

  /**
   * Whether a request comes from this site's own pages, as the browser says: `Sec-Fetch-Site`
   * (every current browser sends it), else an `Origin` that is this site's. A request that
   * says neither (an old browser, a script with no page around it) is let through, as before:
   * what this guards against is a page of another site, and a browser says where that is.
   */
  function fromThisSite(req) {
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (site) return site === 'same-origin' || site === 'none';
    const origin = req.headers.origin;
    if (!origin) return true;
    return origin === new URL(BASE_URL).origin;
  }

  /* ------------------------------ tokens -------------------------------- */

  /** Who is calling the token endpoint. Returns the client_id or null. */
  async function authenticateClient(req, p) {
    let clientId = p.get('client_id');
    let secret = p.get('client_secret');
    const basic = String(req.headers.authorization || '').match(/^basic\s+(.+)$/i);
    if (basic) {
      const [id, key] = Buffer.from(basic[1], 'base64').toString('utf8').split(':');
      // A header that doesn't decode ("%") is a wrong credential: 401, not a 500 and an alert.
      try {
        clientId = decodeURIComponent(id || '');
        secret = decodeURIComponent(key || '');
      } catch {
        return null;
      }
    }
    let client;
    try { client = await findClient(clientId, req); } catch { return null; }
    if (client.public) return client.client_id;
    if (!secret || hash(secret) !== client.secret_hash) return null;
    return client.client_id;
  }

  function issue(grantId, scope) {
    const access = randomValue(OAUTH_PREFIXES.access);
    const refresh = randomValue(OAUTH_PREFIXES.refresh);
    db.run(`INSERT INTO ${T.tokens} (token_hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)`,
      hash(access), grantId, 'access', sqlTime(Date.now() + ACCESS_TTL_S * 1000));
    db.run(`INSERT INTO ${T.tokens} (token_hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)`,
      hash(refresh), grantId, 'refresh', sqlTime(Date.now() + refreshDays * 86400 * 1000));
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      ...(scope ? { scope } : {}),
    };
  }

  // Tokens go first on purpose: the app's database may not enforce foreign keys.
  const revokeGrant = (grantId) => {
    db.run(`DELETE FROM ${T.tokens} WHERE grant_id = ?`, grantId);
    db.run(`DELETE FROM ${T.grants} WHERE id = ?`, grantId);
  };

  async function token(req, res) {
    const p = await readForm(req);
    const resource = p.get('resource');
    if (resource && resource.replace(/\/$/, '') !== RESOURCE) {
      oauthError(res, 400, 'invalid_target', `The resource must be ${RESOURCE}`);
      return;
    }
    const clientId = await authenticateClient(req, p);
    if (!clientId) {
      oauthError(res, 401, 'invalid_client', 'Unknown client or wrong credentials');
      return;
    }

    if (p.get('grant_type') === 'authorization_code') {
      const key = hash(p.get('code') || '');
      const pending = codes.get(key);
      if (!pending || pending.expires < Date.now() || pending.clientId !== clientId) {
        oauthError(res, 400, 'invalid_grant', 'Invalid or expired code');
        return;
      }
      if (pending.grantId) {
        // A code exchanged twice: someone else has it. Everything that came
        // out of it goes (OAuth 2.1, §4.1.3).
        revokeGrant(pending.grantId);
        codes.delete(key);
        oauthError(res, 400, 'invalid_grant', 'That code was already used');
        return;
      }
      const redirect = p.get('redirect_uri');
      if ((pending.explicitRedirect || redirect) && redirect !== pending.redirect) {
        oauthError(res, 400, 'invalid_grant', 'redirect_uri does not match the authorization');
        return;
      }
      const verifier = p.get('code_verifier') || '';
      const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
      if (!/^[\w.~-]{43,128}$/.test(verifier) || challenge !== pending.challenge) {
        oauthError(res, 400, 'invalid_grant', 'code_verifier does not match the code_challenge');
        return;
      }
      const target = parseUrl(pending.redirect);
      const { lastInsertRowid } = db.run(
        `INSERT INTO ${T.grants} (user_id, client_id, client_name, redirect_host) VALUES (?, ?, ?, ?)`,
        pending.userId, clientId, pending.name, target?.host || target?.protocol || null,
      );
      pending.grantId = Number(lastInsertRowid);
      try {
        whenGranted?.({ grantId: pending.grantId, userId: pending.userId, clientName: pending.name, req });
      } catch (err) {
        log(`[oauth] what follows grant ${pending.grantId} failed: ${err.message}`);
      }
      sendJson(res, 200, issue(pending.grantId, pending.scope), CORS);
      return;
    }

    if (p.get('grant_type') === 'refresh_token') {
      const row = db.get(
        `SELECT t.*, g.client_id FROM ${T.tokens} t JOIN ${T.grants} g ON g.id = t.grant_id
         WHERE t.token_hash = ? AND t.kind = 'refresh'`,
        hash(p.get('refresh_token') || ''),
      );
      if (!row || row.client_id !== clientId || row.expires_at <= sqlTime(Date.now())) {
        oauthError(res, 400, 'invalid_grant', 'Invalid or expired refresh token');
        return;
      }
      if (row.used_at) {
        // A refresh token already exchanged shows up again: it was copied.
        revokeGrant(row.grant_id);
        log(`[oauth] refresh token reused: grant ${row.grant_id} revoked`);
        oauthError(res, 400, 'invalid_grant', 'Refresh token already used');
        return;
      }
      // Kept only to tell that it came back (a copy): a week, not the 60 days it had left.
      db.run(`UPDATE ${T.tokens} SET used_at = datetime('now'), expires_at = MIN(expires_at, ?) WHERE token_hash = ?`,
        sqlTime(Date.now() + USED_REFRESH_KEPT_DAYS * 86400 * 1000), row.token_hash);
      // The previous access token stops working: with the new pair it is not needed.
      db.run(`DELETE FROM ${T.tokens} WHERE grant_id = ? AND kind = 'access'`, row.grant_id);
      sendJson(res, 200, issue(row.grant_id, p.get('scope') || ''), CORS);
      return;
    }

    oauthError(res, 400, 'unsupported_grant_type', 'Only authorization_code and refresh_token');
  }

  /** RFC 7009: revoking a token revokes the whole grant. Always answers 200. */
  async function revoke(req, res) {
    const p = await readForm(req);
    const row = db.get(`SELECT grant_id FROM ${T.tokens} WHERE token_hash = ?`, hash(p.get('token') || ''));
    if (row) revokeGrant(row.grant_id);
    res.writeHead(200, { ...CORS, 'Cache-Control': 'no-store' });
    res.end();
  }

  /* ------------------------------- routes ------------------------------- */

  /** Handles the OAuth routes. Returns false if they aren't its own or it is off. */
  async function handle(req, res, url) {
    if (!enabled) return false;
    const path = url.pathname;
    // A second server answers only its own paths: its routes, its resource's metadata and its
    // issuer's (RFC 8414 puts the issuer's path after the well-known one; some clients put it before).
    const asMetadata = own ? path === AS_METADATA_PATH || path.startsWith(`${AS_METADATA_PATH}/`)
      : path === AS_METADATA || path === `${issuerPath}${AS_METADATA_PATH}`;
    const resourceMetadata = own ? path === METADATA_PATH || path === RESOURCE_METADATA : path === RESOURCE_METADATA;
    const ours = path.startsWith(`${routes}/`) || asMetadata || resourceMetadata
      || (own && (path === METADATA_PATH || path.startsWith(`${METADATA_PATH}/`)));
    if (!ours) return false;

    if (req.method === 'OPTIONS' && path !== AUTHORIZE) {
      res.writeHead(204, {
        ...CORS,
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version',
        'Access-Control-Max-Age': '86400',
      });
      res.end();
      return true;
    }

    if (resourceMetadata) {
      sendJson(res, 200, {
        resource: RESOURCE,
        authorization_servers: [ISSUER],
        bearer_methods_supported: ['header'],
        resource_name: appName,
      }, CORS);
      return true;
    }
    if (asMetadata) {
      sendJson(res, 200, serverMetadata(), CORS);
      return true;
    }
    try {
      if (path === `${routes}/register` && req.method === 'POST') { await register(req, res); return true; }
      if (path === AUTHORIZE && (req.method === 'GET' || req.method === 'POST')) {
        await authorize(req, res, url);
        return true;
      }
      if (path === `${routes}/token` && req.method === 'POST') { await token(req, res); return true; }
      if (path === `${routes}/revoke` && req.method === 'POST') { await revoke(req, res); return true; }
    } catch (err) {
      if (err?.message === 'body_too_large') {
        oauthError(res, 413, 'invalid_request', 'Body too large');
        return true;
      }
      throw err;
    }

    oauthError(res, 404, 'not_found', 'Unknown OAuth path');
    return true;
  }

  /* -------------------------------- use --------------------------------- */

  /** The user of an access token issued here, or null. */
  function userFromAccessToken(tokenValue) {
    if (!enabled || !String(tokenValue || '').startsWith(OAUTH_PREFIXES.access)) return null;
    const row = db.get(
      `SELECT g.id AS grant_id, g.user_id, g.last_used_at FROM ${T.tokens} t JOIN ${T.grants} g ON g.id = t.grant_id
       WHERE t.token_hash = ? AND t.kind = 'access' AND t.expires_at > datetime('now')`,
      hash(tokenValue),
    );
    if (!row) return null;
    const user = users.byId(row.user_id);
    // An account the admin disabled keeps its grants, unused, until it comes back.
    if (!user || user.disabled_at) return null;
    // An administrator no longer: what they gave as one opens nothing until they are one again.
    if (!admitted(user)) return null;
    // Settings shows when it was last used: written once a minute at most, not on every call (tokens.js does the same).
    if (!row.last_used_at || row.last_used_at < sqlTime(Date.now() - 60 * 1000)) {
      db.run(`UPDATE ${T.grants} SET last_used_at = datetime('now') WHERE id = ?`, row.grant_id);
    }
    return user;
  }

  /** The MCP's 401 header: where the metadata is, so the client opens the sign-in window. */
  const challenge = (hadToken) =>
    `Bearer resource_metadata="${BASE_URL}${RESOURCE_METADATA}"${hadToken ? ', error="invalid_token"' : ''}`;

  /** The applications a user has given permission to, for Settings. */
  const grantsOf = (userId) => db.all(
    `SELECT id, client_name, client_id, redirect_host, created_at, last_used_at
     FROM ${T.grants} WHERE user_id = ? ORDER BY COALESCE(last_used_at, created_at) DESC`,
    userId,
  ).map((g) => ({ ...g, client_id: isCimdClient(g.client_id) ? g.client_id : undefined }));

  function revokeGrantOf(grantId, userId) {
    const row = db.get(`SELECT id FROM ${T.grants} WHERE id = ? AND user_id = ?`, grantId, userId);
    if (!row) return false;
    revokeGrant(row.id);
    return true;
  }

  /** Every permission given, whoever gave it, for whoever runs the install (a second server's, in /admin). */
  const allGrants = () => db.all(
    `SELECT id, user_id, client_name, client_id, redirect_host, created_at, last_used_at
     FROM ${T.grants} ORDER BY COALESCE(last_used_at, created_at) DESC`,
  ).map((g) => ({ ...g, client_id: isCimdClient(g.client_id) ? g.client_id : undefined }));

  /** One permission, whoever gave it: false when there is none with that id. */
  function revokeAnyGrant(grantId) {
    const row = db.get(`SELECT id FROM ${T.grants} WHERE id = ?`, grantId);
    if (!row) return false;
    revokeGrant(row.id);
    return true;
  }

  /** Everything of a user, when their account is deleted. */
  function forgetUser(userId) {
    for (const g of db.all(`SELECT id FROM ${T.grants} WHERE user_id = ?`, userId)) revokeGrant(g.id);
  }

  /**
   * Periodic cleanup: expired tokens, grants with no live token left,
   * forgotten codes and registered clients never used —Claude registers one
   * on every new connection and most of them stay there—.
   */
  function purge() {
    db.run(`DELETE FROM ${T.tokens} WHERE expires_at <= datetime('now')`);
    db.run(`DELETE FROM ${T.grants} WHERE created_at < datetime('now', '-1 day')
            AND id NOT IN (SELECT grant_id FROM ${T.tokens})`);
    db.run(`DELETE FROM ${T.clients} WHERE created_at < datetime('now', '-7 days')
            AND (last_used_at IS NULL OR last_used_at < datetime('now', '-60 days'))
            AND client_id NOT IN (SELECT client_id FROM ${T.grants})`);
    const now = Date.now();
    for (const [key, c] of codes) if (c.expires < now) codes.delete(key);
  }

  return {
    enabled, resource: RESOURCE,
    handle, userFromAccessToken, challenge, grantsOf, revokeGrant: revokeGrantOf, forgetUser, purge,
    allGrants, revokeAnyGrant,
  };
}
