/**
 * An app on the suite: every module wired from its configuration, and the HTTP
 * server that dispatches in the order the apps learned the hard way.
 *
 *   // server/platform.js — the services, once, for the whole app to import
 *   import product from '../suite.config.js';
 *   export const suite = createSuite({ config: product, migrations, hooks });
 *
 *   // server/index.js — the server
 *   createApp({ suite, publicDir, routes, mcp, serializeUser }).listen();
 *
 * `createSuite` reads suite.config.js and the environment, opens the database,
 * runs the app's migrations and then the suite's, and creates sessions,
 * accounts, API tokens, the audit log, the brake, plans, and —when the
 * configuration says so— organizations, billing, WorkOS and the built-in OAuth.
 * A configuration with errors, a misspelled plan catalog or a half-set WorkOS
 * stop the start, saying what is wrong.
 *
 * `createApp` adds the common routes (/api/auth, /api/me, /api/admin,
 * /api/orgs, /api/billing), the MCP endpoint with the app's tools, the app's
 * own routes, its static files, the periodic clean-ups, hot reload and an
 * orderly shutdown.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resolveConfig } from './config.js';
import { openDatabase } from './db.js';
import { migrate } from './migrate.js';
import { SUITE_MIGRATIONS } from './schema.js';
import { randomToken } from './crypto.js';
import { createSessions, resolveSessionSecret } from './sessions.js';
import { createAccounts } from './accounts.js';
import { createTokens } from './tokens.js';
import {
  createDevices, registerDevicesApi, deviceActionOf, deviceActionsProblem,
} from './devices.js';
import { createDevicePages, connectAfterSignIn } from './device-pages.js';
import { serverFor, jobRunner, startSuiteJobs, handleProcessSignals, listenAndSay, MINUTE_BEFORE_SWEEP } from './runtime.js';
import { createAudit } from './audit.js';
import { createRateLimiter } from './rate-limit.js';
import { createEntitlements } from './entitlements.js';
import { createOrganizations } from './organizations.js';
import {
  createBilling, registerBillingApi, combinedBilling, registerBillingOverviewApi, registerBillingAdminApi, billingOverview,
  founderPriceOpen, joinedEarly,
} from './billing.js';
import { billingProviderOf, storeProviderOf } from './providers.js';
import { createAffiliates, registerAffiliatesApi } from './affiliates.js';
import { createCreatorInvitations, registerCreatorInvitationsApi, INVITATION_PATH } from './creator-invitations.js';
import { createOrigins, registerOriginsApi } from './origins.js';
import { createMetrics, registerMetricsApi } from './metrics.js';
import { createTerms, registerTermsApi, TERMS_PATH, OPEN_ROUTES as TERMS_OPEN_ROUTES } from './terms.js';
import { createStoreBilling, registerStoreApi } from './stores.js';
import { createWorkosClient, WorkosUnavailable } from './workos.js';
import { createWorkosAccounts, workosUsers, workosConnections } from './workos-accounts.js';
import { registerWorkosSecurityApi, createFreshSignIns } from './workos-security.js';
import { watchPasswordResets } from './workos-events.js';
import { createOidcClient, createOidcAccounts } from './oidc.js';
import { createMailer } from './mail.js';
import { mailBrand } from './mail-layout.js';
import { createStrangerInvites, registerUnsubscribeApi } from './stranger-invites.js';
import { createShareMail } from './share-mail.js';
import { createShareBrake, SUITE_OFFERS_PER_HOUR } from './share-brake.js';
import { createOwnership, createGoneBrake } from './ownership.js';
import { inZoneOf } from './time.js';
import { createAlerts } from './alerts.js';
import { createAdminNotices, registerAdminNoticesApi } from './admin-notices.js';
import { cloudflareCountry, clientIp, conflict } from './http.js';
import { createAccountMail } from './account-mail.js';
import { createAccountDeletion, deletionTicket, ticketSigner } from './account-deletion.js';
import { createTexts } from './i18n.js';
import { createOAuthServer } from './oauth.js';
import { brandedPage } from './oauth-page.js';
import { createAdminMcp, registerAdminMcpApi, localConfirmation } from './admin-mcp.js';
import { brandedAdmin } from './brand.js';
import { brandedNotFound } from './brand.js';
import { createTwoFactor } from './two-factor.js';
import { createLive } from './live.js';
import { createRevoker } from './revoke.js';
import { createIdempotency } from './idempotency.js';
import { createPush, vapidKeys } from './push.js';
import { createNativePush, registerNativePushApi } from './native-push.js';
import { createUploads } from './uploads.js';
import { createStorage } from './storage.js';
import { createUploadLinks, registerUploadLinksApi } from './mcp-files.js';
import { createPortability, registerPortabilityApi, withImportCeiling } from './portability.js';
import { createMcpServer, dailyLimitText, weeklyLimitText } from './mcp.js';
import {
  registerAuthApi, registerAccountMailApi, registerProfileApi, registerAdminApi, registerOrganizationsApi, registerPushApi,
  identityCheck, registerMeApi,
} from './api.js';
import { definePrefs, userSerializer } from './prefs.js';
import {
  HttpError, badRequest, createRouter, sendJson, sendError, sendText, serveStatic, securityHeaders, checkOrigin, unauthorized,
} from './http.js';
import { staticFile } from './http.js';
import { fingerprint } from './host-worker.js';
import { createAppLinks } from './app-links.js';
import { SUITE_CATALOGS, mergeCatalogs, CATALOG_FALLBACK } from './i18n.js';
import { aboutAnswer } from './about.js';

const HOUR = 3600 * 1000;
/** The suite's browser code, served at /suite/. */
const WEB_DIR = fileURLToPath(new URL('./web/', import.meta.url));

/** A configuration that can't run: what createSuite throws when it isn't told to exit. */
export class SuiteConfigError extends Error {
  constructor(errors) {
    super(errors.join('\n'));
    this.name = 'SuiteConfigError';
    this.errors = errors;
  }
}

/** Passwords from examples and old defaults: known to anyone, so never used. */
const EXAMPLE_PASSWORDS = new Set([
  'change-this-password', 'changeme', 'change-me',
  // The ones the apps' own .env.example files carried before the suite.
  'cambia-esta-clave', 'cambia-esto',
]);
/** What ADMIN_USER must look like; otherwise the first administrator is "admin". */
const ADMIN_USERNAME = /^[a-zA-Z0-9._-]{2,32}$/;
/** The ADMIN_EMAIL the first administrator's account was last checked for (confirmSeededAdminEmail). */
const SEEDED_ADMIN_EMAIL = 'suite.admin_email_confirmed';

/**
 * @param {object} options
 * @param {object} options.config       suite.config.js (resolved here) or a resolveConfig() result
 * @param {Array}  [options.migrations] the app's own, numbered; they run before the suite's
 * @param {object} [options.hooks]
 *   extraColumns(user) → the app's own columns for a new account;
 *   onUserCreated(user), onUserRemoved(userId);
 *   onDeletionRequested(user), onDeletionCancelled(user): its owner asked to delete an account, or
 *     took it back (account-deletion.js), awaited after the change; one that fails is only logged;
 *   with modules.organizations, onMemberRemoved({ organization, userId, role, reason, by }),
 *     onMemberRoleChanged({ organization, userId, role, previous, by }) and
 *     onOrganizationDeleted({ organization, reason, by }), inside the change's transaction
 *     (organizations.js: the app deletes its own rows with them; one that throws undoes it all);
 *   texts(req, user) → { lang, t } for the OAuth consent screen (oauth-page.js, with app.color
 *     and app.icon), the mail and the notices of `suite.ownership`
 * @param {boolean} [options.exitOnError]  print and exit(1) on a configuration error (default),
 *   or throw a SuiteConfigError (tests)
 */
/**
 * This app on a WorkOS user's metadata (`accounts.sharedIdentity`): its key, `app_<id>`, and its
 * name, in the ASCII WorkOS takes (40 and 600 characters at most).
 */
export function identityMark(app) {
  const ascii = (text) => String(text).normalize('NFKD').replace(/[^ -~]/g, '').trim();
  return { key: `app_${app.id}`.slice(0, 40), name: ascii(app.name).slice(0, 600) || app.id };
}

