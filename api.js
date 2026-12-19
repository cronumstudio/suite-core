/**
 * The suite's REST routes, the same in every app:
 *
 * · `/api/me/…` for each person: where they are signed in, their plan, their
 *   API tokens, the apps they connected and their password.
 * · `/api/admin/…` for the instance admin: accounts, plans and grants,
 *   organizations and the audit log. The admin panel of the web kit is drawn
 *   on these, and so is anything that manages an install from outside.
 * · `/api/orgs/…` for people: their groups, members, roles and invitations.
 *
 * They are registered on the app's router (`createRouter()` of http.js) and
 * receive its request context: `{ req, res, params, query, user, sessionToken }`.
 * Every change is recorded in the audit log, without content.
 */
import {
  HttpError, sendJson, readJson, badRequest, notFound, forbidden, conflict, int, idOrNull, str, requireUser, requireAdmin
} from './http.js';
import { verifyPassword } from './crypto.js';
import { answeredOnce } from './idempotency.js';
import { USERNAME } from './accounts.js';

/** The shortest password a login at an identity provider takes (WorkOS's, workos-security.js). */
const PROVIDER_PASSWORD_MIN = 8;
/** What the log says an admin changed of an account, and of a group: names the routes know, never a request's own keys. */
const ADMIN_USER_FIELDS = ['display_name', 'email', 'email_verified', 'role', 'locale', 'disabled'];
const ORG_FIELDS = ['name', 'settings', 'branding'];
const idOf = (value, field = 'id') => int(value, { field, min: 1 });
const countOrNull = (value, field) => (value == null ? null : int(value, { field, min: 0 }));
/** A moment of a query as the log writes them (ISO, in UTC), or null; 400 for what isn't one. */
const momentOrNull = (value, field) => {
  if (value == null || value === '') return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw badRequest('field_invalid', { field });
  return new Date(at).toISOString();
};
const hasPassword = (user) => Boolean(user.password_hash && user.password_hash !== '!');

/**
 * The current password, asked again before something that could lock the
 * person out: with the brake of sign-in, or an open session would be a way
 * to try passwords without limit.
 */
function confirmPassword(limiter, ctx, user, password) {
  const allowed = limiter ? limiter.checkLogin(ctx.req, user.username) : { allowed: true };
  if (!allowed.allowed) throw new HttpError(429, 'too_many_attempts', { retry_after: allowed.retryAfter });
  if (!verifyPassword(String(password ?? ''), user.password_hash)) {
    limiter?.loginFailed(ctx.req, user.username);
    throw forbidden('wrong_password');
  }
}

/**
 * Before what can't be undone from the account itself (erasing one's data,
 * deleting the account): the request says so (`confirm: true`), and an account
 * with a password here gives it again, with the code of its second step if it
 * has one. An account whose password is the identity provider's gives that one
 * (`providerPassword(ctx, user, password)`, WorkOS: workos-security.js
 * confirmIdentity), where an open session alone erased everything.
 * One that signs in elsewhere still (Google, a company's sign-in) has only its
 * open session: the days an account waits before it goes are its way back.
 * → (ctx, user, body) => a promise (awaited by whoever asks), or an error.
 */
export function identityCheck({ limiter = null, twoFactor = null, localPasswords = true, providerPassword = null } = {}) {
  return async (ctx, user, body) => {
    if (body?.confirm !== true) throw badRequest('confirm_required');
    if (!localPasswords || !hasPassword(user)) {
      if (!localPasswords && providerPassword) await providerPassword(ctx, user, body.password);
      return;
    }
    confirmPassword(limiter, ctx, user, body.password);
    if (twoFactor?.isEnabled(user.id)) twoFactor.pass(ctx.req, user.id, body.code);
  };
}

/**
 * Signing in and out with a username and password, and who is signed in.
 * With an identity provider (`idp`: WorkOS, OIDC) accounts are the
 * provider's: people sign in on its page (/auth/login), and signing out here
 * also returns the provider's sign-out address, or the next "Sign in" would
 * get straight in without asking.
 *
 * @param {object} deps
 * @param {object} deps.accounts, deps.sessions, deps.limiter   the suite's
 * @param {Function} deps.serializeUser   the account as the browser sees it
 * @param {string} [deps.signup]          who may create an account: admin | invite | open
 * @param {object} [deps.app]             { id, name, languages, modules }, told to the browser
 * @param {boolean} [deps.mail]           whether mail leaves the server (false: only its log)
 * @param {number} [deps.passwordMin]     the shortest password accepted
 * @param {object} [deps.twoFactor]       from createTwoFactor(): the second step, for whoever turned it on
 * @param {object} [deps.deletion]        from createAccountDeletion(): an account waiting to be
 *   deleted is offered back to whoever signs in to it
 * @param {object} [deps.database]        the install's: signing out forgets this browser's
 *   push_subscriptions (`push_endpoints`), whether or not this app sends notices of its own
 */
/** The other apps that share someone's login, by name; null when the provider doesn't answer. */
async function otherAppsOf(idp, userId) {
  try {
    return await idp.otherApps(userId);
  } catch (err) {
    console.error(`[auth] the other apps of user #${userId} at ${idp.name} can't be read: ${err.message}`);
    return null;
  }
}

