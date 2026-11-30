/**
 * The suite's own tables, as numbered migrations under the scope `suite`.
 *
 * An app runs its own migrations first and then these:
 *
 *   migrate(database, APP_MIGRATIONS, { scope: 'app' });
 *   migrate(database, SUITE_MIGRATIONS, { scope: 'suite' });
 *
 * so that each step here finds the tables the app already had and brings them
 * to the suite's shape, instead of creating them next to the old ones. On a new
 * database they create the tables whole.
 *
 * Every table is created whether the app uses its module or not (an app without
 * organizations just leaves theirs empty): switching a module on later is then
 * a setting, never a migration.
 */
import { sessionsSchema } from './sessions.js';
import { rateLimitSchema } from './rate-limit.js';
import { entitlementsSchema, entitlementUsageSchema } from './entitlements.js';
import { usersSchema, identitiesSchema, identityMethodSchema, accountDeletionSchema, identityDeletionSchema } from './accounts.js';
import { organizationsSchema } from './organizations.js';
import { auditSchema, auditActionSchema } from './audit.js';
import { tokensSchema } from './tokens.js';
import { billingSchema, billingPendingSchema, billingEndingSchema } from './billing.js';
import { affiliatesSchema, affiliateSettingsSchema } from './affiliates.js';
import { creatorInvitationsSchema } from './creator-invitations.js';
import { originsSchema, originFiguresSchema } from './origins.js';
import { OAUTH_SCHEMA } from './oauth.js';
import { accountTokensSchema } from './account-mail.js';
import { twoFactorSchema } from './two-factor.js';
import { pushSchema } from './push.js';
import { dataImportsSchema } from './portability.js';
import { idempotencySchema } from './idempotency.js';
import { connectionsSchema, connectionConsentsSchema } from './workos-accounts.js';
import { deviceTokensSchema, deviceWebSessionsSchema } from './devices.js';
import { devicePushTokensSchema, deviceRemindersSchema } from './native-push.js';
import { strangerInvitesSchema, strangerInvitesKeepSchema } from './stranger-invites.js';
import { adminNoticesSchema } from './admin-notices.js';
import { adminMcpSchema } from './admin-mcp.js';
import { termsSchema } from './terms.js';
import { metricsSchema, metricsIgnoredSchema } from './metrics.js';

/** Migration 33: `email = ? COLLATE NOCASE` on users read the whole table (audit sc-data-25). */
function usersEmailSchema(d) {
  d.exec('CREATE INDEX IF NOT EXISTS idx_users_email ON users(email COLLATE NOCASE)');
}

/**
 * Migration 19: before 0.48.0 both of Paddle's environments wrote "paddle", and the only Paddle
 * data any install has from then is the sandbox's (the live account sold nothing before that
 * version), so it becomes "paddle-sandbox", the id Paddle's adapter gives its sandbox. It only renames values: an
 * install that never sold through Paddle runs it without a change.
 */
function paddleEnvironmentsSchema(d) {
  const has = (table) => d.columnsOf(table).length > 0;
  for (const table of ['billing_customers', 'billing_subscriptions', 'billing_events', 'billing_pending']) {
    if (has(table)) d.run(`UPDATE ${table} SET provider = 'paddle-sandbox' WHERE provider = 'paddle'`);
  }
  if (has('entitlement_grants')) d.run("UPDATE entitlement_grants SET source = 'paddle-sandbox' WHERE source = 'paddle'");
}