export function createSuite({
  config: given, migrations = [], hooks = {}, env = process.env, log = console.log, exitOnError = true,
  othersDeclare = false,
}) {
  const config = given?.install ? given : resolveConfig(given, env);
  const tag = `[${config.app.id || 'app'}]`;
  const stop = (errors) => {
    if (!exitOnError) throw new SuiteConfigError(errors);
    for (const error of errors) console.error(`${tag} ${error}`);
    process.exit(1);
  };
  for (const warning of config.warnings) log(`${tag} ${warning}`);
  if (config.errors.length) stop(config.errors);

  const { install } = config;
  const database = openDatabase({ path: install.dbPath });
  migrate(database, migrations, { scope: 'app', log });
  migrate(database, SUITE_MIGRATIONS, { scope: 'suite', log });

  const sessions = createSessions({
    database,
    secret: resolveSessionSecret(database, { value: install.sessionSecret ?? '', tag, log }),
    cookieName: config.sessions.cookieName,
    secureCookies: install.secureCookies,
    idleDays: config.sessions.idleDays,
    maxDays: config.sessions.maxDays,
    trustProxy: install.trustProxy,
  });
  // The tickets that offer back an account waiting to be deleted: signed in memory only (account-deletion.js).
  const signTicket = ticketSigner();
  const accounts = createAccounts({
    database, sessions, minPasswordLength: config.accounts.minPasswordLength, roles: config.accounts.roles,
    extraColumns: hooks.extraColumns, onCreate: hooks.onUserCreated, onRemove: hooks.onUserRemoved,
  });
  const tokens = createTokens({ database, prefix: config.tokens.prefix });
  const audit = createAudit({ database, trustProxy: install.trustProxy });
  // The install's terms, accepted once by every account made from now on (terms.js): marked as it
  // is made, whether the install links its pages yet or not; asked only while it does.
  const terms = createTerms({ database, settings: install.terms ?? null, audit, baseUrl: install.baseUrl, log });
  accounts.whenCreated(terms.noteCreated);
  // An app on a phone, with modules.devices: its token is its own kind, which no route of the suite
  // takes, except, with stores.devices, the store routes and the overview (stores.js).
  const devices = config.modules.devices ? createDevices({
    database, prefix: config.devices.prefix, redirectUris: config.devices.redirectUris,
    idleDays: config.devices.idleDays, audit,
  }) : null;
  // A session of the web opened from a device (devices.webSessions) lives while the device does.
  if (devices) sessions.checkDevices((id) => devices.sessionAlive(id));
  const limiter = createRateLimiter({
    database,
    // A key derived from the session secret: the buckets say nothing without it.
    secret: sessions.sign('rate-limit-buckets'),
    limits: config.rateLimits,
    trustProxy: install.trustProxy,
  });
  // Notices for the open tabs (GET /api/events, with modules.live): the app publishes what changed.
  // A tab's channel lasts while the session it was opened with does: signing out closes it at once.
  const live = createLive({ stillIn: (userId, token) => sessions.stillOpen(token) === userId });
  sessions.whenClosed((userId) => live.recheck(userId));
  accounts.whenRemoved((userId) => live.dropUser(userId, { last: { event: 'account', data: { user_id: userId } } }));
  // A write sent again with the same Idempotency-Key answers what the first did (the outbox's retries).
  const idempotency = createIdempotency({ database });
  // A code from an app after the password; with a provider, the second step is the provider's.
  const twoFactor = install.authProvider === 'local'
    ? createTwoFactor({
      database, sign: sessions.sign, issuer: config.app.name, limiter, onChange: (id) => accounts.changed(id),
    })
    : null;
  // An account that changed —its email confirmed from the mail, a new password, the second
  // step, what the admin changed— tells the person's open tabs, which reload what they show.
  accounts.whenChanged((id) => live.publish({ audience: [id], event: 'account', data: { user_id: id } }));

  let organizations = null;
  const entitlements = createEntitlements({
    database, appId: config.app.id, features: config.features, plans: config.plans,
    defaultPlan: config.defaultPlan, plansJson: install.plansJson ?? null, defaultPlanOverride: install.defaultPlan ?? null,
    earlyAccess: install.earlyAccess ?? null,
    organizationsOf: (user) => (organizations ? organizations.organizationsOf(user) : []),
    organizationsOfMany: (ids) => (organizations ? organizations.organizationsOfMany(ids) : new Map()),
    // An organization's own plan (ofOrganization) is only for one that is there and not archived.
    organizationExists: (id) => Boolean(organizations?.get(id)),
    othersDeclare,
  });
  // What their limits counted goes with them, whatever the billing keeps (forgetOnRemove).
  accounts.whenRemoved((userId) => entitlements.forgetUsage(userId));
  if (config.modules.organizations) {
    organizations = createOrganizations({
      database, roles: config.organizations.roles, seatsOf: entitlements.seatsOf,
      seatRoles: config.organizations.seatRoles, invitationDays: config.organizations.invitationDays,
      kinds: config.organizations.kinds, audit,
    });
    accounts.whenRemoved((userId) => organizations.forgetUser(userId));
    // The app deletes its own rows of a member who goes and of a group deleted, in the same transaction.
    if (hooks.onMemberRemoved) organizations.whenMemberRemoved(hooks.onMemberRemoved);
    if (hooks.onMemberRoleChanged) organizations.whenMemberRoleChanged(hooks.onMemberRoleChanged);
    if (hooks.onOrganizationDeleted) organizations.whenDeleted(hooks.onOrganizationDeleted);
  }

  // The provider the install names, as registered (providers.js): the suite never knows it by name.
  const billingProvider = install.billing
    ? registered(billingProviderOf, 'BILLING_PROVIDER', install.billing.provider)
      .create(install.billing, { products: config.products, rules: config.billing ?? {}, log })
    : null;
  const workosClient = install.authProvider === 'workos' ? createWorkosClient(install.workos) : null;
  const workosPeople = install.authProvider === 'workos' ? workosUsers(accounts, { database }) : null;
  // Who someone is where they sign in: what a subscription is bought for, the
  // same in every app of the suite (billing.js).
  const identities = install.authProvider === 'local' ? null : {
    of: (userId) => {
      const subject = workosPeople ? workosPeople.workosIdOf(userId)
        : accounts.identitiesOf(userId).find((i) => i.provider === install.authProvider)?.subject;
      return subject ? { provider: install.authProvider, subject } : null;
    },
    user: (provider, subject) => {
      if (provider !== install.authProvider) return null;
      return (workosPeople ? workosPeople.byWorkosId(subject) : accounts.byIdentity(provider, subject))?.id ?? null;
    },
  };
  /**
   * The founder's price is for whoever joined during the early access: their
   * account at WorkOS (the same for every app) or, without it, here, made before
   * EARLY_ACCESS_UNTIL. Without that date nobody pays it, and with
   * FOUNDER_OFFER_UNTIL nobody does from that date on (founderPriceOpen).
   */
  async function isFounder(user) {
    if (!founderPriceOpen(install.billing)) return false;
    let joined = joinedAt.get(user.id) ?? user.created_at;
    const workosId = joinedAt.has(user.id) ? null : workosPeople?.workosIdOf(user.id);
    if (workosId) {
      joined = (await workosClient.account(workosId))?.created_at || joined;
      // When someone joined never changes: WorkOS is asked once a process (every page asks, shell.js).
      joinedAt.set(user.id, joined);
    }
    return joinedEarly(install.billing, joined);
  }
  const joinedAt = new Map();
  const billing = config.modules.billing ? createBilling({
    database, entitlements, products: config.products, audit, log, provider: billingProvider, identities, isFounder,
    // While the early access gives everyone its plan (EARLY_ACCESS_PLAN), nothing is sold; and the
    // founder's price has a last day (FOUNDER_OFFER_UNTIL), which the plan section and its notice say.
    opensAt: install.earlyAccess?.until ?? null,
    earlyAccessUntil: install.billing?.earlyAccessUntil ?? null, founderOfferUntil: install.billing?.founderOfferUntil ?? null,
    // Another product's sales (suite.config.js `billing`): off unless the app says.
    ignoreUnknownProducts: config.billing?.ignoreUnknownProducts ?? false, app: config.billing?.app ?? null,
    // With the stores, a person's live store subscription also makes a second one on the web a double charge.
    ...(install.stores ? { otherProviders: [install.stores.provider] } : {}),
    // An event for a group deleted here takes nothing ('gone'), instead of failing at the audit's reference to it.
    ...(organizations ? { organizationGone: (id) => !organizations.exists(id) } : {}),
    // And one heard of only after its group was deleted here is stopped, as at the deletion.
    ...(organizations && config.billing?.stopOnOrganizationDeleted ? { organizationWasDeleted: (id) => organizations.wasDeleted(id) } : {}),
  }) : null;
  // A group deleted (organizations.remove, or emptied with onEmpty: 'delete'), after every app's own
  // hook (a host's modules' too, whenever they joined): its customer link goes; with
  // stopOnOrganizationDeleted its subscriptions stop renewing (marked in the deletion's transaction,
  // asked of the provider once it is over, and again by the hourly sweep if that fails); with
  // forgetOnRemove its subscription rows go, as a person's do.
  if (organizations && billing) {
    organizations.whenDeleted(({ organization }) => billing.organizationDeleted(organization.id, {
      stop: config.billing?.stopOnOrganizationDeleted === true, forget: config.billing?.forgetOnRemove === true,
    }), { last: true });
  }
  // A group archived with nobody left in it (its last member's account deleted, a kind kept when
  // empty): its own subscriptions stop renewing at the end of their period, since nobody is left to
  // cancel them. Only with organizations, and a provider that can
  // stop one.
  if (organizations && billing?.enabled) {
    organizations.whenArchived(({ organization }) => billing.organizationArchived(organization.id));
  }
  // What was paid for before someone had an account here is theirs when they arrive.
  if (billing?.enabled && identities) {
    accounts.whenLinked(({ userId, provider, subject }) => billing.claim(provider, subject, userId));
  }
  // Purchases in the App Store and Google Play (STORE_BILLING), a second instance on the same
  // tables: its grants count with the web's. Nobody is waited for: a store's buyer has an account.
  const storeProvider = install.stores
    ? registered(storeProviderOf, 'STORE_BILLING', install.stores.provider).create(install.stores, { products: config.stores.products, log })
    : null;
  const stores = config.modules.billing && storeProvider ? createStoreBilling({
    database, entitlements, provider: storeProvider, products: config.stores.products, audit, log,
    ignoreUnknownProducts: config.billing?.ignoreUnknownProducts ?? false,
  }) : null;
  // The affiliates' program (affiliates.js), with the billing module, whether `affiliates.enabled` or
  // not: the admin makes creators' campaigns before it opens. Each discount id is kept under the
  // provider and its environment (a sandbox's ids aren't the live account's); a provider without
  // createDiscount leaves the codes to their links.
  const environment = install.billing ? billingProviderOf(install.billing.provider)?.environment?.(install.billing) ?? 'production' : null;
  const affiliates = billing ? createAffiliates({
    database, billing, provider: billing.enabled ? billingProvider : null,
    discountKey: install.billing ? `${install.billing.provider}:${environment}` : null,
    entitlements, accounts, audit, config: config.affiliates, baseUrl: install.baseUrl, secureCookies: install.secureCookies, log,
  }) : null;
  if (affiliates) {
    billing.whenPaid(affiliates.paid);
    billing.whenRefunded(affiliates.refunded);
    billing.discountWith(affiliates.discountFor);
    // Made with a code's cookie in the browser: that code's, read from the sign-in's request.
    accounts.whenCreated(affiliates.attributeLink);
    accounts.whenRemoved((userId) => affiliates.forget(userId));
  }
  // Where each account came from, and each payment with its account's origin (origins.js): what the
  // sign-in carried is written when the account is made, and payments are noted as they arrive, the
  // web's with what was charged and the stores' with their product's listed amount.
  const origins = config.modules.origins ? createOrigins({
    database, baseUrl: install.baseUrl, ownHosts: [install.workos?.authkitDomain, install.oidc?.issuer].filter(Boolean),
    products: config.products || {}, storeProducts: config.stores?.products || {},
    appCookie: config.devices?.connectPage ? `${config.app.id.replace(/-/g, '_')}_connect` : null, log,
  }) : null;
  if (origins) {
    accounts.whenCreated(origins.noteCreated);
    accounts.whenRemoved((userId) => origins.forget(userId));
    billing?.whenPaid((paid) => origins.paid(paid, { provider: billing.provider }));
    billing?.whenRefunded((refund) => origins.refunded(refund, { provider: billing.provider }));
    stores?.whenApplied(origins.applied);
    // A limit of its plan an account runs into, once each (a host tells of its modules' too).
    entitlements.whenLimit(origins.limitReached);
  }
  // How much the app is used (metrics.js), for /admin › Usage: the page's beats, and the figures
  // read from the audit log and the modules when an administrator asks.
  const metrics = config.modules.metrics ? createMetrics({ database, accounts, testEmails: install.adminMcpTestEmails, log }) : null;
  if (metrics) accounts.whenRemoved((userId) => metrics.forget(userId));
  // An account that goes lets go of its links, subscriptions and grants here, never of its login.
  if (config.billing?.forgetOnRemove && (billing || stores)) {
    accounts.whenRemoved((userId) => {
      billing?.forget(userId);
      stores?.forget(userId);
    });
  }

  // A misspelled catalog could leave a barrier open, or charge for nothing.
  const late = [
    ...entitlements.errors.map((e) => `The plan catalog (PLANS) has errors: ${e}`),
    // Only with a provider: without one billing is off and its products sell nothing, so an
    // install whose plans don't include the products' (no PLANS with "pro") still starts.
    ...(billingProvider ? billing?.errors || [] : []).map((e) => `The products (billing) have errors: ${e}`),
    ...(stores?.errors || []).map((e) => `The store products (stores.products) have errors: ${e}`),
  ];
  if (late.length) {
    if (!exitOnError) database.close();
    stop(late);
  }

  // The AI clients authorized in AuthKit and disconnected here (idp_connections): the routes' and revoke.js's.
  const workosAiClients = install.authProvider === 'workos' ? workosConnections(database) : null;
  // An account that goes takes what was kept of its AI clients, read while its identity is still there.
  if (workosAiClients) {
    accounts.whenRemoved((userId) => {
      for (const { subject } of database.all("SELECT subject FROM user_identities WHERE user_id = ? AND provider = 'workos'", userId)) {
        workosAiClients.forget(subject);
      }
    });
  }
  // Each session a sign-in at WorkOS opens, with when they last actively signed in: what confirms an
  // admin with no password to give (workos-security.js), one for every module of a host.
  const freshSignIns = install.authProvider === 'workos' ? createFreshSignIns() : null;
  const workos = install.authProvider === 'workos' ? createWorkosAccounts({
    baseUrl: install.baseUrl,
    appName: config.app.name,
    workos: workosClient,
    adminEmail: install.admin.email,
    secureCookies: install.secureCookies,
    stateCookie: `${config.app.id.replace(/-/g, '_')}_auth`,
    users: workosPeople,
    connections: workosAiClients,
    pendingDeletion: (user) => deletionTicket(signTicket, user.id),
    // Shared with other apps: this app's name on the person's WorkOS user, so another can see it is theirs.
    mark: config.accounts.sharedIdentity ? identityMark(config.app) : null,
    // Without an MCP, AI clients find no OAuth metadata to follow.
    mcp: config.modules.mcp,
    afterSignIn: connectAfterSignIn({ config, sessions }),
    origins,
    terms,
    sessions: {
      open: (res, userId, { workosSessionId, req = null, authTime = null }) => {
        freshSignIns.note(sessions.open(userId, { req, res, idpSessionId: workosSessionId }), authTime);
        // With the request, the log says where they came from, as a password's sign-in does.
        audit.record({ action: 'auth.login', actor: userId, req, meta: { provider: 'workos' } });
      },
    },
    log,
  }) : null;

  const oidc = install.authProvider === 'oidc' ? createOidcAccounts({
    baseUrl: install.baseUrl,
    oidc: createOidcClient(install.oidc),
    accounts,
    adminEmail: install.admin.email,
    // New accounts only as SIGNUP says; an invitation waiting for the address lets its owner in.
    signup: config.accounts.signup,
    invited: (email) => accountMail.claimInvitation(email),
    secureCookies: install.secureCookies,
    stateCookie: `${config.app.id.replace(/-/g, '_')}_oidc`,
    pendingDeletion: (user) => deletionTicket(signTicket, user.id),
    afterSignIn: connectAfterSignIn({ config, sessions }),
    origins,
    terms,
    sessions: {
      open: (res, userId, { idpSessionId, req = null }) => {
        sessions.open(userId, { req, res, idpSessionId });
        audit.record({ action: 'auth.login', actor: userId, req, meta: { provider: 'oidc' } });
      },
    },
    log,
  }) : null;
  /** Where people sign in when it isn't here with a password. */
  const idp = workos || oidc;

  const oauth = config.modules.oauth ? createOAuthServer({
    baseUrl: install.baseUrl,
    appName: config.app.name,
    // With WorkOS, AuthKit is the authorization server instead.
    enabled: install.mcpOAuth,
    allowPrivateCimd: install.cimdAllowPrivateHosts,
    db: { all: database.all, get: database.get, run: database.run },
    users: {
      // Noted as a sign-in when the session opens: a second step may come first.
      login: (username, password) => accounts.verify(username, password, { signIn: false }),
      fromRequest: (req) => sessions.userFrom(req),
      byId: (id) => accounts.byId(id),
      handle: (user) => `@${user.username}`,
    },
    sessions: {
      open: (res, userId, { req = null } = {}) => {
        sessions.open(userId, { req, res });
        accounts.signedIn(userId);
      },
      tokenFrom: (req) => sessions.tokenFrom(req),
      sign: sessions.sign,
    },
    secondStep: twoFactor && {
      required: (user) => twoFactor.isEnabled(user.id),
      challengeFor: twoFactor.challengeFor,
      userOf: (challenge) => {
        const user = accounts.byId(twoFactor.readChallenge(challenge));
        return user && !user.disabled_at ? user : null;
      },
      pass: twoFactor.pass,
    },
    limits: {
      checkLogin: limiter.checkLogin, loginFailed: limiter.loginFailed,
      loginSucceeded: limiter.loginSucceeded, allowRegistration: limiter.allowRegistration,
    },
    ...(hooks.texts ? { texts: hooks.texts } : {}),
    page: brandedPage(config.app),
    // With OIDC, whoever isn't signed in goes to the provider and comes back.
    externalSignIn: oidc ? { name: oidc.name, url: oidc.signInUrl } : null,
    log,
  }) : null;
  if (oauth) accounts.whenRemoved((userId) => oauth.forgetUser(userId));

  // Web Push, with modules.push: the install's VAPID keys (the environment's, or the database's).
  // With push.native, the same sends reach the phones' app through APNs and FCM (native-push.js).
  const nativePush = config.modules.push && config.push?.native && devices ? createNativePush({
    database, devices, apns: install.nativePush?.apns ?? null, fcm: install.nativePush?.fcm ?? null,
    channel: config.push.androidChannel, log,
  }) : null;
  const push = config.modules.push ? createPush({
    database, vapid: vapidKeys(database, install.push, { log: (line) => log(`${tag} ${line}`) }), log,
    ...(nativePush ? { native: nativePush } : {}),
  }) : null;
  // Everything that lets someone in, ended at once (revoke.js): a new password, a reset, the
  // admin's "sign out everywhere". Every password set, here or by the admin, comes through it.
  const revoker = createRevoker({
    database, sessions, tokens, oauth, devices, push, idp, connections: workosAiClients, workosPeople, audit,
    log: (line) => log(`${tag} ${line}`),
  });
  const revokeEverything = revoker.revokeEverything;
  accounts.whenPasswordSet((id, { exceptToken }) => revokeEverything(id, {
    keep: exceptToken ? { sessionToken: exceptToken } : null, reason: 'password_set',
  }));
  // The open tabs of whoever was revoked, but the one kept, are closed: they find no one when they come back.
  revoker.whenRevoked((id, { keep }) => live.dropUser(id, {
    except: keep?.sessionToken || null, last: { event: 'account', data: { user_id: id } },
  }));
  // A reset on AuthKit's own page happens at WorkOS: its Events API, asked every minute by
  // whoever listens (createApp's listen(), or the host's once), says so (workos-events.js).
  const workosResets = workosClient && workosPeople && install.workos?.apiKey ? watchPasswordResets({
    workos: workosClient, users: workosPeople, database, revokeEverything, log: (line) => log(`${tag} ${line}`),
  }) : null;
  // Files people attach, with modules.uploads: stored, served and swept here; the app keeps its table.
  // Its `storeChecked` checks storage.mb against `suite.storage`, which createApp makes from what the
  // app says it keeps: asked when a file arrives, by then it is there.
  let made = null;
  const uploads = config.modules.uploads
    ? createUploads({ dir: path.join(install.dataDir, 'uploads'), log: (line) => log(line), storage: () => made?.storage })
    : null;
  // Files an assistant sends with curl, with uploads and the MCP on (mcp-files.js): one-time links,
  // in memory, at this app's own address. A module of a host gets its own, at its path (host.js).
  const uploadLinks = uploads && config.modules.mcp
    ? createUploadLinks({ baseUrl: install.baseUrl, accounts })
    : null;
  // The screens' texts (the OAuth consent, mail, a test notice): the app's hook, or the suite's.
  const texts = hooks.texts || createTexts();

  // Mail: an SMTP server, or the server's log until one is set.
  const mailer = createMailer(install.mail, { log });
  // How its emails look (mail-layout.js): the product's name, colour and icon.
  const brand = mailBrand(config.app, install.baseUrl);
  // Emails to whoever runs the install when the server fails (ALERT_EMAIL, alerts.js): without it,
  // or with the log as the mailer, every call on it does nothing.
  const alerts = createAlerts({
    to: install.alerts?.to ?? null, mailer, database, app: config.app, baseUrl: install.baseUrl, log,
  });
  // Notices to whoever runs the install of new accounts and payments (modules.notices,
  // admin-notices.js): the country of an account only behind Cloudflare (TRUST_PROXY=cloudflare),
  // as it says it from its own addresses.
  const behindCloudflare = String(install.trustProxy ?? '').trim().toLowerCase() === 'cloudflare';
  const notices = config.modules.notices ? createAdminNotices({
    database, texts, mailer, sign: sessions.sign, appName: config.app.name, baseUrl: install.baseUrl,
    countryOf: behindCloudflare ? (req) => cloudflareCountry(req, { trustProxy: install.trustProxy }) : null,
    planName: (id) => entitlements.describe().plans.find((p) => p?.id === id)?.name ?? id,
    // Where the day's new accounts came from, for the daily summary (origins.js).
    originsSince: origins ? (from, to) => origins.topSince(from, to) : null,
    log: (line) => log(`${tag} ${line}`),
  }) : null;
  if (notices) {
    accounts.whenCreated(notices.signedUp);
    billing?.whenApplied(notices.billed);
    stores?.whenApplied(notices.billed);
  }
  // Emails to addresses without an account, offered something (stranger-invites.js): only where one
  // can be made —WorkOS, or sign-up open— and MAIL_STRANGERS_PER_DAY isn't 0. `signupUrl(back)`: where
  // the email's button makes the account, then back at `back` (a module's path in a host).
  const canSignUp = install.authProvider === 'workos' || (install.authProvider === 'local' && config.accounts.signup === 'open');
  const strangers = createStrangerInvites({
    database, baseUrl: install.baseUrl, enabled: canSignUp && install.mail.strangersPerDay > 0,
    limits: { perDay: install.mail.strangersPerDay },
    onInstallLimit: (limit) => { alerts.report('strangers', null, { count: limit }); },
  });
  const home = String(install.baseUrl).replace(/\/+$/, '');
  const signupUrl = (back = '/') => {
    if (!canSignUp) return null;
    return install.authProvider === 'workos' ? `${home}/auth/login?signup=1&return=${encodeURIComponent(back)}` : `${home}${back}`;
  };
  const accountMail = createAccountMail({
    database, accounts, mailer, texts, baseUrl: install.baseUrl, brand,
    appName: config.app.name, limiter, audit, signup: config.accounts.signup,
    localPasswords: install.authProvider === 'local', roles: config.accounts.roles, log,
  });

  // Someone deleting their own account: disabled now, gone after the install's days (account-deletion.js).
  const deletion = createAccountDeletion({
    accounts, sign: signTicket, days: config.accounts.deletionDays,
    endSubscriptions: config.accounts.endSubscriptions, shared: config.accounts.sharedIdentity,
    // With the stores, both instances: a store stops nothing for the person, who cancels there.
    idp, billing: stores ? combinedBilling([billing, stores]) : billing, audit, mailer, texts, appName: config.app.name,
    baseUrl: install.baseUrl, brand, log,
  });
  if (hooks.onDeletionRequested) deletion.whenRequested(hooks.onDeletionRequested);
  if (hooks.onDeletionCancelled) deletion.whenCancelled(hooks.onDeletionCancelled);
  // A group that goes once the accounts waiting to be deleted go (of a kind deleted when empty, and
  // every member waiting) stops renewing as soon as that is so, not 30 days later, as `members`
  // (billing.js, who wants it stopped); and renews again as soon as it no longer is: one of them takes
  // their account back, or someone who stays joins. Never when the app stopped it too (its own
  // "delete the family"): that stays until the app takes it back. When the group goes, its deletion
  // finds the stop already asked, and asks none more.
  if (organizations && billing?.enabled && config.billing?.stopOnOrganizationDeleted) {
    const recheck = async (id) => {
      if (!organizations.exists(id)) return;
      if (organizations.leaving(id)) await billing.stopOrganization(id, { by: 'members' });
      else if (billing.stopOriginsOf(id).includes('members')) await billing.keepOrganization(id, { by: 'members' });
    };
    const recheckOf = async (user) => {
      for (const id of organizations.deletableOf(user.id)) await recheck(id);
    };
    deletion.whenRequested(recheckOf);
    deletion.whenCancelled(recheckOf);
    // Someone joining or leaving: once the change's transaction is over, on what it left.
    const later = ({ organization }) => {
      if (organizations.rulesFor(organization.kind).onEmpty !== 'delete') return;
      setImmediate(() => recheck(organization.id).catch((err) => log(`${tag} a group's renewals could not be checked: ${err?.stack || err}`)));
    };
    organizations.whenMemberAdded(later);
    organizations.whenMemberRemoved(later);
  }

  /**
   * The first administrator of an install with local accounts, if there is
   * nobody yet. Without ADMIN_PASSWORD (or with an example one, or one too
   * short to be accepted) a random password is printed once: a fixed fallback
   * left every install that forgot the variable open with a password found in
   * every manual.
   */
  function ensureAdmin() {
    if (install.authProvider !== 'local') return null;
    // An install that already has people: only its first administrator's address, if left unconfirmed.
    if (database.get('SELECT COUNT(*) AS n FROM users').n > 0) {
      confirmSeededAdminEmail();
      warnUnconfirmedWithoutMail();
      return null;
    }
    let username = install.admin.username;
    if (!ADMIN_USERNAME.test(username)) {
      log(`${tag} ADMIN_USER "${username}" is not a valid username (letters, digits, . _ -): "admin" is used instead.`);
      username = 'admin';
    }
    let given = install.admin.password;
    if (given && EXAMPLE_PASSWORDS.has(given)) {
      log(`${tag} ADMIN_PASSWORD holds an example value: a random one is used instead.`);
      given = null;
    } else if (given && given.length < config.accounts.minPasswordLength) {
      log(`${tag} ADMIN_PASSWORD is shorter than ${config.accounts.minPasswordLength} characters: a random one is used instead.`);
      given = null;
    }
    const generated = given ? null : randomToken(12);
    const user = accounts.create({
      username, password: given || generated, displayName: install.admin.displayName || username, role: 'admin',
      // With it, a forgotten password can be recovered by mail: whoever runs the server vouches
      // for ADMIN_EMAIL, as the admin does for an account they make, so it needs no confirming.
      email: install.admin.email || null, emailVerified: Boolean(install.admin.email),
    });
    log(`${tag} admin user created: "${username}"`);
    if (generated) {
      log('');
      log('  ┌──────────────────────────────────────────────────────────┐');
      log('  │  ADMIN_PASSWORD was not set, so a random password was    │');
      log('  │  created for the first sign-in:                          │');
      log('  │                                                          │');
      log(`  │      ${generated.padEnd(52)}│`);
      log('  │                                                          │');
      log('  │  Copy it now: it is not shown again. Change it after     │');
      log('  │  signing in, in Settings.                                │');
      log('  └──────────────────────────────────────────────────────────┘');
      log('');
    }
    return user;
  }

  /**
   * The first administrator's ADMIN_EMAIL, made before ensureAdmin confirmed it: confirmed now,
   * or a reset link never reaches it (only confirmed addresses get one). Only that account: an
   * administrator with ADMIN_USER's username and ADMIN_EMAIL's address still unconfirmed, while
   * no other account has the address confirmed.
   */
  function confirmSeededAdminEmail() {
    const email = String(install.admin.email || '').trim().toLowerCase();
    if (!email || database.getMeta(SEEDED_ADMIN_EMAIL) === email) return;
    const username = ADMIN_USERNAME.test(install.admin.username) ? install.admin.username : 'admin';
    const seeded = accounts.byUsername(username);
    if (!seeded || seeded.role !== 'admin' || String(seeded.email || '').toLowerCase() !== email) return;
    // Once for this address: the account is left as it is from then on.
    database.setMeta(SEEDED_ADMIN_EMAIL, email);
    if (seeded.email_verified_at || accounts.confirmedHolder(email, seeded.id)) return;
    accounts.update(seeded.id, { emailVerified: true });
    log(`${tag} the administrator's ADMIN_EMAIL is now confirmed, so a forgotten password can be reset by email`);
  }

  /**
   * Without a mail server (MAIL_PROVIDER=log) a confirmation link only reaches the server's log, so
   * addresses typed into profiles stay unconfirmed, and an unconfirmed address gets no reset link
   * and no offer by email (sharing.js): said at the start, with how many, for the admin to vouch
   * for them in /admin.
   */
  function warnUnconfirmedWithoutMail() {
    if (mailer.provider !== 'log') return;
    const { n } = database.get(`SELECT COUNT(*) AS n FROM users
      WHERE email IS NOT NULL AND email_verified_at IS NULL AND disabled_at IS NULL`);
    if (!n) return;
    log(`${tag} ${n} account${n === 1 ? ' has an email' : 's have emails'} nobody confirmed, and MAIL_PROVIDER is log: `
      + 'they get no password-reset links nor offers by email until confirmed. An administrator can confirm them in /admin');
  }

  /**
   * Ended sessions, old sign-in failures, audit entries over a year, long-expired tokens, and
   * groups' invitations used, withdrawn or long expired (they hold the email they were sent to).
   */
  function purge() {
    sessions.purge();
    // Invitations to addresses without an account, after a year (stranger-invites.js).
    strangers?.purge?.();
    // The notices of the sessions that just went, after them.
    push?.purgeSessions();
    limiter.purge();
    audit.purge(365);
    tokens.purge();
    devices?.purge();
    accountMail.purge();
    idempotency.purge();
    organizations?.purge();
  }

  /**
   * The account of an MCP token: an API token from Settings, which always
   * works; then one from the built-in OAuth or, with WorkOS, one signed by
   * AuthKit (which may throw WorkosUnavailable).
   */
  const authenticateToken = async (token) => {
    // A device's token opens the routes its app chose, never the MCP.
    if (devices && typeof token === 'string' && token.startsWith(devices.prefix)) return null;
    return tokens.authenticate(token, { scope: 'mcp' })
      || oauth?.userFromAccessToken(token) || (workos ? workos.userFromToken(token) : null);
  };

  /**
   * Copies of an account or of the install (portability.js), from what the
   * app says its data is. createApp makes it when it is given `portable`; a
   * script of the app (its command line) makes it the same way.
   */
  const portabilityFor = (declaration, { version = null, limits = {}, onErased = null } = {}) => createPortability({
    database, accounts, uploads, entitlements, live, audit,
    // What someone keeps against storage.mb, once the app says it (countStorage, createApp's `storage`).
    storage: () => made?.storage,
    app: { id: config.app.id, name: config.app.name, version }, roles: config.accounts.roles,
    baseUrl: install.baseUrl, authProvider: install.authProvider, dataDir: install.dataDir, declaration, log, onErased,
    // What stands before the server may take less than the app would (IMPORT_MAX_MB, config.js).
    limits: withImportCeiling(limits, install.importMaxMb),
    // For a declaration whose copies carry organizations (portability.js); null with the module off.
    organizations,
  });

  // The email of something offered (share-mail.js), in the app's own clothes.
  const shareMail = createShareMail({ mailer, texts, brand, baseUrl: install.baseUrl, strangers, signupUrl: signupUrl('/'), log });
  // One brake on offers and one on deletion notices for everything the install shares: in the host,
  // every module's, so four modules don't make four limits and four notices.
  const shareBrake = createShareBrake({ offersPerHour: SUITE_OFFERS_PER_HOUR });
  const goneBrake = createGoneBrake();
  // Creators invited before they have an account (creator-invitations.js), with the affiliates and
  // `affiliates.invitations`. Their page makes the login with a password where this install may:
  // its own passwords, or WorkOS where it owns the logins (accounts.adminIdentity); elsewhere (OIDC)
  // they sign in at the provider and come back.
  const workosLogins = workos && workosClient && config.accounts.adminIdentity === true;
  const invitationMark = config.accounts.sharedIdentity ? identityMark(config.app) : null;
  const creatorInvitations = affiliates && config.affiliates.invitations ? createCreatorInvitations({
    database, affiliates, accounts, entitlements, billing, audit, sign: sessions.sign, config: config.affiliates.invitations,
    // Where accounts come from, when the install keeps it (origins.js): read when an account is made.
    origins: () => made?.origins ?? null,
    baseUrl: install.baseUrl, passwordMin: config.accounts.minPasswordLength, log,
    sampleData: () => made?.sampleData ?? null,
    signUp: workosLogins ? async ({ email, password, name, verified = false, locale, req, res }) => {
      // The login with this app's mark, its email confirmed when the invitation named it (its link
      // reached that inbox); one they wrote themselves WorkOS confirms with a code, on AuthKit's page.
      const done = await workosClient.createUser({
        email, password, firstName: name, emailVerified: Boolean(verified), metadata: invitationMark ? { [invitationMark.key]: invitationMark.name } : null,
      });
      if (done.refused) {
        if (await workosClient.userByEmail(email)) throw conflict('account_exists');
        throw badRequest('password_rejected', { n: config.accounts.minPasswordLength, detail: done.refused });
      }
      // Signed in as a return from AuthKit would. With one more step to take (a second factor), or a
      // grant WorkOS refused all the same, the account here and its invitation, and AuthKit's page
      // for the rest: the login is made, and what it is given must not wait on that.
      let signed = { user: null };
      try {
        signed = await workos.signInWithPassword(req, res, { email, password, ip: clientIp(req, { trustProxy: install.trustProxy }) });
      } catch (err) {
        if (err instanceof WorkosUnavailable || err?.status === 403) throw err;
        log(`${tag} a creator's new login could not sign in here at once (${err?.code || err?.message || err}): AuthKit's page next`);
      }
      const user = signed.user ?? await workos.localUser(done.user);
      if (locale && !user.locale) accounts.update(user.id, { locale });
      // An email they wrote themselves: WorkOS has mailed a code, which the invitation's page asks
      // for (confirmEmail), not AuthKit's, where a session of someone else's could answer instead.
      const pending = !signed.user && signed.step === 'email_verification_required' ? signed.pendingToken ?? null : null;
      return { user: accounts.byId(user.id), signedIn: Boolean(signed.user), pending };
    } : install.authProvider === 'local' ? async ({ email, password, name, verified = false, locale, req, res }) => {
      const user = accounts.create({
        username: accounts.freeUsername(email), displayName: name ?? undefined, password, email, role: 'user', locale,
        emailVerified: Boolean(verified),
      });
      sessions.open(user.id, { req, res });
      accounts.signedIn(user.id);
      audit.record({ action: 'auth.login', actor: user, req, meta: { invited: true } });
      return { user: accounts.byId(user.id), signedIn: true };
    } : null,
    confirmEmail: workosLogins ? ({ pendingToken, code, req, res }) => workos.signInWithEmailCode(req, res, {
      code, pendingToken, ip: clientIp(req, { trustProxy: install.trustProxy }),
    }) : null,
    taken: workos && workosClient ? async (email) => ((await workosClient.userByEmail(email)) ? 'provider' : null) : async () => null,
    signInUrl: idp ? (back, { provider = null, hint = null, src = null } = {}) => `/auth/login?${new URLSearchParams({
      return: back, ...(provider ? { provider } : {}), ...(hint ? { hint } : {}), ...(src ? { src } : {}),
    })}` : null,
  }) : null;
  if (creatorInvitations) accounts.whenRemoved((userId) => creatorInvitations.forget(userId));
  made = {
    config, database, sessions, accounts, tokens, audit, limiter, twoFactor, live, push, uploads, texts, entitlements,
    organizations, billing, workos, oidc, idp, oauth, mailer, accountMail, ensureAdmin, purge, authenticateToken,
    shareMail, shareBrake, goneBrake, affiliates, creatorInvitations, origins, terms, metrics,
    // The first thing someone creates, noted once for the figures by origin; null without them.
    made: origins?.made ?? null,
    /**
     * Whose something is (ownership.js), made once: its refusals, its notices of something deleted in
     * the person's language, and the hand-over of what someone leaving shared.
     * Its notices speak the app's words (`hooks.texts`, its catalogs over the suite's) and go with
     * the push, email and brake on the suite when they go, a test's stand-ins too.
     */
    ownership: createOwnership({ db: database, suite: () => made, texts: (user) => texts(null, user).t, log }),
    mailBrand: brand, strangers, signupUrl,
    portabilityFor, idempotency, deletion, devices, stores, uploadLinks, nativePush, alerts, notices,
    workosClient, workosPeople, revokeEverything, whenRevoked: revoker.whenRevoked, workosResets, freshSignIns,
    /**
     * What the app keeps of someone against storage.mb, said where it is counted (its files'
     * module, at import): from then on `suite.storage` checks it (storage.js), in its scripts and
     * command line too, which run without createApp. → `suite.storage`. Said once; createApp's
     * `storage` says it the same way. Until something says it there is no `suite.storage`, as before.
     */
    countStorage(used) {
      if (!made.storage) made.storage = createStorage({ entitlements, used });
      return made.storage;
    },
  };
  return made;
}