export function registerAuthApi(router, {
  accounts, sessions, limiter, audit = null, idp = null, serializeUser, signup = 'admin', app = null,
  mail = true, passwordMin = null, twoFactor = null, deletion = null, database = null, about = null, terms = null,
}) {
  /** Before signing in: the sign-in screen has to know what to show. */
  router.get('/api/auth/config', (ctx) => {
    // `signup`: who may create an account here (admin | invite | open); with a
    // provider, whoever it lets in.
    // `mail`: false when messages only reach the server's log, so screens don't
    // promise a link that will never arrive.
    // `password_min`: for the forms; null when passwords are the provider's, but WorkOS's: Settings
    // changes those, and says and checks this app's shortest before WorkOS is asked (workos-security.js).
    // `two_factor`: whether people can add a code from an app to their password.
    // `app`: which app this is, the languages it speaks and the modules it has on,
    // for the suite's own pages (the admin panel).
    // `deletion_days`: how long an account someone deletes waits before it goes; `deletion_identity`,
    // that its login is shared with other apps and goes with it only as the person decides.
    // `about`: the code that runs, its licence and whoever runs it, for Settings › About (about.js);
    // `signup_url`: where a public page invites whoever opens it to start their own, or null.
    // `terms`: the install's terms and privacy policy, which a new account accepts (terms.js), with
    // their version; absent when the install links neither.
    sendJson(ctx.res, 200, {
      provider: idp?.id ?? 'local', name: idp?.name ?? null, signup: idp ? null : signup,
      mail: Boolean(mail), password_min: idp && idp.id !== 'workos' ? null : passwordMin, two_factor: !idp && Boolean(twoFactor),
      ...(deletion ? { deletion_days: deletion.days } : {}),
      ...(deletion?.choosing ? { deletion_identity: true } : {}),
      ...(app ? { app } : {}),
      ...(about ? { about: about.answer, signup_url: about.signupUrl } : {}),
      ...(terms?.on ? { terms: terms.links() } : {}),
    });
  });

  /** Signed in to an account waiting to be deleted: when it goes, and the ticket to take it back. */
  const pending = (ctx, user) => sendJson(ctx.res, 200, {
    deletion_pending: true, delete_after: accounts.publicUser(user).delete_after, ticket: deletion.ticketFor(user.id),
  });

  /** A session for someone who passed every step. */
  const signIn = (ctx, user, meta) => {
    sessions.open(user.id, { req: ctx.req, res: ctx.res });
    accounts.signedIn(user.id);
    audit?.record({ action: 'auth.login', actor: user, req: ctx.req, ...(meta ? { meta } : {}) });
    return accounts.byId(user.id);
  };

  // Its answer may be a two-step challenge or a deletion ticket, either one a way in: never kept.
  router.post('/api/auth/login', answeredOnce(async (ctx) => {
    if (idp) throw badRequest('password_login_disabled');
    const body = await readJson(ctx.req);
    const username = String(body.username || '').trim();
    const allowed = limiter.checkLogin(ctx.req, username);
    if (!allowed.allowed) throw new HttpError(429, 'too_many_attempts', { retry_after: allowed.retryAfter });
    const user = accounts.verify(username, body.password, { signIn: false, pending: Boolean(deletion) });
    if (!user) {
      limiter.loginFailed(ctx.req, username);
      // Not which username: a password typed in the wrong box would end up here.
      audit?.record({ action: 'auth.login_failed', req: ctx.req });
      throw new HttpError(401, 'bad_credentials');
    }
    limiter.loginSucceeded(ctx.req, username);
    // With a second step the password only earns a challenge: the session comes with the code.
    if (twoFactor?.isEnabled(user.id)) {
      sendJson(ctx.res, 200, { two_factor_required: true, challenge: twoFactor.challengeFor(user.id) });
      return;
    }
    // Waiting to be deleted: no session, the offer to take it back.
    if (user.delete_after) { pending(ctx, user); return; }
    // With the request, the browser's previous session is closed and the device noted.
    sendJson(ctx.res, 200, { user: serializeUser(signIn(ctx, user)) });
  }));

  if (twoFactor && !idp) {
    /**
     * The second step: the challenge of the first and a code from the app, or
     * one of the recovery codes (each works once; how many are left is said).
     */
    router.post('/api/auth/login/code', answeredOnce(async (ctx) => {
      const body = await readJson(ctx.req);
      const user = accounts.byId(twoFactor.readChallenge(body.challenge));
      const waiting = Boolean(deletion && user?.delete_after);
      if (!user || (user.disabled_at && !waiting)) throw badRequest('challenge_invalid');
      let how;
      try {
        how = twoFactor.pass(ctx.req, user.id, body.code);
      } catch (err) {
        audit?.record({ action: 'auth.login_failed', actor: user, req: ctx.req, meta: { step: 'code' } });
        throw err;
      }
      if (waiting) { pending(ctx, user); return; }
      const signedIn = signIn(ctx, user, { second_step: how });
      sendJson(ctx.res, 200, {
        user: serializeUser(signedIn),
        ...(how === 'recovery' ? { recovery_codes_left: twoFactor.status(user.id).recovery_codes_left } : {}),
      });
    }));
  }

  router.post('/api/auth/logout', async (ctx) => {
    // This browser's notices end with its session (signin.js sends where they come to): on a shared
    // computer, whoever uses it next must not get this person's. Their other devices keep theirs.
    // The table is the install's (a host's, one for its modules), also where this app sends none.
    if (ctx.user && database) {
      const body = await readJson(ctx.req).catch(() => ({}));
      const endpoints = Array.isArray(body.push_endpoints) ? body.push_endpoints.filter((e) => typeof e === 'string' && e) : [];
      for (const endpoint of endpoints.slice(0, 10)) {
        database.run('DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?', ctx.user.id, endpoint);
      }
      // And those turned on in this session, also where the page couldn't say where they come.
      const key = sessions.keyFor?.(ctx.sessionToken);
      if (key && database.columnsOf?.('push_subscriptions').includes('session_key')) {
        database.run('DELETE FROM push_subscriptions WHERE user_id = ? AND session_key = ?', ctx.user.id, key);
      }
    }
    const idpSession = sessions.close(ctx.sessionToken);
    sessions.clearCookie(ctx.res);
    // Every tab of this browser, and its next sign-in, know someone left (http.js SIGNED_OUT_COOKIE):
    // the provider asks who it is, rather than letting in whoever it still has signed in.
    if (ctx.user) sessions.markSignedOut?.(ctx.res);
    if (ctx.user) audit?.record({ action: 'auth.logout', actor: ctx.user, req: ctx.req });
    // Out of the shared login too (signing out of Work signs out of every Cronum
    // product): a provider that can end the session from here does, whatever page asked and
    // whether or not it goes to the provider's page after (an invitation's, a phone's connect page).
    // One that can't (OIDC) gives its sign-out address, as before.
    let logoutUrl = null;
    if (idpSession && idp?.revokeSession) revokeAtProvider(idp, [idpSession]);
    else if (idpSession && idp) logoutUrl = await idp.signOutUrl(idpSession);
    sendJson(ctx.res, 200, { ok: true, ...(logoutUrl ? { logout_url: logoutUrl } : {}) });
  });

  router.get('/api/auth/me', (ctx) => {
    sendJson(ctx.res, 200, { user: serializeUser(ctx.user) });
  });

  if (deletion) {
    /**
     * Taking back an account waiting to be deleted, with the ticket that
     * signing in to it gave (the password here, or the provider's page): as it
     * was, and signed in.
     */
    router.post('/api/auth/restore', async (ctx) => {
      const body = await readJson(ctx.req);
      const user = await deletion.restore(body.ticket, { req: ctx.req });
      sendJson(ctx.res, 200, { user: serializeUser(signIn(ctx, user, { restored: true })) });
    });
  }
}

/**
 * Web Push (push.js): a person's devices. The config the page needs to
 * subscribe (the VAPID public key), registering and forgetting a device, the
 * list for Settings and a test notice to every device of the person, in their
 * language. What each real notice says, and to whom, is the app's.
 * `deviceOf(ctx)` is the device the request's session was opened from (a phone's
 * app, devices.webSessions), or null.
 */
export function registerPushApi(router, { push, texts, appName, sessionKeyOf = () => null, deviceOf = () => null }) {

  router.get('/api/push/config', (ctx) => {
    requireUser(ctx);
    sendJson(ctx.res, 200, { enabled: true, public_key: push.publicKey });
  });

  /** Registers (or updates) the device that just gave permission. */
  router.post('/api/push/subscribe', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx.req);
    const devices = push.subscribe(user.id, {
      endpoint: str(body.endpoint, { field: 'endpoint', max: 1000, min: 20 }),
      p256dh: body.p256dh ?? body.keys?.p256dh,
      auth: body.auth ?? body.keys?.auth,
      label: body.label ?? null,
      lang: body.lang ?? null,
      // The session it is turned on in: closed, the notices go with it.
      sessionKey: sessionKeyOf(ctx),
    });
    // Whose device it now is: the page remembers that this person turned notices on here (settings.js).
    sendJson(ctx.res, 201, { ok: true, devices, user_id: user.id });
  });

  /** One of the person's devices, from Settings › Notifications: a phone lost, a computer left. */
  router.delete('/api/push/devices/:id', (ctx) => {
    const user = requireUser(ctx);
    if (!push.removeDevice(user.id, Number(ctx.params.id))) throw notFound('device_not_found');
    sendJson(ctx.res, 200, { ok: true });
  });

  /** Forgets this device (`?endpoint=`), or all of the person's without it. */
  router.delete('/api/push/subscribe', (ctx) => {
    const user = requireUser(ctx);
    push.unsubscribe(user.id, ctx.query.get('endpoint') || null);
    sendJson(ctx.res, 200, { ok: true });
  });

  /**
   * The person's devices with notices: the browsers, and with push.native the phones with the app,
   * which the test below reaches too (`phone: true`, by their device's id and name; the one this
   * request comes from, inside the app, `current`). The list said «no device» while the test rang
   * a phone.
   */
  router.get('/api/push/devices', (ctx) => {
    const user = requireUser(ctx);
    const here = deviceOf(ctx);
    const phones = (push.phones?.(user.id) || []).map((phone) => ({ ...phone, phone: true, ...(here != null && phone.id === here ? { current: true } : {}) }));
    sendJson(ctx.res, 200, [...push.devices(user.id), ...phones]);
  });

  /**
   * One of the person's phones off their notices, from Settings › Notifications: its token goes and
   * nothing more reaches it; the phone stays signed in, and its app asks for them again only when
   * it is opened there with notices allowed, as a browser turned on again.
   */
  router.delete('/api/push/phones/:id', (ctx) => {
    const user = requireUser(ctx);
    if (!push.removePhone?.(user.id, Number(ctx.params.id))) throw notFound('device_not_found');
    sendJson(ctx.res, 200, { ok: true });
  });

  /** A test notice to every device of the person. → { sent, gone, failed } */
  router.post('/api/push/test', async (ctx) => {
    const user = requireUser(ctx);
    const subscriptions = push.subscriptionsOf([user.id]);
    if (!subscriptions.length) {
      sendJson(ctx.res, 200, { sent: 0, gone: 0, failed: 0, no_devices: true });
      return;
    }
    const result = await push.deliver(subscriptions, (sub) => {
      // The person's language, else the device's.
      const { t } = texts({ headers: { 'accept-language': sub.lang || '' } }, user);
      return { title: `✅ ${appName}`, body: t('push.test'), tag: 'test' };
    });
    sendJson(ctx.res, 200, result);
  });
}

/**
 * What accounts do by mail (account-mail.js): a new password when the old one
 * is forgotten, confirming an email, signing up with an invitation or, when
 * the install leaves it open, without one; and the admin's invitations. The
 * links in the messages come back to the app's page (/?reset=…, /?verify=…,
 * /?signup=…), which posts the token here.
 */
