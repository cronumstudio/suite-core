/**
 * Copies of an account or of a whole install, and bringing them into another
 * install: from local accounts on a NAS to the cloud and back, or someone's
 * own data to take elsewhere (the GDPR's portability).
 *
 * A copy is a zip anyone can open (zip.js):
 *
 *   manifest.json            what it is: app, version, schema, scope, date, counts
 *   data/users.json          the accounts in it and their profile —never a password—
 *   data/organizations.json  (with organizations) the groups in it: name, kind, settings
 *   data/memberships.json    who is in each and with what role: in someone's copy, only them
 *   data/<table>.json        the rows of every table the app declares, as they are, one a line
 *   suite/grants.json        (whole install) the plans given: by the administrator or paid for,
 *                            to accounts and to organizations
 *   suite/billing.json       (whole install) who each account or organization is at the payment
 *                            provider, and its subscriptions, so that payments still find them
 *   suite/invitations.json   (whole install, with organizations) the invitations still waiting
 *   suite/mail-suppressions.json  (whole install) the addresses that asked for no more invitations
 *                            (stranger-invites.js): moving the install doesn't write to them again
 *   files/<path>             the attachments, byte for byte
 *
 * The app says what its data is —its tables, which column points at which
 * table or at an account, which column is a file— and the rest is done here,
 * the same way for every app:
 *
 * · **Whose rows.** A row belongs to a copy when every reference it can't do
 *   without (NOT NULL) points at something in the copy: a list whose owner is
 *   in it, a task whose list is, a share whose list and person both are. An
 *   optional reference that points outside is emptied (who added a task to my
 *   list, when that person isn't in the copy). So someone's copy takes their
 *   lists with everything in them, and leaves out what they share with other
 *   people —lists shared with them, their own shares—, counted and said.
 * · **New ids.** Importing never writes an id from the file: every row gets a
 *   new one and every reference is translated, so a copy can't touch what was
 *   already there; references that close a circle (Next's branches and
 *   entries) are set once both ends exist. What people see —the numbers of
 *   tasks, dates, the order, the trash— is plain data, and travels as it is.
 * · **Accounts.** A person's copy goes into the account that imports it. A
 *   whole install's goes, account by account, where the administrator says:
 *   an account already here (the one with the same email, by default), a new
 *   one —with WorkOS it is linked by itself when that person signs in with
 *   that email—, or nowhere. An existing account takes the name shown and the
 *   app's own preferences of the copy, and keeps who it is (username, email,
 *   role) and what is the whole account's: its language, time zone and theme. Passwords, second steps, sessions, API tokens,
 *   OAuth grants and push subscriptions never travel: they are made again.
 *   The preferences are one row for every module of a host: an app that says
 *   which are its own (`users.prefs`) changes only those.
 * · **Organizations** (an app that declares `organizations`, or a table that
 *   points at them). A table can belong to a group instead of a person (a
 *   household's lists, a team's projects). Someone's copy takes the groups
 *   they are in, with their own membership and the group's rows; the whole
 *   install's takes every group, membership, waiting invitation, and the
 *   groups' plans and payments. What is someone's alone, which "replace" and
 *   erasing empty, is their own rows and those of groups nobody else is in: a
 *   group they share is handed over, never emptied, and only once the person
 *   was told. A file never chooses a group here: someone's own import makes a
 *   new one or uses their own, and a whole install's finds only the groups
 *   another module's copy of the same export run made (recorded in
 *   `app_meta`); a copy of another run of an install already here is refused.
 * · **Columns that never travel** (`omit`): a device's key hash, a push
 *   subscription, and without saying so a public page's link. Left out of
 *   every copy, and filled on import with the column's default.
 * · **The file isn't trusted.** It could come from anyone: only the columns
 *   this install has, only plain values, references only inside the file,
 *   attachments only when their first bytes say image or PDF (as on upload),
 *   ceilings on every size, and a copy is applied once.
 */
import { constants as bufferLimits } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DatabaseSync } from 'node:sqlite';
import { randomToken } from './crypto.js';
import {
  HttpError, badRequest, notFound, conflict, forbidden, unauthorized, readJson, sendJson, int, isObject,
} from './http.js';
import { createZipWriter, openZip, deflatedEntry, deflateSlice, deflateSliceSync } from './zip.js';
import { detectType, storedName } from './uploads.js';
import { USERNAME } from './accounts.js';
import { slugOf, KIND_NAME } from './organizations.js';

export const EXPORT_FORMAT = 'cronum-suite-export';
export const EXPORT_VERSION = 1;

/**
 * The profile of an account that travels: never its password, second step or identities elsewhere.
 * `delete_after` is when an account its owner asked to delete goes (account-deletion.js): a whole
 * install's copy keeps it waiting, or it would arrive disabled and never go, data and all.
 * `terms_accepted_at` and `terms_version`: when it accepted the install's terms and which (terms.js),
 * in the person's copy as the rest of their profile; a whole install's copy keeps them, the same
 * service moving, and someone's own brings none: those were another install's terms.
 */
const USER_COLUMNS = ['id', 'username', 'display_name', 'email', 'email_verified_at', 'role', 'locale', 'theme',
  'prefs', 'created_at', 'disabled_at', 'delete_after', 'terms_accepted_at', 'terms_version'];
/** What travels of an organization, of a membership and of an invitation still waiting. */
const ORGANIZATION_COLUMNS = ['id', 'slug', 'name', 'kind', 'settings', 'branding', 'created_at', 'archived_at'];
const MEMBERSHIP_COLUMNS = ['organization_id', 'user_id', 'role', 'invited_by', 'joined_at'];
const INVITATION_COLUMNS = ['id', 'organization_id', 'email', 'role', 'token_hash', 'invited_by', 'created_at', 'expires_at'];
/** The suite's own tables of organizations: their rows travel as organizations do, never as an app's table. */
const ORGANIZATION_TABLES = ['organizations', 'memberships', 'invitations'];
/** What the declaration's `organizations` takes. */
// `copyKinds` and `copyRoles`: what someone's copy takes, apart from suite.config.js's
// `organizations.kinds` (each kind's rules) and `organizations.roles` (the install's roles).
const ORGANIZATION_OPTIONS = ['copyKinds', 'copyRoles', 'mapOntoOwn'];
const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;

const MB = 1024 * 1024;
const DAY = 24 * 3600 * 1000;
/** An account's preferences, and each of the app's own columns of it, in a copy. */
const MAX_PREFS = 64 * 1024;
const MAX_USER_VALUE = 1024;
/**
 * Any text in a row, unless the app gives that column its own limit: far
 * above what the apps write (Tasks' notes, 10,000 characters; Next's
 * details, 4,000), far below what one value could take of a copy's memory.
 */
const MAX_TEXT = 100_000;
/** A pending import waits this long for its "apply"; then it goes. */
const PENDING_MS = DAY;
/**
 * What an import takes unless the app says otherwise (the declaration's `limits`), by who brings the
 * copy in: anyone with an account (`account`), or the administrator and the command line
 * (`install`). Someone's own data is a few MB; these leave room for years of it and keep one upload
 * from filling the memory.
 */
const IMPORT_LIMITS = Object.freeze({
  // Bytes uploaded.
  upload: { account: 512 * MB, install: 4096 * MB },
  // Bytes of data once inflated, in all and per table.
  data: { account: 64 * MB, install: 512 * MB },
  entry: { account: 32 * MB, install: 256 * MB },
  // Values in the data (rows, fields), counted before parsing: an empty row is
  // three bytes of JSON and some sixty of memory, so bytes alone don't bound it.
  values: { account: 2_000_000, install: 50_000_000 },
  // Attachments in one copy.
  files: { account: 20_000, install: 1_000_000 },
  // Organizations in one copy: someone's own import makes one for each it doesn't map.
  organizations: { account: 100, install: 1_000_000 },
});
/** The most bytes a table's JSON may have: it is parsed as one string, and V8 makes none longer. */
const MAX_ENTRY = bufferLimits.MAX_STRING_LENGTH;
const TOKEN = /^[\w-]{16,64}$/;

const quote = (name) => `"${String(name).replaceAll('"', '""')}"`;
/**
 * Preferences of the whole account, not of a module: whichever module's copy comes in, an account
 * already here keeps its own (importing Projects' copy turned Carla's Work from
 * Italian and Rome to Spanish and Madrid).
 */
export const ACCOUNT_PREFS = Object.freeze(['lang', 'lang_seen', 'tz']);
function keepAccountPrefs(prefs, current) {
  const out = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? { ...prefs } : {};
  for (const key of ACCOUNT_PREFS) {
    if (current && Object.hasOwn(current, key)) out[key] = current[key];
    else delete out[key];
  }
  return out;
}

const invalidData = (table, extra = {}) => badRequest('import_invalid_data', { table, ...extra });

/** Which copies were imported here, so the same one is never applied twice. */
export function dataImportsSchema(d) {
  d.exec(`CREATE TABLE IF NOT EXISTS data_imports (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    export_id   TEXT NOT NULL,
    scope       TEXT NOT NULL,
    target      TEXT NOT NULL,
    imported_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    app_version TEXT,
    counts      TEXT NOT NULL DEFAULT '{}',
    imported_at TEXT NOT NULL,
    UNIQUE (export_id, target)
  )`);
}

/* ------------------------------- the declaration ------------------------------ */

/**
 * The app's declaration, checked against its database. A mistake here is the
 * app's, and stops the start: copies that silently miss data are worse.
 *
 *   {
 *     tables: {                      // in the order rows are created on import
 *       lists: { refs: { owner_id: 'users', group_id: 'list_groups' } },
 *       tasks: { refs: { list_id: 'lists', created_by: 'users' }, clean(row) { … },
 *                limits: { title: 500, color: /^#[0-9a-f]{6}$/i } },
 *       task_files: { refs: { task_id: 'tasks', user_id: 'users' },
 *                     file: { path: 'path', folder: 'user_id', feature: 'attachments' } },
 *     },
 *     users: { columns: ['avatar_color'], limits: { avatar_color: /^#[0-9a-f]{6}$/i },
 *              prefs: PREFS,           // the app's preferences, as createApp takes them (prefs.js)
 *              remap(prefs, { ids, current, created }) { … } },   // the ids its own keys hold
 *     planLimit: { feature: 'lists.max', count: (userId) => … },   // for someone's own import
 *     check({ user, counts, replaced, organizations }) { … },   // the app's other limits, for someone's own import
 *     limits: { entry: { account: 96 * MB }, … },   // what an import takes, when it isn't enough (below)
 *     handOver(userId) { … },        // before someone's own data is erased or replaced: what others share passes on
 *     shared(userId) { … },          // what handOver would pass on, by name: said before "replace"
 *     after({ ids, rows, mode, user }) { … },  // every row in, inside the transaction: what only the app reads
 *   }
 *
 * `after` is for what no reference can say, a text that names another row's id: `ids(table, old)` is
 * the id here of the row the copy called `old` (null if it didn't come), and `rows(table)` the ids
 * here of the rows this import brought.
 *
 * **Preferences.** `users.prefs` is one row for every module of a host, and the host keeps keys of
 * its own there too: a module's copy carries the whole row. `users.prefs: PREFS`, the app's
 * preferences, names the app's own keys (those of its `defaults`; never `lang`, `lang_seen` or
 * `tz`, the whole account's): of the copy's row only those come in, as they are or as
 * `remap(prefs, { ids, current, created })` gives them (translating the ids of the app's rows they
 * hold: `ids` as in `after`; `current`, the row here, null for an account the import makes). Every
 * other key stays as the account has it here: importing one module's copy after another's left the
 * first one's ids as the second copy had them, untranslated. An account the import makes starts
 * from the copy's row. `users.prefs` may instead be a function of the copy's row, as before: what
 * it gives is the row, the account's language and zone kept (ACCOUNT_PREFS). Without either, the
 * preferences don't travel.
 *
 * **The plan.** Someone's own import can't take them past their plan, with the rows already in and
 * before anything is committed: past the storage it allows (`storage.mb`, the copy's files
 * counted: an app with a table of files, where the suite's storage counts them), then past what
 * the app's `check` refuses, then past the most `planLimit.feature` allows, as `count(userId)`
 * counts it: 402 `plan_limit`, with the feature, the limit, what they have and the plan, as the
 * app's screens answer it.
 *
 * `clean(values, { mode, organizations })` may change a row as it comes in. With organizations,
 * `organizations` is { created, mapped }: Sets of the ids here of the groups this import made and
 * of those it put rows into that were here already; `check` gets the same object.
 *
 * `limits` are what the app's own screens accept, per column: a number is the
 * most characters, and longer text is cut there; a pattern is the shape, and
 * a value without it is left out (the column's default; for a profile, what
 * the account has). A copy is a file anyone can write: without them, a name
 * of megabytes reached everyone the list was shared with. Text without a
 * limit is cut at MAX_TEXT. Every value must be of its column's type, or the
 * copy is refused: text in TEXT, a number in INTEGER and REAL, a blob only in
 * BLOB (or a column without a type).
 *
 * **How big a copy comes in.** An import takes what IMPORT_LIMITS says; past it, 413
 * `zip_too_large`. An export has no limit, so an app whose accounts can hold more than that raises
 * them here, or people's own copies don't come back:
 *
 *   limits: {
 *     entry: { account: 96 * MB },            // a table's JSON, in bytes
 *     data: { account: 128 * MB },            // every table's together
 *     values: { account: 8_000_000 },         // rows and fields, every table's together
 *   }
 *
 * Each is `{ account, install }`, what someone's own import takes and what the administrator's and
 * the command line's do; the one left out stays as it was (`install`, never under `account`). In a
 * copy a row is its compact JSON on a line, and as many values as it has columns, and one more.
 *
 * They are as high as the most one account can hold, and no higher: the whole copy is in memory
 * while it comes in, and its rows go in with the server answering nobody else. Measured with rows
 * of 11 columns, 176 bytes each:
 *
 *   rows        JSON     values        memory    time
 *   150,000     25 MB    1.8 million   0.3 GB    1.6 s
 *   250,000     42 MB    3 million     0.4 GB    2.7 s
 *   500,000     84 MB    6 million     0.7 GB    5 s
 *   1,000,000   168 MB   12 million    1.3 GB    12 s
 *
 * A table renamed since copies were made says the names it had, `was: ['projects']`,
 * and a copy that has it under one of them still comes in. A column dropped since says so,
 * `dropped: ['merged_into_id']`: a copy that still carries it comes in without it (v0.295.0);
 * it can't be a column the table has.
 *
 * A reference to a table declared later, or to the same one, is set after
 * every row exists, so its column must allow NULL. Every table needs a NOT NULL
 * reference to an account, to an organization or to an earlier table: that is
 * how whose rows they are is told.
 *
 * **A group's tables.** A reference to `organizations` makes a table a group's
 * (`fam_families: { refs: { organization_id: 'organizations' } }`), and the
 * tables that point at it are the group's too. Organizations then travel in
 * copies, which `organizations` tunes (every key may be left out):
 *
 *   organizations: {
 *     copyKinds: ['family'],    // whose rows someone's copy takes: groups of these kinds (every kind)
 *     copyRoles: ['owner', 'admin'],  // and only where their role is one of these (every member)
 *     mapOntoOwn: ['family'],   // someone's import goes into the oldest group of that kind they
 *                               // own or administer here, instead of a new one (true: every kind)
 *   }
 *
 * "Replace" takes them out of a group others share (`organizations.handOver()`): the app hears it
 * as any member who goes, once, through the suite's `whenMemberRemoved` (createSuite's
 * `onMemberRemoved`) with reason `handed_over`, before the membership goes. A copy never puts
 * someone in more groups of a kind than `organizations.kinds` allows (`maxPerUser`): such an import
 * is refused with 409 `organization_limit`, and nothing of it comes in. Nothing here deletes a
 * group: what someone owns alone is emptied of the app's rows and keeps its organization and plan;
 * a group that has to go goes through `organizations.remove()`, which tells the app and billing.
 *
 * `organizations: {}` alone carries the groups, their memberships, plans and
 * payments in the whole install's copy of an app without tables of its own
 * for them. Without either, nothing of organizations travels, as before.
 * `copyKinds: []` carries no group in someone's own copy, nor empties one with
 * their data: the groups and their rows travel only in the whole install's.
 *
 * **A row of an account or of a group** (`owner`): a table whose rows are each
 * a person's or a group's, never both (a board of one's own, or a team's), says
 * which two of its references tell whose:
 *
 *   boards: { refs: { owner_user_id: 'users', organization_id: 'organizations' },
 *             owner: { user: 'owner_user_id', organization: 'organization_id' } },
 *
 * A row is the account's its user column names; when that column names none
 * (NULL, or 0 in a column that can't be NULL: no id is 0) it is the group's its
 * organization column names, which must allow NULL. Each copy and erase treats
 * it as that account's row or that group's, and what points at it follows: a
 * group's 0 comes back as 0, and a row that names nobody never comes in.
 *
 * **A table keyed by its group** (`organization_id INTEGER PRIMARY KEY
 * REFERENCES organizations`): a group's one row by its key, found again on
 * import as `onePerOrganization` finds it.
 *
 * **One row per group** (`onePerOrganization: true`, on a table whose NOT NULL
 * reference to organizations is UNIQUE, such as one row per family): when the
 * group a row goes into has its row already —someone's copy put into their own
 * family, a family a whole install's copy brought before— the copy's row isn't
 * written again: it is that row, and what points at it comes into it.
 *
 * **Columns that never travel**: `omit: ['token_hash', 'push_endpoint']` leaves
 * them out of every copy, and an import writes the column's default (or NULL).
 * `omit: { token_hash: (row) => … }` gives the value an import writes instead:
 * a plain value or a function of the row (with its references already
 * translated); `null` there, or a function that answers undefined, is the
 * column's own default, never a NULL written over it. A column omitted must
 * allow NULL or have a default of either kind, and is never a reference, a
 * file's or the key. A column the app fills itself and never points at by a
 * declared reference (say, an `owner_user_id` the app keeps as the group's
 * oldest owner) can be omitted with a function that finds it here.
 *
 * A public page's link (`public_token` and `public_since`, public-page.js) is
 * omitted from every table that has it without saying so: the token is the
 * page's one key, a copy is a file anyone may hold, and the same token twice in
 * one install would clash. What comes back from a copy has its page off.
 *
 * `organizationRoles` are the install's roles of organizations, from
 * createPortability (null: modules.organizations is off); left out, as tests
 * do, neither is checked.
 */