/**
 * Paths clients use to negotiate authentication, not part of the web app: what an MCP client
 * looks for (RFC 9728, RFC 8414) and OAuth's own. Any other /.well-known/ is a plain not_found:
 * telling a search for openid-configuration or security.txt "No OAuth here" misled them.
 */
const DISCOVERY_PATHS = ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server',
  '/register', '/authorize', '/token', '/oauth'];

/**
 * /.well-known/security.txt (RFC 9116): where to write about a security problem. Its Expires is
 * worked out on each request, a little under a year ahead, so it never goes stale.
 */
export function securityTxt({ contact, baseUrl, now = Date.now() }) {
  const expires = new Date(now + 364 * 24 * 3600 * 1000);
  expires.setUTCHours(0, 0, 0, 0);
  return `Contact: ${contact}\nExpires: ${expires.toISOString()}\nPreferred-Languages: en, es\n`
    + `Canonical: ${baseUrl}/.well-known/security.txt\n`;
}

/** The kit's 404 page (web/not-found.html), read once: scanners ask for it far more than people. */
let notFoundTemplate = null;

/**
 * Whether serveStatic would look for `pathname` in the catalogs' folder (public/i18n) on any
 * disk: decoded and normalized as it does, with Windows' own leniency (any case, a backslash,
 * trailing dots or spaces, an NTFS stream after a colon) in the folder's name.
 */