export function registerAccountMailApi(router, {
  accountMail, sessions, serializeUser, accounts = null, admin = true, twoFactor = null, terms = null,
}) {
  /** Opens a session for someone who just came in through a link: a sign-in, for the admin panel. */
  const signIn = (ctx, user) => {
    sessions.open(user.id, { req: ctx.req, res: ctx.res });
    accounts?.signedIn(user.id);
    return accounts?.byId(user.id) ?? user;
  };

  /** Always the same answer: it never says whether an account exists. */
  router.post('/api/auth/forgot', async (ctx) => {
    const body = await readJson(ctx.req);
    await accountMail.requestReset(body.login ?? body.username ?? body.email, { req: ctx.req });
    sendJson(ctx.res, 200, { ok: true });
  });

  /**
   * A new password from a link: every other session ends and this browser is
   * signed in. With a second step on, the link alone changes nothing: the
   * answer is `two_factor_required` until the code comes with it.
   */
  router.post('/api/auth/reset', async (ctx) => {
    const body = await readJson(ctx.req);
    const user = accountMail.resetPassword(body.token, body.password, {
      req: ctx.req,
      before: twoFactor ? (found) => {
        if (!twoFactor.isEnabled(found.id)) return;
        if (body.code == null || body.code === '') throw badRequest('two_factor_required');
        twoFactor.pass(ctx.req, found.id, body.code);
      } : null,
    });
    sendJson(ctx.res, 200, { user: serializeUser(signIn(ctx, user)) });
  });

  router.post('/api/auth/verify', async (ctx) => {
    const body = await readJson(ctx.req);
    const user = accountMail.verifyEmail(body.token, { req: ctx.req });
    sendJson(ctx.res, 200, { ok: true, ...(ctx.user?.id === user.id ? { user: serializeUser(user) } : {}) });
  });

  /** Sends the person a new link to confirm their email. */
  router.post('/api/me/email/verify', async (ctx) => {
    const user = requireUser(ctx);
    await accountMail.sendVerification(user, { req: ctx.req });
    sendJson(ctx.res, 200, { ok: true });
  });

  /** A new account, with an invitation's token or, when sign-up is open, without; signed in right away. */
  router.post('/api/auth/signup', async (ctx) => {
    const body = await readJson(ctx.req);
    const user = await accountMail.signUp({
      token: body.token ?? null, username: body.username, displayName: body.display_name ?? null,
      email: body.email ?? null, password: body.password, locale: body.locale ?? null,
    }, { req: ctx.req });
    // The box of the terms ticked in the form (terms.js): accepted with the account, not asked again.
    if (body.accept_terms === true) terms?.accept(user.id, { req: ctx.req });
    sendJson(ctx.res, 201, { user: serializeUser(signIn(ctx, user)) });
  });

  if (!admin) return;

  router.get('/api/admin/invitations', (ctx) => {
    requireAdmin(ctx);
    sendJson(ctx.res, 200, { invitations: accountMail.invitations() });
  });

  // Its `url` signs up whoever opens it, maybe as an admin: shown once, never kept.
  router.post('/api/admin/invitations', answeredOnce(async (ctx) => {
    const admin = requireAdmin(ctx);
    const body = await readJson(ctx.req);
    const invitation = await accountMail.invite({ email: body.email, role: body.role ?? 'user', by: admin, req: ctx.req });
    sendJson(ctx.res, 201, invitation);
  }));

  router.delete('/api/admin/invitations/:id', (ctx) => {
    requireAdmin(ctx);
    if (!accountMail.revokeInvitation(idOf(ctx.params.id))) throw notFound('invitation_invalid');
    sendJson(ctx.res, 200, { ok: true });
  });
}

/**
 * Each person's own routes. Every dependency is optional: an app without
 * plans or OAuth simply doesn't get those routes.
 *
 * @param {object} router
 * @param {object} deps
 * @param {object} [deps.accounts]      from createAccounts(), for the password
 * @param {object} [deps.sessions]      from createSessions()
 * @param {object} [deps.push]          from createPush(): a session closed takes the notices turned on in it
 * @param {object} [deps.tokens]        from createTokens()
 * @param {object} [deps.entitlements]  from createEntitlements()
 * @param {object} [deps.oauth]         from createOAuthServer(), for connected apps
 * @param {object} [deps.audit]         from createAudit()
 * @param {object} [deps.limiter]       from createRateLimiter(): the brake on the current password
 * @param {object} [deps.twoFactor]     from createTwoFactor(), for the second step's settings
 * @param {boolean} [deps.localPasswords]  false when accounts sign in elsewhere (WorkOS)
 * @param {Function} [deps.providerPassword]  (ctx, user, password) → the password at the identity
 *   provider checked, when the account has one there (identityCheck)
 * @param {object} [deps.deletion]      from createAccountDeletion(): deleting one's own account
 * @param {object} [deps.devices]       from createDevices(): a session a phone's app opened signs
 *   the phone out when it is closed
 */