export function describeData(database, declaration = {}, { organizationRoles } = {}) {
  const errors = [];
  const names = Object.keys(declaration.tables || {});
  const tables = [];
  const pointsAtOrganizations = names.some((name) => Object.values(declaration.tables[name]?.refs || {}).includes('organizations'));
  const organizations = organizationsOf(declaration.organizations, pointsAtOrganizations, errors, organizationRoles);
  names.forEach((name, index) => {
    const spec = declaration.tables[name] || {};
    if (organizations && ORGANIZATION_TABLES.includes(name)) {
      errors.push(`${name}: the suite's own table, whose rows travel with the organizations: not one of the app's`);
      return;
    }
    const info = database.all(`PRAGMA table_info(${quote(name)})`);
    if (!info.length) { errors.push(`${name}: there is no such table`); return; }
    const columns = new Map(info.map((c) => [c.name, c]));
    const key = info.filter((c) => c.pk > 0).sort((a, b) => a.pk - b.pk);
    const keyed = key.length === 1 && key[0].name === 'id' && /^integer$/i.test(key[0].type);
    if (!key.length) errors.push(`${name}: a table needs a primary key`);
    const refs = [];
    for (const [column, target] of Object.entries(spec.refs || {})) {
      const col = columns.get(column);
      if (!col) { errors.push(`${name}.${column}: there is no such column`); continue; }
      const outer = target === 'users' || target === 'organizations';
      const at = outer ? -1 : names.indexOf(target);
      if (!outer && at < 0) { errors.push(`${name}.${column}: "${target}" is not one of the tables declared`); continue; }
      const deferred = at >= index;
      // An INTEGER PRIMARY KEY is the row's id and never NULL: a table keyed by its group is a group's.
      const rowid = key.length === 1 && key[0].name === column && /^integer$/i.test(col.type);
      const required = Number(col.notnull) === 1 || rowid;
      if (deferred && required) errors.push(`${name}.${column} points at ${target}, declared at or after ${name}: the column must allow NULL`);
      if (deferred && !keyed) errors.push(`${name}.${column}: a table without an integer id can only point at earlier tables`);
      refs.push({ column, target, required, deferred });
    }
    const owner = ownerOf(spec.owner, refs, name, errors);
    if (!owner && !refs.some((r) => r.required)) {
      errors.push(`${name}: it needs a NOT NULL reference to users, to organizations or to an earlier table, or whose rows they are can't be told`);
    }
    let file = null;
    if (spec.file) {
      file = {
        path: spec.file.path || 'path', name: spec.file.name || 'name', mime: spec.file.mime || 'mime',
        size: spec.file.size || 'size', folder: spec.file.folder || null, feature: spec.file.feature || null,
      };
      for (const role of ['path', 'name', 'mime', 'size']) {
        if (!columns.has(file[role])) errors.push(`${name}: file.${role} "${file[role]}" is not a column`);
      }
      if (file.folder && !refs.some((r) => r.column === file.folder && r.target === 'users')) {
        errors.push(`${name}: file.folder must be a column that points at users`);
      }
    }
    const was = [spec.was ?? []].flat();
    for (const old of was) {
      if (typeof old !== 'string' || !/^[a-z_][a-z0-9_]*$/.test(old) || old === 'users' || ORGANIZATION_TABLES.includes(old)) {
        errors.push(`${name}.was: "${old}" is not a table's name`);
      } else if (names.includes(old)) errors.push(`${name}.was: "${old}" is a table declared now`);
    }
    // A group's one row: the column that says which group, found again on import.
    let onePer = null;
    if (spec.onePerOrganization != null && spec.onePerOrganization !== false) {
      const toGroups = refs.filter((r) => r.target === 'organizations' && r.required);
      if (spec.onePerOrganization !== true) errors.push(`${name}.onePerOrganization: true, or left out`);
      else if (!keyed || toGroups.length !== 1) {
        errors.push(`${name}.onePerOrganization: a table with an integer id and one NOT NULL reference to organizations`);
      } else onePer = toGroups[0].column;
    }
    // A table keyed by its group (`organization_id INTEGER PRIMARY KEY`) has one row per group by its key.
    const keyedByGroup = key.length === 1 && refs.find((r) => r.column === key[0].name && r.target === 'organizations');
    if (keyedByGroup) onePer = keyedByGroup.column;
    // Columns gone since copies were made: still in old copies, read past.
    const dropped = new Set();
    if (spec.dropped != null) {
      if (!Array.isArray(spec.dropped)) errors.push(`${name}.dropped: a list of columns`);
      else {
        for (const column of spec.dropped) {
          if (typeof column !== 'string' || !column) errors.push(`${name}.dropped: a list of columns`);
          else if (columns.has(column)) errors.push(`${name}.dropped: "${column}" is still a column`);
          else dropped.add(column);
        }
      }
    }
    tables.push({
      name, keyed, key: key.map((c) => c.name), columns: new Set(columns.keys()), refs, file, was, onePer, dropped, owner,
      types: new Map(info.map((c) => [c.name, affinityOf(c.type)])),
      clean: typeof spec.clean === 'function' ? spec.clean : null,
      limits: limitsOf(spec.limits, columns, name, errors),
      omit: omitOf(withPublicLink(spec.omit, columns), { columns, key, refs, file }, name, errors),
    });
  });
  for (const table of tables) {
    for (const ref of table.refs) {
      const target = tables.find((t) => t.name === ref.target);
      if (target && !target.keyed) errors.push(`${table.name}.${ref.column}: ${ref.target} has no integer id to point at`);
      // Attachments that can't be imported are left out after the rows are chosen: nothing may hang from them.
      if (target?.file) errors.push(`${table.name}.${ref.column}: nothing may point at a table of files (${ref.target})`);
    }
  }
  const inUsers = new Set(database.columnsOf('users'));
  const appColumns = [...(declaration.users?.columns || [])];
  for (const column of appColumns) {
    if (!inUsers.has(column)) errors.push(`users.${column}: there is no such column`);
    if (USER_COLUMNS.includes(column) || ['password_hash', 'two_factor_secret'].includes(column)) {
      errors.push(`users.${column}: not one of the app's own columns`);
    }
  }
  const userLimits = limitsOf(declaration.users?.limits, new Map(appColumns.map((c) => [c, true])), 'users', errors);
  const { prefs, ownPrefs, remap } = prefsOf(declaration.users, errors);
  const planLimit = planLimitOf(declaration.planLimit, errors);
  const limits = importLimitsOf(declaration.limits, errors);
  const formerly = new Map();
  for (const table of tables) {
    for (const old of table.was) {
      if (formerly.has(old)) errors.push(`${table.name}.was: "${old}" is ${formerly.get(old).name}'s old name too`);
      formerly.set(old, table);
    }
  }
  if (errors.length) throw new Error(`The app's data declaration (portable) has errors:\n  ${errors.join('\n  ')}`);
  return {
    tables,
    byName: new Map(tables.map((t) => [t.name, t])),
    formerly,
    userColumns: [...USER_COLUMNS.filter((c) => inUsers.has(c)), ...appColumns],
    appColumns,
    userLimits,
    prefs,
    ownPrefs,
    remap,
    planLimit,
    limits,
    check: typeof declaration.check === 'function' ? declaration.check : null,
    organizations,
  };
}

/**
 * A declaration's `users.prefs` and `users.remap`, checked: `prefs`, a function of the copy's row
 * (as before); or `ownPrefs`, the keys of the app's own preferences (a Set), with `remap`.
 */
function prefsOf(users, errors) {
  const given = users?.prefs;
  const remap = users?.remap ?? null;
  if (remap !== null && typeof remap !== 'function') errors.push('users.remap: a function of the copy\'s preferences');
  if (given == null) {
    if (remap) errors.push('users.remap: with users.prefs, the app\'s preferences (prefs.js)');
    return { prefs: null, ownPrefs: null, remap: null };
  }
  if (typeof given === 'function') {
    if (remap) errors.push('users.remap: with users.prefs, the app\'s preferences (prefs.js), not a function');
    return { prefs: given, ownPrefs: null, remap: null };
  }
  const ownPrefs = ownPrefsOf(given);
  if (!ownPrefs) {
    errors.push('users.prefs: the app\'s preferences (prefs.js, { defaults, … } as createApp takes them), or a function of the copy\'s');
    return { prefs: null, ownPrefs: null, remap: null };
  }
  return { prefs: null, ownPrefs, remap: typeof remap === 'function' ? remap : null };
}

/**
 * The keys of `users.prefs` an app's preferences (prefs.js) say are its own: those of its
 * `defaults`, of each part's in a combined hook; never ACCOUNT_PREFS. Null when it isn't one.
 */
function ownPrefsOf(hook) {
  const parts = isObject(hook) && Array.isArray(hook.parts) ? hook.parts : [hook];
  if (!parts.every((part) => isObject(part) && (part.defaults == null || isObject(part.defaults)))) return null;
  const keys = new Set(parts.flatMap((part) => Object.keys(part.defaults || {})));
  for (const key of ACCOUNT_PREFS) keys.delete(key);
  return keys;
}

/**
 * What an import writes in an account's users.prefs (describeData, "Preferences"), as JSON text, or
 * null when the preferences don't travel. `model` is describeData's; `copy` the copy's row and
 * `current` the row here (JSON text, or already read), `created` whether the import made the account,
 * `ids` as in `after`. With the app's preferences declared: the row here (for an account the import
 * makes, the copy's) with the app's own keys of the copy on top, as `remap` gives them. With a
 * function: what it gives, the account's language and zone kept.
 */
export function importedPrefs(model, { copy, current = null, created = false, ids = () => null }) {
  const parse = (value) => {
    if (value !== null && typeof value === 'object') return value;
    try { return JSON.parse(value || '{}'); } catch { return {}; }
  };
  if (model.ownPrefs) {
    // Of the one row, only the app's own keys change: the rest is another module's, the host's or
    // the whole account's, as it is here.
    const read = (value) => { const parsed = parse(value); return isObject(parsed) ? parsed : {}; };
    const theirs = read(copy);
    const here = created ? null : read(current);
    const made = model.remap ? model.remap(theirs, { ids, current: here, created }) : theirs;
    const own = typeof made === 'string' ? read(made) : isObject(made) ? made : {};
    const prefs = { ...(here ?? theirs) };
    for (const key of model.ownPrefs) if (Object.hasOwn(own, key)) prefs[key] = own[key];
    return JSON.stringify(prefs);
  }
  if (!model.prefs) return null;
  const here = created ? null : parse(current);
  const made = model.prefs(parse(copy), { ids, current: here, created });
  const text = typeof made === 'string' ? made : JSON.stringify(made ?? {});
  return created ? text : JSON.stringify(keepAccountPrefs(parse(text), here));
}

/** A declaration's `planLimit`, checked: { feature, count }, or null. */
function planLimitOf(spec, errors) {
  if (spec == null) return null;
  if (!isObject(spec) || typeof spec.feature !== 'string' || !spec.feature || typeof spec.count !== 'function') {
    errors.push("planLimit: { feature: 'lists.max', count: (userId) => how many they have }");
    return null;
  }
  return { feature: spec.feature, count: spec.count };
}

/** `given` ({ account, install }, or a number for both) over `base`: the install's never under the account's. */
function byWho(given, base) {
  if (given == null) return { ...base };
  if (!isObject(given)) return { account: given, install: given };
  const account = given.account ?? base.account;
  return { account, install: given.install ?? Math.max(base.install, account) };
}

/**
 * A declaration's `limits`, checked: what an import takes, as IMPORT_LIMITS has it. A mistake stops
 * the start: found out when someone's copy doesn't come back, it is late.
 */
function importLimitsOf(spec, errors) {
  if (spec == null) return {};
  if (!isObject(spec)) {
    errors.push('limits: an object, such as { entry: { account: 96 * 1024 * 1024 } }');
    return {};
  }
  const before = errors.length;
  for (const [name, given] of Object.entries(spec)) {
    if (!Object.hasOwn(IMPORT_LIMITS, name)) errors.push(`limits.${name} is not a limit of an import (${Object.keys(IMPORT_LIMITS).join(', ')})`);
    else if (!isObject(given) || !Object.keys(given).length) errors.push(`limits.${name}: { account, install }, or one of them`);
    else {
      for (const [who, value] of Object.entries(given)) {
        if (!Object.hasOwn(IMPORT_LIMITS[name], who)) errors.push(`limits.${name}.${who}: { account, install }, or one of them`);
        else if (!Number.isSafeInteger(value) || value < 1) errors.push(`limits.${name}.${who}: a whole number above zero`);
      }
    }
  }
  if (errors.length > before) return {};
  const entry = byWho(spec.entry, IMPORT_LIMITS.entry);
  const data = byWho(spec.data, IMPORT_LIMITS.data);
  for (const who of ['account', 'install']) {
    if (entry[who] > MAX_ENTRY) errors.push(`limits.entry.${who}: at most ${MAX_ENTRY}, the longest text that can be read`);
    // Raised alone, it would change nothing: the copy would still be refused, for its whole.
    else if (entry[who] > data[who]) errors.push(`limits.entry.${who} (${entry[who]}) is more than limits.data.${who} (${data[who]}), every table's together`);
  }
  return spec;
}

/** The columns of a public page's link (public-page.js): never in a copy (see describeData). */
const PUBLIC_LINK = ['public_token', 'public_since'];

/** A table's `omit` with the columns of a public page's link it has, which no copy carries. */
function withPublicLink(spec, columns) {
  const missing = PUBLIC_LINK.filter((column) => columns.has(column));
  if (!missing.length) return spec;
  if (spec == null) return missing;
  if (Array.isArray(spec)) return [...spec, ...missing.filter((column) => !spec.includes(column))];
  if (isObject(spec)) return { ...Object.fromEntries(missing.map((column) => [column, undefined])), ...spec };
  return spec;
}

/**
 * A declaration's `organizations`, checked: null when organizations don't
 * travel (neither it nor a table that points at them), else
 * { copyKinds, copyRoles, mapOntoOwn: Sets or null for every one }.
 */
function organizationsOf(spec, pointedAt, errors, installRoles) {
  if (spec == null && !pointedAt) return null;
  if (spec != null && !isObject(spec)) {
    errors.push('organizations: an object, such as { copyKinds: [\'family\'] }');
    return null;
  }
  if (installRoles === null) {
    errors.push('organizations needs modules.organizations: the groups, members and plans its copies carry');
  }
  const given = spec || {};
  for (const option of Object.keys(given)) {
    // 0.84.0's `leave` told the app a second time of a hand-over the suite's hook tells it of: gone,
    // loudly, naming what replaces it.
    if (option === 'leave') {
      errors.push("organizations.leave is now the suite's whenMemberRemoved hook (createSuite's onMemberRemoved), which hears a hand-over with reason 'handed_over'");
    } else if (!ORGANIZATION_OPTIONS.includes(option)) errors.push(`organizations.${option} is not an option (${ORGANIZATION_OPTIONS.join(', ')})`);
  }
  const names = (option, pattern, { none = false } = {}) => {
    const value = given[option];
    if (value == null) return null;
    if (!Array.isArray(value) || (!none && !value.length) || !value.every((v) => typeof v === 'string' && pattern.test(v))) {
      errors.push(`organizations.${option}: a list of kinds, such as ['family'],${none ? ' [] for none,' : ''} or left out for every one`);
      return null;
    }
    return new Set(value);
  };
  // `[]`: someone's own copy takes no group; only the whole install's carries them.
  const copyKinds = names('copyKinds', KIND_NAME, { none: true });
  // A misspelt role would carry the group in nobody's copy, without a word.
  let copyRoles = null;
  if (given.copyRoles != null) {
    const value = given.copyRoles;
    const known = Array.isArray(installRoles) ? installRoles : null;
    if (!Array.isArray(value) || !value.length || !value.every((r) => typeof r === 'string' && (known ? known.includes(r) : /^[\w-]{1,40}$/.test(r)))) {
      errors.push(`organizations.copyRoles: some of organizations.roles${known ? ` (${known.join(', ')})` : ''}, such as ['owner', 'admin'], or left out for every member`);
    } else copyRoles = new Set(value);
  }
  let mapOntoOwn = null;
  if (given.mapOntoOwn === true) mapOntoOwn = copyKinds ?? true;
  else if (given.mapOntoOwn != null && given.mapOntoOwn !== false) {
    mapOntoOwn = names('mapOntoOwn', KIND_NAME);
    for (const kind of mapOntoOwn || []) {
      if (copyKinds && !copyKinds.has(kind)) errors.push(`organizations.mapOntoOwn: "${kind}" is not one of organizations.copyKinds`);
    }
  }
  return { copyKinds, copyRoles, mapOntoOwn };
}

/**
 * A table's `owner`, checked: its rows are each an account's or a group's, never both →
 * { user, organization }, the two columns of `refs` that say whose, or null. A row is the
 * account's its user column names; when that column names none (NULL, or 0 where it can't be
 * NULL: no id is 0), it is the group's its organization column names, which must allow NULL.
 * Marks both references `owner`: whose a row is is decided by the pair, not by each of them.
 */
function ownerOf(spec, refs, name, errors) {
  if (spec == null) return null;
  const shape = `${name}.owner: { user: a column of refs that points at users, organization: one that points at organizations }`;
  if (!isObject(spec) || Object.keys(spec).sort().join(',') !== 'organization,user') {
    errors.push(shape);
    return null;
  }
  const user = refs.find((r) => r.column === spec.user && r.target === 'users');
  const group = refs.find((r) => r.column === spec.organization && r.target === 'organizations');
  if (!user || !group) {
    errors.push(shape);
    return null;
  }
  if (group.required) {
    errors.push(`${name}.owner.organization: ${group.column} must allow NULL, as an account's row has no group`);
    return null;
  }
  user.owner = true;
  group.owner = true;
  return { user: user.column, organization: group.column };
}

/** Whose a row of a table with `owner` is: { user } or { organization }, or null when it names nobody. */
function ownerOfRow(table, row) {
  const user = row[table.owner.user];
  if (user != null && user !== 0) return { user };
  const organization = row[table.owner.organization];
  return organization != null ? { organization } : null;
}

/**
 * A table's `omit`, checked: a Map of column → what an import writes (undefined:
 * the column's own default, or NULL; so is `null` in the object form).
 */
function omitOf(spec, { columns, key, refs, file }, name, errors) {
  const omit = new Map();
  if (spec == null) return omit;
  const entries = Array.isArray(spec) ? spec.map((column) => [column, undefined])
    : isObject(spec) ? Object.entries(spec) : null;
  if (!entries) {
    errors.push(`${name}.omit: a list of columns, or { column: what an import writes }`);
    return omit;
  }
  for (const [column, fallback] of entries) {
    const col = typeof column === 'string' ? columns.get(column) : null;
    if (!col) { errors.push(`${name}.omit: "${column}" is not a column`); continue; }
    if (key.some((c) => c.name === column) || refs.some((r) => r.column === column)
      || (file && [file.path, file.name, file.mime, file.size].includes(column))) {
      errors.push(`${name}.omit: ${column} is the key, a reference or a file's: copies can't do without it`);
      continue;
    }
    const plain = fallback === undefined || fallback === null || typeof fallback === 'function'
      || ['string', 'number', 'boolean'].includes(typeof fallback);
    if (!plain) { errors.push(`${name}.omit: what an import writes in ${column} is a plain value or a function`); continue; }
    if (fallback == null && Number(col.notnull) === 1 && col.dflt_value == null) {
      errors.push(`${name}.omit: ${column} is NOT NULL without a default: give it one, or say what an import writes`);
      continue;
    }
    omit.set(column, fallback ?? undefined);
  }
  return omit;
}

