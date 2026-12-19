/**
 * Entitlements: what each person may do, and why.
 *
 * The app never asks whether someone pays. It asks what they may do —
 * `can(user, 'attachments')`, `limit(user, 'lists.max')`— and the answer
 * comes from here. Where it comes from is someone else's business: the free
 * plan, a subscription, a one-off or lifetime purchase, a trial, a gift from the
 * admin, a license. All of them are *grants*: rows that give a plan, or a single
 * feature, to a user or an organization, from a source, for a window.
 *
 * Three pieces, none of which knows the others:
 *
 * · The catalog: the features the app can limit (declared in its code, typed)
 *   and the plans (in suite.config.js, or PLANS for one install: a JSON, or the
 *   name of a catalog of plans.js, such as `cronum-work`). Validated on start: a
 *   misspelled key must never leave a barrier open silently.
 * · The grants (`entitlement_grants`), written by the admin panel today and by a
 *   billing webhook or a central service tomorrow. Enforcement only ever reads
 *   this table, so no app depends on another service being up to answer.
 * · The barriers: `require()` where the app does something a plan may not
 *   include, and `allows()` for MCP tools.
 *
 * When sources disagree, the most generous wins: a flag is on if any source
 * turns it on, and a limit is the largest (no limit beats any number). The
 * instance admin is never limited. Dropping to a smaller plan takes nothing
 * away at once: past a cap, they just can't add more; and what a plan keeps
 * for a number of days (`retention.days`) counts those days from when the more
 * generous plan ended (`cutoff()`), not from when each thing was done.
 *
 * Inside an app, features have short names (`attachments`). Across apps —a
 * product that covers the whole suite— they carry the app's id
 * (`tasks.attachments`); grants for other apps are ignored here.
 *
 * Some things act for a group with nobody behind them: a device paired to the
 * group, a sweep the app runs over each group's data. They ask for the group's
 * own plan, `ofOrganization(id)`: its grants only, never a member's own nor the
 * instance admin's "no limits", and the default plan when it has none.
 */
import { HttpError } from './http.js';
import { PLAN_CATALOGS } from './plans.js';
import { iso } from './time.js';

const DAY = 24 * 3600 * 1000;
/**
 * Days of a daily limit's counts kept: the barrier only needs today's, but the admin's Usage
 * shows a month of them, to tell someone who uses the assistant every day from one who tried it.
 */
export const USAGE_DAYS = 30;

/**
 * The weekly limits that add up the days of a daily one: their uses are kept per UTC day under the
 * daily key, so a host that moves from one to the other keeps the days already counted.
 */
const DAYS_OF = Object.freeze({ 'mcp.calls_per_week': 'mcp.calls_per_day' });
const rowsOf = (feature) => DAYS_OF[feature] ?? feature;

/** A UTC day ('2026-03-04') moved by `n` days. */
const addDays = (day, n) => iso(Date.parse(`${day}T00:00:00Z`) + n * DAY).slice(0, 10);

/** The Monday of a UTC day's week, where a weekly limit starts again: '2026-03-04' → '2026-03-02'. */
export const weekStart = (day) => addDays(day, -((new Date(`${day}T00:00:00Z`).getUTCDay() + 6) % 7));

/**
 * Plan ids renamed when every app moved them to English (Tasks' "gratis" is "free"). Like a renamed
 * variable (config.js), the old id is not read in what an install holds —a key of PLANS,
 * DEFAULT_PLAN—: it stops the start and names the new one. An alias would keep the install on the
 * old id for good, and the grants the app's migration renamed would no longer match its catalog.
 */
const OLD_PLAN_IDS = Object.freeze({ gratis: 'free' });

/** The `external_ref` of the grants keepEarlyAccess() gives: what makes them one per person. */
const EARLY_ACCESS_REF = 'early-access';

export function entitlementsSchema(d) {
  d.exec(`CREATE TABLE IF NOT EXISTS entitlement_grants (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    subject_type TEXT NOT NULL CHECK (subject_type IN ('user', 'organization')),
    subject_id   INTEGER NOT NULL,
    plan         TEXT,
    feature      TEXT,
    value        TEXT,
    quantity     INTEGER,
    source       TEXT NOT NULL,
    external_ref TEXT,
    starts_at    TEXT NOT NULL,
    ends_at      TEXT,
    revoked_at   TEXT,
    created_at   TEXT NOT NULL,
    note         TEXT,
    CHECK ((plan IS NULL) <> (feature IS NULL))
  );
  CREATE INDEX IF NOT EXISTS ix_grants_subject ON entitlement_grants (subject_type, subject_id);
  CREATE INDEX IF NOT EXISTS ix_grants_ref ON entitlement_grants (source, external_ref)`);
}

/** What a daily limit has used, per person and UTC day (`countDaily()`), kept for `USAGE_DAYS`. */
export function entitlementUsageSchema(d) {
  d.exec(`CREATE TABLE IF NOT EXISTS entitlement_usage (
    user_id INTEGER NOT NULL,
    feature TEXT NOT NULL,
    day     TEXT NOT NULL,
    used    INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, feature, day)
  )`);
}

/** The most generous of two values of one feature. */
function generous(type, a, b) {
  if (type === 'flag') return Boolean(a) || Boolean(b);
  if (a === null || b === null) return null;
  return Math.max(a, b);
}