export function registerProfileApi(router, {
  accounts = null, sessions = null, tokens = null, entitlements = null, oauth = null, audit = null,
  limiter = null, twoFactor = null, localPasswords = true, idp = null, deletion = null, push = null,
  providerPassword = null, devices = null,
}) {
  const record = (ctx, action, targetType, targetId, meta) =>
    audit?.record({ action, actor: ctx.user, req: ctx.req, targetType, targetId, meta });

  if (deletion && sessions) {
    const sure = identityCheck({ limiter, twoFactor, localPasswords, providerPassword });
    /**
     * Deleting one's own account: disabled now, gone after the days the
     * install gives (`delete_after`), and this browser signed out, also at the
     * provider (`logout_url`), so that its next "Sign in" asks who it is.
     */
    router.post('/api/me/deletion', async (ctx) => {
      const user = requireUser(ctx);
      const body = await readJson(ctx.req);
      await sure(ctx, user, body);
      if (user.role === 'admin' && accounts?.activeAdmins() <= 1) throw conflict('last_admin');
      // Whether the shared login goes too: asked only of someone who uses another app with it.
      if (body.identity != null && typeof body.identity !== 'boolean') throw badRequest('identity_invalid');
      const identity = body.identity == null ? 'auto' : (body.identity ? 'all' : 'none');
      const idpSession = sessions.close(ctx.sessionToken);
      sessions.clearCookie(ctx.res);
      sessions.markSignedOut?.(ctx.res);
      const waiting = await deletion.request(user, { req: ctx.req, identity });
      const logoutUrl = idpSession && idp ? await idp.signOutUrl(idpSession) : null;
      sendJson(ctx.res, 200, {
        ok: true, delete_after: accounts?.publicUser(waiting).delete_after ?? waiting.delete_after,
        ...(logoutUrl ? { logout_url: logoutUrl } : {}),
      });
    });
  }

  if (deletion?.choosing) {
    /**
     * Before deleting one's account: the other apps that share its login (`other_apps`, their
     * names), whose access would go with it if the person chooses so; null if the provider can't
     * say just now.
     */
    router.get('/api/me/deletion', async (ctx) => {
      const user = requireUser(ctx);
      sendJson(ctx.res, 200, { other_apps: await otherAppsOf(idp, user.id) });
    });
  }

  if (sessions) {
    /** Where the person is signed in: device, address and last use; `current` is this browser. */
    router.get('/api/me/sessions', (ctx) => {
      const user = requireUser(ctx);
      sendJson(ctx.res, 200, sessions.list(user.id, ctx.sessionToken));
    });

    /**
     * Signs one of those devices out. A session a phone's app opened (devices.webSessions) is the
     * phone's: closing it signs the phone out too (devices.js revoke), its notices and the reminders
     * it shows with it. Closing only the session let the app open another at once, with its device
     * token, and the phone went on getting notices.
     */
    router.delete('/api/me/sessions/:key', (ctx) => {
      const user = requireUser(ctx);
      const atProvider = sessions.idpSessionsOf?.(user.id, { key: ctx.params.key }) || [];
      const device = devices ? sessions.deviceOfKey?.(user.id, ctx.params.key) ?? null : null;
      if (!sessions.revoke(user.id, ctx.params.key)) throw notFound('session_not_found');
      // Its notices too: they carry task titles and list names to that device's locked screen.
      push?.forgetSession(user.id, ctx.params.key);
      if (device != null && devices.revoke(user.id, device)) {
        record(ctx, 'device.revoke', 'device', device, { by: 'owner' });
      }
      revokeAtProvider(idp, atProvider);
      record(ctx, 'auth.session.revoke', 'session', null);
      sendJson(ctx.res, 200, { ok: true });
    });
  }

  if (entitlements) {
    /** The person's plan and what it allows; the other plans only when there is a choice. */
    router.get('/api/me/entitlements', (ctx) => {
      const user = requireUser(ctx);
      const { plans, several } = entitlements.describe();
      sendJson(ctx.res, 200, {
        ...entitlements.of(user),
        plans: several ? plans.map(({ id, name }) => ({ id, name })) : [],
      });
    });
  }

  if (tokens) {
    const path = '/api/me/tokens';
    router.get(path, (ctx) => {
      const user = requireUser(ctx);
      sendJson(ctx.res, 200, tokens.list(user.id));
    });
    router.post(path, answeredOnce(async (ctx) => {
      const user = requireUser(ctx);
      const body = await readJson(ctx.req);
      const { token, row } = tokens.create(user.id, {
        name: str(body.name ?? 'MCP', { field: 'name', max: 60, min: 1 }),
        scopes: body.scopes ?? ['mcp'], expiresAt: body.expires_at ?? null,
      });
      record(ctx, 'token.create', 'token', row.id, { scopes: row.scopes });
      // The value travels once, here. After that only its hash remains.
      sendJson(ctx.res, 201, { ...row, token });
    }));
    router.delete(`${path}/:id`, (ctx) => {
      const user = requireUser(ctx);
      const id = idOf(ctx.params.id);
      if (!tokens.revoke(user.id, id)) throw notFound('token_not_found');
      record(ctx, 'token.revoke', 'token', id);
      sendJson(ctx.res, 200, { ok: true });
    });
  }

  // With WorkOS, the clients AuthKit authorized; their ids carry the provider's: "workos:…".
  const viaProvider = Boolean(idp?.connectionsOf);
  const providerPrefix = viaProvider ? `${idp.id}:` : null;
  if (oauth || viaProvider) {
    /**
     * Apps connected through the built-in OAuth or the identity provider
     * (Claude, ChatGPT…); `enabled` says whether pasting the URL is enough,
     * `unavailable` that the provider couldn't be asked just now.
     */
    const path = '/api/me/apps';
    router.get(path, async (ctx) => {
      const user = requireUser(ctx);
      const grants = oauth?.enabled ? [...oauth.grantsOf(user.id)] : [];
      let unavailable = false;
      if (viaProvider) {
        try {
          for (const c of await idp.connectionsOf(user.id)) {
            grants.push({ id: `${providerPrefix}${c.id}`, client_name: c.client_name, last_used_at: c.last_used_at, provider: idp.id });
          }
        } catch (err) {
          console.error(`[auth] the apps connected through ${idp.name} can't be listed: ${err.message}`);
          unavailable = true;
        }
      }
      sendJson(ctx.res, 200, { enabled: Boolean(oauth?.enabled || viaProvider), grants, ...(unavailable ? { unavailable } : {}) });
    });
    router.delete(`${path}/:id`, async (ctx) => {
      const user = requireUser(ctx);
      if (viaProvider && ctx.params.id.startsWith(providerPrefix)) {
        let done;
        try {
          done = await idp.revokeConnection(user.id, ctx.params.id.slice(providerPrefix.length));
        } catch (err) {
          console.error(`[auth] an app connected through ${idp.name} could not be disconnected: ${err.message}`);
          throw new HttpError(503, 'provider_unavailable');
        }
        if (!done) throw notFound('app_not_found');
        record(ctx, 'oauth.connection.revoke', 'user', user.id, { provider: idp.id, client: done.client_name, ...(done.everywhere === false ? { everywhere: false } : {}) });
        sendJson(ctx.res, 200, { ok: true });
        return;
      }
      if (!oauth) throw notFound('app_not_found');
      const id = idOf(ctx.params.id);
      if (!oauth.revokeGrant(id, user.id)) throw notFound('app_not_found');
      record(ctx, 'oauth.grant.revoke', 'oauth_grant', id);
      sendJson(ctx.res, 200, { ok: true });
    });
  }

  if (accounts && sessions) {
    /**
     * A new password, given the current one (an account without a password,
     * made by the admin or elsewhere, sets its first). Every session ends and
     * this browser gets a new one.
     */
    router.post('/api/me/password', async (ctx) => {
      const user = requireUser(ctx);
      if (!localPasswords) throw badRequest('passwords_managed_elsewhere');
      const body = await readJson(ctx.req);
      if (hasPassword(user)) confirmPassword(limiter, ctx, user, body.current_password);
      accounts.setPassword(user.id, body.password);
      sessions.open(user.id, { req: ctx.req, res: ctx.res });
      record(ctx, 'auth.password', 'user', user.id);
      sendJson(ctx.res, 200, { ok: true });
    });
  }

  if (twoFactor && accounts && localPasswords) {
    /**
     * The second step: a code from an authenticator app after the password.
     * Turning it on takes two calls: `setup` gives the secret (and the
     * otpauth:// address a QR code is drawn from), `enable` checks a first
     * code from it and returns ten recovery codes, shown only then. Turning
     * it off asks for the password and a code (or a recovery code).
     */
    router.get('/api/me/two-factor', (ctx) => {
      const user = requireUser(ctx);
      sendJson(ctx.res, 200, twoFactor.status(user.id));
    });

    const withPassword = async (ctx) => {
      const user = requireUser(ctx);
      const body = await readJson(ctx.req);
      if (!hasPassword(user)) throw badRequest('no_password');
      confirmPassword(limiter, ctx, user, body.password);
      return { user, body };
    };

    // The secret and the recovery codes are shown once; the database keeps them encrypted or hashed.
    router.post('/api/me/two-factor/setup', answeredOnce(async (ctx) => {
      const { user } = await withPassword(ctx);
      sendJson(ctx.res, 200, twoFactor.begin(user));
    }));

    router.post('/api/me/two-factor/enable', answeredOnce(async (ctx) => {
      const user = requireUser(ctx);
      const body = await readJson(ctx.req);
      const codes = twoFactor.enable(user.id, body.code, { req: ctx.req });
      record(ctx, 'auth.two_factor.enable', 'user', user.id);
      sendJson(ctx.res, 200, { ...twoFactor.status(user.id), recovery_codes: codes });
    }));

    /**
     * What undoes the second step asks for both: an open session and the
     * password alone must not be a way around it.
     */
    const withPasswordAndCode = async (ctx) => {
      const { user, body } = await withPassword(ctx);
      if (!twoFactor.isEnabled(user.id)) throw conflict('two_factor_off');
      twoFactor.pass(ctx.req, user.id, body.code);
      return user;
    };

    router.post('/api/me/two-factor/disable', async (ctx) => {
      const user = await withPasswordAndCode(ctx);
      twoFactor.disable(user.id);
      record(ctx, 'auth.two_factor.disable', 'user', user.id);
      sendJson(ctx.res, 200, twoFactor.status(user.id));
    });

    /** Ten new recovery codes; the ones before stop working. */
    router.post('/api/me/two-factor/recovery-codes', answeredOnce(async (ctx) => {
      const user = await withPasswordAndCode(ctx);
      const codes = twoFactor.regenerateRecoveryCodes(user.id);
      record(ctx, 'auth.two_factor.recovery_codes', 'user', user.id);
      sendJson(ctx.res, 200, { ...twoFactor.status(user.id), recovery_codes: codes });
    }));
  }
}

/**
 * The account as its owner sees it and changes it from Settings › Profile:
 * `GET /api/me` and `PATCH /api/me` with `display_name`, `email`, `theme`,
 * `avatar_color` (where the table has one) and `prefs` (prefs.js: the
 * module's own keys and the shared ones; each change only what it brings).
 * Everything is checked before anything is written, and it is written in one
 * go through `accounts.update`, so the person's other tabs hear of it
 * (whenChanged). The password has its own route (`POST /api/me/password`,
 * which knows whether passwords are kept here, asks for the current one with
 * the sign-in brake and leaves a mark in the audit): sent here it is refused
 * with `use_me_password`, before anything is written.
 *
 * A new email asks for the current password (`current_password`, with the
 * sign-in brake) when the account has one: the address is where a forgotten
 * password's link goes, so an open session alone must not be able to change it.
 * An address another account has is refused (`email_taken`).
 *
 * Registered by createApp only for an app that gives `prefs`: an app without
 * them keeps its own routes, as before.
 *
 * @param {object} deps
 * @param {object} deps.accounts         from createAccounts()
 * @param {Function} deps.serializeUser  (user, { req }) → what the browser sees
 * @param {object} deps.prefs            definePrefs() of the app's hook
 * @param {boolean} [deps.localEmail]    whether the email is kept here (not the provider's)
 * @param {object} [deps.accountMail]    to send the link that confirms a new email
 * @param {object} [deps.limiter]        from createRateLimiter(): the brake on the current password
 */
export function registerMeApi(router, { accounts, serializeUser, prefs, localEmail = true, accountMail = null, limiter = null }) {

  router.get('/api/me', (ctx) => {
    sendJson(ctx.res, 200, { user: serializeUser(requireUser(ctx), { req: ctx.req }) });
  });

  router.patch('/api/me', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx.req);
    // The current password only comes with a new email; a new password has its own route.
    if (body.password !== undefined || (body.current_password !== undefined && body.email === undefined)) {
      throw badRequest('use_me_password');
    }

    const fields = {};
    if (body.display_name !== undefined) fields.displayName = str(body.display_name, { field: 'display_name', max: 80, min: 1 });
    if (body.theme != null) fields.theme = body.theme;
    if (body.avatar_color != null) fields.avatarColor = body.avatar_color;
    if (body.prefs && typeof body.prefs === 'object') fields.prefs = prefs.next(user.prefs, body.prefs, { user, req: ctx.req });
    if (body.email !== undefined) {
      // With WorkOS or OIDC the address is the provider's.
      if (!localEmail) throw badRequest('email_managed_elsewhere');
      fields.email = body.email || null;
      const next = accounts.checkEmail(fields.email);
      if (next && next !== (user.email ?? null) && hasPassword(user)) {
        if (body.current_password == null || body.current_password === '') {
          throw badRequest('field_required', { field: 'current_password' });
        }
        confirmPassword(limiter, ctx, user, body.current_password);
      }
    }
    const updated = Object.keys(fields).length ? accounts.update(user.id, fields) : accounts.byId(user.id);

    // A new address gets a link to confirm it. If the link can't go now, the
    // email is saved all the same and the answer says why (`verification`), so
    // it can be asked for again.
    let verification = null;
    if (accountMail && updated.email && updated.email !== (user.email ?? null)) {
      verification = await accountMail.sendVerification(updated, { req: ctx.req })
        .then(() => 'sent', (err) => err.code || 'failed');
    }
    sendJson(ctx.res, 200, { user: serializeUser(updated, { req: ctx.req }), ...(verification ? { verification } : {}) });
  });
}