/** A payment provider the install's config named, which must still be registered. */
function registered(of, variable, id) {
  const provider = of(id);
  if (!provider) throw new Error(`${variable} "${id}" is not registered in this image (providers.js)`);
  return provider;
}

function inCatalogDir(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return false; }   // serveStatic refuses it too
  const first = path.posix.normalize(`/${decoded.replace(/\\/g, '/')}`).split('/')[1];
  return first.toLowerCase().split(':')[0].replace(/[. ]+$/, '') === 'i18n';
}

/**
 * What of the suite's texts (flattened) an app's pages show: not the admin panel's (`admin.*`, but
 * the two of usage that Settings shows too), the e-mails' (`mail.*`) or the connect page's
 * (`oauth.*`). About a fifth of every catalog the browser loads, in every module's frame.
 */
const CLIENT_SKIPS = /^(admin|mail|oauth)\./;
export function clientTexts(flat) {
  return Object.fromEntries(Object.entries(flat).filter(([key]) => !CLIENT_SKIPS.test(key) || key.startsWith('admin.usage.')));
}

/**
 * @param {object} options
 * @param {object} options.suite          from createSuite()
 * @param {string} [options.publicDir]    the app's static files (index.html, js/, i18n/…)
 * @param {object|Function} [options.routes]  the app's router, or (router) => { … } to fill one
 * @param {boolean} [options.firsts]  whether what the app's own routes create (a 201) is noted as the
 *   first thing someone made, where the app keeps origins (origins.js). A host's root says false:
 *   there it is what is made in its modules that counts, not a link or a message at the root
 * @param {boolean} [options.zonedRoutes]  each of the app's own routes runs in the time zone of
 *   whoever asks (time.js inZoneOf), as its tools do: `todayFor()` and the date parsers read their
 *   day. The suite's routes are left as they are. A host passes its module's (`createModule().zonedRoutes`)
 * @param {object} [options.mcp]          { instructions, tools, prompts, describeError }: each tool runs
 *   in the time zone of the person it acts for (time.js inZoneOf), unless the spec says `zoned: true`,
 *   as a host's does (hostMcp: its modules' tools already run there, and its own read the day their way)
 * @param {Function} [options.serializeUser]  the account as the browser sees it (never its hash)
 * @param {object} [options.prefs]        the app's preferences (prefs.js: `{ defaults, normalize, merge,
 *   view, store }`): with them the suite serves `GET`/`PATCH /api/me` (api.js registerMeApi), and
 *   without a `serializeUser` the account is `userSerializer`'s (public fields, `auth_provider`,
 *   `prefs`). Without them the app's own `/api/me` answers, as before
 * @param {string} [options.version]      the app's version, for /health and the MCP
 * @param {string[]} [options.clientRoutes]  the paths its page answers that are no file (`['/']`): any
 *   other path without an extension is a 404 page with a link to `/`, and a folder with an
 *   index.html asked for without its slash goes to it. Without it, as before: every path without
 *   an extension is the page (a host gives its own and its modules', host.js)
 * @param {string} [options.watchRoot]    the folder hot reload watches (the server's, by default)
 * @param {object} [options.portable]     what the app's data is (portability.js): with it, people
 *   download and import their data, and the admin the whole install
 * @param {object|Function} [options.deviceActions]  with modules.devices: what the phone does from a
 *   notification without opening the app, at `POST /api/devices/actions` with its token:
 *   `{ [action]: async ({ user, id, params, suite }) => result }`, or `(action) => handler | null`
 *   (devices.js). Without modules.devices it is not used, without a word: an app on its own spreads
 *   its module's parts here, phones or not. A host gives `resolveDeviceAction` instead, over its
 *   modules' (host.js)
 * @param {boolean|(() => boolean)} [options.offersMcp]   whether the app's pages offer an AI
 *   connector (`modules.mcp` in /api/auth/config, Settings' AI section); by default, whether its
 *   /mcp answers. A host passes a function for its modules, whose MCP is the host's: read on each
 *   request, it says whether the host's /mcp exists, which is known only once every module has
 *   joined (host.js).
 * @param {'none'|'self'|Function} [options.frames]  who may frame its pages: nobody (default), or pages of
 *   the same site, a host's module that its pages frame (host.js `framedModules`); or, by path,
 *   `(pathname) =>` either (a host's calendar, in a window of its own page)
 * @param {{checkout: string, portal: string}} [options.billingReturn]   where the payment provider
 *   sends the browser back from a checkout and from its portal; by default the app's page
 *   (`/?billing=done`, `/`). A host with a shell passes its modules the shell's address with the
 *   module's window (host.js).
 * @param {string[]} [options.embeds]  the paths of its pages any site may frame, whatever `frames`
 *   says: pages that only show, without a session, made to be embedded elsewhere (Next's
 *   /shared.html, a project's public page). A host passes its module's, at the module's own paths
 */