const unlimitedValue = (type) => (type === 'flag' ? true : null);

/** The later of two grants' ends, where null (no end) is later than any date. */
const laterEnd = (a, b) => (a == null || b == null ? null : (Date.parse(b) > Date.parse(a) ? b : a));

/**
 * @param {object} options
 * @param {object} options.database
 * @param {string} options.appId          namespaces feature keys across apps
 * @param {object} options.features       { key: { type: 'flag'|'limit', default, label?, aliases? } }
 * @param {object} [options.plans]        { id: { name, features: { key: value } } }; the flat form
 *                                        { id: { name, key: value } } is read too
 * @param {string} [options.defaultPlan]
 * @param {string} [options.plansJson]    PLANS from the environment, overriding `plans`: a JSON,
 *                                        or the name of a catalog of plans.js (`cronum-work`)
 * @param {string} [options.defaultPlanOverride]   DEFAULT_PLAN from the environment
 * @param {object} [options.earlyAccess]  { plan, until }: the default plan is `plan` until that
 *                                        date (EARLY_ACCESS_PLAN, EARLY_ACCESS_UNTIL), and the
 *                                        install's default from then on, with nothing to change
 * @param {(user) => number[]} [options.organizationsOf]   organizations whose grants count
 * @param {(userIds) => Map<number, number[]>} [options.organizationsOfMany]   the same for many
 *                                        people at once, for `ofMany()`; left out, organizationsOf
 *                                        is asked for each
 * @param {(organizationId) => boolean} [options.organizationExists]   whether a group is there and
 *                                        not archived, for `ofOrganization()`: one that isn't has the
 *                                        default plan, whatever grants it kept. Left out, any id's
 *                                        grants count (createSuite gives it, from organizations.js)
 * @param {boolean} [options.othersDeclare]   in a host, a PLANS key this app doesn't declare may be
 *                                        another module's: it is left out (`ignored`), and the
 *                                        host checks that someone declares it (host.js)
 */