/**
 * @param {object} router
 * @param {object} deps
 * @param {object} deps.accounts        from createAccounts()
 * @param {Function} deps.revokeEverything  from createRevoker() (revoke.js): out everywhere, as a new
 *   password is
 * @param {object} [deps.entitlements]  from createEntitlements()
 * @param {object} [deps.organizations] from createOrganizations()
 * @param {object} [deps.sessions]      from createSessions()
 * @param {object} [deps.audit]         from createAudit()
 * @param {object} [deps.twoFactor]     from createTwoFactor()
 * @param {object} [deps.devices]       from createDevices(), with modules.devices
 * @param {boolean} [deps.localPasswords]  whether passwords are this app's own (AUTH_PROVIDER=local);
 *   false with an identity provider, where a new account's password can only be its login's there
 * @param {object} [deps.logins]        the identity provider's logins the admin may make for new
 *   accounts (workos-security.js, with accounts.adminIdentity): { provider, name, taken, make, undo }
 * @param {Function} [deps.confirmAdmin]  the admin's own password (and code) again, before changing
 *   or making a login at the provider (workos-security.js)
 * @param {object} [deps.deletion]      from createAccountDeletion(): the admin's deletion ends what
 *   the person pays for themselves first, as theirs does (`endSubscriptionsOf`)
 * @param {Function} [deps.overview]    (user) → billingOverview() (billing.js), with billing or the
 *   stores on: what someone pays, said before their account is deleted
 */