/**
 * `/health`: 200 `{ ok: true, version }` while the database answers, 503 `{ ok: false }` when it
 * doesn't. `version` is `{ app, version, built }`, the fingerprint `/version` gives.
 */
export function healthOf(database, versionOf) {
  try {
    // `SELECT 1` opened no transaction and read nothing: it answered with the file broken or
    // unreadable underneath. A page of the schema is read here, and, since the
    // server's own connection keeps its pages in memory (WAL), once more by a connection of its
    // own, read-only (it never makes a file that went missing): one page from the disk, a
    // millisecond, for a check that runs every half a minute.
    database.get('SELECT 1 AS one FROM sqlite_master LIMIT 1');
    if (database.path && database.path !== ':memory:') {
      const probe = new DatabaseSync(database.path, { readOnly: true });
      try { probe.prepare('SELECT 1 AS one FROM sqlite_master LIMIT 1').get(); } finally { probe.close(); }
    }
  } catch {
    return [503, { ok: false }];
  }
  const { app, version, built } = versionOf();
  return [200, { ok: true, version: { app, version, built } }];
}

/** An app's tool run in the time zone of the person it acts for (time.js): their today, through awaits too. */
const zonedTool = (tool) => ({ ...tool, handler: (principal, args) => inZoneOf(principal, () => tool.handler(principal, args)) });

/**
 * An app's router whose routes run in the time zone of whoever asks (`zonedRoutes`, time.js). What a
 * handler says of itself (answeredOnce, keyedByRoute: idempotency.js) stays with it.
 */
function zonedRouter(router) {
  return {
    ...router,
    match(method, pathname) {
      const found = router.match(method, pathname);
      if (!found?.handler) return found;
      const { handler } = found;
      return { ...found, handler: Object.assign((ctx) => inZoneOf(ctx.user, () => handler(ctx)), handler) };
    },
  };
}