/** A declaration's `limits`, checked: a Map of column → most characters, or pattern. */
function limitsOf(spec, columns, name, errors) {
  const limits = new Map();
  for (const [column, limit] of Object.entries(spec || {})) {
    if (!columns.has(column)) errors.push(`${name}.${column}: a limit for a column that isn't there`);
    else if (!(limit instanceof RegExp) && !(Number.isSafeInteger(limit) && limit > 0)) {
      errors.push(`${name}.${column}: a limit is a number of characters or a pattern`);
    } else limits.set(column, limit);
  }
  return limits;
}

/** Text cut to `max` characters, never through the middle of one (an emoji is two). */
function cut(text, max) {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/**
 * A value of a copy within the limit the app gives its column (see
 * describeData), or undefined when it doesn't have the shape the column takes.
 */
function within(value, limit) {
  if (value === null) return value;
  // A pattern is a shape of text: a number or a blob never has it.
  if (limit instanceof RegExp) return typeof value === 'string' && limit.test(value) ? value : undefined;
  if (typeof value !== 'string') return value;
  return cut(value, limit ?? MAX_TEXT);
}

/** A column's type affinity, by SQLite's own rules (sqlite.org/datatype3.html, 3.1). */
function affinityOf(type) {
  const name = String(type || '').toUpperCase();
  if (name.includes('INT')) return 'integer';
  if (/CHAR|CLOB|TEXT/.test(name)) return 'text';
  if (!name || name.includes('BLOB')) return 'blob';
  if (/REAL|FLOA|DOUB/.test(name)) return 'real';
  return 'numeric';
}

/**
 * Whether a value of a copy is one a column of that affinity holds, as the
 * app writes it: text in TEXT, a number in INTEGER and REAL, a blob only where
 * the app keeps blobs. SQLite would take any of them anywhere; a blob of
 * megabytes as a list's name, or a number where the app reads text, would
 * then reach everyone it is shared with.
 */
function fits(value, affinity) {
  if (value === null) return true;
  if (value instanceof Uint8Array) return affinity === 'blob';
  if (affinity === 'text') return typeof value === 'string';
  if (affinity === 'integer' || affinity === 'real') return typeof value === 'number';
  return true;
}

/* ------------------------------- whose rows are ------------------------------- */

/**
 * The rows that go into a copy —or into this install— given which accounts
 * are in it. `rowsOf(name, ids)` gives a table's rows, at least those that can
 * concern the accounts inside (`ids`: per earlier table, the ids kept so far);
 * `inside(userId)` says whether an account is, and `organizations(id)` whether
 * an organization is. Returns the rows kept (copies: optional references
 * pointing outside are emptied) and, with `account`, how many rows that
 * concern that person were left out, per table: what is shared with other
 * people.
 */
export function selectRows(model, rowsOf, inside, { account = null, organizations = () => false } = {}) {
  const kept = new Map();
  const ids = new Map();
  const leftOut = {};
  const where = { ids, inside, organizations, account };
  for (const table of model.tables) {
    const rows = [];
    const keptIds = new Set();
    let left = 0;
    for (const source of rowsOf(table.name, ids)) {
      const row = { ...source };
      const place = placeOf(table, row, where);
      if (place === 'left') left += 1;
      if (place !== 'in') continue;
      rows.push(row);
      if (table.keyed) keptIds.add(row.id);
    }
    kept.set(table.name, rows);
    ids.set(table.name, keptIds);
    if (left) leftOut[table.name] = left;
  }
  for (const table of model.tables) {
    const settle = settling(table, ids);
    if (settle) for (const row of kept.get(table.name)) settle(row);
  }
  return { kept, leftOut };
}

/**
 * Where a row goes: `in` the copy, `left` out of it though it concerns `account` (what is shared with
 * other people), or `out`. `ids`: per earlier table, the ids kept. Empties in `row`, a copy of its
 * own, the optional references that point outside.
 */
function placeOf(table, row, { ids, inside, organizations, account }) {
  let belongs = true;
  let concerns = false;
  for (const ref of table.refs) {
    const value = row[ref.column];
    // A reference to a later table is settled once that table is decided (settling); whose a row
    // of an account or a group is, by the pair (`owner`) after this.
    if (value == null || ref.deferred || ref.owner) continue;
    const isIn = ref.target === 'users' ? inside(value)
      : ref.target === 'organizations' ? organizations(value) : ids.get(ref.target).has(value);
    if (account != null && (ref.target === 'users' ? value === account : isIn && ref.required)) concerns = true;
    if (isIn) continue;
    if (ref.required) belongs = false;
    else row[ref.column] = null;
  }
  if (table.owner) {
    const whose = ownerOfRow(table, row);
    if (whose?.user != null) {
      if (account != null && whose.user === account) concerns = true;
      if (!inside(whose.user)) belongs = false;
      // An account's row that also names a group keeps it only when the group is in the copy.
      else if (row[table.owner.organization] != null && !organizations(row[table.owner.organization])) {
        row[table.owner.organization] = null;
      }
    } else if (whose?.organization == null || !organizations(whose.organization)) belongs = false;
    else if (account != null) concerns = true;
  }
  return belongs ? 'in' : concerns ? 'left' : 'out';
}

/**
 * What empties in a row the references to a later table, or to its own, that point at a row not
 * kept; null for a table with none. `ids` has every table's by then.
 */
function settling(table, ids) {
  const refs = table.refs.filter((r) => r.deferred);
  return refs.length ? (row) => {
    for (const ref of refs) if (row[ref.column] != null && !ids.get(ref.target).has(row[ref.column])) row[ref.column] = null;
  } : null;
}

/**
 * Per account, how many rows of each table are theirs alone: what "replace"
 * would empty. A group's rows are the one member's of a group with only one
 * (`soleMember(organizationId)` → their id, or null).
 */
export function ownership(model, rowsOf, { soleMember = () => null } = {}) {
  const owners = new Map();
  const counts = new Map();
  for (const table of model.tables) {
    const byId = new Map();
    for (const row of rowsOf(table.name)) {
      let set = null;
      if (table.owner) {
        // A row of an account is theirs; a group's, its one member's when it has only one.
        const whose = ownerOfRow(table, row);
        const sole = whose?.organization != null ? soleMember(whose.organization) : null;
        set = new Set(whose?.user != null ? [whose.user] : sole == null ? [] : [sole]);
      }
      for (const ref of table.refs) {
        if (!ref.required || ref.owner) continue;
        const value = row[ref.column];
        const sole = ref.target === 'organizations' ? soleMember(value) : null;
        const of = ref.target === 'users' ? new Set([value])
          : ref.target === 'organizations' ? new Set(sole == null ? [] : [sole])
            : owners.get(ref.target).get(value) || new Set();
        set = set ? new Set([...set].filter((user) => of.has(user))) : of;
      }
      if (table.keyed) byId.set(row.id, set || new Set());
      for (const user of set || []) {
        const count = counts.get(user) || {};
        count[table.name] = (count[table.name] || 0) + 1;
        counts.set(user, count);
      }
    }
    owners.set(table.name, byId);
  }
  return counts;
}

/** Per table, how many rows a copy that was read brings, the empty ones left out. */
const countsOf = (kept) => Object.fromEntries([...kept].filter(([, rows]) => rows.length).map(([name, rows]) => [name, rows.length]));

/* ------------------------------ values in the file ----------------------------- */

/** Rows looked at, and the characters of JSON they make, between two pauses of an export: a few milliseconds of work. */
const ROWS_AT_ONCE = 2000;
const TEXT_AT_ONCE = MB;

/** How a copy writes rows: compact JSON, a row a line, for whoever opens the file. */
const ROWS_OPEN = '[\n';
const ROWS_NEXT = ',\n';
const ROWS_CLOSE = '\n]';

/**
 * The JSON of rows in a copy: what `JSON.stringify(rows.map(map))` says, a row a line. A slice of
 * rows at a time, letting the process answer others in between: a table of tens of thousands of rows
 * was one long stop. Indented, a row took a quarter more of the bytes an import takes.
 */
export async function jsonOfRows(rows, map = (row) => row) {
  if (!rows.length) return '[]';
  const parts = [];
  for (let i = 0; i < rows.length; i += ROWS_AT_ONCE) {
    if (i) await new Promise((resolve) => { setImmediate(resolve); });
    for (const row of rows.slice(i, i + ROWS_AT_ONCE)) parts.push(JSON.stringify(map(row)));
  }
  return `${ROWS_OPEN}${parts.join(ROWS_NEXT)}${ROWS_CLOSE}`;
}

/** A value as it goes into JSON: blobs (none of the apps has one today) as base64, which comes back only into a BLOB column. */
const toJson = (value) => (value instanceof Uint8Array ? { $blob: Buffer.from(value).toString('base64') } : value);

/** A row as a copy has it, without the columns that never travel (`omit`). */
function rowForCopy(row, omit = new Map()) {
  const out = {};
  for (const [column, value] of Object.entries(row)) if (!omit.has(column)) out[column] = toJson(value);
  return out;
}

/** A value from the file as SQLite takes it, or undefined when it isn't a plain value. */
function fromJson(value) {
  if (value === null || typeof value === 'string') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (isObject(value) && Object.keys(value).length === 1 && typeof value.$blob === 'string') return Buffer.from(value.$blob, 'base64');
  return undefined;
}

const isId = (value) => Number.isSafeInteger(value) && value > 0;
/** Where a grant came from (admin, paddle, stripe…), and how long a payment provider's id may be. */
const SOURCE = /^[a-z0-9_-]{1,40}$/;
const MAX_REF = 200;

/**
 * How many values JSON text can hold at most. Every value but the first comes
 * after a comma, and an object or array opens with a brace or bracket; those
 * inside strings only make the count higher, never lower.
 */
function countValues(bytes) {
  let count = 1;
  for (let i = 0; i < bytes.length; i++) {
    const byte = bytes[i];
    if (byte === 0x2c || byte === 0x7b || byte === 0x5b) count += 1;
  }
  return count;
}

/**
 * A second connection to the database, read-only, for an export to read from while the app's own
 * goes on answering (prepareExportAsync): readerOn(), of its own.
 */
function openReader(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  db.exec('PRAGMA busy_timeout = 5000');
  return readerOn(db);
}

/**
 * What an export reads a connection with: all, get, iterate, exec, columnsOf, close. `iterate` is
 * what the app's database (db.js) doesn't give: a statement of its own, a row at a time, so a big
 * table never sits whole in memory.
 */
function readerOn(db) {
  return {
    all: (sql, ...params) => db.prepare(sql).all(...params),
    get: (sql, ...params) => db.prepare(sql).get(...params),
    iterate: (sql, ...params) => db.prepare(sql).iterate(...params),
    exec: (sql) => db.exec(sql),
    columnsOf: (table) => db.prepare(`PRAGMA table_info("${String(table).replaceAll('"', '""')}")`).all().map((c) => c.name),
    close: () => db.close(),
  };
}

/* -------------------------------- the service ---------------------------------- */

/**
 * An app's `limits` with the install's ceiling on what an import takes over HTTP (config.js
 * `install.importMaxMb`, IMPORT_MAX_MB): what stands before the server may cut a bigger request
 * with a page of its own (Cloudflare, at 100 MB), which said nothing of the size.
 * The lower of the two wins; without one, the app's as they are.
 */
export function withImportCeiling(limits = {}, mb = null) {
  if (!mb) return limits;
  const ceiling = mb * MB;
  const own = limits.upload || {};
  const lower = (value, fallback) => Math.min(Number(value ?? fallback), ceiling);
  return {
    ...limits,
    upload: { ...own, account: lower(own.account, IMPORT_LIMITS.upload.account), install: lower(own.install, IMPORT_LIMITS.upload.install) },
  };
}

/**
 * @param {object} options
 * @param {object} options.database, options.accounts         the suite's
 * @param {object} [options.uploads]      where attachments live (modules.uploads)
 * @param {object} [options.entitlements] to leave attachments out of an import a plan doesn't allow,
 *   and for the plan's limits of someone's own import (describeData, "The plan")
 * @param {Function} [options.storage]    () → the suite's storage (storage.js), asked when an import
 *   is checked: it may be made after this (createSuite's countStorage)
 * @param {object} [options.live]         to tell open tabs to reload after an import
 * @param {object} [options.audit]
 * @param {object} options.app            { id, name, version }
 * @param {string[]} [options.roles]      the install's roles: an unknown one comes in as 'user'
 * @param {string} options.dataDir        pending imports wait in DATA_DIR/imports
 * @param {object} options.declaration    what the app's data is (see describeData)
 * @param {object} [options.limits]       what an import takes (IMPORT_LIMITS, and `pending` and
 *   `unreferenced`), over what the declaration says
 * @param {number} [options.importMaxMb]  the install's ceiling on what an import takes over HTTP (withImportCeiling)
 * @param {string} [options.migrationScope]  where the app's migrations are recorded: `app` on its
 *   own, its id as a module of a host; a copy says how many it had, under `schema.app`
 * @param {(user) => void} [options.onErased]  once someone's data here is erased (a host forgets
 *   the titles its links keep of it)
 * @param {object} [options.organizations]  the suite's (modules.organizations): needed when the
 *   declaration carries organizations
 */
export function createPortability({
  database, accounts, uploads = null, entitlements = null, storage = null, live = null, audit = null, app, roles = ['admin', 'user'],
  baseUrl = null, authProvider = 'local', dataDir, declaration, log = console.log, clock = () => Date.now(),
  limits = {}, importMaxMb = null, migrationScope = 'app', onErased = null, organizations = null,
}) {
  const model = describeData(database, declaration, { organizationRoles: organizations ? organizations.roles : null });
  const groups = model.organizations;

  /**
   * Someone's own import within their plan (describeData, "The plan"), with the rows already in:
   * the storage, the app's `check` (`context` is what it gets), then `planLimit`.
   */
  function checkPlan(user, context) {
    if (model.tables.some((table) => table.file)) (typeof storage === 'function' ? storage() : storage)?.check(user);
    model.check?.(context);
    if (!model.planLimit || !entitlements) return;
    const { feature, count } = model.planLimit;
    const limit = entitlements.limit(user, feature);
    if (limit == null) return;
    const current = count(user.id);
    if (current <= limit) return;
    const { plan } = entitlements.of(user);
    throw new HttpError(402, 'plan_limit', { feature, limit, current, plan: plan.id, plan_name: plan.name });
  }
  const importsDir = path.join(dataDir, 'imports');
  // The app's own limits first, then those of whoever makes this, and the lower of them and the
  // install's ceiling for what comes over HTTP.
  const given = withImportCeiling({ ...model.limits, ...limits }, importMaxMb);
  const max = {
    ...Object.fromEntries(Object.entries(IMPORT_LIMITS).map(([name, base]) => [name, byWho(given[name], base)])),
    // What every account's pending imports may take of the disk together (DATA_DIR/imports): a
    // full disk stops SQLite writing for everyone. The administrator's aren't counted.
    pending: given.pending ?? 2048 * MB,
    // Bytes in a copy that none of its rows refers to (a zip made again, a folder's leftovers): past
    // this, the copy carries padding and is refused.
    unreferenced: given.unreferenced ?? 4 * MB,
  };
  const iso = () => new Date(clock()).toISOString();
  /** A query's rows from `from` (the database, or an export's own reader): one at a time where it can. */
  const rowsFrom = (from, sql, ...params) => (from.iterate ? from.iterate(sql, ...params) : from.all(sql, ...params));
  /** The columns a query asks for: every one, or `columns`. */
  const asked = (columns) => (columns ? columns.map(quote).join(', ') : '*');
  const rowsOfDb = (name, ids, from = database, columns = null) => {
    const table = model.byName.get(name);
    return rowsFrom(from, `SELECT ${asked(columns)} FROM ${quote(name)} ORDER BY ${table.key.map(quote).join(', ')}`);
  };

  /**
   * rowsOf() for selectRows() when the copy is of a few accounts (`userIds`):
   * only the rows that point at one of them, or whose required reference
   * points at a row already kept. Those are all that can belong to the copy
   * or concern it; the rest of the install stays in the database. Reading
   * every table whole made one person's copy cost, in time with the server
   * stopped and in memory, as much as everybody's data.
   */
  const rowsNear = (userIds, organizationIds = [], from = database) => (name, ids, columns = null) => {
    const table = model.byName.get(name);
    const where = [];
    const params = [];
    for (const ref of table.refs) {
      const outer = ref.target === 'users' || ref.target === 'organizations';
      if (ref.deferred || (!outer && !ref.required)) continue;
      where.push(`${quote(ref.column)} IN (SELECT value FROM json_each(?))`);
      params.push(JSON.stringify(ref.target === 'users' ? userIds
        : ref.target === 'organizations' ? organizationIds : [...ids.get(ref.target)]));
    }
    return rowsFrom(from, `SELECT ${asked(columns)} FROM ${quote(name)} WHERE ${where.join(' OR ')}
      ORDER BY ${table.key.map(quote).join(', ')}`, ...params);
  };

  /* ------------------------------ organizations ------------------------------ */

  /** Whether an organization is one whose data this app's copies carry: of its kinds. */
  const ofKind = (organization) => !groups.copyKinds || groups.copyKinds.has(organization.kind);
  const mapsOntoOwn = (kind) => groups.mapOntoOwn === true || Boolean(groups.mapOntoOwn?.has(kind));
  /**
   * The groups someone's own copy carries: those they are in, of the app's kinds, where their
   * role is one that carries it, archived ones too (marked so: what points at them keeps its
   * meaning). With the role and when they joined.
   */
  const groupsOf = (userId, from = database) => (groups ? from.all(`SELECT o.*, m.role, m.joined_at,
      (SELECT COUNT(*) FROM memberships x WHERE x.organization_id = o.id) AS members
    FROM memberships m JOIN organizations o ON o.id = m.organization_id
    WHERE m.user_id = ? ORDER BY o.id`, userId)
    .filter((o) => ofKind(o) && (!groups.copyRoles || groups.copyRoles.has(o.role))) : []);
  /** Of those, the ones nobody else is in: theirs alone, which "replace" and erasing empty. */
  const ownGroups = (userId) => groupsOf(userId).filter((o) => Number(o.members) === 1).map((o) => o.id);
  /** Per group here with one member, of the app's kinds: that member (ownership()). */
  function soleMembers() {
    if (!groups) return () => null;
    const sole = new Map(database.all(`SELECT o.id, o.kind, MIN(m.user_id) AS user_id, COUNT(*) AS members
      FROM organizations o JOIN memberships m ON m.organization_id = o.id
      GROUP BY o.id HAVING COUNT(*) = 1`).filter(ofKind).map((o) => [o.id, o.user_id]));
    return (id) => sole.get(id) ?? null;
  }

  /**
   * What an account owns alone, per table: its own rows and those of the groups only it is in.
   * What "replace" and erasing empty; a group it shares keeps its rows.
   */
  const ownedBy = (userId) => {
    const own = ownGroups(userId);
    const set = new Set(own);
    return selectRows(model, rowsNear([userId], own), (id) => id === userId, { organizations: (id) => set.has(id) }).kept;
  };

  /**
   * Whose open tabs must reload when an account's data here goes (erasing it, "replace"): the
   * account, everyone its rows point at or are pointed at by (whom its lists are shared with, who
   * added a task to them), the people whose rows theirs hang from (who shared a list with it, whose
   * list it has a task in), and the other members of its groups. Read before anything is handed
   * over or deleted. Telling everyone connected made every tab of every person reload all it shows
   * for one person's erase. → Set of user ids.
   */
  function peopleNear(userId) {
    const people = new Set([Number(userId)]);
    const mine = groupsOf(userId).map((o) => o.id);
    const inMine = new Set(mine);
    if (mine.length) {
      for (const row of database.all(`SELECT DISTINCT user_id FROM memberships
        WHERE organization_id IN (SELECT value FROM json_each(?))`, JSON.stringify(mine))) people.add(Number(row.user_id));
    }
    const above = new Map();
    const near = rowsNear([userId], mine);
    selectRows(model, (name, ids) => {
      const rows = near(name, ids);
      const table = model.byName.get(name);
      for (const row of rows) {
        for (const ref of table.refs) {
          const value = row[ref.column];
          if (value == null || (ref.owner && value === 0)) continue;
          if (ref.target === 'users') people.add(Number(value));
          else if (ref.target !== 'organizations') {
            if (!above.has(ref.target)) above.set(ref.target, new Set());
            above.get(ref.target).add(value);
          }
        }
      }
      return rows;
    }, (id) => id === userId, { organizations: (id) => inMine.has(id) });
    // One step up: whose are the rows theirs hang from.
    for (const [name, ids] of above) {
      const columns = model.byName.get(name).refs.filter((ref) => ref.target === 'users').map((ref) => quote(ref.column));
      if (!columns.length) continue;
      for (const row of database.all(`SELECT ${columns.join(', ')} FROM ${quote(name)} WHERE id IN (SELECT value FROM json_each(?))`,
        JSON.stringify([...ids]))) {
        for (const value of Object.values(row)) if (value != null) people.add(Number(value));
      }
    }
    return people;
  }

  /**
   * Who reloads after someone's own import: they, `near` (peopleNear before "replace"), and with
   * `result` (a group others are in changed) every member of the groups the copy went into or
   * they were taken out of. → Set of user ids.
   */
  function audienceOf(user, near, result) {
    const people = new Set([Number(user.id), ...near]);
    const touched = result ? [...(result.organizations || []).map((o) => o.organization_id),
      ...(result.handed_over || []).map((o) => o.organization_id)].filter((id) => id != null) : [];
    if (touched.length) {
      for (const row of database.all(`SELECT DISTINCT user_id FROM memberships
        WHERE organization_id IN (SELECT value FROM json_each(?))`, JSON.stringify(touched))) people.add(Number(row.user_id));
    }
    return people;
  }

  /**
   * Before "replace" empties an account: each group in its copy that others share is handed over
   * (`organizations.handOver()`: an heir when it was the last owner, the app told once through
   * `whenMemberRemoved`, and the membership goes). Inside the caller's transaction. → the groups
   * left, { id, name, kind, heir }.
   */
  function handOverGroups(userId) {
    const left = [];
    for (const group of groupsOf(userId).filter((o) => Number(o.members) > 1)) {
      const heir = organizations.handOver(group.id, userId);
      left.push({ id: group.id, name: group.name, kind: group.kind, heir });
    }
    return left;
  }

  /**
   * Deletes what an account owns alone, inside the caller's transaction, and
   * adds its files to `files` for the caller to remove once committed.
   * → rows deleted per table.
   */
  function emptyAccount(userId, files) {
    const counts = {};
    const owned = ownedBy(userId);
    for (const table of [...model.tables].reverse()) {
      const rows = owned.get(table.name);
      if (!rows.length) continue;
      if (table.file) files.push(...rows.map((r) => r[table.file.path]));
      const where = table.key.map((c) => `${quote(c)} = ?`).join(' AND ');
      const remove = database.db.prepare(`DELETE FROM ${quote(table.name)} WHERE ${where}`);
      for (const row of rows) remove.run(...table.key.map((c) => row[c]));
      counts[table.name] = (counts[table.name] || 0) + rows.length;
    }
    return counts;
  }

  /**
   * Someone erases their own data here and keeps the account (Settings → Your
   * data). First the app hands over what others share with them
   * (`declaration.handOver`: a shared list passes to one of the people it is
   * shared with), then goes exactly what "replace" empties —what their own
   * copy would take, but a group's rows only where nobody else is in it—, and
   * its files once committed. A group they share keeps its rows and them as a
   * member, and a group of theirs alone keeps its organization and plan.
   * They and whoever shared something with them resync (peopleNear): a list handed over has a new
   * owner. → { erased: { table: n } }
   */
  function erase(user, { req = null } = {}) {
    const release = begin(`user:${user.id}`);
    try {
      const files = [];
      let near = null;
      const erased = database.tx(() => {
        near = peopleNear(user.id);
        declaration.handOver?.(user.id);
        return emptyAccount(user.id, files);
      });
      for (const file of files) uploads?.remove(file);
      audit?.record({
        action: 'data.erase', actor: user, req,
        meta: { rows: Object.values(erased).reduce((a, b) => a + b, 0), files: files.length },
      });
      // Who shared something with them, and they: a list handed over has a new owner.
      live?.publish({ audience: [...near], event: 'resync', data: {} });
      // What else keeps something of it (a host's links): told once it is gone.
      try { onErased?.(user); } catch (error) { log(`[${app.id}] after erasing user ${user.id}: ${error?.stack || error}`); }
      return { erased };
    } finally {
      release();
    }
  }

  /**
   * Who this install is, for the copies of the whole of it: a random id kept in the database,
   * made the first time it is asked for. Someone's own copy never carries it, so nobody who isn't
   * the administrator of the install it names can write a copy that does.
   *
   * A whole install's copy also names its export run (`source.export`): one random id per run,
   * shared by every module of a host exported in it (`prepareExport({ run })`, the admin export's
   * `?run=`, the command line's `--run`). An install is brought here by one run only: its other
   * modules' copies of that run find the groups the first made (`originKey`, which keeps the run)
   * and add only their own rows; a copy of another run is refused before anything is written
   * (409 `import_install_again`). A copy taken later is never merged into what an earlier one
   * made: who left, a plan revoked, an end a copy says, would come back. Moving again is moving
   * into a fresh install.
   */
  function installId() {
    let id = database.getMeta('suite.install_id');
    if (!id) {
      id = randomToken(18);
      database.setMeta('suite.install_id', id);
    }
    return id;
  }
  /** Where a group a whole install's import made came from: that install's id and its id there → { id here, run }. */
  const originKey = (install, organizationId) => `suite.organization_origin:${install}:${organizationId}`;
  /** Which export run of an install was brought here (the only one that may be). */
  const installKey = (install) => `suite.install_import:${install}`;
  /**
   * Where an account of that install went here, as the first module's copy of the run took it: the
   * others' copies of the run put theirs into the same account, even one without an email (otherwise
   * four modules would make admin2…admin5 and give a plan four times).
   */
  const userOriginKey = (install, userId) => `suite.user_origin:${install}:${userId}`;
  /** The install a whole install's copy says it is from, when it says one the suite would write. */
  const sourceInstall = (manifest) => (manifest.scope === 'install' && typeof manifest.source?.install === 'string'
    && TOKEN.test(manifest.source.install) ? manifest.source.install : null);
  /**
   * The export run a whole install's copy says it is of. A copy that names none (written by hand)
   * is a run of its own: nothing else is ever of it.
   */
  const sourceRun = (manifest) => (typeof manifest.source?.export === 'string' && TOKEN.test(manifest.source.export)
    ? manifest.source.export : `copy:${manifest.id}`);
  /**
   * Refuses a whole install's copy of an install another export run brought here already, before
   * anything is written: a later copy merged into the groups an earlier one made would bring back
   * who left them and plans revoked since, and take a file's word for a plan's end.
   */
  function checkInstallAgain(manifest) {
    const from = sourceInstall(manifest);
    if (!from) return;
    const run = database.getMeta(installKey(from));
    if (run != null && run !== sourceRun(manifest)) throw conflict('import_install_again');
  }
  /** Whether another module's copy of this same run came first: then only this module's rows come. */
  const sameRunHere = (manifest) => {
    const from = sourceInstall(manifest);
    return Boolean(from) && database.getMeta(installKey(from)) === sourceRun(manifest);
  };

  /** The versions of this database's schema, the app's and the suite's. */
  function schemaVersions() {
    const rows = database.all('SELECT scope, MAX(version) AS version FROM schema_migrations GROUP BY scope');
    const of = (scope) => rows.find((r) => r.scope === scope)?.version ?? 0;
    return { app: of(migrationScope), suite: of('suite') };
  }

  /* ---------------------------------- busy ---------------------------------- */

  // Exports and imports are heavy and rare: one at a time per account, and one for the install.
  const running = new Set();
  function begin(key) {
    if (running.has(key) || running.size >= 3) throw conflict('data_busy');
    running.add(key);
    return () => running.delete(key);
  }

  /* --------------------------------- export --------------------------------- */

  /**
   * Gathers a copy and returns what to write it with. Everything is read now,
   * in one read transaction: nothing else runs on this connection meanwhile,
   * and a script writing from another process can't slip in halfway. What is
   * kept of it until it is written is each table already deflated
   * (packingTables), never its rows. The attachments are read while writing;
   * one gone by then is counted as missing in the manifest instead of
   * breaking the copy.
   *
   * @param {object} options
   * @param {'account'|'install'} options.scope
   * @param {number} [options.userId]   whose, for an account's copy
   */
  function prepareExport(options) {
    const steps = exporting(options, readerOn(database.db), { transaction: true });
    try {
      let step = steps.next();
      while (!step.done) step = steps.next(step.value ? deflateSliceSync(step.value) : undefined);
      return step.value;
    } finally {
      // Cut halfway, it still ends its transaction.
      steps.return();
    }
  }

  /**
   * prepareExport() that lets the process answer everyone else while it reads: table by table, and
   * every few thousand rows, on a second connection of its own, read-only, in a read transaction of
   * its own (WAL: the copy is of one moment, whatever is written meanwhile). On the app's own
   * connection, a request coming in between would have run inside the export's transaction.
   * Exporting the whole install stopped everyone for over a second, and a big account's for a
   * quarter of one. Without a file to open a second connection on
   * (`:memory:`), it reads at once, as prepareExport() does.
   */
  async function prepareExportAsync(options) {
    const file = database.path;
    let reader = null;
    try {
      reader = file && file !== ':memory:' ? openReader(file) : null;
    } catch (err) {
      log(`[data] an export reads at once: no second connection (${err.message})`);
    }
    if (!reader) return prepareExport(options);
    try {
      reader.exec('BEGIN');
      const steps = exporting(options, reader, { transaction: false });
      let step = steps.next();
      while (!step.done) {
        step = steps.next(await (step.value ? deflateSlice(step.value) : new Promise((resolve) => { setImmediate(resolve); })));
      }
      return step.value;
    } finally {
      try { reader.exec('COMMIT'); } catch { /* a read transaction: nothing to keep */ }
      reader.close();
    }
  }

  /**
   * The rows of a copy, every table's deflated as it is read: of the rows nothing stays, only the ids
   * of those kept where another table points at them, and the paths of the files. A copy of the
   * whole install that held its rows, and then each table's JSON, took ten times the size of the
   * database in memory. `rowsOf(name, ids, columns)` gives a table's rows and `where` says whose are in
   * (placeOf). It yields a slice's bytes, to be given them deflated (zip.js deflatedEntry), or nothing,
   * between two slices of work, so whoever drives it can let the process answer others.
   * → { entries, counts, leftOut, files }, each by table.
   */
  function* packingTables(rowsOf, where) {
    const ids = new Map();
    const pointedAt = new Set(model.tables.flatMap((table) => table.refs.map((ref) => ref.target)));
    const packed = new Map();
    /** The ids kept of a table whose rows wait for a later one's: read before them, and only what says whose they are. */
    function* idsOf(table) {
      const columns = [...new Set([...table.key, ...table.refs.map((ref) => ref.column)])];
      let seen = 0;
      for (const source of rowsOf(table.name, ids, columns)) {
        if (placeOf(table, { ...source }, where) === 'in') ids.get(table.name).add(source.id);
        if (++seen % ROWS_AT_ONCE === 0) yield;
      }
    }
    function* pack(table, { keepIds }) {
      const settle = settling(table, ids);
      const entry = deflatedEntry();
      const files = [];
      let count = 0;
      let left = 0;
      let seen = 0;
      let text = '';
      for (const source of rowsOf(table.name, ids)) {
        const row = { ...source };
        const place = placeOf(table, row, where);
        if (place === 'left') left += 1;
        if (place === 'in') {
          settle?.(row);
          text += `${count ? ROWS_NEXT : ROWS_OPEN}${JSON.stringify(rowForCopy(row, table.omit))}`;
          count += 1;
          if (keepIds) ids.get(table.name).add(row.id);
          if (table.file) files.push(row[table.file.path]);
        }
        if (++seen % ROWS_AT_ONCE && text.length < TEXT_AT_ONCE) continue;
        if (text) {
          const bytes = Buffer.from(text, 'utf8');
          text = '';
          entry.push(bytes, yield bytes);
        } else yield;
      }
      if (count) {
        const bytes = Buffer.from(`${text}${ROWS_CLOSE}`, 'utf8');
        entry.push(bytes, yield bytes);
      }
      packed.set(table.name, { entry, count, left, files });
    }
    const waiting = [];
    where = { ...where, ids };
    for (const table of model.tables) {
      const keepIds = table.keyed && pointedAt.has(table.name);
      ids.set(table.name, new Set());
      if (table.refs.some((ref) => ref.deferred)) {
        if (keepIds) yield* idsOf(table);
        waiting.push(table);
      } else yield* pack(table, { keepIds });
      yield;
    }
    for (const table of waiting) yield* pack(table, { keepIds: false });
    // In the order declared, whatever order they were read in.
    const each = (value) => Object.fromEntries(model.tables.map((table) => [table.name, value(packed.get(table.name))]).filter(([, v]) => v));
    return {
      entries: each((p) => (p.count ? p.entry : null)), counts: each((p) => p.count), leftOut: each((p) => p.left), files: each((p) => p.files),
    };
  }

  /**
   * What an export reads, one step at a time (it yields between them, and asks for each slice of
   * a table deflated: packingTables): with `from` on the app's connection and `transaction`, in one
   * read transaction of it (prepareExport); with a reader of its own, in that reader's
   * (prepareExportAsync).
   */
  function* exporting({ scope, userId = null, run = null }, from, { transaction }) {
    if (!['account', 'install'].includes(scope)) throw new Error(`export: unknown scope ${scope}`);
    const userSql = `SELECT ${model.userColumns.map(quote).join(', ')} FROM users`;
    let users;
    let tables;
    let grants = [];
    let billing = null;
    // With organizations: the groups, their memberships, and (whole install) the invitations waiting.
    let orgs = [];
    let memberships = [];
    let invitations = [];
    let suppressions = [];
    const versions = schemaVersions();
    // Asked before the read transaction: the first time, it is written.
    // With organizations or without (Work has none): a host's modules are brought in one run.
    const install = scope === 'install' ? installId() : null;
    // The run it is of: the caller's, when its other modules are exported with it; else its own.
    const exportRun = install ? (typeof run === 'string' && TOKEN.test(run) ? run : randomToken(18)) : null;
    if (transaction) database.exec('BEGIN');
    try {
      users = scope === 'install' ? from.all(`${userSql} ORDER BY id`) : [from.get(`${userSql} WHERE id = ?`, userId)].filter(Boolean);
      if (!users.length) throw notFound('user_not_found');
      yield;
      if (groups && scope === 'install') {
        // Every group, the archived too (what points at them keeps its meaning), with every member.
        orgs = from.all(`SELECT ${ORGANIZATION_COLUMNS.map(quote).join(', ')} FROM organizations ORDER BY id`);
        memberships = from.all(`SELECT ${MEMBERSHIP_COLUMNS.map(quote).join(', ')} FROM memberships
          ORDER BY organization_id, joined_at, user_id`);
        // The links people were sent still open the group after the move: only their hash travels,
        // as it is kept here, in the administrator's copy. Used, revoked and expired ones are history.
        invitations = from.all(`SELECT ${INVITATION_COLUMNS.map(quote).join(', ')} FROM invitations
          WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY id`, iso());
      } else if (groups) {
        // Someone's own: their groups and their own membership in each, never the other members.
        const mine = groupsOf(userId, from);
        orgs = mine.map((o) => Object.fromEntries(ORGANIZATION_COLUMNS.map((c) => [c, o[c] ?? null])));
        memberships = mine.map((o) => ({ organization_id: o.id, user_id: userId, role: o.role, invited_by: null, joined_at: o.joined_at }));
      }
      const orgIds = new Set(orgs.map((o) => o.id));
      const inside = scope === 'install' ? () => true : (id) => id === userId;
      yield;
      tables = yield* packingTables(
        scope === 'install' ? (name, ids, columns) => rowsOfDb(name, ids, from, columns) : rowsNear([userId], [...orgIds], from),
        { inside, organizations: (id) => orgIds.has(id), account: scope === 'account' ? userId : null });
      if (scope === 'install' && from.columnsOf('entitlement_grants').length) {
        // Every source, not only the administrator's: a paid plan moves with its account,
        // which the new install numbers anew.
        grants = from.all(`SELECT subject_id, plan, feature, value, quantity, source, external_ref, starts_at, ends_at,
          created_at, note FROM entitlement_grants WHERE subject_type = 'user' AND revoked_at IS NULL ORDER BY id`);
        // And a group's (a trial, a family's Pro), each saying so: a grant without a type is an account's.
        if (groups) {
          grants.push(...from.all(`SELECT 'organization' AS subject_type, subject_id, plan, feature, value, quantity, source,
            external_ref, starts_at, ends_at, created_at, note FROM entitlement_grants
            WHERE subject_type = 'organization' AND revoked_at IS NULL ORDER BY id`).filter((g) => orgIds.has(g.subject_id)));
        }
      }
      // Whoever asked for no more invitations by email still wants none after a move.
      if (scope === 'install' && from.columnsOf('mail_suppressions').length) {
        suppressions = from.all('SELECT email, created_at FROM mail_suppressions ORDER BY email');
      }
      yield;
      if (scope === 'install' && from.columnsOf('billing_customers').length) {
        const refunded = from.columnsOf('billing_subscriptions').includes('refunded_until');
        billing = {
          customers: from.all(`SELECT subject_id, provider, customer_id, created_at FROM billing_customers
            WHERE subject_type = 'user' ORDER BY subject_id`),
          subscriptions: from.all(`SELECT subject_id, provider, ref, product, status, quantity, period_end, occurred_at,
            updated_at${refunded ? ', refunded_until' : ''} FROM billing_subscriptions WHERE subject_type = 'user' ORDER BY updated_at`),
        };
        // Who pays for a group, so that its renewals still find it under its new id.
        if (groups) {
          billing.customers.push(...from.all(`SELECT 'organization' AS subject_type, subject_id, provider, customer_id,
            created_at FROM billing_customers WHERE subject_type = 'organization' ORDER BY subject_id`).filter((c) => orgIds.has(c.subject_id)));
          billing.subscriptions.push(...from.all(`SELECT 'organization' AS subject_type, subject_id, provider, ref, product,
            status, quantity, period_end, occurred_at, updated_at${refunded ? ', refunded_until' : ''} FROM billing_subscriptions
            WHERE subject_type = 'organization' ORDER BY updated_at`).filter((s) => orgIds.has(s.subject_id)));
        }
        if (!billing.customers.length && !billing.subscriptions.length) billing = null;
      }
    } finally {
      if (transaction) database.exec('COMMIT');
    }
    const id = randomToken(18);
    const createdAt = iso();
    const account = scope === 'account' ? users[0] : null;

    async function write(output) {
      const zip = createZipWriter(output, { now: () => new Date(clock()) });
      await zip.add('data/users.json', await jsonOfRows(users, (u) => rowForCopy(u)));
      if (orgs.length) {
        await zip.add('data/organizations.json', await jsonOfRows(orgs));
        await zip.add('data/memberships.json', await jsonOfRows(memberships));
      }
      for (const [name, entry] of Object.entries(tables.entries)) await zip.add(`data/${name}.json`, entry);
      if (grants.length) await zip.add('suite/grants.json', await jsonOfRows(grants));
      if (billing) await zip.add('suite/billing.json', JSON.stringify(billing));
      if (invitations.length) await zip.add('suite/invitations.json', await jsonOfRows(invitations));
      if (suppressions.length) await zip.add('suite/mail-suppressions.json', await jsonOfRows(suppressions));
      const files = { count: 0, bytes: 0, missing: 0 };
      const added = new Set();
      for (const table of model.tables.filter((t) => t.file)) {
        for (const stored of tables.files[table.name]) {
          if (added.has(stored)) continue;
          // Only the plain relative paths uploads.js makes: anything else can't be named in a zip.
          const plain = typeof stored === 'string' && !stored.startsWith('/') && !stored.split(/[\\/]/).includes('..');
          const absolute = plain ? uploads?.resolve(stored) : null;
          let bytes = null;
          try { bytes = absolute ? await fs.promises.readFile(absolute) : null; } catch { bytes = null; }
          if (!bytes) { files.missing += 1; continue; }
          await zip.add(`files/${stored}`, bytes, { compress: false });
          added.add(stored);
          files.count += 1;
          files.bytes += bytes.length;
        }
      }
      const manifest = {
        format: EXPORT_FORMAT,
        version: EXPORT_VERSION,
        id,
        created_at: createdAt,
        scope,
        app: { id: app.id, name: app.name, version: app.version || null },
        schema: versions,
        source: { base_url: baseUrl, auth: authProvider, ...(install ? { install, export: exportRun } : {}) },
        ...(account ? { account: { id: account.id, username: account.username, display_name: account.display_name, email: account.email ?? null } } : {}),
        users: users.length,
        ...(orgs.length ? { organizations: orgs.length } : {}),
        tables: tables.counts,
        files,
        ...(scope === 'account' ? { left_out: tables.leftOut } : {}),
      };
      // Last, so what it says about the attachments is what really went in; indented, for whoever opens it.
      await zip.add('manifest.json', JSON.stringify(manifest, null, 1));
      await zip.finish();
      return manifest;
    }

    const day = createdAt.slice(0, 10);
    return {
      filename: `${app.id}-${account ? account.username : 'install'}-${day}.zip`,
      counts: { users: users.length, ...tables.counts },
      // For the other modules of a host exported in the same run (`prepareExport({ run })`).
      ...(exportRun ? { run: exportRun } : {}),
      write,
    };
  }

  /* ------------------------------ reading a copy ------------------------------ */

  function checkManifest(manifest) {
    if (!isObject(manifest) || manifest.format !== EXPORT_FORMAT || !Number.isInteger(manifest.version)
      || typeof manifest.id !== 'string' || !TOKEN.test(manifest.id) || !['account', 'install'].includes(manifest.scope)) {
      throw badRequest('import_not_export');
    }
    if (manifest.version > EXPORT_VERSION) throw conflict('import_newer_version');
    if (manifest.app?.id !== app.id) {
      throw badRequest('import_other_app', { app: String(manifest.app?.name || manifest.app?.id || '?').slice(0, 60) });
    }
    const there = isObject(manifest.schema) ? manifest.schema : {};
    if (!Number.isInteger(there.app) || !Number.isInteger(there.suite)) throw badRequest('import_not_export');
    // An older copy comes in when every column it has is still here (checked table by table);
    // a newer one may hold what this version can't keep.
    const here = schemaVersions();
    if (there.app > here.app || there.suite > here.suite) throw conflict('import_newer_version');
  }

  function checkRows(table, rows) {
    if (!Array.isArray(rows)) throw invalidData(table.name);
    const seen = new Set();
    return rows.map((raw) => {
      if (!isObject(raw)) throw invalidData(table.name);
      const row = {};
      for (const [column, value] of Object.entries(raw)) {
        if (table.dropped.has(column)) continue;
        if (!table.columns.has(column)) throw invalidData(table.name, { column });
        // What never travels doesn't come in either: a copy made before it was omitted, or one written by hand.
        if (table.omit.has(column)) continue;
        const clean = fromJson(value);
        if (clean === undefined || !fits(clean, table.types.get(column))) throw invalidData(table.name, { column });
        const kept = within(clean, table.limits.get(column));
        if (kept !== undefined) row[column] = kept;
      }
      if (table.keyed) {
        if (!isId(row.id) || seen.has(row.id)) throw invalidData(table.name, { column: 'id' });
        seen.add(row.id);
      }
      for (const ref of table.refs) {
        const value = row[ref.column];
        if (value != null && !isId(value) && !(ref.owner && ref.target === 'users' && value === 0)) {
          throw invalidData(table.name, { column: ref.column });
        }
      }
      if (table.file && (typeof row[table.file.path] !== 'string' || !row[table.file.path])) {
        throw invalidData(table.name, { column: table.file.path });
      }
      return row;
    });
  }

  function checkUsers(rows) {
    if (!Array.isArray(rows)) throw invalidData('users');
    const allowed = new Set(model.userColumns);
    const seen = new Set();
    return rows.map((raw) => {
      if (!isObject(raw)) throw invalidData('users');
      const user = {};
      for (const [column, value] of Object.entries(raw)) {
        // A column this install doesn't have (an older app, a newer suite) is left out, never written.
        if (!allowed.has(column)) continue;
        const clean = fromJson(value);
        if (clean === undefined || clean instanceof Buffer) throw invalidData('users', { column });
        user[column] = clean;
      }
      if (!isId(user.id) || seen.has(user.id)) throw invalidData('users', { column: 'id' });
      if (typeof user.username !== 'string' || !user.username.trim()) throw invalidData('users', { column: 'username' });
      for (const text of ['display_name', 'email', 'role', 'locale', 'theme', 'prefs', 'created_at', 'disabled_at', 'email_verified_at',
        'delete_after', 'terms_accepted_at', 'terms_version']) {
        if (user[text] != null && typeof user[text] !== 'string') throw invalidData('users', { column: text });
      }
      // The account's row is read whole on every request it makes: what comes in
      // here must stay the size the app's own screens would ever write.
      if (user.prefs != null && user.prefs.length > MAX_PREFS) throw invalidData('users', { column: 'prefs' });
      for (const column of model.appColumns) {
        if (typeof user[column] === 'string' && user[column].length > MAX_USER_VALUE) throw invalidData('users', { column });
        if (model.userLimits.has(column)) {
          const kept = within(user[column], model.userLimits.get(column));
          if (kept === undefined) delete user[column];
          else user[column] = kept;
        }
      }
      seen.add(user.id);
      return user;
    });
  }

  /** Whose a grant or a payment is: an account's, unless it says an organization's (copies before 0.84 never do). */
  const subjectOf = (raw, table) => {
    const type = raw.subject_type ?? 'user';
    if (type !== 'user' && type !== 'organization') throw invalidData(table, { column: 'subject_type' });
    return type;
  };

  function checkGrants(rows) {
    if (!Array.isArray(rows)) throw invalidData('grants');
    return rows.map((raw) => {
      if (!isObject(raw) || !isId(raw.subject_id)) throw invalidData('grants');
      const grant = { subject_type: subjectOf(raw, 'grants') };
      for (const column of ['subject_id', 'plan', 'feature', 'value', 'quantity', 'source', 'external_ref', 'starts_at', 'ends_at', 'created_at', 'note']) {
        const clean = fromJson(raw[column] ?? null);
        if (clean === undefined || clean instanceof Buffer) throw invalidData('grants', { column });
        grant[column] = clean;
      }
      if ((grant.plan == null) === (grant.feature == null)) throw invalidData('grants');
      // Copies made before suite-core 0.38 only carried the administrator's, without saying so.
      grant.source ??= 'admin';
      if (!SOURCE.test(String(grant.source))) throw invalidData('grants', { column: 'source' });
      if (grant.external_ref != null && (typeof grant.external_ref !== 'string' || grant.external_ref.length > MAX_REF)) {
        throw invalidData('grants', { column: 'external_ref' });
      }
      return grant;
    });
  }

  /** suite/mail-suppressions.json: addresses (plain text, bounded) with when they asked. */
  function checkSuppressions(rows) {
    if (!Array.isArray(rows)) throw invalidData('mail_suppressions');
    return rows.map((raw) => {
      const email = isObject(raw) ? raw.email : null;
      if (typeof email !== 'string' || !email.trim() || email.length > 320) throw invalidData('mail_suppressions', { column: 'email' });
      const createdAt = raw.created_at == null ? null : String(raw.created_at).slice(0, 40);
      return { email: email.trim().toLowerCase(), created_at: createdAt };
    });
  }

  /** suite/billing.json: plain rows, every id a provider's and every account one of the copy. */
  function checkBilling(raw) {
    if (raw == null) return { customers: [], subscriptions: [] };
    if (!isObject(raw) || !Array.isArray(raw.customers ?? []) || !Array.isArray(raw.subscriptions ?? [])) throw invalidData('billing');
    const text = (value, max, column, { optional = false } = {}) => {
      if (value == null && optional) return null;
      if (typeof value !== 'string' || !value || value.length > max) throw invalidData('billing', { column });
      return value;
    };
    const owner = (row) => {
      if (!isObject(row) || !isId(row.subject_id)) throw invalidData('billing', { column: 'subject_id' });
      if (!SOURCE.test(String(row.provider))) throw invalidData('billing', { column: 'provider' });
    };
    const customers = (raw.customers ?? []).map((row) => {
      owner(row);
      return {
        subject_type: subjectOf(row, 'billing'),
        subject_id: row.subject_id, provider: row.provider, customer_id: text(row.customer_id, MAX_REF, 'customer_id'),
        created_at: text(row.created_at, 40, 'created_at', { optional: true }),
      };
    });
    const subscriptions = (raw.subscriptions ?? []).map((row) => {
      owner(row);
      if (row.quantity != null && !Number.isSafeInteger(row.quantity)) throw invalidData('billing', { column: 'quantity' });
      return {
        subject_type: subjectOf(row, 'billing'),
        subject_id: row.subject_id, provider: row.provider, ref: text(row.ref, MAX_REF, 'ref'),
        product: text(row.product, 40, 'product'), status: text(row.status, 40, 'status'), quantity: row.quantity ?? null,
        period_end: text(row.period_end, 40, 'period_end', { optional: true }),
        occurred_at: text(row.occurred_at, 40, 'occurred_at'), updated_at: text(row.updated_at, 40, 'updated_at'),
        refunded_until: text(row.refunded_until, 40, 'refunded_until', { optional: true }),
      };
    });
    return { customers, subscriptions };
  }

  /** A date of the file, as the suite writes them, or the fallback. */
  const dateOf = (value, fallback = null) => (typeof value === 'string' && value.length <= 40 && !Number.isNaN(Date.parse(value))
    ? value : fallback);
  /** A JSON object kept as text (settings, branding), or '{}': it is read on every request of the group. */
  const objectText = (value) => {
    if (typeof value !== 'string' || value.length > MAX_PREFS) return '{}';
    try { return isObject(JSON.parse(value)) ? value : '{}'; } catch { return '{}'; }
  };

  /**
   * A group's kind as a copy has it: one written by the rule (KIND_NAME), else none. Never a reason
   * to refuse the copy —a group made before the rule held may have one an install wrote—, and
   * never turned into another valid kind: "Family" made "family" would join a group to a kind it
   * never was.
   */
  const kindOf = (value) => (typeof value === 'string' && KIND_NAME.test(value) ? value : null);

  /** data/organizations.json: the groups, each with a name; ids only inside the file. */
  function checkOrganizations(rows) {
    if (!Array.isArray(rows)) throw invalidData('organizations');
    const seen = new Set();
    return rows.map((raw) => {
      if (!isObject(raw) || !isId(raw.id) || seen.has(raw.id)) throw invalidData('organizations', { column: 'id' });
      seen.add(raw.id);
      const name = typeof raw.name === 'string' ? cut(raw.name.trim(), 80) : '';
      if (!name) throw invalidData('organizations', { column: 'name' });
      return {
        id: raw.id, name, kind: kindOf(raw.kind),
        slug: typeof raw.slug === 'string' && SLUG.test(raw.slug) ? raw.slug : null,
        settings: objectText(raw.settings), branding: objectText(raw.branding),
        created_at: dateOf(raw.created_at), archived_at: dateOf(raw.archived_at),
      };
    });
  }

  /** data/memberships.json: who is in which group of the file, and with what role. */
  function checkMemberships(rows, organizationsIn, usersIn) {
    if (!Array.isArray(rows)) throw invalidData('memberships');
    const seen = new Set();
    const kept = [];
    for (const raw of rows) {
      if (!isObject(raw) || !isId(raw.organization_id) || !isId(raw.user_id)) throw invalidData('memberships');
      if (typeof raw.role !== 'string' || !/^[\w-]{1,40}$/.test(raw.role)) throw invalidData('memberships', { column: 'role' });
      if (raw.invited_by != null && !isId(raw.invited_by)) throw invalidData('memberships', { column: 'invited_by' });
      const key = `${raw.organization_id}:${raw.user_id}`;
      // One per person and group, and only between what the file has: the rest points nowhere.
      if (seen.has(key) || !organizationsIn.has(raw.organization_id) || !usersIn.has(raw.user_id)) continue;
      seen.add(key);
      kept.push({
        organization_id: raw.organization_id, user_id: raw.user_id, role: raw.role,
        invited_by: usersIn.has(raw.invited_by) ? raw.invited_by : null, joined_at: dateOf(raw.joined_at),
      });
    }
    return kept;
  }

  /** suite/invitations.json: the links still waiting, by their hash, to groups of the file. */
  function checkInvitations(rows, organizationsIn, usersIn) {
    if (!Array.isArray(rows)) throw invalidData('invitations');
    const kept = [];
    for (const raw of rows) {
      if (!isObject(raw) || !isId(raw.organization_id)) throw invalidData('invitations');
      if (typeof raw.token_hash !== 'string' || !/^[\w-]{20,128}$/.test(raw.token_hash)) throw invalidData('invitations', { column: 'token_hash' });
      if (typeof raw.role !== 'string' || !/^[\w-]{1,40}$/.test(raw.role)) throw invalidData('invitations', { column: 'role' });
      if (raw.email != null && (typeof raw.email !== 'string' || raw.email.length > 254)) throw invalidData('invitations', { column: 'email' });
      const expires = dateOf(raw.expires_at);
      if (!expires) throw invalidData('invitations', { column: 'expires_at' });
      if (!organizationsIn.has(raw.organization_id)) continue;
      kept.push({
        organization_id: raw.organization_id, email: raw.email ? raw.email.trim().toLowerCase() : null, role: raw.role,
        token_hash: raw.token_hash, invited_by: isId(raw.invited_by) && usersIn.has(raw.invited_by) ? raw.invited_by : null,
        created_at: dateOf(raw.created_at), expires_at: expires,
      });
    }
    return kept;
  }

  /**
   * Opens a copy and checks all of it but the attachments, which are read when
   * applied. `by` says whose ceilings hold (see `max`).
   */
  async function readArchive(file, { by = 'account' } = {}) {
    const zip = await openZip(file);
    try {
      const manifestBytes = await zip.read('manifest.json', { maxBytes: MB }).catch(() => null);
      if (!manifestBytes) throw badRequest('import_not_export');
      let manifest;
      try { manifest = JSON.parse(manifestBytes.toString('utf8')); } catch { throw badRequest('import_not_export'); }
      checkManifest(manifest);
      // Data this install doesn't know would be lost without anybody noticing: better to say so.
      // Organizations too, for an app whose copies don't carry them (and for a core before 0.84).
      for (const entry of zip.entries) {
        const table = /^data\/(.+)\.json$/.exec(entry.name)?.[1];
        const suiteTable = table === 'users' || (groups && (table === 'organizations' || table === 'memberships'));
        if (table && !suiteTable && !model.byName.has(table) && !model.formerly.has(table)) {
          throw invalidData(table, { reason: 'unknown_table' });
        }
      }
      let budget = max.data[by];
      let values = max.values[by];
      const readJsonEntry = async (name) => {
        const size = zip.sizeOf(name);
        if (size == null) return null;
        budget -= size;
        if (budget < 0) throw new HttpError(413, 'zip_too_large');
        const bytes = await zip.read(name, { maxBytes: max.entry[by] });
        // Parsing builds every value at once, before any of it is checked: they are
        // counted first, on the bytes, which costs a few milliseconds.
        values -= countValues(bytes);
        if (values < 0) throw new HttpError(413, 'zip_too_large', { entry: name });
        try { return JSON.parse(bytes.toString('utf8')); } catch { throw invalidData(name.replace(/^\w+\/|\.json$/g, '')); }
      };
      const users = checkUsers((await readJsonEntry('data/users.json')) ?? []);
      if (!users.length || (manifest.scope === 'account' && users.length !== 1)) throw invalidData('users');
      let orgs = [];
      let memberships = [];
      let invitations = [];
      if (groups) {
        orgs = checkOrganizations((await readJsonEntry('data/organizations.json')) ?? []);
        // Its groups could never be told from another install's: the suite writes which it is from.
        if (manifest.scope === 'install' && orgs.length && !sourceInstall(manifest)) throw badRequest('import_install_unnamed');
        if (orgs.length > max.organizations[by]) throw new HttpError(413, 'zip_too_large', { entry: 'data/organizations.json' });
        const orgIds = new Set(orgs.map((o) => o.id));
        const userIds = new Set(users.map((u) => u.id));
        memberships = checkMemberships((await readJsonEntry('data/memberships.json')) ?? [], orgIds, userIds);
        if (manifest.scope === 'install') {
          invitations = checkInvitations((await readJsonEntry('suite/invitations.json')) ?? [], orgIds, userIds);
        }
      }
      const tables = new Map();
      for (const table of model.tables) {
        // A copy made before the table was renamed has it under a name it had (`was`).
        let rows = await readJsonEntry(`data/${table.name}.json`);
        for (const old of table.was) rows ??= await readJsonEntry(`data/${old}.json`);
        tables.set(table.name, checkRows(table, rows ?? []));
      }
      const grants = manifest.scope === 'install' ? checkGrants((await readJsonEntry('suite/grants.json')) ?? []) : [];
      const billing = checkBilling(manifest.scope === 'install' ? await readJsonEntry('suite/billing.json') : null);
      const suppressions = manifest.scope === 'install' ? checkSuppressions((await readJsonEntry('suite/mail-suppressions.json')) ?? []) : [];
      refuseUnreferenced(zip, tables);
      return { zip, manifest, users, tables, grants, billing, organizations: orgs, memberships, invitations, suppressions };
    } catch (err) {
      await zip.close();
      throw err;
    }
  }

  /**
   * A copy is its manifest, its data and the files its rows name: anything else in it waited a day
   * in DATA_DIR/imports for nothing, and let anyone park up to a copy's size of whatever they liked
   * there, ten times a quarter of an hour. A little is let through,
   * for a zip someone made again on another computer.
   */
  function refuseUnreferenced(zip, tables) {
    const named = new Set();
    for (const table of model.tables.filter((t) => t.file)) {
      for (const row of tables.get(table.name) || []) if (row[table.file.path] != null) named.add(`files/${row[table.file.path]}`);
    }
    let loose = 0;
    for (const entry of zip.entries) {
      const { name } = entry;
      if (name === 'manifest.json' || name.endsWith('/') || /^(data|suite)\/[^/]+\.json$/.test(name) || named.has(name)) continue;
      // What it takes on disk here, or once read: whichever is more.
      loose += Math.max(entry.size ?? 0, entry.compressed ?? 0);
      if (loose > max.unreferenced) throw invalidData('files', { reason: 'unreferenced', entry: name });
    }
  }

  const alreadyApplied = (manifest, target) => database.get(
    'SELECT imported_at FROM data_imports WHERE export_id = ? AND target = ?', manifest.id, target)?.imported_at ?? null;
  const targetOf = (mode, user) => (mode === 'account' ? `user:${user.id}` : 'install');

  /* ------------------------------ where accounts go ----------------------------- */

  const byEmail = (email) => (email ? database.get('SELECT * FROM users WHERE email = ? COLLATE NOCASE ORDER BY id LIMIT 1',
    String(email).trim().toLowerCase()) : null);
  /** The copy's username when it is valid and free here, else the next free one like it (ana, ana2…). */
  const freeName = (name) => (USERNAME.test(name) && !accounts.byUsername(name) ? name : accounts.freeUsername(name));

  /**
   * Where each account of the copy goes: `decisions` (the administrator's,
   * or the command line's) over the default, which is the account here with
   * the same email or else a new one. With an account's own import, the copy's
   * only account goes into whoever imports it.
   *
   * A decision is { source, user_id, replace } (into that account here),
   * { source, create: { username, email, role } } (a new one; with no role, a plain user when
   * applied from the panel), { source, email }
   * (the one here with that email, or a new one with it) or
   * { source, skip: true } (left out, with everything only theirs).
   */
  function decide(archive, { mode, user = null, decisions = [], replace = false }) {
    const choices = new Map();
    if (mode === 'account') {
      if (archive.manifest.scope !== 'account') throw badRequest('import_wrong_scope');
      choices.set(archive.users[0].id, { action: 'map', userId: user.id, replace: Boolean(replace) });
      return choices;
    }
    const sources = new Map(archive.users.map((u) => [u.id, u]));
    const sourceOf = (value) => {
      const text = String(value ?? '').trim();
      const found = sources.get(Number(text)) || archive.users.find((u) => u.username.toLowerCase() === text.toLowerCase());
      if (!found) throw badRequest('field_invalid', { field: 'source' });
      return found;
    };
    const byAddress = (email) => {
      const clean = email == null || email === '' ? null : String(email).trim().toLowerCase();
      const here = byEmail(clean);
      return here ? { action: 'map', userId: here.id, replace: false }
        : { action: 'create', username: null, email: clean };
    };
    for (const decision of Array.isArray(decisions) ? decisions : []) {
      if (!isObject(decision)) throw badRequest('field_invalid', { field: 'accounts' });
      const source = sourceOf(decision.source);
      if (decision.skip) choices.set(source.id, { action: 'skip' });
      else if (decision.user_id != null) {
        const target = accounts.byId(int(decision.user_id, { field: 'user_id', min: 1 }));
        if (!target) throw notFound('user_not_found');
        choices.set(source.id, { action: 'map', userId: target.id, replace: Boolean(decision.replace) });
      } else if (isObject(decision.create)) {
        const { username = null, email, role = null } = decision.create;
        choices.set(source.id, {
          action: 'create', username: username == null || username === '' ? null : String(username).trim(),
          role: typeof role === 'string' ? role : null,
          email: email === undefined ? source.email ?? null : email === null || email === '' ? null : String(email).trim().toLowerCase(),
        });
      } else if ('email' in decision) {
        choices.set(source.id, byAddress(decision.email));
      } else {
        throw badRequest('field_invalid', { field: 'accounts' });
      }
    }
    // An account the first module's copy of this run already brought goes where it went.
    const from = sourceInstall(archive.manifest);
    if (from && sameRunHere(archive.manifest)) {
      for (const source of archive.users) {
        if (choices.has(source.id)) continue;
        const id = Number(database.getMeta(userOriginKey(from, source.id)));
        if (Number.isInteger(id) && id > 0 && accounts.byId(id)) choices.set(source.id, { action: 'map', userId: id, replace: false });
      }
    }
    // The rest, by their email; a default never takes what a decision already took,
    // so the plan always opens, and whatever clashes is left for the administrator to say.
    const taken = new Set([...choices.values()].filter((c) => c.action === 'map').map((c) => c.userId));
    const emailsTaken = new Set([...choices.values()].filter((c) => c.action === 'create' && c.email).map((c) => c.email));
    for (const source of archive.users) {
      if (choices.has(source.id)) continue;
      let choice = byAddress(source.email);
      if (choice.action === 'map' && taken.has(choice.userId)) choice = { action: 'create', username: null, email: null };
      if (choice.action === 'create' && choice.email && emailsTaken.has(choice.email)) choice.email = null;
      if (choice.action === 'map') taken.add(choice.userId);
      if (choice.email) emailsTaken.add(choice.email);
      choices.set(source.id, choice);
    }
    // Two accounts of the copy can't become one here: their shares would clash.
    const mapped = [...choices.values()].filter((c) => c.action === 'map').map((c) => c.userId);
    if (new Set(mapped).size !== mapped.length) throw conflict('import_target_taken');
    const emails = new Set();
    for (const choice of choices.values()) {
      if (choice.action !== 'create' || !choice.email) continue;
      // An email another account here already has would link the wrong person on their first sign-in.
      if (byEmail(choice.email) || emails.has(choice.email)) throw conflict('import_email_taken', { email: choice.email });
      emails.add(choice.email);
    }
    return choices;
  }

  /* --------------------------- where organizations go --------------------------- */

  /**
   * Which groups of the copy come in: in someone's own import, those of the app's kinds; in a
   * whole install's, every one but those whose every member is left out (`insideUser`), which go
   * with them as what is only theirs does. Their rows come with them; a row of a group left out doesn't.
   */
  function groupsInside(archive, mode, insideUser = () => true) {
    if (mode === 'account') return new Set(archive.organizations.filter(ofKind).map((o) => o.id));
    const members = new Map();
    for (const m of archive.memberships) members.set(m.organization_id, [...(members.get(m.organization_id) || []), m.user_id]);
    return new Set(archive.organizations
      .filter((o) => !members.get(o.id)?.length || members.get(o.id).some(insideUser)).map((o) => o.id));
  }

  /**
   * Where each group of the copy goes, by one rule:
   * · someone's own import: into the oldest group of that kind they own or administer here when
   *   the app says so (`mapOntoOwn`), one group of the copy each, never an archived one; else a
   *   new one they own. Those "replace" hands over (`leaving`) are no longer theirs;
   * · a whole install's: the group another module's copy of the same export run made from the
   *   same group (`originKey`, with the run), else a new one, with its own slug when that is
   *   free. Nothing a file says by itself —a slug, a name, a date— finds a group here, and a copy
   *   of another run never gets this far (checkInstallAgain).
   * → Map(id in the copy → { action: 'map', organizationId } | { action: 'create' })
   */
  function decideOrganizations(archive, { mode, user = null, leaving = new Set(), insideUser = () => true }) {
    const choices = new Map();
    if (!groups) return choices;
    const inside = groupsInside(archive, mode, insideUser);
    if (mode === 'account') {
      const own = database.all(`SELECT o.id, o.kind FROM memberships m JOIN organizations o ON o.id = m.organization_id
        WHERE m.user_id = ? AND o.archived_at IS NULL AND m.role IN ('owner', 'admin') ORDER BY o.created_at, o.id`, user.id)
        .filter((o) => !leaving.has(o.id));
      const taken = new Set();
      for (const org of archive.organizations.filter((o) => inside.has(o.id))) {
        const into = mapsOntoOwn(org.kind) && !org.archived_at ? own.find((o) => o.kind === org.kind && !taken.has(o.id)) : null;
        if (into) taken.add(into.id);
        choices.set(org.id, into ? { action: 'map', organizationId: into.id } : { action: 'create' });
      }
      return choices;
    }
    const from = sourceInstall(archive.manifest);
    const run = sourceRun(archive.manifest);
    for (const org of archive.organizations.filter((o) => inside.has(o.id))) {
      let origin = null;
      try { origin = from ? JSON.parse(database.getMeta(originKey(from, org.id)) || 'null') : null; } catch { origin = null; }
      const same = isObject(origin) && origin.run === run && isId(origin.id)
        ? database.get('SELECT id FROM organizations WHERE id = ?', origin.id) : null;
      choices.set(org.id, same ? { action: 'map', organizationId: same.id } : { action: 'create' });
    }
    return choices;
  }

  /** The groups "replace" would hand over: those of the account's copy that others share. */
  const sharedGroups = (userId) => (groups ? groupsOf(userId).filter((o) => Number(o.members) > 1) : []);

  /**
   * Someone's own "replace" takes them out of the groups they share only as they were shown them
   * (the plan's `hand_over`, whose ids come back as `shown`): the very same groups. One more, one
   * fewer —someone joined, or the others left and the group would be emptied instead— and nothing
   * is done until they see it again: 409 `import_hand_over`, with the groups as they are now.
   */
  function checkHandOver(userId, shown) {
    const shared = sharedGroups(userId);
    const confirmed = new Set((Array.isArray(shown) ? shown : []).map(Number));
    if (shared.length !== confirmed.size || shared.some((o) => !confirmed.has(o.id))) {
      throw conflict('import_hand_over', { organizations: shared.map((o) => ({ id: o.id, name: o.name })) });
    }
  }

  /** A slug free here: the copy's when it is, else one from the name, as organizations.js makes them. */
  function freeSlug(wanted, name) {
    if (wanted && !database.get('SELECT 1 FROM organizations WHERE slug = ?', wanted)) return wanted;
    const base = slugOf(name);
    let slug = base;
    for (let n = 2; database.get('SELECT 1 FROM organizations WHERE slug = ?', slug); n++) slug = `${base}-${n}`;
    return slug;
  }

  /* ---------------------------------- plan ----------------------------------- */

  /** Per group of a copy with one member, that member (ownership() over the copy). */
  function soleMemberIn(archive) {
    const members = new Map();
    for (const m of archive.memberships) members.set(m.organization_id, [...(members.get(m.organization_id) || []), m.user_id]);
    return (id) => (members.get(id)?.length === 1 ? members.get(id)[0] : null);
  }

  /** The groups of a copy and where each would go, for the screen and the command line. */
  function organizationsPlan(archive, where) {
    return archive.organizations.map((org) => {
      const choice = where.get(org.id);
      const here = choice?.action === 'map' ? database.get('SELECT name FROM organizations WHERE id = ?', choice.organizationId) : null;
      return {
        source: {
          id: org.id, name: org.name, kind: org.kind,
          members: archive.memberships.filter((m) => m.organization_id === org.id).length,
        },
        choice: !choice ? { action: 'skip' }
          : choice.action === 'map' ? { action: 'map', organization_id: choice.organizationId, name: here?.name ?? null }
            : { action: 'create' },
      };
    });
  }

  /** What an import would do, before doing it: for the screen and for the command line. */
  function planFor(archive, { mode, user = null, decisions = [], replace = false }) {
    const { manifest } = archive;
    const target = targetOf(mode, user);
    if (mode === 'install') checkInstallAgain(manifest);
    const summary = {
      id: manifest.id, scope: manifest.scope, created_at: manifest.created_at,
      app: manifest.app, source: isObject(manifest.source) ? manifest.source : null,
      tables: countsOf(archive.tables),
      files: isObject(manifest.files) ? { count: manifest.files.count ?? 0, bytes: manifest.files.bytes ?? 0, missing: manifest.files.missing ?? 0 } : null,
      left_out: manifest.scope === 'account' && isObject(manifest.left_out) ? manifest.left_out : {},
      // Which tables are the attachments' rows, so a screen counts them once, as files.
      file_tables: model.tables.filter((t) => t.file).map((t) => t.name),
      applied_at: alreadyApplied(manifest, target),
      ...(groups ? { organizations: archive.organizations.length } : {}),
    };
    const choices = decide(archive, { mode, user, decisions, replace });
    if (mode === 'account') {
      const plan = {
        mode, copy: summary, account: archive.users[0].username, replace: countsOf(ownedBy(user.id)),
        // What "replace" passes on to the people using it, by the names they know it by.
        shared: declaration.shared?.(user.id) ?? [],
      };
      if (groups) {
        // With "replace", the groups they share are handed over first, and are no longer theirs to go into.
        const shared = sharedGroups(user.id);
        const leaving = new Set(replace ? shared.map((o) => o.id) : []);
        plan.organizations = organizationsPlan(archive, decideOrganizations(archive, { mode, user, leaving }));
        plan.hand_over = shared.map((o) => ({ id: o.id, name: o.name, kind: o.kind }));
      }
      return plan;
    }
    const own = ownership(model, rowsOfDb, { soleMember: soleMembers() });
    const fileOwners = ownership(model, (name) => archive.tables.get(name), { soleMember: soleMemberIn(archive) });
    return {
      mode,
      copy: summary,
      ...(groups ? {
        organizations: organizationsPlan(archive, decideOrganizations(archive, {
          mode, insideUser: (id) => choices.get(id)?.action !== 'skip',
        })),
      } : {}),
      accounts: archive.users.map((source) => {
        const choice = choices.get(source.id);
        return {
          source: {
            id: source.id, username: source.username, display_name: source.display_name ?? source.username,
            email: source.email ?? null, role: source.role ?? 'user', disabled: Boolean(source.disabled_at),
          },
          rows: fileOwners.get(source.id) || {},
          choice: choice.action === 'map' ? { action: 'map', user_id: choice.userId, replace: choice.replace }
            : choice.action === 'create' ? { action: 'create', username: choice.username || freeName(source.username), email: choice.email }
              : { action: 'skip' },
        };
      }),
      // Where they can go: the accounts here, with what "replace" would take from each.
      targets: accounts.list().map((u) => ({
        id: u.id, username: u.username, display_name: u.display_name, email: u.email ?? null, role: u.role,
        owns: own.get(u.id) || {},
        // And the groups "replace" would take them out of, to be said before (the panel names them).
        ...(groups ? { hand_over: sharedGroups(u.id).map((o) => ({ id: o.id, name: o.name, kind: o.kind })) } : {}),
      })),
      provider: authProvider,
    };
  }

  /* ---------------------------------- apply ---------------------------------- */

  /**
   * Applies a copy. Attachments are read and checked first, into a staging
   * folder beside the pending import; then one transaction creates the
   * accounts, hands over the groups they share and empties the accounts that
   * are replaced, creates or finds the organizations (decideOrganizations) with
   * their memberships and invitations, writes every row with new ids, the
   * profiles, grants and payments and the record that it was applied; and only after
   * it commits are the files moved into place. A failure anywhere before the
   * commit leaves the install as it was.
   */
  async function applyArchive(archive, {
    mode, user = null, decisions = [], replace = false, handOver = true, req = null, staging, by = 'account',
  }) {
    const { manifest } = archive;
    const target = targetOf(mode, user);
    const when = alreadyApplied(manifest, target);
    if (when) throw conflict('import_already_applied', { at: when });
    // Early, to refuse before the attachments are read; again inside the transaction, where it holds.
    if (mode === 'install') checkInstallAgain(manifest);
    // Another module's copy of the run that came first (decided inside the transaction, see there).
    let followUp = false;
    const choices = decide(archive, { mode, user, decisions, replace });
    // "Replace" takes the person out of the groups they share: only those they were shown (`hand_over`).
    const confirmHandOver = groups && mode === 'account' && replace && handOver !== true;
    if (confirmHandOver) checkHandOver(user.id, handOver);
    const sources = new Map(archive.users.map((u) => [u.id, u]));
    const inside = (id) => choices.has(id) && choices.get(id).action !== 'skip';
    const orgsIn = groups ? groupsInside(archive, mode, inside) : new Set();
    const { kept } = selectRows(model, (name) => archive.tables.get(name), inside, { organizations: (id) => orgsIn.has(id) });
    const problems = { missing: 0, refused: 0, too_large: 0, plan: 0 };

    // What someone's plan doesn't allow them to attach doesn't come in with their copy either.
    for (const table of model.tables.filter((t) => t.file)) {
      if (mode === 'account' && table.file.feature && entitlements && !entitlements.can(user, table.file.feature)) {
        problems.plan += kept.get(table.name).length;
        kept.set(table.name, []);
      }
    }

    // The attachments: read, checked by their first bytes like any upload, and staged.
    // A copy stores them as they are, so they never add up to much more than the
    // file that was uploaded: that is what they may take on disk, whatever the
    // entries declare. (Twice, and some, for a copy someone zipped again.)
    const staged = new Map();
    let stagedCount = 0;
    // Every row gets a file of its own once applied (two rows that share one are
    // written twice), so it is the rows that are counted, not the distinct files:
    // a thousand rows over one photo in the copy are a thousand photos on disk.
    let diskBudget = 2 * archive.zip.size + 16 * MB;
    let filesLeft = max.files[by];
    // And what is inflated to look at them, kept or not: every entry read costs what it declares,
    // once. An entry left out is remembered with why, so the rows that name it again cost nothing.
    let inflateBudget = 2 * archive.zip.size + 16 * MB;
    const leftOut = new Map();
    const cleanStaging = () => fs.rmSync(staging, { recursive: true, force: true });
    try {
      for (const table of model.tables.filter((t) => t.file)) {
        const usable = [];
        for (const row of kept.get(table.name)) {
          const old = row[table.file.path];
          const entry = `files/${old}`;
          if (leftOut.has(old)) { problems[leftOut.get(old)] += 1; continue; }
          if (!staged.has(old)) {
            const size = archive.zip.sizeOf(entry);
            const skip = (why) => { leftOut.set(old, why); problems[why] += 1; };
            if (size == null) { skip('missing'); continue; }
            if (uploads && size > uploads.maxBytes) { skip('too_large'); continue; }
            if (size > diskBudget) throw new HttpError(413, 'zip_too_large', { entry });
            inflateBudget -= size;
            if (inflateBudget < 0) throw new HttpError(413, 'zip_too_large', { entry });
            const bytes = await archive.zip.read(entry, { maxBytes: uploads?.maxBytes ?? 15 * MB });
            const type = detectType(bytes.subarray(0, 16));
            if (!type) { skip('refused'); continue; }
            fs.mkdirSync(staging, { recursive: true });
            stagedCount += 1;
            const file = path.join(staging, String(stagedCount));
            fs.writeFileSync(file, bytes);
            staged.set(old, { file, mime: type.mime, ext: type.ext, size: bytes.length });
          }
          diskBudget -= staged.get(old).size;
          filesLeft -= 1;
          if (diskBudget < 0 || filesLeft < 0) throw new HttpError(413, 'zip_too_large', { entry });
          usable.push(row);
        }
        kept.set(table.name, usable);
      }
      if (!uploads && staged.size) throw new Error('import: the app declares files but modules.uploads is off');

      const replacedFiles = [];
      const moves = [];
      /** Someone's own "replace": the people whose tabs reload, besides them (peopleNear). */
      const near = new Set();
      const result = database.tx(() => {
        // The run gate, where nothing can come in between: two imports of an install (two modules, the
        // command line) may both pass the check above while reading their attachments; the second one
        // in here sees the run the first recorded, and is refused or follows it.
        if (mode === 'install') {
          checkInstallAgain(manifest);
          followUp = sameRunHere(manifest);
          const from = sourceInstall(manifest);
          if (from && !followUp) database.setMeta(installKey(from), sourceRun(manifest));
        }
        // Accounts: the ones mapped here, and the new ones, without the app's welcome content.
        const userMap = new Map();
        const created = [];
        for (const [sourceId, choice] of choices) {
          if (choice.action === 'map') userMap.set(sourceId, choice.userId);
          if (choice.action !== 'create') continue;
          const source = sources.get(sourceId);
          const username = choice.username ?? freeName(source.username);
          const account = accounts.create({
            username,
            displayName: String(source.display_name || username).trim().slice(0, 80) || username,
            // From the panel a copy never makes an admin by itself: whoever applies
            // it says so per account (\`create.role\`); a file could carry any role.
            // The command line, run by whoever runs the server, keeps the copy's.
            role: roles.includes(choice.role) ? choice.role
              : req ? 'user' : roles.includes(source.role) ? source.role : 'user',
            email: choice.email || null,
            locale: typeof source.locale === 'string' ? source.locale.slice(0, 16) : null,
          }, { quiet: true });
          // Its age, whether it was disabled, and whether its email was confirmed there (only the same address).
          const verified = choice.email && source.email && choice.email === String(source.email).trim().toLowerCase()
            ? source.email_verified_at ?? null : null;
          // An account waiting to be deleted goes on waiting, until the same day: only a disabled one
          // waits (a date alone, in a file anyone could write, would have the sweep take an active account).
          const disabled = mode === 'install' ? source.disabled_at ?? null : null;
          const goes = disabled && source.delete_after && !Number.isNaN(Date.parse(source.delete_after))
            ? new Date(Date.parse(source.delete_after)).toISOString() : null;
          database.run(`UPDATE users SET created_at = COALESCE(?, created_at), disabled_at = ?, email_verified_at = ?
            ${model.userColumns.includes('delete_after') ? ', delete_after = ?' : ''} WHERE id = ?`,
          source.created_at ?? null, disabled, verified, ...(model.userColumns.includes('delete_after') ? [goes] : []), account.id);
          // The terms it accepted, when the whole install moves: the same service, the same terms (terms.js).
          const accepted = mode === 'install' && model.userColumns.includes('terms_accepted_at') && typeof source.terms_accepted_at === 'string'
            && !Number.isNaN(Date.parse(source.terms_accepted_at)) ? new Date(Date.parse(source.terms_accepted_at)).toISOString() : null;
          if (accepted) {
            database.run('UPDATE users SET terms_accepted_at = ?, terms_version = ? WHERE id = ?', accepted,
              typeof source.terms_version === 'string' ? source.terms_version.slice(0, 40) : null, account.id);
          }
          userMap.set(sourceId, account.id);
          created.push(account.id);
        }
        if (mode === 'install' && sourceInstall(manifest)) {
          for (const [sourceId, userId] of userMap) database.setMeta(userOriginKey(sourceInstall(manifest), sourceId), String(userId));
        }

        // "Replace": what those accounts own goes first, exactly what their own copy would take; a
        // group they share is handed over to the others instead of emptied.
        const replaced = {};
        const handedOver = [];
        for (const choice of choices.values()) {
          if (choice.action !== 'map' || !choice.replace) continue;
          // Again, inside: nothing may have changed since the check before the attachments were read.
          if (confirmHandOver) checkHandOver(choice.userId, handOver);
          // Someone's own: whose tabs reload once it is in, read before anything of theirs goes.
          if (mode === 'account') for (const id of peopleNear(choice.userId)) near.add(id);
          if (groups) handedOver.push(...handOverGroups(choice.userId).map((g) => ({ ...g, user_id: choice.userId })));
          // Someone's own copy doesn't take what they share from the people using it: it passes on,
          // as when they erase their data, and the copy comes back as theirs alone. A whole install's
          // copy brings the shares back with both ends, so there nothing passes on.
          if (mode === 'account') declaration.handOver?.(choice.userId);
          for (const [name, n] of Object.entries(emptyAccount(choice.userId, replacedFiles))) {
            replaced[name] = (replaced[name] || 0) + n;
          }
        }

        // The groups: into one here, or new; their memberships, and the invitations still waiting.
        const orgMap = new Map();
        const orgsCreated = new Set();
        const orgsMapped = new Set();
        let membershipsImported = 0;
        let invitationsImported = 0;
        if (groups) {
          const where = decideOrganizations(archive, { mode, user, insideUser: inside });
          const roleHere = (role) => (organizations.roles.includes(role) ? role : 'member');
          // A membership a copy brings meets the install's cap per person (organizations.kinds
          // maxPerUser), as one made any other way does: past it, 409 organization_limit, and the
          // whole import is undone. An archived group counts for nobody, and one already there is no more.
          const mayJoin = (organizationId, userId, kind, archived) => {
            if (archived || database.get('SELECT 1 AS here FROM memberships WHERE organization_id = ? AND user_id = ?', organizationId, userId)) return;
            organizations.checkLimit?.(userId, kind);
          };
          const joined = new Map(archive.memberships.map((m) => [`${m.organization_id}:${m.user_id}`, m]));
          for (const org of archive.organizations) {
            const choice = where.get(org.id);
            if (!choice) continue;
            if (choice.action === 'map') {
              orgMap.set(org.id, choice.organizationId);
              orgsMapped.add(choice.organizationId);
              continue;
            }
            // Made quietly, as accounts are: no app's welcome (a trial) for what a copy brings. Someone's
            // own copy keeps neither its slug nor its date, which a file anyone writes could take from
            // a group somewhere else; a whole install's comes back as it was.
            const whole = mode === 'install';
            const { lastInsertRowid } = database.run(`INSERT INTO organizations (slug, name, kind, settings, branding, created_at,
              archived_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, freeSlug(whole ? org.slug : null, org.name), org.name, org.kind,
            org.settings, org.branding, whole ? org.created_at ?? iso() : iso(), org.archived_at ? (whole ? org.archived_at : iso()) : null);
            const id = Number(lastInsertRowid);
            orgMap.set(org.id, id);
            orgsCreated.add(id);
            const from = whole ? sourceInstall(manifest) : null;
            if (from) database.setMeta(originKey(from, org.id), JSON.stringify({ id, run: sourceRun(manifest) }));
            // Someone's own copy: a group made for them is theirs, whatever role they had there.
            if (mode === 'account') {
              mayJoin(id, user.id, org.kind, Boolean(org.archived_at));
              database.run("INSERT INTO memberships (organization_id, user_id, role, joined_at) VALUES (?, ?, 'owner', ?)",
                id, user.id, joined.get(`${org.id}:${archive.users[0].id}`)?.joined_at ?? iso());
              membershipsImported += 1;
            }
          }
          if (mode === 'install') {
            // Which run of that install this is, so that only its other modules' copies come after it.
            const from = sourceInstall(manifest);
            if (from && !followUp) database.setMeta(installKey(from), sourceRun(manifest));
            // For the groups it makes: one it found came with another module's copy of the same run,
            // with its members, invitations, plans and payments, and only this module's rows come; but
            // an account this import is the first to bring (left out of the first copy) joins it.
            for (const m of archive.memberships) {
              const organizationId = orgMap.get(m.organization_id);
              const userId = userMap.get(m.user_id);
              if (!organizationId || !userId || (!orgsCreated.has(organizationId) && !created.includes(userId))) continue;
              const group = database.get('SELECT kind, archived_at FROM organizations WHERE id = ?', organizationId);
              mayJoin(organizationId, userId, group?.kind ?? null, Boolean(group?.archived_at));
              membershipsImported += database.run(`INSERT OR IGNORE INTO memberships (organization_id, user_id, role, invited_by,
                joined_at) VALUES (?, ?, ?, ?, ?)`, organizationId, userId, roleHere(m.role),
              m.invited_by == null ? null : userMap.get(m.invited_by) ?? null, m.joined_at ?? iso()).changes;
            }
            // A group whose owners were left out has its heir as owner, as when an account goes: never none.
            for (const id of orgsCreated) {
              if (database.get("SELECT 1 FROM memberships WHERE organization_id = ? AND role = 'owner'", id)) continue;
              const heir = organizations.heirOf(id);
              if (heir != null) database.run("UPDATE memberships SET role = 'owner' WHERE organization_id = ? AND user_id = ?", id, heir);
            }
            for (const invitation of archive.invitations) {
              const organizationId = orgMap.get(invitation.organization_id);
              if (!organizationId || !orgsCreated.has(organizationId)) continue;
              invitationsImported += database.run(`INSERT OR IGNORE INTO invitations (organization_id, email, role, token_hash,
                invited_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)`, organizationId, invitation.email,
              roleHere(invitation.role), invitation.token_hash,
              invitation.invited_by == null ? null : userMap.get(invitation.invited_by) ?? null,
              invitation.created_at ?? iso(), invitation.expires_at).changes;
            }
          }
        }

        // The rows, table by table, with new ids and every reference translated.
        const newIds = new Map(model.tables.map((t) => [t.name, new Map()]));
        const later = [];
        const imported = {};
        // A group's one row it had already (onePerOrganization): the copy's is that one.
        const merged = {};
        for (const table of model.tables) {
          const statements = new Map();
          for (const row of kept.get(table.name)) {
            let values = { ...row };
            if (table.keyed) delete values.id;
            for (const ref of table.refs) {
              const old = row[ref.column];
              // An owner's user column holding 0 names nobody: the row is its group's, and so it stays.
              if (old == null || (ref.owner && old === 0)) continue;
              values[ref.column] = ref.target === 'users' ? userMap.get(old) ?? null
                : ref.target === 'organizations' ? orgMap.get(old) ?? null
                  : ref.deferred ? null : newIds.get(ref.target).get(old) ?? null;
            }
            if (table.onePer && values[table.onePer] != null) {
              const existing = database.get(`SELECT ${table.keyed ? 'id' : '1 AS here'} FROM ${quote(table.name)}
                WHERE ${quote(table.onePer)} = ? ${table.keyed ? 'ORDER BY id ' : ''}LIMIT 1`, values[table.onePer]);
              if (existing) {
                if (table.keyed) newIds.get(table.name).set(row.id, Number(existing.id));
                merged[table.name] = (merged[table.name] || 0) + 1;
                continue;
              }
            }
            // A column that never travels takes what the app says, or the column's own default:
            // a function that answers nothing (undefined) leaves the default too.
            for (const [column, fallback] of table.omit) {
              delete values[column];
              const value = typeof fallback === 'function' ? fallback({ ...values }) : fallback;
              if (value !== undefined && value !== null) values[column] = value;
            }
            if (table.file) {
              const file = staged.get(row[table.file.path]);
              const folder = table.file.folder && values[table.file.folder] != null ? String(values[table.file.folder]) : 'shared';
              const relative = storedName({ folder, name: row[table.file.name], ext: file.ext });
              moves.push({ from: file.file, to: relative });
              values[table.file.path] = relative;
              values[table.file.mime] = file.mime;
              values[table.file.size] = file.size;
            }
            if (table.clean) {
              values = table.clean(values, { mode, organizations: { created: orgsCreated, mapped: orgsMapped } }) ?? values;
            }
            const columns = Object.keys(values);
            const signature = columns.join('\u0000');
            let statement = statements.get(signature);
            if (!statement) {
              statement = database.db.prepare(`INSERT INTO ${quote(table.name)} (${columns.map(quote).join(', ')})
                VALUES (${columns.map(() => '?').join(', ')})`);
              statements.set(signature, statement);
            }
            let info;
            try {
              info = statement.run(...columns.map((c) => values[c]));
            } catch (err) {
              throw invalidData(table.name, { reason: String(err.message || '').slice(0, 120) });
            }
            const id = Number(info.lastInsertRowid);
            if (table.keyed) newIds.get(table.name).set(row.id, id);
            for (const ref of table.refs) {
              if (ref.deferred && row[ref.column] != null) later.push({ table, id, ref, old: row[ref.column] });
            }
            imported[table.name] = (imported[table.name] || 0) + 1;
          }
        }
        for (const { table, id, ref, old } of later) {
          const to = newIds.get(ref.target).get(old);
          if (to != null) database.run(`UPDATE ${quote(table.name)} SET ${quote(ref.column)} = ? WHERE id = ?`, to, id);
        }

        const ids = (table, old) => newIds.get(table)?.get(Number(old)) ?? null;
        declaration.after?.({ ids, rows: (table) => [...(newIds.get(table)?.values() ?? [])], mode, user });

        // Profiles: the preferences of the copy; who each account is stays as it is here.
        for (const [sourceId, userId] of userMap) {
          const source = sources.get(sourceId);
          const isNew = created.includes(userId);
          const sets = {};
          if (typeof source.display_name === 'string' && source.display_name.trim()) sets.display_name = source.display_name.trim().slice(0, 80);
          // The account's language, time zone and look are the whole account's (in Work, every module's):
          // a module's copy brings them only to an account it makes.
          if (isNew && typeof source.theme === 'string' && model.userColumns.includes('theme')) sets.theme = source.theme.slice(0, 20);
          if (isNew && source.locale !== undefined && model.userColumns.includes('locale')) sets.locale = source.locale ? String(source.locale).slice(0, 16) : null;
          // An empty one keeps what the account has: the app's columns may not allow it.
          for (const column of model.appColumns) if (source[column] != null) sets[column] = source[column];
          // Preferences hold ids of the app's rows: only the app knows where, so without its hook they stay.
          if (model.userColumns.includes('prefs')) {
            const prefs = importedPrefs(model, {
              copy: source.prefs, created: isNew, ids,
              current: isNew ? null : database.get('SELECT prefs FROM users WHERE id = ?', userId)?.prefs,
            });
            if (prefs !== null) sets.prefs = prefs;
          }
          const columns = Object.keys(sets);
          if (columns.length) {
            try {
              database.run(`UPDATE users SET ${columns.map((c) => `${quote(c)} = ?`).join(', ')} WHERE id = ?`,
                ...columns.map((c) => sets[c]), userId);
            } catch (err) {
              throw invalidData('users', { reason: String(err.message || '').slice(0, 120) });
            }
          }
        }

        // The plans given there, by the administrator or paid for, to whoever came along.
        let grantsImported = 0;
        // Only for the groups and accounts this import is the first to bring: those another module's
        // copy of the same run brought came with theirs.
        if (mode === 'install' && archive.grants.length && database.columnsOf('entitlement_grants').length) {
          for (const grant of archive.grants) {
            const group = grant.subject_type === 'organization';
            const subjectId = group ? orgMap.get(grant.subject_id) : userMap.get(grant.subject_id);
            if (!subjectId) continue;
            // A group's plans come with the group this import makes, never into one it found.
            if (group && !orgsCreated.has(subjectId)) continue;
            if (!group && followUp && !created.includes(subjectId)) continue;
            // A payment's grant already here (its webhook came first) isn't doubled.
            if (grant.external_ref != null && database.get(`SELECT 1 FROM entitlement_grants WHERE source = ?
              AND external_ref = ? AND revoked_at IS NULL`, grant.source, grant.external_ref)) continue;
            try {
              database.run(`INSERT INTO entitlement_grants (subject_type, subject_id, plan, feature, value, quantity, source,
                external_ref, starts_at, ends_at, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              group ? 'organization' : 'user', subjectId, grant.plan, grant.feature, grant.value, grant.quantity, grant.source,
              grant.external_ref, grant.starts_at ?? iso(), grant.ends_at, grant.created_at ?? iso(), grant.note);
            } catch (err) {
              throw invalidData('grants', { reason: String(err.message || '').slice(0, 120) });
            }
            grantsImported += 1;
          }
        }

        // The addresses that asked for no more invitations, added to those already here.
        if (mode === 'install' && archive.suppressions?.length && database.columnsOf('mail_suppressions').length) {
          for (const row of archive.suppressions) {
            database.run('INSERT OR IGNORE INTO mail_suppressions (email, created_at) VALUES (?, ?)', row.email, row.created_at ?? iso());
          }
        }

        // Who each account is at the payment provider, under its id here: a renewal finds them by it,
        // not by the id the copy had, which here may be someone else's.
        let billingImported = 0;
        if (mode === 'install' && database.columnsOf('billing_customers').length) {
          const refunded = database.columnsOf('billing_subscriptions').includes('refunded_until');
          // A group's under the id of the group this import makes, never the copy's: a renewal that
          // names the old id finds the family by its customer (billing.js), whoever has that id here.
          // As plans: only for whom this import is the first to bring.
          const firstHere = (userId) => (followUp && !created.includes(userId) ? null : userId);
          const subjectOfRow = (row) => (row.subject_type !== 'organization' ? firstHere(userMap.get(row.subject_id))
            : orgsCreated.has(orgMap.get(row.subject_id)) ? orgMap.get(row.subject_id) : null);
          for (const row of archive.billing.customers) {
            const subjectId = subjectOfRow(row);
            if (!subjectId) continue;
            billingImported += database.run(`INSERT OR IGNORE INTO billing_customers (subject_type, subject_id, provider,
              customer_id, created_at) VALUES (?, ?, ?, ?, ?)`, row.subject_type, subjectId, row.provider, row.customer_id,
            row.created_at ?? iso()).changes;
          }
          for (const row of archive.billing.subscriptions) {
            const subjectId = subjectOfRow(row);
            if (!subjectId) continue;
            billingImported += database.run(`INSERT OR IGNORE INTO billing_subscriptions (provider, ref, subject_type, subject_id,
              product, status, quantity, period_end, occurred_at, updated_at${refunded ? ', refunded_until' : ''})
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?${refunded ? ', ?' : ''})`, row.provider, row.ref, row.subject_type, subjectId,
            row.product, row.status, row.quantity, row.period_end, row.occurred_at, row.updated_at,
            ...(refunded ? [row.refunded_until] : [])).changes;
          }
        }

        const counts = { accounts: { created: created.length, mapped: userMap.size - created.length }, tables: imported, files: moves.length };
        try {
          database.run(`INSERT INTO data_imports (export_id, scope, target, imported_by, app_version, counts, imported_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`, manifest.id, manifest.scope, target, user?.id ?? null,
          manifest.app?.version == null ? null : String(manifest.app.version).slice(0, 40), JSON.stringify(counts), iso());
        } catch {
          throw conflict('import_already_applied', { at: alreadyApplied(manifest, target) });
        }
        // The plan's limits, with the rows already in: the app counts what the person has now.
        if (mode === 'account') {
          checkPlan(user, { user, counts: imported, replaced, ...(groups ? { organizations: { created: orgsCreated, mapped: orgsMapped } } : {}) });
        }
        const leftOut = {};
        for (const [name, rows] of archive.tables) {
          const missing = rows.length - (imported[name] || 0) - (merged[name] || 0);
          if (missing > 0) leftOut[name] = missing;
        }
        return {
          accounts: [...userMap].map(([sourceId, userId]) => ({
            source: sourceId, user_id: userId, username: accounts.byId(userId)?.username ?? null, created: created.includes(userId),
          })),
          skipped: [...choices].filter(([, c]) => c.action === 'skip').map(([sourceId]) => sources.get(sourceId).username),
          imported: {
            ...counts, grants: grantsImported, billing: billingImported,
            ...(groups ? {
              organizations: { created: orgsCreated.size, mapped: orgsMapped.size },
              memberships: membershipsImported, invitations: invitationsImported,
            } : {}),
          },
          file_tables: model.tables.filter((t) => t.file).map((t) => t.name),
          replaced,
          ...(groups ? {
            merged,
            organizations: [...orgMap].map(([source, id]) => ({
              source, organization_id: id, name: database.get('SELECT name FROM organizations WHERE id = ?', id)?.name ?? null,
              created: orgsCreated.has(id),
            })),
            handed_over: handedOver.map(({ id, name, kind, heir, user_id: userId }) => ({
              organization_id: id, name, kind, user_id: userId, heir,
            })),
          } : {}),
          left_out: { tables: leftOut, files: problems },
        };
      });

      // Committed: the files go where their rows say, and what was replaced leaves the disk.
      // A staged file two rows share is copied for the first and moved for the last.
      const uses = new Map();
      for (const move of moves) uses.set(move.from, (uses.get(move.from) || 0) + 1);
      for (const move of moves) {
        const destination = uploads.resolve(move.to);
        try {
          fs.mkdirSync(path.dirname(destination), { recursive: true });
          const left = uses.get(move.from) - 1;
          uses.set(move.from, left);
          if (left > 0) fs.copyFileSync(move.from, destination);
          else {
            try { fs.renameSync(move.from, destination); } catch (err) {
              if (err.code !== 'EXDEV') throw err;
              fs.copyFileSync(move.from, destination);
            }
          }
        } catch (err) {
          log(`[data] an imported file could not be put in place (${move.to}): ${err.code || err.message}`);
        }
      }
      for (const old of replacedFiles) uploads?.remove(old);
      cleanStaging();

      audit?.record({
        action: 'data.import', actor: user, req,
        meta: {
          scope: manifest.scope, into: mode, accounts: result.accounts.length, rows: Object.values(result.imported.tables).reduce((a, b) => a + b, 0),
          files: result.imported.files, ...(groups ? { organizations: result.organizations.length } : {}),
        },
      });
      // Whoever has the app open sees it all without reloading by hand: someone's own, they; with
      // "replace", whoever shared something with them too (a list handed over has a new owner), and
      // when a group others are in changed (rows came into one, or someone left it), its members.
      // A whole install's: everyone.
      const shared = groups && (result.imported.organizations.mapped > 0 || result.handed_over.length > 0);
      live?.publish({ audience: mode === 'account' ? [...audienceOf(user, near, shared ? result : null)] : null, event: 'resync', data: {} });
      for (const { user_id: id } of result.accounts) accounts.changed?.(id);
      // What was emptied leaves nothing elsewhere either (a host's links), as when it is erased.
      if (mode === 'account' && Object.keys(result.replaced).length) {
        try { onErased?.(user); } catch (error) { log(`[${app.id}] after replacing user ${user.id}: ${error?.stack || error}`); }
      }
      return result;
    } catch (err) {
      cleanStaging();
      throw err;
    }
  }

  /* ----------------------------- pending imports ----------------------------- */

  const pendingFiles = (id) => ({
    zip: path.join(importsDir, `${id}.zip`), meta: path.join(importsDir, `${id}.json`), staging: path.join(importsDir, `${id}.files`),
  });
  function forget(id) {
    const files = pendingFiles(id);
    for (const file of [files.zip, files.meta, `${files.zip}.partial`]) fs.rmSync(file, { force: true });
    fs.rmSync(files.staging, { recursive: true, force: true });
  }
  /** The pending import `id` of this person in this mode, or 404: another person's is never found. */
  function pending(id, { mode, user }) {
    if (!TOKEN.test(String(id))) throw notFound('import_not_found');
    const files = pendingFiles(id);
    let meta = null;
    try { meta = JSON.parse(fs.readFileSync(files.meta, 'utf8')); } catch { meta = null; }
    if (!meta || meta.owner !== user.id || meta.mode !== mode || !fs.existsSync(files.zip)) throw notFound('import_not_found');
    if (clock() - Date.parse(meta.created_at) > PENDING_MS) {
      forget(id);
      throw notFound('import_not_found');
    }
    return files;
  }

  /** Streams an upload to disk, refusing more than `limit` bytes. */
  async function receiveFile(req, target, limit) {
    let size = 0;
    const counter = new Transform({
      transform(chunk, _encoding, done) {
        size += chunk.length;
        // The size it may have, for the page to say it (Settings: errors.file_too_large).
        if (size > limit) done(new HttpError(413, 'file_too_large', { max_mb: Math.floor(limit / MB) }));
        else done(null, chunk);
      },
    });
    try {
      await pipeline(req, counter, fs.createWriteStream(target));
    } catch (err) {
      fs.rmSync(target, { force: true });
      throw err instanceof HttpError ? err : badRequest('upload_cut');
    }
    if (!size) {
      fs.rmSync(target, { force: true });
      throw badRequest('file_empty');
    }
  }

  /**
   * The bytes waiting in DATA_DIR/imports, of everyone's pending imports, and the room reserved for
   * the accounts' uploads under way (whose files on disk are counted by that room instead).
   */
  function pendingBytes() {
    let bytes = reserved;
    let names = [];
    try { names = fs.readdirSync(importsDir); } catch { return bytes; }
    for (const name of names) {
      if (receiving.has(name)) continue;
      try {
        const stat = fs.statSync(path.join(importsDir, name));
        if (stat.isFile()) bytes += stat.size;
      } catch { /* gone meanwhile */ }
    }
    return bytes;
  }

  /** The pending imports of this person in this mode but `keep`: one waits at a time. */
  function forgetOthers({ mode, user }, keep) {
    let names = [];
    try { names = fs.readdirSync(importsDir); } catch { return; }
    for (const name of names) {
      const id = /^(.+)\.json$/.exec(name)?.[1];
      if (!id || id === keep || !TOKEN.test(id)) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(importsDir, name), 'utf8'));
        if (meta?.owner === user.id && meta?.mode === mode) forget(id);
      } catch { /* not one, or gone */ }
    }
  }

  // Uploads under way, one per person (and one for the install): its slot in `begin` is taken only
  // once the file is on disk, or a slow upload held one of the three for everyone.
  const uploading = new Set();
  // The room the accounts' uploads under way may still take, and their files: reserved before a byte
  // comes in, so uploads that start together can't each find the folder below its ceiling.
  let reserved = 0;
  const receiving = new Set();

  /**
   * Takes an uploaded copy, checks it and answers what importing it would do.
   * It waits in DATA_DIR/imports for a day, for this person only, and only one: a new one lets the
   * one before go. Someone's pending copies together may take `max.pending` of the disk.
   */
  async function receive(req, { mode, user }) {
    const key = mode === 'install' ? 'install' : `user:${user.id}`;
    if (uploading.has(key)) throw conflict('data_busy');
    // An account's upload may take what it declares, or else the most one may: never more than the
    // folder's ceiling. The administrator's aren't counted.
    const most = mode === 'install' ? max.upload[mode] : Math.min(max.upload[mode], max.pending);
    const declared = Number(req.headers?.['content-length']);
    const room = mode === 'install' ? 0 : Number.isSafeInteger(declared) && declared > 0 ? Math.min(declared, most) : most;
    if (mode !== 'install' && pendingBytes() + room > max.pending) throw conflict('data_busy');
    uploading.add(key);
    const id = randomToken(18);
    const files = pendingFiles(id);
    const partial = `${id}.zip.partial`;
    reserved += room;
    if (room) receiving.add(partial);
    let release = null;
    try {
      fs.mkdirSync(importsDir, { recursive: true });
      await receiveFile(req, `${files.zip}.partial`, most);
      release = begin(key);
      fs.renameSync(`${files.zip}.partial`, files.zip);
      fs.writeFileSync(files.meta, JSON.stringify({ owner: user.id, mode, created_at: iso() }));
      const archive = await readArchive(files.zip, { by: mode });
      try {
        const plan = { import_id: id, ...planFor(archive, { mode, user }) };
        forgetOthers({ mode, user }, id);
        return plan;
      } finally {
        await archive.zip.close();
      }
    } catch (err) {
      forget(id);
      throw err;
    } finally {
      uploading.delete(key);
      reserved -= room;
      receiving.delete(partial);
      release?.();
    }
  }

  /** Applies a pending import, and lets its file go. */
  async function apply(id, { mode, user, decisions = [], replace = false, handOver = null, req = null }) {
    const files = pending(id, { mode, user });
    const release = begin(mode === 'install' ? 'install' : `user:${user.id}`);
    try {
      const archive = await readArchive(files.zip, { by: mode });
      let result;
      try {
        result = await applyArchive(archive, { mode, user, decisions, replace, handOver, req, staging: files.staging, by: mode });
      } finally {
        await archive.zip.close();
      }
      // Applied: the upload has done its job. A refusal keeps it, to try again with other choices.
      forget(id);
      return result;
    } finally {
      release();
    }
  }

  function discard(id, { mode, user }) {
    pending(id, { mode, user });
    forget(id);
  }

  /** What an import of a file on disk would do (the command line, with the administrator's ceilings). */
  async function planFile(file, { mode, user = null, decisions = [], replace = false, by = 'install' }) {
    const archive = await readArchive(file, { by });
    try {
      return planFor(archive, { mode, user, decisions, replace });
    } finally {
      await archive.zip.close();
    }
  }

  /** Applies a file on disk (the command line, with the administrator's ceilings). */
  async function applyFile(file, { mode, user = null, decisions = [], replace = false, handOver = true, by = 'install' }) {
    const release = begin(mode === 'install' ? 'install' : `user:${user.id}`);
    try {
      fs.mkdirSync(importsDir, { recursive: true });
      const archive = await readArchive(file, { by });
      try {
        return await applyArchive(archive, {
          mode, user, decisions, replace, handOver, staging: path.join(importsDir, `${randomToken(12)}.files`), by,
        });
      } finally {
        await archive.zip.close();
      }
    } finally {
      release();
    }
  }

  /** Pending imports nobody applied, after a day. */
  function purge() {
    let names = [];
    try { names = fs.readdirSync(importsDir); } catch { return 0; }
    let removed = 0;
    for (const name of names) {
      const full = path.join(importsDir, name);
      try {
        if (clock() - fs.statSync(full).mtimeMs <= PENDING_MS) continue;
        fs.rmSync(full, { recursive: true, force: true });
        removed += 1;
      } catch { /* taken meanwhile */ }
    }
    return removed;
  }

  return {
    model, max, prepareExport, prepareExportAsync, receive, apply, discard, planFile, applyFile, purge, begin, erase,
    /** For tests and tools: the pieces under the service. */
    readArchive, schemaVersions,
  };
}