export function registerAdminApi(router, {
  accounts, entitlements = null, organizations = null, sessions = null, audit = null, twoFactor = null,
  devices = null, revokeEverything, sharedLogin = null,
  confirmAdmin = null, localPasswords = true, logins = null, deletion = null, overview = null,
  organizationPays = null,
}) {
  // The identity provider, where its login is shared with other apps (config.accounts.sharedIdentity) and it can say who else uses it.
  const sharedIdentity = Boolean(sharedLogin?.otherApps && sharedLogin?.deleteIdentity && sharedLogin?.unmark);
  /**
   * Out everywhere, for a lost phone or a departure: the sessions here and at
   * the identity provider, the API tokens, the assistants' OAuth grants, the
   * devices that get notices, with modules.devices the device tokens of the
   * person's phones and, with WorkOS, the AI clients authorized in AuthKit.
   * Closing the sessions alone left the assistants connected, the notices
   * coming, and the provider's session ready to sign that browser back in with
   * one click. It is `revokeEverything` (revoke.js), the same that a new
   * password does.
   */
  const signOutEverywhere = (id, { exceptToken = null, ctx = null } = {}) => {
    const out = revokeEverything(id, {
      keep: exceptToken ? { sessionToken: exceptToken } : null, reason: 'sign_out_everywhere',
      actor: ctx?.user ?? undefined, req: ctx?.req ?? null,
    });
    // The answer says what it always said: the devices only when the module is on.
    return { closed: out.closed, tokens: out.tokens, ...(devices ? { devices: out.devices } : {}) };
  };
  const record = (ctx, action, targetType, targetId, meta) =>
    audit?.record({ action, actor: ctx.user, req: ctx.req, targetType, targetId, meta });
  // `known`, for the list of every account: what withPlans() asked of all of them at once.
  const withPlan = (user, known = null) => {
    // Where the account signs in besides its password (workos, oidc…).
    const providers = known ? known.providers.get(user.id) ?? [] : accounts.identitiesOf(user.id).map((i) => i.provider);
    const view = { ...accounts.publicUser(user), providers };
    if (!entitlements) return view;
    const planned = known?.plans?.get(user.id);
    const { plan, ends, unlimited } = planned ? planned.entitled : entitlements.of(user);
    // Where it comes from: the install's default plan must never read as one that was given.
    const source = planned ? planned.source : entitlements.sourceOf?.(user);
    return { ...view, plan, plan_ends: ends, unlimited, ...(source ? { plan_source: source } : {}) };
  };
  /**
   * withPlan() of every account, in a few queries for all of them (their logins elsewhere, their
   * groups, their grants) instead of four or more for each one.
   */
  const withPlans = (users) => {
    const ids = users.map((user) => user.id);
    const known = {
      providers: typeof accounts.providersOfMany === 'function' ? accounts.providersOfMany(ids) : null,
      plans: entitlements && typeof entitlements.plansOfMany === 'function' && typeof entitlements.sourceOf === 'function'
        ? entitlements.plansOfMany(users) : null,
    };
    if (!known.providers) return users.map((user) => withPlan(user));
    return users.map((user) => withPlan(user, known));
  };
  /** The admin's reason for a plan, as the grant and the log keep it: short text, or null. */
  const noteOf = (note) => (typeof note === 'string' && note.trim() ? note.trim().slice(0, 200) : null);
  /**
   * What someone pays for themselves: each live subscription of theirs, on the web or in a store,
   * as Settings › Plan lists it (billingOverview), and whether deleting the account ends it
   * (`ends`): the web's where the install ends them (account-deletion.js), a store's never, since
   * Apple and Google let no server cancel one and only the person can, in the store. A group's
   * isn't theirs alone and stays with the group: not here.
   */
  const ownSubscriptions = (user) => (overview ? overview(user).sources : [])
    .filter((source) => (source.kind === 'web' || source.kind === 'store') && source.organization_id == null)
    .map((source) => ({
      kind: source.kind, provider: source.provider, ...(source.store ? { store: source.store, sandbox: source.sandbox } : {}),
      product: source.product, plan: source.plan, plan_name: source.plan_name ?? null, status: source.status,
      period_end: source.period_end, ending: source.ending, ends: source.kind === 'web' && Boolean(deletion?.endsSubscriptions),
    }));

  router.get('/api/admin/users', (ctx) => {
    requireAdmin(ctx);
    // With phones connected (modules.devices), how many each account has that still work.
    const connected = devices?.activeCounts();
    sendJson(ctx.res, 200, {
      users: withPlans(accounts.list()).map((view) => (connected ? { ...view, devices: connected.get(view.id) ?? 0 } : view)),
    });
  });

  if (devices) {
    /** An account's devices that still work, last used first: what each is, its app, when it connected and was used. */
    router.get('/api/admin/users/:id/devices', (ctx) => {
      requireAdmin(ctx);
      const id = idOf(ctx.params.id);
      if (!accounts.byId(id)) throw notFound('user_not_found');
      sendJson(ctx.res, 200, { devices: devices.list(id) });
    });
  }

  /**
   * A new account (a store's reviewer, a tester), checked whole before anything is made: its email,
   * which no account here may have; its name, role and password; and the admin's plan for it
   * (`plan`, `ends_at`, `note`), given in the same transaction and seen in Users › Plan as one the
   * admin gave. Without a username, one from the email.
   *
   * · Passwords here (`localPasswords`): `email_verified: true` when the admin vouches for the
   *   email, which then needs no message to confirm it.
   * · Where the identity provider's logins are this install's to make (`logins`: WorkOS with
   *   accounts.adminIdentity) and a password comes: the login is made there with its email
   *   verified, and the account here linked to it, so it signs in at once. With the admin's own
   *   password (and code) again (`confirmAdmin`), as for setting someone's password there: that
   *   login opens every product of the suite. An email the provider already has is someone's login,
   *   of another app perhaps: 409, never made again, and they can sign in here with it.
   * · Otherwise no password can be given (`password_not_here`): the account waits for its person
   *   to sign in with that email, as it always did.
   * The password goes into no answer, no entry of the log and no line of the server's.
   */
  router.post('/api/admin/users', async (ctx) => {
    requireAdmin(ctx);
    const body = await readJson(ctx.req);
    const password = body.password == null || body.password === '' ? null : body.password;
    const atProvider = Boolean(logins && password != null);
    if (password != null && !localPasswords && !atProvider) throw badRequest('password_not_here');
    if (body.email_verified !== undefined && typeof body.email_verified !== 'boolean') {
      throw badRequest('field_invalid', { field: 'email_verified' });
    }
    const email = accounts.checkEmail(body.email);
    const given = String(body.username ?? '').trim();
    if (!email && (atProvider || !given)) throw badRequest('field_required', { field: 'email' });
    if (email && accounts.byEmail(email)) throw conflict('email_taken');
    const username = given || accounts.freeUsername(email);
    if (!USERNAME.test(username)) throw badRequest('field_invalid', { field: 'username' });
    if (accounts.byUsername(username)) throw conflict('username_taken');
    const name = String(body.display_name ?? '').trim() ? accounts.checkName(body.display_name) : null;
    const role = accounts.checkRole(body.role ?? 'user');
    // A login at the provider follows the provider's rule, which checks the rest itself (password_rejected).
    if (password != null) accounts.checkPassword(password, ...(atProvider ? [logins.minPasswordLength ?? PROVIDER_PASSWORD_MIN] : []));
    const plan = body.plan == null || body.plan === '' ? null : String(body.plan);
    if (plan != null) {
      if (!entitlements) throw badRequest('field_invalid', { field: 'plan' });
      if (!entitlements.describe().plans.some((p) => p.id === plan)) throw badRequest('plan_unknown', { plan });
      if (body.ends_at != null && !Number.isFinite(Date.parse(body.ends_at))) throw badRequest('field_invalid', { field: 'ends_at' });
    }
    const note = noteOf(body.note);
    // A new administrator, where the admin is asked again for what changes a shared login: the
    // admin's own password (and code) too, or a stolen cookie would make an admin of its own and
    // pass every such question as them (workos-security.js confirmAdmin).
    if (role === 'admin' && confirmAdmin && !atProvider) await confirmAdmin(ctx, body, { recent: true });

    let subject = null;
    if (atProvider) {
      // Never a login there without the admin's password again: without the way to ask for it, none.
      if (!confirmAdmin) throw badRequest('password_not_here');
      // Given lately in this session is enough (10 minutes): several accounts, one password.
      await confirmAdmin(ctx, body, { recent: true });
      if (await logins.taken(email)) throw conflict('email_taken_provider', { provider: logins.name });
      subject = await logins.make({ email, password, displayName: name });
    }
    let user;
    try {
      user = accounts.create({
        username, displayName: name ?? username, role, email, locale: body.locale ?? null,
        ...(atProvider
          ? { identity: { provider: logins.provider, subject, email } }
          : { password, emailVerified: localPasswords && body.email_verified === true }),
      }, { also: plan == null ? null : (made) => entitlements.setPlan(made.id, plan, { endsAt: body.ends_at ?? null, note }) });
    } catch (err) {
      // The login made a moment ago would be left with no account here: it goes too.
      if (subject) {
        await logins.undo(subject).catch((e) => console.error(`[admin] the login made at ${logins.name} for a new account could not be deleted: ${e.message}`));
      }
      throw err;
    }
    record(ctx, 'admin.user.create', 'user', user.id, {
      role: user.role, email_verified: Boolean(user.email_verified_at), ...(atProvider ? { provider: logins.provider } : {}),
    });
    if (plan != null) record(ctx, 'admin.plan.set', 'user', user.id, { plan, ends_at: body.ends_at ?? null, ...(note ? { note } : {}) });
    sendJson(ctx.res, 201, withPlan(accounts.byId(user.id)));
  });

  router.patch('/api/admin/users/:id', async (ctx) => {
    requireAdmin(ctx);
    const id = idOf(ctx.params.id);
    const body = await readJson(ctx.req);
    if (id === ctx.user.id && (body.disabled === true || (body.role && body.role !== 'admin'))) {
      throw badRequest('not_on_yourself');
    }
    // One's own password and address are changed in Settings, which asks for the current password:
    // here an open session alone would be enough to take the account over.
    if (id === ctx.user.id) {
      if (body.password !== undefined) throw badRequest('use_me_password');
      if (body.email !== undefined && accounts.checkEmail(body.email) !== (ctx.user.email ?? null)) throw badRequest('use_me_email');
    }
    if (body.email_verified !== undefined && typeof body.email_verified !== 'boolean') {
      throw badRequest('field_invalid', { field: 'email_verified' });
    }
    // Making someone an administrator asks the admin again, where it asks for a shared login (POST).
    // So does a new address for another administrator: a provider's sign-in with it may be linked
    // to that account (accounts.unlinkedByEmail) and hand it over with its role.
    const target = accounts.byId(id);
    const newEmail = body.email !== undefined && accounts.checkEmail(body.email) !== (target?.email ?? null);
    const makesAdmin = body.role === 'admin' && target?.role !== 'admin';
    if (confirmAdmin && (makesAdmin || (newEmail && target?.role === 'admin'))) await confirmAdmin(ctx, body, { recent: true });
    const user = accounts.update(id, {
      displayName: body.display_name, email: body.email, role: body.role, locale: body.locale, disabled: body.disabled,
      emailVerified: body.email_verified,
    });
    if (body.password !== undefined) {
      // Someone else's password set by the admin is someone else out, everywhere: setPassword
      // does that (accounts.whenPasswordSet → revokeEverything, createSuite).
      accounts.setPassword(id, body.password, { exceptToken: id === ctx.user.id ? ctx.sessionToken : null });
    }
    record(ctx, 'admin.user.update', 'user', id, {
      fields: ADMIN_USER_FIELDS.filter((key) => body[key] !== undefined), password: body.password !== undefined,
    });
    sendJson(ctx.res, 200, withPlan(accounts.byId(user.id)));
  });

  if (overview) {
    /** What someone pays for themselves, and what deleting their account does to each (ownSubscriptions): the panel says it before. */
    router.get('/api/admin/users/:id/subscriptions', (ctx) => {
      requireAdmin(ctx);
      const user = accounts.byId(idOf(ctx.params.id));
      if (!user) throw notFound('user_not_found');
      sendJson(ctx.res, 200, { subscriptions: ownSubscriptions(user) });
    });
  }

  /**
   * Deleting an account, at once. Where its login is shared with other apps (`sharedIdentity`),
   * `?identity=1` deletes it there too (first: if the provider can't, nothing goes), only where
   * this install owns the identities and with the admin's own password (and code) again: their
   * login in every product goes for good, and a stolen cookie alone isn't enough for that
   * (workos-security.js). Otherwise it stays, no longer naming this app.
   * What the person pays for themselves ends before anything goes, as when their own deletion goes
   * for good (account-deletion.js): with the account gone, the next renewal would charge someone
   * with no account here and nowhere to cancel. If the payment provider can't end one that still
   * renews, nothing is deleted (503 `subscription_not_ended`), to try again; one already cancelled
   * for its period's end lapses then, as the log notes (`subscriptions_lapsing`). A store's
   * subscription goes on: the panel tells the admin before, and the log keeps how many there were.
   * Ended, and then the login not deleted (`?identity=1`): the log keeps what ended, and the answer
   * says so (503 `subscription_ended_account_kept`), since that can't be taken back.
   */
  router.delete('/api/admin/users/:id', async (ctx) => {
    requireAdmin(ctx);
    const id = idOf(ctx.params.id);
    if (id === ctx.user.id) throw badRequest('not_on_yourself');
    const user = accounts.byId(id);
    if (!user) throw notFound('user_not_found');
    const withIdentity = Boolean(sharedIdentity && ctx.query?.get('identity') === '1');
    if (withIdentity) {
      if (!confirmAdmin) throw forbidden('identity_not_here');
      await confirmAdmin(ctx, await readJson(ctx.req));
    }
    const own = ownSubscriptions(user);
    // One cancelled in the store already renews no more: only those that go on are counted.
    const inStores = own.filter((source) => source.kind === 'store' && source.ending !== true).length;
    let ended = 0;
    let lapsing = 0;
    if (deletion) {
      try {
        ended = await deletion.endSubscriptionsOf(id);
      } catch (err) {
        console.error(`[admin] the subscriptions of user #${id} could not be ended: ${err.message}`);
        throw new HttpError(503, 'subscription_not_ended');
      }
      // Each live one of theirs on the web ended now or, renewing no more, lapses at its period's end.
      if (deletion.endsSubscriptions) lapsing = Math.max(0, own.filter((source) => source.kind === 'web').length - ended);
    }
    const whatEnded = { ...(ended ? { subscriptions_ended: ended } : {}), ...(lapsing ? { subscriptions_lapsing: lapsing } : {}) };
    if (withIdentity) {
      try {
        await sharedLogin.deleteIdentity(id);
      } catch (err) {
        console.error(`[admin] the login of user #${id} at ${sharedLogin.name} could not be deleted: ${err.message}`);
        if (ended) {
          record(ctx, 'admin.user.subscriptions_end', 'user', id, whatEnded);
          throw new HttpError(503, 'subscription_ended_account_kept');
        }
        throw new HttpError(503, 'provider_unavailable');
      }
    } else if (sharedIdentity) {
      await sharedLogin.unmark(id);
    }
    accounts.remove(id);
    const meta = {
      ...(withIdentity ? { identity: true } : {}),
      ...whatEnded,
      ...(inStores ? { store_subscriptions: inStores } : {}),
    };
    record(ctx, 'admin.user.remove', 'user', id, Object.keys(meta).length ? meta : undefined);
    sendJson(ctx.res, 200, { ok: true });
  });

  if (sharedIdentity) {
    /** The other apps that share someone's login (their names), or null if the provider can't say just now. */
    router.get('/api/admin/users/:id/other-apps', async (ctx) => {
      requireAdmin(ctx);
      const id = idOf(ctx.params.id);
      if (!accounts.byId(id)) throw notFound('user_not_found');
      sendJson(ctx.res, 200, { other_apps: await otherAppsOf(sharedLogin, id) });
    });
  }

  /** Signs someone out everywhere (a lost phone, a departure). */
  router.delete('/api/admin/users/:id/sessions', (ctx) => {
    requireAdmin(ctx);
    const id = idOf(ctx.params.id);
    if (!accounts.byId(id)) throw notFound('user_not_found');
    const out = signOutEverywhere(id, { exceptToken: id === ctx.user.id ? ctx.sessionToken : null, ctx });
    // Their open tabs look again at who they are, and find nobody.
    accounts.changed?.(id);
    record(ctx, 'admin.user.signout', 'user', id, out);
    sendJson(ctx.res, 200, { ok: true, ...out });
  });

  if (twoFactor) {
    /**
     * Turns someone's second step off: for whoever lost the phone and the
     * recovery codes. Their sessions stay; they sign in with the password alone
     * until they set it up again.
     */
    router.delete('/api/admin/users/:id/two-factor', (ctx) => {
      requireAdmin(ctx);
      const id = idOf(ctx.params.id);
      if (!accounts.byId(id)) throw notFound('user_not_found');
      if (!twoFactor.disable(id)) throw conflict('two_factor_off');
      record(ctx, 'admin.user.two_factor_off', 'user', id);
      sendJson(ctx.res, 200, withPlan(accounts.byId(id)));
    });
  }

  if (entitlements) {
    router.get('/api/admin/plans', (ctx) => {
      requireAdmin(ctx);
      sendJson(ctx.res, 200, entitlements.describe());
    });

    /** The admin's way to set someone's plan; `plan: null` returns them to the default one. */
    router.put('/api/admin/users/:id/plan', async (ctx) => {
      requireAdmin(ctx);
      const id = idOf(ctx.params.id);
      if (!accounts.byId(id)) throw notFound('user_not_found');
      const body = await readJson(ctx.req);
      const note = noteOf(body.note);
      entitlements.setPlan(id, body.plan ?? null, { endsAt: body.ends_at ?? null, note });
      record(ctx, 'admin.plan.set', 'user', id, { plan: body.plan ?? null, ends_at: body.ends_at ?? null, ...(note ? { note } : {}) });
      sendJson(ctx.res, 200, withPlan(accounts.byId(id)));
    });

    /** How the early access stands: how many of its accounts keep its plan past the end, and how many don't yet. */
    router.get('/api/admin/early-access', (ctx) => {
      requireAdmin(ctx);
      const state = entitlements.earlyAccessState(accounts.list());
      if (!state) throw notFound('early_access_off');
      sendJson(ctx.res, 200, state);
    });

    /** The early access's plan kept until `ends_at` for every account made during it, once each (entitlements.js). */
    router.post('/api/admin/early-access/keep', async (ctx) => {
      requireAdmin(ctx);
      const body = await readJson(ctx.req);
      const note = noteOf(body.note);
      const done = entitlements.keepEarlyAccess(accounts.list(), { endsAt: body.ends_at, note });
      record(ctx, 'admin.early_access.keep', 'plan', null, { ...done, ends_at: body.ends_at, ...(note ? { note } : {}) });
      sendJson(ctx.res, 200, { ...done, ...entitlements.earlyAccessState(accounts.list()) });
    });

    router.get('/api/admin/users/:id/grants', (ctx) => {
      requireAdmin(ctx);
      sendJson(ctx.res, 200, { grants: entitlements.grantsOf('user', idOf(ctx.params.id)) });
    });

    /**
     * A grant from the admin: a plan or one feature, to an account or a group (`subject_type:
     * 'organization'`, where `quantity` is its seats). `replaces`: the id of an admin grant of the
     * same account or group still in force, withdrawn in the same transaction, so changing a group's
     * seats or end never leaves it a moment without its plan, nor with both.
     */
    router.post('/api/admin/grants', async (ctx) => {
      requireAdmin(ctx);
      const body = await readJson(ctx.req);
      const subjectType = body.subject_type === 'organization' ? 'organization' : 'user';
      const subjectId = idOf(body.subject_id, 'subject_id');
      if (subjectType === 'user' && !accounts.byId(subjectId)) throw notFound('user_not_found');
      if (subjectType === 'organization' && !organizations?.get(subjectId)) throw notFound('organization_not_found');
      // A plan or a single feature, never both.
      if (!body.plan === !body.feature) throw badRequest('field_invalid', { field: body.plan ? 'feature' : 'plan' });
      const replaces = body.replaces == null ? null : idOf(body.replaces, 'replaces');
      const fields = {
        subjectType, subjectId, plan: body.plan || null, feature: body.feature || null, value: body.value,
        quantity: countOrNull(body.quantity, 'quantity'), source: 'admin',
        startsAt: body.starts_at ?? null, endsAt: body.ends_at ?? null, note: body.note ?? null,
      };
      if (replaces != null) {
        const at = new Date().toISOString();
        const old = entitlements.grantsOf(subjectType, subjectId).find((g) => g.id === replaces);
        // Only the admin's own, in force: a subscription's grant is the payment's to end.
        if (!old || old.source !== 'admin' || old.revoked_at || (old.ends_at && old.ends_at <= at)) throw notFound('grant_not_found');
      }
      const id = replaces != null ? entitlements.replaceGrant(replaces, fields) : entitlements.grant(fields);
      record(ctx, 'admin.grant.add', subjectType, subjectId, {
        grant: id, plan: body.plan || null, feature: body.feature || null,
        ...(body.quantity != null ? { quantity: countOrNull(body.quantity, 'quantity') } : {}), ...(replaces != null ? { replaces } : {}),
      });
      sendJson(ctx.res, 201, { id });
    });

    router.delete('/api/admin/grants/:id', (ctx) => {
      requireAdmin(ctx);
      const id = idOf(ctx.params.id);
      if (!entitlements.revoke({ id })) throw notFound('grant_not_found');
      record(ctx, 'admin.grant.revoke', 'grant', id);
      sendJson(ctx.res, 200, { ok: true });
    });
  }

  if (organizations) {
    /** A group's plan grants in force (not withdrawn, begun, not ended), oldest first. */
    const plansInForce = (id) => {
      const at = new Date().toISOString();
      return entitlements.grantsOf('organization', id).filter((g) => g.plan && !g.revoked_at && g.starts_at <= at
        && (!g.ends_at || g.ends_at > at)).reverse()
        .map((g) => ({ id: g.id, plan: g.plan, quantity: g.quantity, source: g.source, ends_at: g.ends_at, note: g.note }));
    };
    /**
     * Every group, with what giving it a plan needs: its members by role (`roles`), how many take a
     * seat (`seats_taken`) and, with plans, the plan it has now (`plan`, `plan_ends`), its seats (the
     * largest quantity among its grants in force, null for no limit) and its plan grants in force.
     * `seat_roles`: the roles that take a seat, null when every member does.
     */
    router.get('/api/admin/organizations', (ctx) => {
      requireAdmin(ctx);
      const roles = organizations.roleCounts();
      sendJson(ctx.res, 200, {
        organizations: organizations.list().map((o) => {
          const own = entitlements ? entitlements.ofOrganization(o.id) : null;
          return {
            ...o, roles: roles.get(o.id) || {}, seats_taken: organizations.seatsTaken(o.id),
            ...(own ? { plan: own.plan, plan_ends: own.ends, seats: entitlements.seatsOf(o.id), grants: plansInForce(o.id) } : {}),
          };
        }),
        seat_roles: organizations.seatRoles ?? null,
      });
    });

    if (entitlements) {
      /** Every grant of a group, newest first, the ended and withdrawn too: its history. */
      router.get('/api/admin/organizations/:id/grants', (ctx) => {
        requireAdmin(ctx);
        const id = idOf(ctx.params.id);
        if (!organizations.exists(id)) throw notFound('organization_not_found');
        sendJson(ctx.res, 200, { grants: entitlements.grantsOf('organization', id) });
      });
    }

    /**
     * A group deleted by the admin, for good, as its owner would (`DELETE /api/orgs/:id`), a kind
     * the app manages too: the app's own rows of it, its plan grants, invitations and memberships.
     * The panel asks first, as it does before deleting an account. A group whose subscription still
     * renews waits for it to end (`organizationPays`, 409 `organization_paying`).
     */
    router.delete('/api/admin/organizations/:id', (ctx) => {
      requireAdmin(ctx);
      const id = idOf(ctx.params.id);
      if (!organizations.exists(id)) throw notFound('organization_not_found');
      if (organizationPays?.(id)) throw conflict('organization_paying');
      deleteGroup(organizations, id, ctx.user.id);
      sendJson(ctx.res, 200, { ok: true });
    });
  }

  if (audit) {
    /**
     * The log, newest first: `actor` (an account's id), `action` (what actions begin with, or with
     * `exact=1` that one alone), `since` and `until` (ISO times, both included), and `before` an id
     * to page with any of them.
     */
    router.get('/api/admin/audit', (ctx) => {
      requireAdmin(ctx);
      const q = ctx.query || new URLSearchParams();
      sendJson(ctx.res, 200, {
        entries: audit.list({
          limit: q.get('limit') ?? 100, before: idOrNull(q.get('before'), 'before'),
          actorId: idOrNull(q.get('actor'), 'actor'), action: q.get('action') || null, exact: q.get('exact') === '1',
          since: momentOrNull(q.get('since'), 'since'), until: momentOrNull(q.get('until'), 'until'),
        }),
      });
    });

    /** The actions the log holds: what the panel offers to show. */
    router.get('/api/admin/audit/actions', (ctx) => {
      requireAdmin(ctx);
      sendJson(ctx.res, 200, { actions: audit.actions() });
    });
  }
}

