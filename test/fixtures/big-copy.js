/**
 * An app with a table as big as people's histories get (test/portability-size.test.js), and, run on
 * its own, a copy of it made in a process with little memory:
 *
 *   node --max-old-space-size=64 test/fixtures/big-copy.js <data folder> <copy.zip> <account|install> <async|sync>
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createSuite } from '../../app.js';

export const PRODUCT = { app: { id: 'demo', name: 'Demo', port: 3999, languages: ['en', 'es'] }, accounts: { minPasswordLength: 8 } };

export const MIGRATIONS = [{
  version: 1,
  name: 'demo',
  up: (d) => d.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      display_name TEXT NOT NULL, password_hash TEXT, role TEXT NOT NULL DEFAULT 'user', prefs TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')));
    CREATE TABLE routes (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL);
    CREATE TABLE points (id INTEGER PRIMARY KEY AUTOINCREMENT, route_id INTEGER NOT NULL REFERENCES routes(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, previous_id INTEGER REFERENCES points(id) ON DELETE SET NULL,
      at TEXT NOT NULL, latitude REAL NOT NULL, longitude REAL NOT NULL, altitude REAL, speed REAL, heading REAL, accuracy REAL,
      battery INTEGER, steps INTEGER, distance REAL, climb REAL, temperature REAL, pressure REAL, source TEXT, kind TEXT, note TEXT);
  `),
}];

export const DATA = {
  tables: {
    routes: { refs: { user_id: 'users' } },
    points: { refs: { route_id: 'routes', user_id: 'users', previous_id: 'points' } },
  },
};

/** The app over a data folder. */
export const openInstall = (dir, env = {}) => createSuite({
  config: PRODUCT, migrations: MIGRATIONS, log: () => {}, exitOnError: false, env: { DATA_DIR: dir, PORT: '0', BASE_URL: 'http://127.0.0.1', ...env },
});

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [dir, file, scope, how] = process.argv.slice(2);
  const suite = openInstall(dir);
  const portability = suite.portabilityFor(DATA, { version: '1.0.0' });
  const options = { scope, userId: scope === 'account' ? suite.accounts.byUsername('ana').id : null };
  const job = how === 'sync' ? portability.prepareExport(options) : await portability.prepareExportAsync(options);
  await job.write(fs.createWriteStream(file));
  suite.database.close();
}