export function createEntitlements({
  database, appId, features = {}, plans = null, defaultPlan = null,
  plansJson = process.env.PLANS, defaultPlanOverride = process.env.DEFAULT_PLAN, earlyAccess = null,
  organizationsOf = () => [], organizationsOfMany = null, organizationExists = null,
  clock = () => Date.now(), othersDeclare = false,
}) {
  const errors = [];
  // The instance's admin has no limits.
  const isUnlimited = (user) => user?.role === 'admin';
  /** Keys of PLANS left out as another module's (othersDeclare): { plan, key }. */
  const ignored = [];

  /* ---------------------------- the features ---------------------------- */

  const declared = {};
  const aliasOf = {};
  for (const [key, spec] of Object.entries(features)) {
    if (!['flag', 'limit'].includes(spec?.type)) {
      errors.push(`Feature "${key}": type must be "flag" or "limit"`);
      continue;
    }
    const fallback = spec.default === undefined ? unlimitedValue(spec.type) : spec.default;
    declared[key] = { type: spec.type, default: fallback, label: spec.label || key };
    for (const alias of spec.aliases || []) aliasOf[alias] = key;
  }
  const allDefaults = () => Object.fromEntries(Object.entries(declared).map(([k, s]) => [k, s.default]));

  function checkValue(where, key, value) {
    const spec = declared[key];
    if (spec.type === 'flag' && typeof value !== 'boolean') {
      errors.push(`${where}: "${key}" must be true or false`);
      return false;
    }
    if (spec.type === 'limit' && value !== null && !(Number.isInteger(value) && value >= 0)) {
      errors.push(`${where}: "${key}" must be a whole number ≥ 0, or null for no limit`);
      return false;
    }
    return true;
  }

  /* ----------------------------- the catalog ---------------------------- */

  let source = plans;
  const named = String(plansJson || '').trim();
  // A name that is no catalog says so alone: no second message about the plans' shape.
  let unknownCatalog = false;
  if (/^[a-z0-9-]+$/.test(named)) {
    // A catalog of the suite, read for the features this app has: the rest is other apps'.
    // Every feature the app declares must have its value there, or it would be left unlimited.
    if (!PLAN_CATALOGS[named]) {
      errors.push(`PLANS "${named}" is no catalog of the suite (${Object.keys(PLAN_CATALOGS).join(', ')}) and no JSON`);
      unknownCatalog = true;
    } else {
      source = {};
      for (const [id, plan] of Object.entries(PLAN_CATALOGS[named])) {
        const values = {};
        for (const key of Object.keys(declared)) {
          if (key in plan.features) values[key] = plan.features[key];
          else errors.push(`PLANS "${named}": plan "${id}" says nothing of "${key}"; give it a value in suite-core's plans.js`);
        }
        source[id] = { name: plan.name, features: values };
      }
    }
  } else if (plansJson) {
    try {
      source = JSON.parse(plansJson);
    } catch (err) {
      errors.push(`PLANS is not valid JSON (${err.message})`);
    }
  }
  if (!source || typeof source !== 'object' || Array.isArray(source) || !Object.keys(source).length) {
    if (plansJson && !unknownCatalog) errors.push('PLANS must be an object with at least one plan: {"free": {…}, "pro": {…}}');
    source = { free: { name: 'Free', features: {} } };
  }
  if (plansJson) {
    for (const [old, renamed] of Object.entries(OLD_PLAN_IDS)) {
      if (Object.hasOwn(source, old)) errors.push(`PLANS: the plan "${old}" is called "${renamed}" now; rename it`);
    }
  }
  const renamedDefault = OLD_PLAN_IDS[defaultPlanOverride];
  if (renamedDefault) errors.push(`DEFAULT_PLAN: the plan "${defaultPlanOverride}" is called "${renamedDefault}" now; set DEFAULT_PLAN=${renamedDefault}`);

  const catalog = {};
  for (const [id, raw] of Object.entries(source)) {
    if (!/^[a-z0-9_-]{1,30}$/.test(id)) errors.push(`Plan "${id}": ids take lowercase letters, digits, - and _`);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`Plan "${id}": must be an object`);
      continue;
    }
    const { name, nombre, features: nested, ...flat } = raw;
    const given = nested && typeof nested === 'object' ? nested : flat;
    const values = allDefaults();
    for (const [rawKey, value] of Object.entries(given)) {
      const key = aliasOf[rawKey] || rawKey;
      if (!(key in declared)) {
        if (othersDeclare) ignored.push({ plan: id, key: rawKey });
        else errors.push(`Plan "${id}": "${rawKey}" is nothing that can be limited (${Object.keys(declared).join(', ') || 'no features declared'})`);
        continue;
      }
      if (checkValue(`Plan "${id}"`, key, value)) values[key] = value;
    }
    const label = name ?? nombre ?? id;
    if (typeof label !== 'string' || !label.trim()) errors.push(`Plan "${id}": "name" must be a text`);
    catalog[id] = Object.freeze({ id, name: String(label), features: Object.freeze(values) });
  }
  const planIds = Object.keys(catalog);
  const fallbackPlan = defaultPlanOverride || defaultPlan || planIds[0];
  if (!catalog[fallbackPlan] && !renamedDefault) {
    errors.push(`The default plan "${fallbackPlan}" is not in the catalog (${planIds.join(', ')})`);
  }
  if (earlyAccess && !catalog[earlyAccess.plan]) {
    errors.push(`EARLY_ACCESS_PLAN: the plan "${earlyAccess.plan}" is not in the catalog (${planIds.join(', ')})`);
  }
  const earlyUntil = earlyAccess && catalog[earlyAccess.plan] ? Date.parse(earlyAccess.until) : null;
  /** The plan of whoever has no grant now: the early access's while it lasts, then the default. */
  const defaultNow = () => (earlyUntil !== null && clock() < earlyUntil ? earlyAccess.plan : fallbackPlan);
  /** Catalog order is from least to most: with two plans active, the later one is the one shown. */
  const rank = (planId) => planIds.indexOf(planId);

  /* ------------------------------- grants ------------------------------- */

  const localKey = (key) => (key?.startsWith(`${appId}.`) ? key.slice(appId.length + 1) : key);

  /** Subjects ([type, id] pairs) as a WHERE clause. */
  const whereSubjects = (subjects) => ({
    clauses: subjects.map(() => '(subject_type = ? AND subject_id = ?)').join(' OR '), values: subjects.flat(),
  });

  /** The user and the organizations whose grants count for them, as a WHERE clause. */
  function subjectsOf(user, organizationId) {
    const organizations = [...new Set([...(organizationsOf(user) || []), ...(organizationId ? [organizationId] : [])])];
    return whereSubjects([['user', user.id], ...organizations.map((id) => ['organization', id])]);
  }

  /**
   * An organization on its own, as a WHERE clause; null when its grants count for nothing: an id
   * that is none, or a group that isn't there or is archived (`organizationExists`), which keeps
   * its grants, a subscription still running among them, but has no plan of its own any more.
   */
  function organizationSubjects(organizationId) {
    // A number, or the digits of a route's parameter; anything else (null, true, '') is no group.
    const id = typeof organizationId === 'string' && /^\d+$/.test(organizationId) ? Number(organizationId) : organizationId;
    if (!Number.isInteger(id) || id <= 0) return null;
    if (organizationExists && !organizationExists(id)) return null;
    return whereSubjects([['organization', id]]);
  }

  function grantsActiveFor({ clauses, values }) {
    const now = iso(clock());
    return database.all(`SELECT * FROM entitlement_grants WHERE (${clauses})
      AND starts_at <= ? AND (ends_at IS NULL OR ends_at > ?) AND revoked_at IS NULL
      ORDER BY id`, ...values, now, now);
  }

  const activeGrants = (user, organizationId) => grantsActiveFor(subjectsOf(user, organizationId));

  /** A grant's value of one feature, or undefined when it says nothing of it. */
  function grantValue(grant, key) {
    if (grant.plan) return catalog[localKey(grant.plan)]?.features[key];
    if (localKey(grant.feature) !== key) return undefined;
    try { return JSON.parse(grant.value); } catch { return undefined; }
  }

  /**
   * Everything someone is entitled to: `{ plan: { id, name }, ends, features, unlimited }`.
   * `ends` is when the shown plan lapses (null: it doesn't).
   */
  function of(user, { organizationId = null } = {}) {
    const plan = defaultNow();
    if (!user) return { plan: { id: plan, name: catalog[plan]?.name }, ends: null, features: allDefaults(), unlimited: false };
    if (isUnlimited(user)) {
      const features = Object.fromEntries(Object.entries(declared).map(([k, s]) => [k, unlimitedValue(s.type)]));
      return { plan: { id: plan, name: catalog[plan]?.name }, ends: null, features, unlimited: true };
    }
    return entitledBy(activeGrants(user, organizationId));
  }

  /**
   * of() of many people at once, for a sweep such as the admin's list of accounts (usage.js):
   * Map userId → what of(user) answers, in a fixed number of queries (their groups, then the active
   * grants, by batches of 500), not two or more for each person.
   */
  function ofMany(users) {
    const answers = new Map();
    for (const user of users) if (user && isUnlimited(user)) answers.set(user.id, of(user));   // no query
    for (const [id, grants] of grantsOfMany(users)) answers.set(id, entitledBy(grants));
    return answers;
  }

  /**
   * of() and sourceOf() of many people at once, for the admin's list of accounts (api.js): Map
   * userId → { entitled, source }, the same answers, in the queries of ofMany() rather than four or
   * more for each person.
   */
  function plansOfMany(users) {
    const answers = new Map();
    for (const user of users) {
      if (user && isUnlimited(user)) answers.set(user.id, { entitled: of(user), source: { kind: 'unlimited' } });
    }
    for (const [id, grants] of grantsOfMany(users)) {
      const { entitled, grant } = shownBy(grants);
      answers.set(id, { entitled, source: sourceFrom(grant) });
    }
    return answers;
  }

  /**
   * The active grants of many people (but the unlimited, who need none), theirs and their groups',
   * each person's in the order activeGrants() reads them: Map userId → grants. Their groups in one
   * query, then the grants by batches of 500.
   */
  function grantsOfMany(users) {
    const found = new Map();
    const counted = users.filter((user) => user && !isUnlimited(user));
    if (!counted.length) return found;
    const groupsOf = organizationsOfMany
      ? organizationsOfMany(counted.map((user) => user.id))
      : new Map(counted.map((user) => [user.id, organizationsOf(user) || []]));
    const now = iso(clock());
    const active = (type, ids) => {
      const bySubject = new Map();
      for (let i = 0; i < ids.length; i += 500) {
        const batch = ids.slice(i, i + 500);
        for (const grant of database.all(`SELECT * FROM entitlement_grants WHERE subject_type = ?
          AND subject_id IN (${batch.map(() => '?').join(', ')})
          AND starts_at <= ? AND (ends_at IS NULL OR ends_at > ?) AND revoked_at IS NULL`, type, ...batch, now, now)) {
          if (!bySubject.has(grant.subject_id)) bySubject.set(grant.subject_id, []);
          bySubject.get(grant.subject_id).push(grant);
        }
      }
      return bySubject;
    };
    const ofUsers = active('user', [...new Set(counted.map((user) => user.id))]);
    const ofGroups = active('organization', [...new Set(counted.flatMap((user) => groupsOf.get(user.id) || []))]);
    for (const user of counted) {
      const groups = [...new Set(groupsOf.get(user.id) || [])];
      // In the order of(user) reads them (ORDER BY id): with two of a plan, the one shown is the same.
      const grants = [...(ofUsers.get(user.id) || []), ...groups.flatMap((id) => ofGroups.get(id) || [])]
        .sort((a, b) => a.id - b.id);
      found.set(user.id, grants);
    }
    return found;
  }

  /**
   * An organization's own plan, for what acts for it with no person behind (a device paired to
   * it, a sweep of its data): the same shape as `of()`, from the organization's active grants
   * alone. Never a member's own grants nor the instance admin's "no limits", which belong to a
   * person and would leak to whatever acts for the group; and never `of(null)`'s declared
   * defaults, which are no limit at all where nobody is asking. With no grant, or for a group
   * that isn't there or is archived, the default plan: never more than a group with no grant has,
   * and never an error, so a sweep over every group goes on past one that went.
   */
  function ofOrganization(organizationId) {
    const subjects = organizationSubjects(organizationId);
    return entitledBy(subjects ? grantsActiveFor(subjects) : []);
  }

  /**
   * The default plan with the given active grants on it, the most generous of each feature. The
   * plan shown is the highest one granted, and `ends` is when it lapses: among the active grants
   * of that plan, never if one has no end, else the latest end. Not the last grant's: a person with
   * Pro for good who joins a group on a trial keeps Pro after the trial, and must not read "Pro
   * until" its end (Settings, an app's notice of a trial's last days).
   */
  function entitledBy(grants) {
    return shownBy(grants).entitled;
  }

  /** entitledBy(), and the grant that gives the plan shown: null when it is the default one. */
  function shownBy(grants) {
    const base = defaultNow();
    const features = { ...(catalog[base]?.features || allDefaults()) };
    let shown = { plan: catalog[base], ends: null, granted: false, grant: null };
    for (const grant of grants) {
      if (grant.plan) {
        const plan = catalog[localKey(grant.plan)];
        if (!plan) continue;   // a plan that left the catalog counts as the default one
        for (const [key, value] of Object.entries(plan.features)) {
          features[key] = generous(declared[key].type, features[key], value);
        }
        const higher = rank(plan.id) - rank(shown.plan?.id);
        if (higher > 0 || (higher === 0 && !shown.granted)) shown = { plan, ends: grant.ends_at, granted: true, grant };
        else if (higher === 0) {
          const ends = laterEnd(shown.ends, grant.ends_at);
          // The grant shown is the one that keeps the plan longest.
          if (ends !== shown.ends) shown.grant = grant;
          shown.ends = ends;
        }
      } else {
        const key = localKey(grant.feature);
        if (!(key in declared)) continue;   // another app's feature
        let value;
        try { value = JSON.parse(grant.value); } catch { continue; }
        if (declared[key].type === 'flag' ? typeof value !== 'boolean'
          : !(value === null || (Number.isInteger(value) && value >= 0))) continue;
        features[key] = generous(declared[key].type, features[key], value);
      }
    }
    return { entitled: { plan: { id: shown.plan?.id, name: shown.plan?.name }, ends: shown.ends, features, unlimited: false }, grant: shown.grant };
  }

  /**
   * Where someone's plan comes from, for the admin panel, so the default plan never passes for a
   * gift: `{ kind: 'default' }` when no grant gives it (it changes with DEFAULT_PLAN, even when it
   * is the same plan a grant would give), `{ kind: 'unlimited' }` for the instance admin, else the
   * grant that gives the plan shown: `kind` 'admin' or 'subscription' (`provider`, the grant's
   * source), `ends` (null: for good), `note`, and `organization_id` when it is a group's.
   */
  function sourceOf(user) {
    if (!user) return { kind: 'default' };
    if (isUnlimited(user)) return { kind: 'unlimited' };
    return sourceFrom(shownBy(activeGrants(user, null)).grant);
  }

  /** What sourceOf() says of the grant that gives the plan shown (shownBy), or of none. */
  function sourceFrom(grant) {
    if (!grant) return { kind: 'default' };
    const admin = grant.source === 'admin';
    return {
      kind: admin ? 'admin' : 'subscription', ...(admin ? {} : { provider: grant.source }),
      ends: grant.ends_at, note: grant.note ?? null,
      ...(grant.subject_type === 'organization' ? { organization_id: grant.subject_id } : {}),
    };
  }

  const known = (feature) => {
    if (!(feature in declared)) throw new Error(`Unknown feature "${feature}"`);
    return declared[feature];
  };

  /** Whether a flag is on (for a limit: whether it isn't zero). */
  function can(user, feature, context) {
    const spec = known(feature);
    const value = of(user, context).features[feature];
    return spec.type === 'flag' ? value === true : value !== 0;
  }

  /** The limit of a feature: a number, or null for none. */
  function limit(user, feature, context) {
    known(feature);
    return of(user, context).features[feature];
  }

  /**
   * Before when something done or deleted goes, for a limit in days such as
   * `retention.days`: an ISO date, or null when nothing goes (no limit). The
   * days count from the later of the thing's own date and the end of the last
   * grant that kept it longer: someone back on Free after Pro keeps everything
   * for those days from the day Pro ended. Since the end of that grant is the
   * same for everything, it comes down to this: nothing goes until those days
   * have passed since it ended, and then whatever is older than them.
   */
  function cutoff(user, feature) {
    if (known(feature).type !== 'limit') throw new Error(`cutoff: "${feature}" is not a limit`);
    return cutoffFrom(limit(user, feature), () => subjectsOf(user), feature);
  }

  /**
   * `cutoff()` by an organization's own plan (`ofOrganization()`): the days count from the end of
   * the group's last grant that kept things longer —its trial, its subscription—, never a
   * member's. What a sweep for a group asks, with nobody behind it.
   */
  function cutoffOrganization(organizationId, feature) {
    if (known(feature).type !== 'limit') throw new Error(`cutoffOrganization: "${feature}" is not a limit`);
    return cutoffFrom(ofOrganization(organizationId).features[feature], () => organizationSubjects(organizationId), feature);
  }

  /** The cutoff for a limit of `days`, from the ended grants of the subjects (a thunk: only asked when needed). */
  function cutoffFrom(days, subjectsNow, feature) {
    if (days === null) return null;
    const now = clock();
    const edge = now - days * DAY;
    const subjects = subjectsNow();
    if (!subjects) return iso(edge);
    const { clauses, values } = subjects;
    const ended = database.all(`SELECT * FROM entitlement_grants WHERE (${clauses}) AND starts_at <= ?
      AND (ends_at IS NOT NULL OR revoked_at IS NOT NULL)`, ...values, iso(now));
    for (const grant of ended) {
      const value = grantValue(grant, feature);
      if (value === undefined || (value !== null && !(value > days))) continue;
      const end = Math.min(...[grant.ends_at, grant.revoked_at].filter(Boolean).map(Date.parse));
      if (end <= now && end > edge) return null;
    }
    return iso(edge);
  }

  /** The next plan of the catalog that allows more of a limit than `value`: { id, name, limit }, or null. */
  function moreThan(planId, feature, value) {
    if (value === null) return null;
    const better = planIds.slice(rank(planId) + 1).map((id) => catalog[id])
      .find((plan) => plan.features[feature] === null || plan.features[feature] > value);
    return better ? { id: better.id, name: better.name, limit: better.features[feature] } : null;
  }

  /** The next plan that allows more of a limit than theirs (`moreThan`), for a page to say so: null on the top one. */
  function better(user, feature) {
    if (known(feature).type !== 'limit') throw new Error(`better: "${feature}" is not a limit`);
    const entitled = of(user);
    return moreThan(entitled.plan.id, feature, entitled.features[feature]);
  }

  /**
   * Spends one use of a limit counted by the UTC day (`countDaily`) or week (`countWeekly`, from
   * Monday): `{ allowed, used, limit, plan, plan_name, more }`, `used` what the day or the week has
   * spent, and `more` the next plan of the catalog that allows more (`moreThan`); a week's also
   * `resets`, the Monday its uses start again ('2026-03-09'). What is refused is not counted.
   * Without a limit every use is allowed and still counted: the admin's Usage weighs whether the
   * limits fit by what everyone does, those without one too.
   */
  function spend(user, feature, { week = false } = {}) {
    const entitled = of(user);
    const value = entitled.features[feature];
    const day = iso(clock()).slice(0, 10);
    const from = week ? weekStart(day) : day;
    const key = rowsOf(feature);
    const base = { limit: value, plan: entitled.plan.id, plan_name: entitled.plan.name, ...(week ? { resets: addDays(from, 7) } : {}) };
    const more = moreThan(entitled.plan.id, feature, value);
    return database.tx(() => {
      const row = database.get('SELECT used FROM entitlement_usage WHERE user_id = ? AND feature = ? AND day = ?', user.id, key, day);
      const used = week
        ? Number(database.get('SELECT SUM(used) AS used FROM entitlement_usage WHERE user_id = ? AND feature = ? AND day >= ?',
          user.id, key, from)?.used || 0)
        : Number(row?.used || 0);
      if (value !== null && used >= value) return { allowed: false, used, ...base, more };
      // The first use of a day clears what is older than the month the admin's Usage shows.
      if (!row) {
        database.run('DELETE FROM entitlement_usage WHERE user_id = ? AND feature = ? AND day < ?',
          user.id, key, iso(clock() - (USAGE_DAYS - 1) * DAY).slice(0, 10));
      }
      database.run(`INSERT INTO entitlement_usage (user_id, feature, day, used) VALUES (?, ?, ?, 1)
        ON CONFLICT (user_id, feature, day) DO UPDATE SET used = used + 1`, user.id, key, day);
      return { allowed: true, used: used + 1, ...base, more };
    });
  }

  /** Spends one of today's uses of a daily limit, such as `mcp.calls_per_day` (`spend`). */
  function countDaily(user, feature) {
    if (known(feature).type !== 'limit') throw new Error(`countDaily: "${feature}" is not a limit`);
    return spend(user, feature);
  }

  /** Spends one of this week's uses of a weekly limit, such as `mcp.calls_per_week` (`spend`). */
  function countWeekly(user, feature) {
    if (known(feature).type !== 'limit') throw new Error(`countWeekly: "${feature}" is not a limit`);
    return spend(user, feature, { week: true });
  }

  /**
   * What a daily or weekly limit used on each of the last `days` UTC days, today the last, for the
   * admin: `[{ day: '2026-03-02', used }]`, a day without uses at 0. Reads, never spends.
   */
  function dailyUsage(userId, feature, { days = USAGE_DAYS } = {}) {
    if (known(feature).type !== 'limit') throw new Error(`dailyUsage: "${feature}" is not a limit`);
    const now = clock();
    const span = Array.from({ length: days }, (_, i) => iso(now - (days - 1 - i) * DAY).slice(0, 10));
    const used = new Map(database.all('SELECT day, used FROM entitlement_usage WHERE user_id = ? AND feature = ? AND day >= ?',
      userId, rowsOf(feature), span[0]).map((r) => [r.day, Number(r.used)]));
    return span.map((day) => ({ day, used: used.get(day) || 0 }));
  }

  /**
   * What a limit used since `from` (a UTC day) for many people at once, for the admin's list: Map
   * userId → used, 0 for whoever used none, in one query for each 500 of them. Reads, never spends.
   */
  function usedFrom(userIds, feature, from) {
    const used = new Map(userIds.map((id) => [id, 0]));
    const ids = [...used.keys()];
    for (let i = 0; i < ids.length; i += 500) {
      const batch = ids.slice(i, i + 500);
      for (const row of database.all(`SELECT user_id, SUM(used) AS used FROM entitlement_usage WHERE feature = ? AND day >= ?
        AND user_id IN (${batch.map(() => '?').join(', ')}) GROUP BY user_id`, rowsOf(feature), from, ...batch)) used.set(row.user_id, Number(row.used));
    }
    return used;
  }

  /** What a daily limit used today (UTC) for many people at once (`usedFrom`). */
  function usedToday(userIds, feature) {
    if (known(feature).type !== 'limit') throw new Error(`usedToday: "${feature}" is not a limit`);
    return usedFrom(userIds, feature, iso(clock()).slice(0, 10));
  }

  /** What a weekly limit used this week, from Monday (UTC), for many people at once (`usedFrom`). */
  function usedThisWeek(userIds, feature) {
    if (known(feature).type !== 'limit') throw new Error(`usedThisWeek: "${feature}" is not a limit`);
    return usedFrom(userIds, feature, weekStart(iso(clock()).slice(0, 10)));
  }

  /**
   * The barrier. For a flag, throws 402 `plan_feature` when it is off; for a
   * limit, 402 `plan_limit` when `current` has reached it. The details let the
   * interface and the assistant say which plan and which limit.
   */
  /**
   * Who hears that someone ran into a limit of their plan (whenLimit): `hook(user, feature)`, as
   * `require` refuses it, and when the storage (storage.js) or the calls of an assistant (the MCP's
   * quota) say so with `limitReached`. A hook that throws changes nothing of the refusal.
   */
  const limitHooks = [];
  function limitReached(user, feature) {
    for (const hook of limitHooks) {
      try { hook(user, feature); } catch { /* a listener never changes what is refused */ }
    }
  }

  function require(user, feature, { current = 0 } = {}) {
    const spec = known(feature);
    const entitled = of(user);
    const value = entitled.features[feature];
    if (spec.type === 'flag' && value !== true) {
      throw new HttpError(402, 'plan_feature', { feature, plan: entitled.plan.id, plan_name: entitled.plan.name });
    }
    if (spec.type === 'limit' && value !== null && current >= value) {
      limitReached(user, feature);
      throw new HttpError(402, 'plan_limit', { feature, limit: value, current, plan: entitled.plan.id, plan_name: entitled.plan.name });
    }
  }

  /** For the MCP transport: true, or the sentence the assistant can pass on. */
  function allows(user, tool) {
    if (!tool?.feature) return true;
    if (can(user, tool.feature)) return true;
    const entitled = of(user);
    return `The ${entitled.plan.name} plan does not include ${declared[tool.feature].label}.`;
  }

  /* ------------------------------- writing ------------------------------ */

  /** Adds a grant and returns its id. */
  function grant({
    subjectType = 'user', subjectId, plan = null, feature = null, value, quantity = null,
    source = 'admin', externalRef = null, startsAt = null, endsAt = null, note = null,
  }) {
    if (!Number.isInteger(subjectId)) throw new Error('grant: subjectId must be an integer');
    if (!plan === !feature) throw new Error('grant: give a plan or a feature, not both');
    if (plan && !catalog[localKey(plan)]) throw new HttpError(400, 'plan_unknown', { plan });
    if (feature) {
      const key = localKey(feature);
      if (!(key in declared)) throw new HttpError(400, 'feature_unknown', { feature });
      const before = errors.length;
      if (!checkValue('Grant', key, value)) { errors.length = before; throw new HttpError(400, 'field_invalid', { field: 'value' }); }
    }
    const when = (text, field) => {
      if (text == null) return null;
      const ms = Date.parse(text);
      if (Number.isNaN(ms)) throw new HttpError(400, 'field_invalid', { field });
      return iso(ms);
    };
    const now = iso(clock());
    return database.run(`INSERT INTO entitlement_grants (subject_type, subject_id, plan, feature, value, quantity,
        source, external_ref, starts_at, ends_at, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    subjectType, subjectId, plan, feature, feature ? JSON.stringify(value) : null, quantity, source, externalRef,
    when(startsAt, 'starts_at') || now, when(endsAt, 'ends_at'), now, note).lastInsertRowid;
  }

  /**
   * One grant in place of another, in one transaction: `oldId` is withdrawn and `fields` given
   * (grant()'s), so whoever holds it is never a moment without it, nor with both. → the new id
   */
  const replaceGrant = (oldId, fields) => database.tx(() => {
    revoke({ id: oldId });
    return grant(fields);
  });

  /** Revokes grants by id, or by where they came from (a cancelled subscription). */
  function revoke({ id = null, source = null, externalRef = null } = {}) {
    const now = iso(clock());
    if (id != null) return database.run('UPDATE entitlement_grants SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now, id).changes;
    return database.run(`UPDATE entitlement_grants SET revoked_at = ?
      WHERE source = ? AND external_ref IS ? AND revoked_at IS NULL`, now, source, externalRef).changes;
  }

  /**
   * The admin's way to set someone's plan: their previous admin plan grants
   * end and, unless `planId` is null (back to the default), a new one starts.
   * Grants from other sources (a subscription) are left alone.
   */
  function setPlan(userId, planId, { endsAt = null, note = null } = {}) {
    const source = 'admin';
    return database.tx(() => {
      const now = iso(clock());
      database.run(`UPDATE entitlement_grants SET revoked_at = ? WHERE subject_type = 'user' AND subject_id = ?
        AND plan IS NOT NULL AND source = ? AND revoked_at IS NULL`, now, userId, source);
      return planId == null ? null : grant({ subjectId: userId, plan: planId, endsAt, source, note });
    });
  }

  /** The accounts an early access was for: made before it ends, without the instance admin, whom nothing limits. */
  const earlyAccounts = (users) => users.filter((user) => !isUnlimited(user) && Date.parse(user.created_at) < earlyUntil);

  /** Who has had a grant from keepEarlyAccess(), whatever became of it: the admin's revoking one stands. */
  const earlyKept = () => new Set(database.all(`SELECT subject_id FROM entitlement_grants
    WHERE subject_type = 'user' AND source = 'admin' AND external_ref = ?`, EARLY_ACCESS_REF).map((row) => row.subject_id));

  /**
   * How the early access stands for the admin panel, given every account:
   * `{ plan, until, over, accounts, kept, left }`, the last three counting the accounts made before
   * it ends. Null in an install without one.
   */
  function earlyAccessState(users) {
    if (earlyUntil === null) return null;
    const accounts = earlyAccounts(users);
    const had = earlyKept();
    const kept = accounts.filter((user) => had.has(user.id)).length;
    return { plan: earlyAccess.plan, until: iso(earlyUntil), over: clock() >= earlyUntil, accounts: accounts.length, kept, left: accounts.length - kept };
  }

  /**
   * The early access's plan kept past its end for whoever was in it, given every account: one
   * grant each until `endsAt`, so what the plan keeps counts its days from there (`cutoff()`) and
   * nothing goes when the early access ends. To be done before its date passes: the default plan
   * leaves no grant behind to count from.
   *
   * Asking again gives nobody a second one, and never one to an account made after the early
   * access, so it can be repeated to reach whoever joined since. A different `endsAt` moves the
   * end of those still standing. → `{ added, moved }`.
   */
  function keepEarlyAccess(users, { endsAt, note = null }) {
    if (earlyUntil === null) throw new HttpError(404, 'early_access_off');
    const ends = Date.parse(endsAt);
    if (Number.isNaN(ends) || ends <= Math.max(clock(), earlyUntil)) throw new HttpError(400, 'field_invalid', { field: 'ends_at' });
    return database.tx(() => {
      const had = earlyKept();
      const missing = earlyAccounts(users).filter((user) => !had.has(user.id));
      for (const user of missing) grant({ subjectId: user.id, plan: earlyAccess.plan, externalRef: EARLY_ACCESS_REF, endsAt, note });
      const { changes: moved } = database.run(`UPDATE entitlement_grants SET ends_at = ? WHERE subject_type = 'user' AND source = 'admin'
        AND external_ref = ? AND revoked_at IS NULL AND ends_at IS NOT ?`, iso(ends), EARLY_ACCESS_REF, iso(ends));
      return { added: missing.length, moved };
    });
  }

  /**
   * The seats of an organization: the largest quantity among its active grants
   * (a subscription bought per seat), or null when none sets one.
   * Made to be handed to `createOrganizations({ seatsOf })`.
   */
  function seatsOf(organizationId) {
    const now = iso(clock());
    const row = database.get(`SELECT MAX(quantity) AS seats FROM entitlement_grants
      WHERE subject_type = 'organization' AND subject_id = ? AND quantity IS NOT NULL
      AND starts_at <= ? AND (ends_at IS NULL OR ends_at > ?) AND revoked_at IS NULL`, organizationId, now, now);
    return row?.seats == null ? null : Number(row.seats);
  }

  /** The grants of a user or an organization, newest first, for the admin panel. */
  const grantsOf = (subjectType, subjectId) => database.all(`SELECT * FROM entitlement_grants
    WHERE subject_type = ? AND subject_id = ? ORDER BY id DESC`, subjectType, subjectId);

  /** The catalog, for settings and the admin panel. */
  const describe = () => ({
    defaultPlan: defaultNow(),
    plans: planIds.map((id) => catalog[id]),
    features: declared,
    several: planIds.length > 1,
  });

  /** Whether a PLANS key is one of this app's features, by its name or an alias. */
  const knows = (key) => key in declared || key in aliasOf;

  /**
   * An account that goes takes what its limits counted with it (accounts.whenRemoved, createSuite):
   * those rows name a person by id alone, no key holds them to the account, and only that person's
   * next use of the feature would have cleared them. → how many went
   */
  const forgetUsage = (userId) => database.run('DELETE FROM entitlement_usage WHERE user_id = ?', userId).changes;

  return {
    errors, ignored, knows, of, ofMany, plansOfMany, ofOrganization, sourceOf, can, limit, require, allows, cutoff, cutoffOrganization, better, countDaily, countWeekly, dailyUsage, usedToday, usedThisWeek,
    grant, replaceGrant, revoke, setPlan, earlyAccessState, keepEarlyAccess, seatsOf, grantsOf, describe, forgetUsage,
    whenLimit: (hook) => { limitHooks.push(hook); }, limitReached,
  };
}

/**
 * Turns the per-user plan columns an app had (Tasks: `users.plan` and
 * `users.plan_expires_at`) into grants from the admin. Meant for one of the
 * app's migrations; the columns stay, unused.
 */
export function importUserPlans(d, { planColumn = 'plan', endsColumn = 'plan_expires_at', now = Date.now() } = {}) {
  const columns = d.columnsOf('users');
  if (!columns.includes(planColumn)) return 0;
  const rows = d.all(`SELECT id, ${planColumn} AS plan${columns.includes(endsColumn) ? `, ${endsColumn} AS ends` : ''}
    FROM users WHERE ${planColumn} IS NOT NULL AND ${planColumn} != ''`);
  for (const row of rows) {
    const ends = row.ends ? new Date(`${String(row.ends).replace(' ', 'T')}${/Z$/.test(row.ends) ? '' : 'Z'}`) : null;
    d.run(`INSERT INTO entitlement_grants (subject_type, subject_id, plan, source, starts_at, ends_at, created_at, note)
      VALUES ('user', ?, ?, 'admin', ?, ?, ?, 'imported from users.${planColumn}')`,
    row.id, row.plan, iso(now), ends && !Number.isNaN(ends.getTime()) ? ends.toISOString() : null, iso(now));
  }
  return rows.length;
}