/**
 * A group deleted for good from a route (organizations.remove): the app's own rows of it first, in
 * the same transaction (createSuite's onOrganizationDeleted). A table of the app's that still points
 * at the group, with no hook to delete its rows, undoes it all: 409 `organization_in_use` instead of
 * a failure, and nothing is gone.
 */
function deleteGroup(organizations, id, by) {
  try {
    organizations.remove(id, { by });
  } catch (err) {
    if (/FOREIGN KEY constraint failed/.test(String(err?.message))) throw conflict('organization_in_use');
    throw err;
  }
}

/**
 * People's own groups. `baseUrl` builds invitation links:
 * `${baseUrl}/?invitation=<token>`, which the web kit accepts after sign-in.
 * `confirm(ctx, user, body)`: who deletes a group is asked as before deleting their account
 * (identityCheck); without it, `confirm: true` alone. `organizationPays(id)`: whether the group pays
 * for a subscription that would go on renewing after it is deleted, which keeps it until that ends.
 */
export function registerOrganizationsApi(router, { organizations, audit = null, baseUrl = '', confirm = null, organizationPays = null }) {
  const record = (ctx, action, organizationId, targetType, targetId, meta) =>
    audit?.record({ action, actor: ctx.user, req: ctx.req, organizationId, targetType, targetId, meta });
  /**
   * A kind the app manages (organizations.kinds) is created, joined and left through the app's own
   * routes, which keep its rules (one family per account, a profile for each adult): these refuse.
   */
  const refuseManaged = (kind) => {
    if (kind != null && organizations.isManaged?.(kind)) throw new HttpError(403, 'organization_managed', { kind: String(kind) });
  };

  router.get('/api/orgs', (ctx) => {
    const user = requireUser(ctx);
    sendJson(ctx.res, 200, { organizations: organizations.ofUser(user.id) });
  });

  router.post('/api/orgs', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx.req);
    refuseManaged(body.kind);
    const organization = organizations.create({ name: body.name, kind: body.kind ?? null, ownerId: user.id });
    record(ctx, 'org.create', organization.id, 'organization', organization.id);
    sendJson(ctx.res, 201, { ...organization, role: 'owner' });
  });

  router.get('/api/orgs/:id', (ctx) => {
    const user = requireUser(ctx);
    const id = idOf(ctx.params.id);
    const role = organizations.requireRole(id, user.id, 'member');
    sendJson(ctx.res, 200, { ...organizations.get(id), role, members: organizations.membersOf(id) });
  });

  router.patch('/api/orgs/:id', async (ctx) => {
    const user = requireUser(ctx);
    const id = idOf(ctx.params.id);
    organizations.requireRole(id, user.id, 'admin');
    const body = await readJson(ctx.req);
    const organization = organizations.update(id, { name: body.name, settings: body.settings, branding: body.branding });
    // The fields it can change, by their names: never the request's own keys, which anyone writes.
    record(ctx, 'org.update', id, 'organization', id, { fields: ORG_FIELDS.filter((key) => body[key] !== undefined) });
    sendJson(ctx.res, 200, organization);
  });

  /**
   * A group deleted by an owner, for good, with everything in it: the app's own rows of it first,
   * then its plan grants, invitations and memberships (deleteGroup), each member's account staying.
   * Asked as deleting one's account is: `confirm: true`, with the owner's password and code where
   * the account has them here. A kind the app manages goes through the app's own routes; a group that
   * still pays for a subscription that renews waits until it ends (409 `organization_paying`). The
   * log has it as `org.delete`.
   */
  router.delete('/api/orgs/:id', async (ctx) => {
    const user = requireUser(ctx);
    const id = idOf(ctx.params.id);
    organizations.requireRole(id, user.id, 'owner');
    refuseManaged(organizations.get(id)?.kind);
    if (organizationPays?.(id)) throw conflict('organization_paying');
    const body = await readJson(ctx.req);
    if (confirm) await confirm(ctx, user, body);
    else if (body.confirm !== true) throw badRequest('confirm_required');
    deleteGroup(organizations, id, user.id);
    sendJson(ctx.res, 200, { ok: true });
  });

  // Its token and link let whoever has them join: shown once, kept as a hash.
  router.post('/api/orgs/:id/invitations', answeredOnce(async (ctx) => {
    const user = requireUser(ctx);
    const id = idOf(ctx.params.id);
    const myRole = organizations.requireRole(id, user.id, 'admin');
    const body = await readJson(ctx.req);
    const role = body.role ?? 'member';
    if (role === 'owner' && myRole !== 'owner') throw forbidden('organization_role');
    const { token, invitation } = organizations.invite(id, { role, email: body.email ?? null, invitedBy: user.id });
    record(ctx, 'org.invite', id, 'invitation', invitation.id, { role });
    sendJson(ctx.res, 201, {
      id: invitation.id, role, expires_at: invitation.expires_at, token,
      url: `${String(baseUrl).replace(/\/$/, '')}/?invitation=${encodeURIComponent(token)}`,
    });
  }));

  router.get('/api/orgs/:id/invitations', (ctx) => {
    const user = requireUser(ctx);
    const id = idOf(ctx.params.id);
    organizations.requireRole(id, user.id, 'admin');
    sendJson(ctx.res, 200, { invitations: organizations.invitationsOf(id) });
  });

  router.delete('/api/orgs/:id/invitations/:invitation', (ctx) => {
    const user = requireUser(ctx);
    const id = idOf(ctx.params.id);
    organizations.requireRole(id, user.id, 'admin');
    if (!organizations.revokeInvitation(id, idOf(ctx.params.invitation, 'invitation'))) throw notFound('invitation_invalid');
    record(ctx, 'org.invitation.revoke', id, 'invitation', ctx.params.invitation);
    sendJson(ctx.res, 200, { ok: true });
  });

  router.post('/api/orgs/join', async (ctx) => {
    const user = requireUser(ctx);
    const body = await readJson(ctx.req);
    // Before anything is checked or spent: the app's own route takes this invitation.
    refuseManaged(organizations.invitationKind?.(body.token));
    const organization = organizations.accept(body.token, user.id);
    record(ctx, 'org.join', organization.id, 'user', user.id);
    sendJson(ctx.res, 200, { ...organization, role: organizations.roleOf(organization.id, user.id) });
  });

  router.patch('/api/orgs/:id/members/:user', async (ctx) => {
    const user = requireUser(ctx);
    const id = idOf(ctx.params.id);
    const myRole = organizations.requireRole(id, user.id, 'admin');
    const target = idOf(ctx.params.user, 'user');
    const body = await readJson(ctx.req);
    const theirs = organizations.roleOf(id, target);
    // Only owners make or unmake owners; an admin can't touch an owner.
    if ((body.role === 'owner' || theirs === 'owner') && myRole !== 'owner') throw forbidden('organization_role');
    organizations.setRole(id, target, body.role, { by: user.id });
    record(ctx, 'org.member.role', id, 'user', target, { role: body.role });
    sendJson(ctx.res, 200, { members: organizations.membersOf(id) });
  });

  router.delete('/api/orgs/:id/members/:user', (ctx) => {
    const user = requireUser(ctx);
    const id = idOf(ctx.params.id);
    const target = idOf(ctx.params.user, 'user');
    // Anyone may leave; removing someone else takes an admin, and an owner takes an owner.
    if (target !== user.id) {
      const myRole = organizations.requireRole(id, user.id, 'admin');
      if (organizations.roleOf(id, target) === 'owner' && myRole !== 'owner') throw forbidden('organization_role');
    } else {
      organizations.requireRole(id, user.id, 'member');
    }
    refuseManaged(organizations.get(id)?.kind);
    const gone = organizations.removeMember(id, target, { by: user.id })?.organizationDeleted === true;
    // The last one out of a kind deleted when empty took the group: the entry can no longer point at it.
    record(ctx, target === user.id ? 'org.leave' : 'org.member.remove', gone ? null : id, 'user', target);
    sendJson(ctx.res, 200, { ok: true, ...(gone ? { organization_deleted: true } : {}) });
  });
}

/**
 * Ends sessions at the identity provider, in the background: it is a request to
 * another service, and ours are already closed whatever it answers. With a
 * provider that can't do it from the server (OIDC), nothing.
 */
function revokeAtProvider(idp, sessionIds) {
  if (!idp?.revokeSession) return;
  for (const id of sessionIds) {
    idp.revokeSession(id).catch((err) => console.error(`[auth] a session at ${idp.name} stays open: ${err.message}`));
  }
}