export function createApp({
  suite, publicDir = null, routes = null, zonedRoutes = false, mcp = null, serializeUser = null, prefs = null,
  clientRoutes = null,
  version = '0.0.0', watchRoot = null, handleSignals = true, log = console.log, portable = null,
  sweep = null, offersMcp = null, frames = 'none', embeds = [],
  deviceActions = null, resolveDeviceAction = null, storage = null, billingReturn = null, adminUsage = null, firsts = true,
  metricsModules = null, metricsKnown = null,
}) {
  const {
    config, sessions, accounts, tokens, audit, limiter, twoFactor, live, push, texts, entitlements, organizations,
    billing, workos, idp, oauth, mailer, accountMail, deletion,
  } = suite;
  const { install } = config;
  const tag = `[${config.app.id}]`;
  const { alerts } = suite;
  const localPasswords = install.authProvider === 'local';
  const serialize = serializeUser
    || (prefs ? userSerializer(suite, { prefs }) : (user) => (user ? accounts.publicUser(user) : null));
  // What the app keeps of someone against storage.mb (`createModule().storage`): on its own, its
  // files are the whole of it, and `suite.storage` checks them (storage.js). A host's module already
  // has the host's, which adds up every module's; nor is it made without the app saying.
  if (typeof storage === 'function' && !suite.storage) {
    suite.storage = suite.countStorage ? suite.countStorage(storage) : createStorage({ entitlements, used: storage });
  }

  /* --------------------------- the suite's routes --------------------------- */

  // Copies of accounts and of the install, when the app says what its data is.
  const portability = portable ? suite.portabilityFor(portable, { version }) : null;
  // Whether there is an AI connector to offer: Settings leaves out its section when there isn't.
  const offersConnector = typeof offersMcp === 'function'
    ? () => Boolean(offersMcp())
    : () => Boolean(offersMcp ?? (mcp && config.modules.mcp));

  const api = createRouter();
  // The code that runs is the product's: in a host, the host's (its commit pins every module's).
  const about = {
    answer: aboutAnswer(install.about, install.about?.of ?? { id: config.app.id, version }),
    signupUrl: install.about?.signupUrl ?? null,
  };
  registerAuthApi(api, {
    accounts, sessions, limiter, audit, idp, serializeUser: serialize, signup: config.accounts.signup,
    mail: mailer.provider !== 'log', passwordMin: config.accounts.minPasswordLength, twoFactor, deletion,
    database: suite.database, about, terms: suite.terms ?? null,
    app: {
      id: config.app.id, name: config.app.name, languages: config.app.languages,
      modules: {
        organizations: Boolean(organizations), billing: Boolean(billing?.enabled), data: Boolean(portability),
        // Only with STORE_BILLING: the app on a phone sells in its store.
        ...(suite.stores?.enabled ? { stores: true } : {}),
        // With modules.notices, /admin › Notifications (admin-notices.js).
        ...(suite.notices && config.modules.admin ? { notices: true } : {}),
        // With payments, /admin › Affiliates (affiliates.js), whether the program is on or not.
        ...(suite.affiliates && config.modules.admin ? { affiliates: true } : {}),
        // And its creators' invitations (creator-invitations.js), with affiliates.invitations.
        ...(suite.creatorInvitations && config.modules.admin ? { creator_invitations: true } : {}),
        // With origins kept, /admin › Origins (origins.js).
        ...(suite.origins && config.modules.admin ? { origins: true } : {}),
        // With usage counted, /admin › Usage (metrics.js).
        ...(suite.metrics && config.modules.admin ? { metrics: true } : {}),
        // The program on: Settings links to the person's panel (/afiliados), on the web only.
        ...(suite.affiliates?.enabled ? { recommend: true } : {}),
        // The administrator's connector (admin-mcp.js): /admin › Connector.
        ...(config.modules.adminMcp && config.modules.admin && audit ? { adminMcp: true } : {}),
        // Read each time the config is sent: a host's module learns late whether the host has one.
        get mcp() { return offersConnector(); },
      },
      // A module of a host (host.js) says where it is, for the kit to show the others beside it.
      ...(config.host ? { host: config.host } : {}),
      // The most a file may weigh, for the page to say so before spending data (web/images.js).
      ...(suite.uploads ? { uploads: { max_bytes: suite.uploads.maxBytes } } : {}),
      // And the biggest copy someone may import here, for Settings to say so before sending it.
      ...(portability ? { imports: { max_bytes: portability.max.upload.account } } : {}),
    },
  });
  // The page of the terms (terms.js): what it must accept, and accepting them. Off, it says nothing is asked.
  if (suite.terms) registerTermsApi(api, { terms: suite.terms, accounts, serializeUser: serialize });
  if (install.authProvider === 'local') {
    registerAccountMailApi(api, {
      accountMail, sessions, accounts, serializeUser: serialize, admin: config.modules.admin, twoFactor,
      terms: suite.terms ?? null,
    });
  }
  // The account and its preferences, the same in every module that says what its preferences are.
  if (prefs) {
    registerMeApi(api, {
      accounts, serializeUser: serialize, prefs: definePrefs(prefs, { languages: config.app.languages }),
      localEmail: localPasswords, accountMail: localPasswords ? accountMail : null, limiter,
    });
  }
  // With WorkOS, the password and the second step from Settings too (made below). Its password
  // asked again before what can't be undone, as a local one is (identityCheck).
  let workosSecurity = null;
  const providerPassword = install.authProvider === 'workos'
    ? (ctx, user, password) => workosSecurity?.confirmIdentity?.(ctx, user, password) : null;
  registerProfileApi(api, {
    accounts, sessions, tokens, entitlements, oauth, audit, limiter, twoFactor, idp, deletion, push,
    localPasswords, providerPassword, devices: suite.devices ?? null,
  });
  if (install.authProvider === 'workos') {
    workosSecurity = registerWorkosSecurityApi(api, {
      workos: suite.workosClient, users: suite.workosPeople, accounts, sessions, limiter, audit,
      appName: config.app.name, twoFactor: install.workos?.twoFactor, revokeEverything: suite.revokeEverything,
      adminIdentity: config.accounts.adminIdentity === true, freshSignIns: suite.freshSignIns ?? null,
      // The shortest password Settings says and checks before WorkOS is asked, and
      // the address a password check comes from, as WorkOS is told it.
      minPasswordLength: config.accounts.minPasswordLength, trustProxy: install.trustProxy,
      // A login the admin makes for a new account carries this app's mark, as a sign-in here gives it.
      mark: config.accounts.sharedIdentity ? identityMark(config.app) : null,
    });
  }
  // Deleting a group (its owner, or the admin) waits while it pays for a subscription that would go
  // on renewing: one its deletion doesn't stop (billing.stopOnOrganizationDeleted, with a provider
  // that can stop one; a store's never can).
  const organizationPays = organizations ? (id) => [billing, suite.stores].some((instance) => instance?.enabled
    && instance.organizationRenews?.(id) === true
    && !(config.billing?.stopOnOrganizationDeleted === true && instance.cancels === true)) : null;
  if (config.modules.admin) {
    registerAdminApi(api, {
      accounts, entitlements, organizations, sessions, audit, twoFactor, revokeEverything: suite.revokeEverything, organizationPays,
      devices: suite.devices, sharedLogin: config.accounts.sharedIdentity ? suite.idp : null,
      confirmAdmin: workosSecurity?.confirmAdmin ?? null,
      // New accounts with a password: here, or a login at WorkOS where this install owns them (adminIdentity).
      localPasswords, logins: workosSecurity?.logins ?? null,
      // The admin's deletion ends what the person pays, as their own does, and the panel says what that is before.
      deletion,
      overview: billing?.enabled || suite.stores?.enabled
        ? (user) => billingOverview(user, { instances: [billing, suite.stores], entitlements, organizations }) : null,
    });
  }
  if (config.modules.admin && suite.notices) registerAdminNoticesApi(api, { notices: suite.notices, audit });
  // The affiliate's own panel and, for the admin, every code (affiliates.js).
  if (suite.affiliates) registerAffiliatesApi(api, { affiliates: suite.affiliates, audit, admin: config.modules.admin });
  // A creator's invitation: its page's routes, by its token, and the admin's (creator-invitations.js).
  if (suite.creatorInvitations) {
    registerCreatorInvitationsApi(api, {
      invitations: suite.creatorInvitations, limiter, baseUrl: install.baseUrl, admin: config.modules.admin,
    });
  }
  // What /admin › Usage asks of the modules (metrics.js): a host's, or the app itself on its own.
  const usageModules = metricsModules ?? (() => [{ mount: config.app.id, name: config.app.name, metrics: null }]);
  // The administrator's connector (admin-mcp.js, modules.adminMcp): an MCP of its own at /admin/mcp,
  // with an authorization server that only an administrator may say yes to, after confirming who
  // they are again: with WorkOS, their password (and code) at WorkOS or a sign-in again, as /admin
  // asks before changing someone's identity; with passwords here, theirs.
  const adminMcp = config.modules.adminMcp && config.modules.admin && audit ? createAdminMcp({
    database: suite.database, baseUrl: install.baseUrl, appName: config.app.name, version,
    accounts, entitlements, audit, sessions, limiter,
    confirm: workosSecurity?.confirmAdmin && workosSecurity.reauthKind ? {
      ask: (user) => workosSecurity.reauthKind(user),
      confirm: (req, user, form) => workosSecurity.confirmAdmin({ req, user, sessionToken: sessions.tokenFrom(req) },
        { admin_password: form.get('admin_password'), admin_code: form.get('admin_code') }),
      again: (back) => `/auth/login?prompt=login&return=${encodeURIComponent(back)}`,
    } : localConfirmation({ limiter, twoFactor: localPasswords ? twoFactor : null }),
    affiliates: suite.affiliates ?? null, creatorInvitations: suite.creatorInvitations ?? null, usageFor: adminUsage, devices: suite.devices ?? null,
    metricsReport: suite.metrics ? ({ weeks, lang }) => suite.metrics.report({ weeks, lang, modules: usageModules() }) : null,
    overview: billing?.enabled || suite.stores?.enabled
      ? (user) => billingOverview(user, { instances: [billing, suite.stores], entitlements, organizations }) : null,
    sharedLogin: config.accounts.sharedIdentity ? suite.idp : null,
    testEmails: install.adminMcpTestEmails,
    screens: {
      texts, page: brandedPage(config.app), allowPrivateCimd: install.cimdAllowPrivateHosts,
      // Signing in on its screen is the app's: a password here, else the provider's page and back.
      login: localPasswords ? (username, password) => accounts.verify(username, password, { signIn: false }) : null,
      openSession: (res, userId, { req = null } = {}) => { sessions.open(userId, { req, res }); accounts.signedIn(userId); },
      externalSignIn: idp ? { name: config.app.name, url: (back) => `/auth/login?return=${encodeURIComponent(back)}` } : null,
      secondStep: localPasswords && twoFactor ? {
        required: (user) => twoFactor.isEnabled(user.id),
        challengeFor: twoFactor.challengeFor,
        userOf: (challenge) => {
          const user = accounts.byId(twoFactor.readChallenge(challenge));
          return user && !user.disabled_at ? user : null;
        },
        pass: twoFactor.pass,
      } : null,
    },
    errorSentence: (code, extra = {}) => {
      const { t } = texts({ headers: { 'accept-language': 'en' } });
      const sentence = t(`errors.${code}`, { ...extra, ...(extra.field ? { field: t(`fields.${extra.field}`) } : {}) });
      return sentence === `errors.${code}` ? null : sentence;
    },
    log,
  }) : null;
  if (adminMcp) {
    accounts.whenRemoved((userId) => adminMcp.forget(userId));
    // Its grants end with everything else that lets someone in (revoke.js): a new password, a
    // reset, "sign out everywhere". Its own server keeps them apart from the app's OAuth grants.
    suite.whenRevoked?.((userId) => adminMcp.oauth.forgetUser(userId));
    registerAdminMcpApi(api, { adminMcp, audit });
  }
  // An account's origin and its payments, for the admin's panel (origins.js).
  if (suite.origins && config.modules.admin) {
    registerOriginsApi(api, { origins: suite.origins, accounts, visitsToken: install.originVisitsToken });
  }
  // How much the app is used (metrics.js): the page's beat for whoever is signed in, the figures for
  // the admin. A host says its modules and which names its page may tell; on its own, the app is one.
  if (suite.metrics) {
    registerMetricsApi(api, {
      metrics: suite.metrics, admin: config.modules.admin, audit,
      modules: usageModules,
      known: metricsKnown ?? ((name) => name === config.app.id),
    });
  }
  if (organizations) {
    registerOrganizationsApi(api, {
      organizations, audit, baseUrl: install.baseUrl, organizationPays,
      // Deleting a group is asked as deleting one's account is: the password and code again.
      confirm: identityCheck({ limiter, twoFactor, localPasswords, providerPassword }),
    });
  }
  if (push) {
    registerPushApi(api, {
      push, texts, appName: config.app.name, sessionKeyOf: (ctx) => sessions.keyFor(ctx.sessionToken),
      deviceOf: (ctx) => sessions.deviceOf?.(ctx.sessionToken) ?? null,
    });
  }
  // The link in an invitation to an address without an account, to get no more (stranger-invites.js).
  if (suite.strangers) registerUnsubscribeApi(api, { strangers: suite.strangers, texts, brand: suite.mailBrand });
  if (config.modules.live) {
    /** The live channel of this tab: notices of what changed for this person (live.js). */
    api.get('/api/events', (ctx) => {
      if (!ctx.user) throw unauthorized();
      live.subscribe(ctx.req, ctx.res, ctx.user, { sessionToken: ctx.sessionToken ?? null });
    });
  }
  if (billing?.enabled) registerBillingApi(api, { billing, organizations, baseUrl: install.baseUrl, limiter, returnUrls: billingReturn });
  if (suite.stores?.enabled) {
    // Only the app on the phone buys in a store: with stores.devices, its device token is taken here.
    const storeDevices = config.stores.devices ? suite.devices : null;
    const principal = (ctx) => ctx.user || (storeDevices ? storeDevices.authenticate(ctx.req) : null);
    registerStoreApi(api, { stores: suite.stores, principal, web: billing });
    registerBillingOverviewApi(api, { instances: [billing, suite.stores], entitlements, organizations, principal });
  } else if (billing?.enabled) {
    // What holds the plan and how to change or cancel it, for Settings › Plan, with the web's alone too.
    registerBillingOverviewApi(api, { instances: [billing], entitlements, organizations });
  }
  // What each account pays, and the provider's page to refund or cancel it, for the admin panel.
  if (billing?.enabled || suite.stores?.enabled) {
    registerBillingAdminApi(api, { instances: [billing, suite.stores], entitlements, organizations, accounts });
  }
  // What a phone may do from a notification: the app's own actions (the body's `module`, when it
  // names one, must be the app's id), or the host's over its modules.
  const actionsProblem = deviceActionsProblem(deviceActions);
  if (actionsProblem) throw new Error(`createApp: ${actionsProblem}`);
  const actionsOf = resolveDeviceAction || ((module, action) => {
    if (module !== null && module !== config.app.id) return null;
    const handler = deviceActionOf(deviceActions, action);
    return handler ? { handler, suite, module: config.app.id } : null;
  });
  if (suite.devices) {
    registerDevicesApi(api, {
      devices: suite.devices, limiter, audit, webSessions: Boolean(config.devices?.webSessions),
      idempotency: suite.idempotency ?? null, actions: actionsOf,
      // With push.native, the list says which devices get notices.
      ...(suite.nativePush ? { pushTokens: (ids) => suite.nativePush.withTokens(ids) } : {}),
    });
    // The phone's app registers its native push token (push.native).
    if (suite.nativePush && push) {
      registerNativePushApi(api, { devices: suite.devices, nativePush: suite.nativePush, limiter, texts, appName: config.app.name });
    }
  }
  // The file of a one-time upload link (mcp-files.js): the link is the credential, never the session.
  if (suite.uploadLinks) registerUploadLinksApi(api, { uploadLinks: suite.uploadLinks, limiter });
  if (portability) {
    registerPortabilityApi(api, {
      portability, audit, limiter, log, confirm: identityCheck({ limiter, twoFactor, localPasswords, providerPassword }),
      confirmAdmin: workosSecurity?.confirmAdmin ?? null,
    });
  }

  // The connect page and sessions from a device (device-pages.js), when the app turned them on.
  const devicePages = createDevicePages({ suite });
  // The files that let a link to the site open the app on a phone (app-links.js), when the app declares it.
  const appLinks = createAppLinks(config.appLinks);

  let appApi = routes;
  if (typeof routes === 'function') {
    appApi = createRouter();
    routes(appApi);
  }
  if (zonedRoutes && appApi) appApi = zonedRouter(appApi);

  /* --------------------------------- MCP ---------------------------------- */

  /**
   * Calls from assistants per person and week, when the app declares
   * `mcp.calls_per_week`, or else per day with `mcp.calls_per_day`: never a
   * switch, so the sentence says when they come back and which plan has more,
   * for the assistant to tell.
   */
  const mcpQuota = (user) => {
    const declared = entitlements.describe().features;
    if (declared['mcp.calls_per_week']) {
      const week = entitlements.countWeekly(user, 'mcp.calls_per_week');
      if (week.allowed) suite.origins?.usedMcp(user);
      else entitlements.limitReached(user, 'mcp.calls_per_week');
      return week.allowed || weeklyLimitText(week, config.app.name);
    }
    if (!declared['mcp.calls_per_day']) {
      suite.origins?.usedMcp(user);
      return true;
    }
    const day = entitlements.countDaily(user, 'mcp.calls_per_day');
    if (day.allowed) {
      suite.origins?.usedMcp(user);
      return true;
    }
    entitlements.limitReached(user, 'mcp.calls_per_day');
    return dailyLimitText(day, config.app.name);
  };

  const mcpServer = mcp && config.modules.mcp ? createMcpServer({
    serverInfo: { name: config.app.id, title: config.app.name, version, ...(mcp.serverInfo || {}) },
    instructions: mcp.instructions,
    tools: mcp.zoned ? mcp.tools : (mcp.tools || []).map(zonedTool),
    prompts: mcp.prompts,
    describeError: mcp.describeError,
    // Arguments checked against each tool's inputSchema; an app may turn it off (`mcp.checkArgs: false`).
    checkArgs: mcp.checkArgs !== false,
    // A host gives its own: its modules' plans, and the modules each person uses (host.js).
    allows: mcp.allows || entitlements.allows,
    ...(mcp.visible ? { visible: mcp.visible } : {}),
    // What a host may add (hostMcp's options): tools on demand, a note of each change, a cap on answers.
    ...(mcp.onDemand && mcp.door ? { onDemand: mcp.onDemand, door: mcp.door } : {}),
    ...(mcp.recordChange ? { recordChange: mcp.recordChange } : {}),
    ...(mcp.maxResultChars ? { maxResultChars: mcp.maxResultChars } : {}),
    // In a host this is its /mcp: the calls from assistants count once for the whole app.
    quota: mcpQuota,
    authenticate: (token) => suite.authenticateToken(token),
    // With OAuth, the 401 says where the metadata is: that is what makes Claude
    // open the sign-in window instead of giving up.
    challenge: (hadToken) => (workos ? workos.challenge(hadToken)
      : oauth?.enabled ? oauth.challenge(hadToken) : `Bearer realm="${config.app.id}", error="invalid_token"`),
    oauthOffered: Boolean(workos) || Boolean(oauth?.enabled),
    unavailable: (error) => error instanceof WorkosUnavailable,
    limiter: { checkToken: limiter.checkToken, tokenFailed: limiter.tokenFailed, tokenSucceeded: limiter.tokenSucceeded },
  }) : null;

  /* ---------------------------- frontend version --------------------------- */

  /**
   * Fingerprint of the frontend (host-worker.js fingerprint). With the code mounted
   * from the project folder, editing it is enough to change it, without
   * restarting anything. Cached for a few seconds.
   */
  let versionCache = { value: null, at: 0 };
  function frontVersion() {
    if (versionCache.value && Date.now() - versionCache.at < 5000) return versionCache.value;
    const value = { app: version, ...fingerprint(publicDir) };
    versionCache = { value, at: Date.now() };
    return value;
  }

  /* ------------------------------ translations ----------------------------- */

  /**
   * The catalog the browser loads for a language: the suite's texts (errors,
   * fields, its screens) with the app's over them, in the app's own shape.
   * Rebuilt when the app's file changes: the public folder is edited live.
   * Without `all`, the suite's texts no page of the app shows are left out
   * (CLIENT_SKIPS): the admin panel's and the connect page's ask for them all.
   */
  const catalogDir = publicDir ? path.join(publicDir, 'i18n') : null;
  const catalogs = new Map();
  const etagOf = (body) => `W/"${crypto.createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
  function catalogFor(lang, { all = false, english = false } = {}) {
    // `english` (`?en`): the language with English under it, every key it lacks English's (the kit's
    // i18n.js asks for this one alone, where it asked for English and then the language). The
    // catalog itself stays as it was: the conformance check reads what a language lacks there.
    if (english && lang !== 'en') {
      const base = catalogFor('en', { all });
      const own = catalogFor(lang, { all });
      const key = `${lang}${all ? '+all' : ''}+en`;
      const cached = catalogs.get(key);
      if (cached && cached.from === own && cached.under === base) return cached;
      const body = JSON.stringify({ ...mergeCatalogs(base.catalog, own.catalog), [CATALOG_FALLBACK]: 'en' });
      const entry = { from: own, under: base, body, etag: etagOf(body) };
      catalogs.set(key, entry);
      return entry;
    }
    const key = all ? `${lang}+all` : lang;
    const file = catalogDir ? path.join(catalogDir, `${lang}.json`) : null;
    let mtime = -1;
    try { if (file) mtime = fs.statSync(file).mtimeMs; } catch { /* the app has none for it */ }
    const cached = catalogs.get(key);
    if (cached && cached.mtime === mtime) return cached;
    let own = {};
    if (mtime >= 0) {
      try {
        own = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (err) {
        console.error(`${tag} ${file} is not valid JSON: ${err.message}`);
      }
    }
    const suite = SUITE_CATALOGS[lang] || {};
    const catalog = mergeCatalogs(all ? suite : clientTexts(suite), own);
    const body = JSON.stringify(catalog);
    const entry = { mtime, catalog, body, etag: etagOf(body) };
    catalogs.set(key, entry);
    return entry;
  }

  /* -------------------------------- dispatch ------------------------------- */

  /** A page nobody has (`clientRoutes`): 404, in the browser's language, with the way to the start. */
  function notFoundPage(req, res) {
    const { lang, t } = texts(req);
    notFoundTemplate ??= fs.readFileSync(path.join(WEB_DIR, 'not-found.html'), 'utf8');
    const page = brandedNotFound(notFoundTemplate, config.app, {
      lang, title: t('kit.notFound.title'), text: t('kit.notFound.text'), home: t('kit.notFound.home'),
    });
    res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(req.method === 'HEAD' ? undefined : page);
  }

  /** The route of a request among the suite's and the app's, or what to answer. */
  function route(method, pathname) {
    // `own`: a route of the app's own, not one of the suite's (what it creates is the person's work).
    const found = [[api, false], [appApi, true]].map(([router, own]) => {
      const match = router?.match(method, pathname);
      return match ? { ...match, own } : null;
    }).filter(Boolean);
    const exact = found.find((m) => m.handler);
    if (exact) return exact;
    if (!found.length) return null;
    return { methodMismatch: true, allow: [...new Set(found.flatMap((m) => m.allow.split(', ')))].join(', ') };
  }

  async function handle(req, res) {
    const start = Date.now();
    let pathname = String(req.url || '');

    // Before anything else, so they reach every response.
    const requested = pathname.split('?')[0];
    securityHeaders(res, {
      https: install.https,
      frames: embeds.includes(requested) ? 'any' : typeof frames === 'function' ? frames(requested) : frames,
    });

    try {
      // Inside the try: a target or a Host no URL can be made of (`GET //`,
      // `Host: a:99999`) is the client's mistake, a 400, and not an exception
      // that nobody awaits and that takes the whole process down.
      let url;
      try {
        url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
      } catch {
        throw badRequest();
      }
      pathname = url.pathname;
      // A write that rides on the session cookie must come from the app's own
      // pages: another site can make a browser send the cookie, not the Origin.
      checkOrigin(req, { baseUrl: install.baseUrl, cookieName: sessions.cookieName });
      // A page opened with `?codigo=<CODE>`: the code's cookie, whatever answers it (affiliates.js).
      suite.affiliates?.refFromQuery(req, res, url);

      // Up means the database answers too. No uptime: anyone may ask, and when the process last
      // started is nobody's business.
      if (pathname === '/health') {
        sendJson(res, ...healthOf(suite.database, frontVersion));
        return;
      }
      // So the installed app knows there is something new and can offer to reload.
      if (pathname === '/version') {
        sendJson(res, 200, frontVersion());
        return;
      }
      // Generated with the code version and cached like the rest of the
      // JavaScript: an old cached copy of the app brings an old copy of this too.
      if (pathname === '/js/app-version.js') {
        const { app, version: fingerprint, built } = frontVersion();
        const body = `export const APP_NAME_VERSION = '${app}';\n`
          + `export const APP_VERSION = '${fingerprint}';\n`
          + `export const APP_BUILT = ${built ? `'${built}'` : 'null'};\n`;
        res.writeHead(200, {
          'Content-Type': 'text/javascript; charset=utf-8',
          'Cache-Control': 'no-cache',
          ETag: `W/"${fingerprint}"`,
          'Content-Length': Buffer.byteLength(body),
        });
        res.end(body);
        return;
      }

      if (mcpServer && (pathname === '/mcp' || pathname.startsWith('/mcp/'))) {
        await mcpServer.handle(req, res, url);
        return;
      }
      // With the MCP switched off, its address is a JSON 404 without a challenge: never the
      // app's page, which an AI client would take for an endpoint that answers.
      if (!config.modules.mcp && (pathname === '/mcp' || pathname.startsWith('/mcp/'))) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      // How to set up the connector, to check it from the browser. It says
      // nothing that whoever holds a token doesn't already know.
      if (mcpServer && pathname === '/mcp-info') {
        sendJson(res, 200, mcpServer.info(install.baseUrl));
        return;
      }
      // The administrator's connector and its authorization server (admin-mcp.js): before the
      // identity provider's and the app's own OAuth, which would take its addresses for theirs.
      if (adminMcp && await adminMcp.handle(req, res, url)) return;

      if (pathname.startsWith('/api/')) {
        const match = route(req.method, pathname);
        if (!match) {
          sendJson(res, 404, { error: 'not_found' });
          return;
        }
        if (match.methodMismatch) {
          sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: match.allow });
          return;
        }
        alerts.noteRoute(req, match.pattern);
        const ctx = {
          req, res, url,
          params: match.params,
          query: url.searchParams,
          user: sessions.userFrom(req),
          sessionToken: sessions.tokenFrom(req),
          baseUrl: install.baseUrl,
        };
        // An account made since the install asks for its terms, that has not accepted them yet: in
        // the browser, only the page of the terms, until it does (terms.js). The kit goes there.
        if (ctx.user && suite.terms?.blocks(ctx.user) && !TERMS_OPEN_ROUTES.includes(pathname)) {
          sendJson(res, 403, { error: 'terms_required' });
          return;
        }
        // A write with an Idempotency-Key runs once; the same key again gets the same answer. Not one
        // whose answer is a secret shown once (answeredOnce: a token, a two-step secret, recovery codes,
        // an invitation's link): it is never kept in clear, and the same key runs the route again.
        // Nor one that keys its writes itself, for an account it finds on its own (keyedByRoute).
        const replayable = suite.idempotency && !match.handler.answeredOnce && !match.handler.keyedByRoute;
        await (replayable ? suite.idempotency.run(ctx, () => match.handler(ctx)) : match.handler(ctx));
        // The first thing someone creates here, for the figures by origin (origins.js): a route of
        // the app's own that answered them 201. Not the suite's routes (a token, a device, an
        // account the admin makes are no work of theirs), nor a host's root (`firsts: false`).
        // Noted once an account, and never a reason for the answer to fail.
        if (firsts && suite.made && match.own && res.statusCode === 201 && ctx.user) suite.made(ctx.user);
        return;
      }

      // The page of the terms, for an account that has yet to accept them (terms.js); with none to
      // accept, the app's own page.
      if (pathname === TERMS_PATH && ['GET', 'HEAD'].includes(req.method)) {
        if (!suite.terms?.on) {
          res.writeHead(302, { Location: '/', 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        const page = brandedAdmin(fs.readFileSync(path.join(WEB_DIR, 'terms.html'), 'utf8'), config.app);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
        res.end(req.method === 'HEAD' ? undefined : page);
        return;
      }
      if (idp && await idp.handle(req, res, url)) return;
      if (oauth && await oauth.handle(req, res, url)) return;

      // Discovery paths this install doesn't serve answer a clean JSON 404,
      // never the app: a client looking for OAuth metadata chokes on HTML.
      if (DISCOVERY_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
        sendJson(res, 404, { error: 'No OAuth here: use a Bearer token' });
        return;
      }
      // Which app on a phone may open the site's links (suite.config.js `appLinks`): asked by the
      // phone with no session and followed by no redirect, so answered here, before any page.
      if (appLinks(req, res, pathname)) return;
      // Only where the install names someone to write to (SECURITY_CONTACT or ADMIN_EMAIL): else
      // the plain not_found below, never somebody else's address.
      if (pathname === '/.well-known/security.txt' && install.securityContact && ['GET', 'HEAD'].includes(req.method)) {
        const body = securityTxt({ contact: install.securityContact, baseUrl: install.baseUrl });
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      if (pathname === '/.well-known' || pathname.startsWith('/.well-known/')) {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }
      // `/api` itself is the API's too: JSON, never the app's page.
      if (pathname === '/api') {
        sendJson(res, 404, { error: 'not_found' });
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method Not Allowed');
        return;
      }
      // Before the app's pages: `/` back from the provider to the connect page, and the pages themselves.
      if (devicePages && (devicePages.back(req, res, url) || devicePages.handle(req, res, url))) return;
      // A code's link (`/r/<CODE>`): its cookie, then the app's page (affiliates.js).
      if (suite.affiliates && pathname.startsWith('/r/') && suite.affiliates.redirect(req, res, pathname)) return;
      // The suite's browser code (the web kit) and its admin panel.
      if (pathname.startsWith('/suite/') && serveStatic(WEB_DIR, pathname.slice('/suite'.length), res)) return;
      // The person's affiliate panel, the program's page: in the app's clothes, as the admin panel.
      if (suite.affiliates && (pathname === '/afiliados' || pathname === '/afiliados/')) {
        const page = brandedAdmin(fs.readFileSync(path.join(WEB_DIR, 'affiliates.html'), 'utf8'), config.app);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(req.method === 'HEAD' ? undefined : page);
        return;
      }
      // A creator's invitation (`/i/<token>`): its one page, in the app's clothes. What it shows is the
      // API's answer for the token, so a link that is no longer valid gets the page that says so.
      if (suite.creatorInvitations && pathname.startsWith(INVITATION_PATH) && /^\/i\/[^/]+$/.test(pathname)) {
        const page = brandedAdmin(fs.readFileSync(path.join(WEB_DIR, 'creator-invitation.html'), 'utf8'), config.app);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex',
        });
        res.end(req.method === 'HEAD' ? undefined : page);
        return;
      }
      if (config.modules.admin && (pathname === '/admin' || pathname === '/admin/')) {
        // Read on every request: it is small, and a new suite-core is served without a restart.
        const page = brandedAdmin(fs.readFileSync(path.join(WEB_DIR, 'admin.html'), 'utf8'), config.app);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(req.method === 'HEAD' ? undefined : page);
        return;
      }
      // /i18n/ is the suite's: a catalog is only ever served merged, and anything else there is a
      // 404 that never reaches the static files, where a case-insensitive disk would answer
      // EN.json or en.json::$DATA with the app's raw en.json.
      if (inCatalogDir(pathname)) {
        const wanted = /^\/i18n\/([a-z]{2})\.json$/.exec(pathname)?.[1];
        if (!wanted || !config.app.languages.includes(wanted)) {
          sendText(res, 404, 'Not found');
          return;
        }
        const { body, etag } = catalogFor(wanted, { all: url.searchParams.has('all'), english: url.searchParams.has('en') });
        if (req.headers['if-none-match'] === etag) {
          res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
          res.end();
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(body),
          'Cache-Control': 'no-cache',
          ETag: etag,
        });
        res.end(req.method === 'HEAD' ? undefined : body);
        return;
      }
      if (publicDir) {
        if (serveStatic(publicDir, pathname === '/' ? '/index.html' : pathname, res)) return;
        // A dotfile's path (`/.env`, `/.git/config`) is never the app's: a 404, not its page, which
        // scanners took for the file.
        if (pathname.split('/').some((part) => part.startsWith('.'))) {
          sendText(res, 404, 'Not found');
          return;
        }
        if (clientRoutes && !path.extname(pathname)) {
          // A folder with a page of its own (the host's /calendar/), asked for without its slash.
          if (!pathname.endsWith('/') && staticFile(publicDir, `${pathname}/index.html`)) {
            res.writeHead(308, { Location: `/${pathname.replace(/^\/+/, '')}/${url.search}`, 'Cache-Control': 'no-store' });
            res.end();
            return;
          }
          if (clientRoutes.includes(pathname) && serveStatic(publicDir, '/index.html', res)) return;
          // Anything else is a page that says so, with the way back: the app's page at a path it
          // doesn't know drew nothing, its files asked for under that path.
          notFoundPage(req, res);
          return;
        }
        // The SPA's own paths.
        if (!path.extname(pathname) && serveStatic(publicDir, '/index.html', res)) return;
      }
      sendText(res, 404, 'Not found');
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      // An HttpError is its code; anything else is `internal`, logged with its stack (http.js sendError).
      const coded = err instanceof HttpError;
      if (!coded || err.status >= 500) alerts.noteError(req, err);
      if (!coded) console.error(`[error] ${req.method} ${pathname} (${Date.now() - start}ms)`, err);
      sendError(res, err);
    }
  }

  // handle() catches what a route throws; the server (runtime.js) is for whatever escapes it. Made
  // when it is first asked for: a module's createApp() in a host never listens (the host's does),
  // so it never needs one.
  let server = null;
  const serverOf = () => (server ??= serverFor(handle, alerts));

  const timers = [];
  const { failed, safely } = jobRunner({ log, tag, alerts });

  /** Creates the first administrator if needed, starts the clean-ups and listens. */
  function listen() {
    alerts.setVersion(version);
    suite.ensureAdmin();
    startSuiteJobs(suite, { purge: () => { suite.purge(); portability?.purge(); adminMcp?.purge(); }, timers, failed, safely });
    if (sweep) {
      // What a plan keeps for a while only (entitlements.cutoff): the app's own sweep, a minute
      // after the start so a start is never slowed by it, and then with the clean-ups.
      const sweepPlans = safely('sweep', () => {
        const removed = sweep();
        if (removed && Object.values(removed).some(Boolean)) log(`${tag} swept ${JSON.stringify(removed)}`);
      });
      timers.push(setTimeout(sweepPlans, MINUTE_BEFORE_SWEEP).unref());
      timers.push(setInterval(sweepPlans, 6 * HOUR).unref());
    }
    if (handleSignals) handleProcessSignals({ log, tag, alerts, close });
    return listenAndSay(serverOf(), {
      install, mailer: suite.mailer, log, tag, timers, watchRoot, lines: [`${tag} public URL: ${install.baseUrl}`],
    });
  }

  function close() {
    for (const timer of timers) clearInterval(timer);
    // What the alerts held back since their last email, for the next one after a restart.
    alerts.flush();
    // Open tabs would keep the server from closing.
    live.close();
    suite.nativePush?.close();
    if (!server) return Promise.resolve();
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return {
    get server() { return serverOf(); },
    api, mcp: mcpServer, portability, handle, listen, close, devicePages,
  };
}