/* ---------------------------------- the routes --------------------------------- */

/**
 * `GET /api/me/export` (someone's own copy), `POST /api/me/import` (upload →
 * what it would do), `POST /api/me/import/:id` (apply, `{ replace }`) and
 * `DELETE /api/me/import/:id`; and the same under `/api/admin/` for the whole
 * install, whose apply takes `{ accounts: [decisions] }`. `POST /api/me/erase`
 * empties someone's own data, asked again who they are (`confirm`, api.js
 * identityCheck), and so does an import that replaces (`{ replace: true }`
 * empties the same before it brings the copy in).
 */
export function registerPortabilityApi(router, {
  portability, audit = null, limiter = null, confirm = null, confirmAdmin = null, log = console.log,
}) {
  const signedIn = (ctx) => {
    if (!ctx.user) throw unauthorized();
    return ctx.user;
  };
  // Opening a copy is the heaviest thing anyone with an account can ask for: a
  // few times every quarter of an hour is plenty to bring one's data in, retries included.
  const brake = (user) => {
    const allowed = limiter?.allowTo('import', `user:${user.id}`);
    if (allowed && !allowed.allowed) throw new HttpError(429, 'too_many_attempts', { retry_after: allowed.retryAfter });
    return user;
  };
  const admin = (ctx) => {
    const user = signedIn(ctx);
    if (user.role !== 'admin') throw forbidden('admin_only');
    return user;
  };

  async function download(ctx, { scope, user }) {
    const release = portability.begin(scope === 'install' ? 'install' : `user:${user.id}`);
    try {
      // `?run=`: the run of a host's other modules exported with it (the copy says which it is of).
      const run = scope === 'install' ? ctx.query?.get('run') ?? null : null;
      const job = await portability.prepareExportAsync({ scope, userId: user.id, run });
      const ascii = job.filename.replace(/[^\w.-]/g, '_');
      ctx.res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(job.filename)}`,
        'Cache-Control': 'no-store',
      });
      try {
        const manifest = await job.write(ctx.res);
        audit?.record({
          action: 'data.export', actor: user, req: ctx.req,
          meta: { scope, users: manifest.users, files: manifest.files.count, missing: manifest.files.missing },
        });
      } catch (err) {
        // The headers are gone: cutting is the honest answer, or the browser keeps half a zip as if whole.
        log(`[data] export cut: ${err.message}`);
        ctx.res.destroy();
      }
    } finally {
      release();
    }
  }

  router.get('/api/me/export', (ctx) => download(ctx, { scope: 'account', user: signedIn(ctx) }));
  router.post('/api/me/import', async (ctx) => {
    sendJson(ctx.res, 200, await portability.receive(ctx.req, { mode: 'account', user: brake(signedIn(ctx)) }));
  });
  router.post('/api/me/import/:id', async (ctx) => {
    const user = brake(signedIn(ctx));
    const body = await readJson(ctx.req);
    // `hand_over`: the ids of the groups the person was shown "replace" takes them out of (the plan's).
    const shown = Array.isArray(body.hand_over) ? body.hand_over.filter((v) => Number.isSafeInteger(v)) : null;
    if (body.replace === true && confirm) await confirm(ctx, user, body);
    sendJson(ctx.res, 200, await portability.apply(ctx.params.id, {
      mode: 'account', user, replace: body.replace === true, handOver: shown, req: ctx.req,
    }));
  });
  router.delete('/api/me/import/:id', (ctx) => {
    portability.discard(ctx.params.id, { mode: 'account', user: signedIn(ctx) });
    sendJson(ctx.res, 204, null);
  });
  if (confirm) {
    router.post('/api/me/erase', async (ctx) => {
      const user = signedIn(ctx);
      const body = await readJson(ctx.req);
      await confirm(ctx, user, body);
      sendJson(ctx.res, 200, portability.erase(user, { req: ctx.req }));
    });
  }

  router.get('/api/admin/export', (ctx) => download(ctx, { scope: 'install', user: admin(ctx) }));
  router.post('/api/admin/import', async (ctx) => {
    sendJson(ctx.res, 200, await portability.receive(ctx.req, { mode: 'install', user: admin(ctx) }));
  });
  router.post('/api/admin/import/:id', async (ctx) => {
    const user = admin(ctx);
    const body = await readJson(ctx.req);
    // An account made new as an administrator asks the admin again, as /api/admin/users does (api.js):
    // a stolen session would otherwise make an admin of its own through its install's copy.
    const makesAdmin = Array.isArray(body.accounts) && body.accounts.some((d) => d?.create?.role === 'admin');
    if (makesAdmin && confirmAdmin) await confirmAdmin(ctx, body, { recent: true });
    sendJson(ctx.res, 200, await portability.apply(ctx.params.id, { mode: 'install', user, decisions: body.accounts, req: ctx.req }));
  });
  router.delete('/api/admin/import/:id', (ctx) => {
    portability.discard(ctx.params.id, { mode: 'install', user: admin(ctx) });
    sendJson(ctx.res, 204, null);
  });
}