export const SUITE_MIGRATIONS = Object.freeze([
  { version: 1, name: 'sessions', up: sessionsSchema },
  { version: 2, name: 'login-attempts', up: rateLimitSchema },
  { version: 3, name: 'entitlement-grants', up: entitlementsSchema },
  { version: 4, name: 'users', up: usersSchema },
  { version: 5, name: 'organizations', up: organizationsSchema },
  // After organizations: its entries point at them.
  { version: 6, name: 'audit-log', up: auditSchema },
  { version: 7, name: 'user-identities', up: identitiesSchema },
  { version: 8, name: 'api-tokens', up: tokensSchema },
  { version: 9, name: 'billing', up: billingSchema },
  // The built-in OAuth's tables; Next and Tasks had them in their own baseline already.
  { version: 10, name: 'oauth', up: (d) => d.exec(OAUTH_SCHEMA) },
  { version: 11, name: 'account-tokens', up: accountTokensSchema },
  { version: 12, name: 'two-factor', up: twoFactorSchema },
  // Tasks' table as it was: its subscriptions (people's phones) keep working.
  { version: 13, name: 'push-subscriptions', up: pushSchema },
  // Copies imported here, so none is applied twice (portability.js).
  { version: 14, name: 'data-imports', up: dataImportsSchema },
  // Writes sent twice by the web kit's outbox answer once (idempotency.js).
  { version: 15, name: 'idempotency-keys', up: idempotencySchema },
  // The AI clients that come with an AuthKit token: last use, and disconnected here (workos-accounts.js).
  { version: 16, name: 'idp-connections', up: connectionsSchema },
  // And the consent behind each one: Claude is one client for every app (workos-accounts.js).
  { version: 17, name: 'idp-connection-consents', up: connectionConsentsSchema },
  // What was paid for by someone with no account here yet, and refunded periods (billing.js).
  { version: 18, name: 'billing-pending', up: billingPendingSchema },
  // Paddle's sandbox and live account apart: what there is so far is the sandbox's.
  { version: 19, name: 'paddle-environments', up: paddleEnvironmentsSchema },
  // Daily limits spent per person, such as calls from assistants (entitlements.js countDaily).
  { version: 20, name: 'entitlement-usage', up: entitlementUsageSchema },
  // When an account its owner asked to delete goes for good (account-deletion.js).
  { version: 21, name: 'account-deletion', up: accountDeletionSchema },
  // Tokens for an app on a phone and the codes that become them (devices.js, with modules.devices).
  { version: 22, name: 'device-tokens', up: deviceTokensSchema },
  // Sessions of the web opened from a device's token, and the codes that open them (devices.webSessions).
  { version: 23, name: 'device-web-sessions', up: deviceWebSessionsSchema },
  // A phone's native push token, one per device, for APNs and FCM (native-push.js, push.native).
  { version: 24, name: 'device-push-tokens', up: devicePushTokensSchema },
  // Whether a subscription stops at its period's end instead of renewing (billing.js `ending`).
  { version: 25, name: 'billing-ending', up: billingEndingSchema },
  // The reminders a phone's app shows itself, so the server doesn't push them too (native-push.js, push.native).
  { version: 26, name: 'device-reminders', up: deviceRemindersSchema },
  // How someone last signed in through WorkOS, for what Settings offers them (workos-security.js).
  { version: 27, name: 'identity-sign-in-method', up: identityMethodSchema },
  // Where the login is shared with other apps: whether it goes with the account, and this app noted on it (accounts.js).
  { version: 28, name: 'identity-deletion', up: identityDeletionSchema },
  // Invitations emailed to addresses without an account, and the addresses that want no more (stranger-invites.js).
  { version: 29, name: 'stranger-invites', up: strangerInvitesSchema },
  // push_subscriptions.session_key (0.255.0) went into version 13, which databases from before had
  // already run: pushSchema again, which only adds what is missing.
  { version: 30, name: 'push-session-key', up: pushSchema },
  // The log by action, for Activity's list of actions and its filter (audit.js).
  { version: 31, name: 'audit-action-index', up: auditActionSchema },
  // Invitations to addresses without an account outlive whoever sent them (stranger-invites.js).
  { version: 32, name: 'stranger-invites-keep', up: strangerInvitesKeepSchema },
  // Accounts by their email, as sign-in, offers by email and imports look for them, in any case.
  { version: 33, name: 'users-email-index', up: usersEmailSchema },
  // What the admin's notices say of new accounts and payments, for the daily summary (admin-notices.js).
  { version: 34, name: 'admin-notice-events', up: adminNoticesSchema },
  // The affiliates' codes, who brought whom, their commissions, payouts and months to give (affiliates.js).
  { version: 35, name: 'affiliates', up: affiliatesSchema },
  // The administrator's connector: its authorization server's tables and the test accounts it made (admin-mcp.js).
  { version: 36, name: 'admin-mcp', up: adminMcpSchema },
  // Creators invited before they have an account, and the hash of each email once that is over (creator-invitations.js).
  { version: 37, name: 'creator-invitations', up: creatorInvitationsSchema },
  // Where each account came from, and each payment with the origin its account had (origins.js).
  { version: 38, name: 'account-origins', up: originsSchema },
  // What an account did for the first time, and the visits a site tells of, a number per day (origins.js).
  { version: 39, name: 'origin-figures', up: originFiguresSchema },
  // What Admin sets of the affiliates program: the creators' default reward (affiliates.js).
  { version: 40, name: 'affiliate-settings', up: affiliateSettingsSchema },
  // Whether an account must accept the install's terms, and when it did and which version (terms.js).
  { version: 41, name: 'terms-acceptance', up: termsSchema },
  // A day's counters of each person in each module, as the app's page tells them (metrics.js).
  { version: 42, name: 'usage-days', up: metricsSchema },
  // The accounts the administrator leaves out of the usage figures (metrics.js).
  { version: 43, name: 'metrics-ignored', up: metricsIgnoredSchema },
]);
