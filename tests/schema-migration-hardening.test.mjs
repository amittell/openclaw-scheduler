import './isolate-environment.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';

import { applyBundledSchema, closeDb, getDb, initDb, setDbPath } from '../db.js';
import migrateConsolidate from '../migrate-consolidate.js';
import { sendMessage } from '../messages.js';
import { SCHEDULER_SCHEMA_VERSION } from '../scheduler-schema.js';

const root = resolve(import.meta.dirname, '..');
const tmpRoot = mkdtempSync(join(tmpdir(), 'scheduler-schema-migration-'));

after(() => {
  closeDb();
  rmSync(tmpRoot, { recursive: true, force: true });
});

// The timestamp columns the consolidator adds with DEFAULT CURRENT_TIMESTAMP.
const LEGACY_TIMESTAMP_COLUMNS = [
  ['jobs', 'created_at'],
  ['jobs', 'updated_at'],
  ['messages', 'created_at'],
  ['approvals', 'requested_at'],
  ['task_tracker', 'created_at'],
  ['runs', 'last_heartbeat'],
];

// Partial tables from an early release, none of which has the timestamp
// columns above. With `withRows` each table holds a row, which is what makes
// SQLite refuse ADD COLUMN ... DEFAULT CURRENT_TIMESTAMP.
function createLegacyDb(name, { withRows }) {
  const dbPath = join(tmpRoot, `${name}.db`);
  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE jobs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        schedule_cron TEXT NOT NULL,
        schedule_tz TEXT NOT NULL DEFAULT 'UTC',
        session_target TEXT NOT NULL DEFAULT 'isolated',
        payload_kind TEXT NOT NULL,
        payload_message TEXT NOT NULL,
        run_timeout_ms INTEGER NOT NULL DEFAULT 300000,
        delivery_mode TEXT DEFAULT 'none',
        delivery_opt_out_reason TEXT DEFAULT NULL,
        origin TEXT DEFAULT NULL
      );
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        started_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE messages (id TEXT PRIMARY KEY, to_agent TEXT, content TEXT);
      CREATE TABLE approvals (id TEXT PRIMARY KEY);
      CREATE TABLE task_tracker (id TEXT PRIMARY KEY);
      CREATE TABLE agents (id TEXT PRIMARY KEY, name TEXT, status TEXT, last_seen_at TEXT, session_key TEXT, capabilities TEXT);
      CREATE TABLE schema_migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO schema_migrations (version) VALUES (14);
    `);
    if (withRows) {
      db.exec(`
        INSERT INTO jobs (id, name, schedule_cron, session_target, payload_kind, payload_message, delivery_mode, origin)
        VALUES ('legacy-job', 'Legacy job', '0 * * * *', 'shell', 'shellCommand', 'echo legacy', 'none', 'system');
        INSERT INTO runs (id, job_id, status) VALUES ('legacy-run', 'legacy-job', 'ok');
        INSERT INTO messages (id, to_agent, content) VALUES ('legacy-message', 'main', 'legacy message text');
        INSERT INTO approvals (id) VALUES ('legacy-approval');
        INSERT INTO task_tracker (id) VALUES ('legacy-tracker');
      `);
    }
  } finally {
    db.close();
  }
  return dbPath;
}

async function openDb(dbPath) {
  closeDb();
  setDbPath(dbPath);
  await initDb();
  return getDb();
}

// Starts another process that takes the database's write lock (BEGIN
// IMMEDIATE plus an uncommitted write) and holds it for holdMs. Resolves once
// the lock is held; `exit` resolves with the holder's exit code.
async function holdWriteLock(dbPath, name, holdMs) {
  const lockedMarker = join(tmpRoot, `${name}.ready`);
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import Database from 'better-sqlite3';
    import { writeFileSync } from 'node:fs';
    const db = new Database(process.env.LOCK_DB_PATH);
    db.exec('BEGIN IMMEDIATE');
    db.exec("CREATE TABLE other_process_probe (id TEXT); INSERT INTO other_process_probe (id) VALUES ('written')");
    writeFileSync(process.env.LOCK_READY_PATH, 'locked');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.LOCK_HOLD_MS));
    db.exec('COMMIT');
    db.close();
  `], {
    cwd: root,
    env: { ...process.env, LOCK_DB_PATH: dbPath, LOCK_READY_PATH: lockedMarker, LOCK_HOLD_MS: String(holdMs) },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const lock = { stderr: '' };
  holder.stderr.on('data', chunk => { lock.stderr += chunk; });
  lock.exit = new Promise(resolveExit => holder.on('exit', code => resolveExit(code)));

  const deadline = Date.now() + 15_000;
  while (!existsSync(lockedMarker)) {
    assert.ok(Date.now() < deadline, `lock holder did not start: ${lock.stderr}`);
    await delay(20);
  }
  return lock;
}

function columnInfo(db, table, column) {
  return db.prepare(`PRAGMA table_info(${table})`).all().find(entry => entry.name === column);
}

test('consolidation upgrades legacy tables that already hold rows (review M1)', async () => {
  const dbPath = createLegacyDb('legacy-with-rows', { withRows: true });
  // Before the fix this failed with DB_INIT_FAILED:
  // "Cannot add a column with non-constant default".
  const db = await openDb(dbPath);

  for (const [table, column] of LEGACY_TIMESTAMP_COLUMNS) {
    assert.ok(columnInfo(db, table, column), `${table}.${column} was added`);
    const nulls = db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} IS NULL`).get().count;
    assert.equal(nulls, 0, `existing ${table} rows have ${column} backfilled`);
  }
  assert.match(
    db.prepare("SELECT created_at FROM messages WHERE id = 'legacy-message'").get().created_at,
    /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/,
    'backfilled timestamps use the SQLite datetime format',
  );
  assert.equal(
    db.prepare("SELECT body FROM messages WHERE id = 'legacy-message'").get().body,
    'legacy message text',
    'legacy messages.content is still copied into body',
  );
  assert.equal(
    db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version,
    SCHEDULER_SCHEMA_VERSION,
  );

  // Inserts that omit the column (sendMessage does not name created_at) still
  // get a timestamp, as they would from the column default on a fresh install.
  const message = sendMessage({ from_agent: 'a', to_agent: 'b', body: 'after the upgrade' });
  const stored = db.prepare('SELECT created_at FROM messages WHERE id = ?').get(message.id);
  assert.ok(stored.created_at, 'a message inserted after the upgrade has created_at');
  db.prepare("INSERT INTO runs (id, job_id, status) VALUES ('after-upgrade-run', 'legacy-job', 'ok')").run();
  assert.ok(
    db.prepare("SELECT last_heartbeat FROM runs WHERE id = 'after-upgrade-run'").get().last_heartbeat,
    'a run inserted after the upgrade has last_heartbeat',
  );

  assert.equal(migrateConsolidate(), false, 'the upgraded database is a consolidation no-op');
  const reopened = await openDb(dbPath);
  assert.equal(
    reopened.prepare('SELECT COUNT(*) AS count FROM messages WHERE created_at IS NULL').get().count,
    0,
  );
});

test('legacy tables without rows keep the CURRENT_TIMESTAMP column default (review M1)', async () => {
  const dbPath = createLegacyDb('legacy-empty', { withRows: false });
  const db = await openDb(dbPath);
  for (const [table, column] of LEGACY_TIMESTAMP_COLUMNS) {
    assert.equal(columnInfo(db, table, column)?.dflt_value, 'CURRENT_TIMESTAMP', `${table}.${column} default`);
  }
  assert.equal(
    db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_legacy_%'").get().count,
    0,
    'no fallback trigger is installed when the default could be added',
  );
});

test('a concurrent migrator adding the timestamp column first does not fail the fallback (review M1)', async () => {
  const dbPath = createLegacyDb('legacy-concurrent-fallback', { withRows: true });
  closeDb();
  setDbPath(dbPath);
  const db = getDb();
  // Simulate the race: each DEFAULT CURRENT_TIMESTAMP add is refused for the
  // non-constant default, and another process adds the same column (without
  // a default) before this one runs its fallback ALTER.
  const originalExec = db.exec;
  const raced = [];
  db.exec = function execWithRace(sql) {
    if (typeof sql === 'string' && /^ALTER TABLE \w+ ADD COLUMN \w+ TEXT DEFAULT CURRENT_TIMESTAMP$/.test(sql)) {
      originalExec.call(this, sql.slice(0, -' DEFAULT CURRENT_TIMESTAMP'.length));
      raced.push(sql);
      throw new Error('Cannot add a column with non-constant default');
    }
    return originalExec.call(this, sql);
  };
  try {
    // Before the fix the fallback ALTER threw "duplicate column name".
    migrateConsolidate();
  } finally {
    db.exec = originalExec;
  }
  assert.ok(raced.length >= LEGACY_TIMESTAMP_COLUMNS.length, 'every legacy timestamp column went through the race');
  for (const [table, column] of LEGACY_TIMESTAMP_COLUMNS) {
    assert.ok(columnInfo(db, table, column), `${table}.${column} exists`);
    const nulls = db.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE ${column} IS NULL`).get().count;
    assert.equal(nulls, 0, `existing ${table} rows have ${column} backfilled`);
  }
  assert.equal(
    db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version,
    SCHEDULER_SCHEMA_VERSION,
  );
});

test('consolidation waits for another process that holds the write lock (review M2)', async () => {
  const dbPath = createLegacyDb('legacy-locked', { withRows: false });
  // Longer than the connection's usual 5 s busy timeout, which is what a
  // second process migrating at the same time used to fail on.
  const lock = await holdWriteLock(dbPath, 'legacy-locked', 7000);

  const startedAt = Date.now();
  const db = await openDb(dbPath);
  const waitedMs = Date.now() - startedAt;
  assert.equal(await lock.exit, 0, lock.stderr);
  assert.ok(waitedMs >= 1000, `consolidation ran while the other process held the lock (${waitedMs} ms)`);
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM other_process_probe').get().count,
    1,
    'the other process committed its write',
  );
  assert.equal(
    db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version,
    SCHEDULER_SCHEMA_VERSION,
  );
  assert.equal(db.pragma('busy_timeout', { simple: true }), 5000, 'the usual busy timeout is restored');
});

test('schema.sql seeds exactly the versions up to SCHEDULER_SCHEMA_VERSION (review M3)', () => {
  const schema = readFileSync(join(root, 'schema.sql'), 'utf8');
  const seeded = [...schema.matchAll(/INSERT OR IGNORE INTO schema_migrations \(version\) VALUES \((\d+)\);/g)]
    .map(match => Number(match[1]));
  assert.ok(seeded.length > 0, 'schema.sql seeds schema_migrations');
  assert.equal(Math.max(...seeded), SCHEDULER_SCHEMA_VERSION);
  assert.deepEqual(
    [...new Set(seeded)].sort((left, right) => left - right),
    Array.from({ length: SCHEDULER_SCHEMA_VERSION }, (_, index) => index + 1),
  );
});

test('consolidation records and refuses versions from SCHEDULER_SCHEMA_VERSION (review M3)', async () => {
  const dbPath = createLegacyDb('version-source', { withRows: false });
  const db = await openDb(dbPath);
  assert.deepEqual(
    db.prepare('SELECT version FROM schema_migrations ORDER BY version').all().map(row => row.version),
    Array.from({ length: SCHEDULER_SCHEMA_VERSION }, (_, index) => index + 1),
  );

  db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(SCHEDULER_SCHEMA_VERSION + 1);
  assert.throws(
    () => migrateConsolidate(),
    err => err.code === 'SCHEMA_VERSION_UNSUPPORTED'
      && err.message.includes(`newer than supported version ${SCHEDULER_SCHEMA_VERSION}`),
  );
});

test('schema apply waits for another process that holds the write lock (review M2)', async () => {
  const dbPath = join(tmpRoot, 'schema-apply-locked.db');
  await openDb(dbPath);
  // Shorter than the usual 5 s busy timeout. Before the fix the schema apply
  // ran in a deferred transaction, read first, and then failed at once with
  // "database is locked" when it tried to write.
  const lock = await holdWriteLock(dbPath, 'schema-apply-locked', 1500);

  const startedAt = Date.now();
  applyBundledSchema('locked schema apply');
  const waitedMs = Date.now() - startedAt;
  assert.equal(await lock.exit, 0, lock.stderr);
  assert.ok(waitedMs >= 500, `the schema apply waited for the other process (${waitedMs} ms)`);
  assert.equal(
    getDb().prepare('SELECT COUNT(*) AS count FROM other_process_probe').get().count,
    1,
    'the other process committed its write',
  );
});

test('initDb keeps the migration busy timeout through the schema re-apply (review M2)', async () => {
  const dbPath = createLegacyDb('legacy-reapply-timeout', { withRows: false });
  const schemaText = readFileSync(join(root, 'schema.sql'), 'utf8');
  closeDb();
  setDbPath(dbPath);
  const db = getDb();
  const originalExec = db.exec;
  const schemaApplyTimeouts = [];
  db.exec = function execWithTimeoutProbe(sql) {
    if (sql === schemaText) schemaApplyTimeouts.push(this.pragma('busy_timeout', { simple: true }));
    return originalExec.call(this, sql);
  };
  try {
    await initDb();
  } finally {
    db.exec = originalExec;
  }
  assert.ok(schemaApplyTimeouts.length > 0, 'the schema was re-applied after consolidation');
  // Before the fix the re-apply ran after consolidation had already restored
  // the usual 5 s, so a process still migrating could make it fail.
  for (const timeout of schemaApplyTimeouts) {
    assert.ok(timeout >= 60_000, `schema re-apply ran with busy_timeout ${timeout}`);
  }
  assert.equal(db.pragma('busy_timeout', { simple: true }), 5000, 'the usual busy timeout is restored');
});

test('a migrator that waited for another one does not rebuild completion_debts again (review M2)', async () => {
  const dbPath = createLegacyDb('legacy-completion-debts', { withRows: false });
  const seed = new Database(dbPath);
  try {
    // Pre-v28 completion debts: keyed by task_label, no id or delivery_scope.
    seed.exec(`
      CREATE TABLE completion_debts (
        task_label              TEXT PRIMARY KEY,
        session_key             TEXT,
        source                  TEXT NOT NULL DEFAULT 'dispatch',
        status                  TEXT NOT NULL DEFAULT 'tracking',
        open_reason             TEXT,
        close_reason            TEXT,
        opened_at               TEXT,
        closed_at               TEXT,
        last_checkin_at         TEXT,
        last_progress_at        TEXT,
        last_visible_update_at  TEXT,
        final_reported_at       TEXT,
        last_reminder_at        TEXT,
        reminder_count          INTEGER NOT NULL DEFAULT 0,
        awaiting_user           INTEGER NOT NULL DEFAULT 0,
        no_reply                INTEGER NOT NULL DEFAULT 0,
        metadata                TEXT,
        created_at              TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at              TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO completion_debts (task_label, session_key) VALUES ('legacy-task', 'session-1');
    `);
  } finally {
    seed.close();
  }

  closeDb();
  setDbPath(dbPath);
  const db = getDb();
  // This process has inspected the schema and is about to migrate when
  // another process migrates the whole database first (as if this one had
  // been waiting for its write lock).
  const originalExec = db.exec;
  let otherMigrator = null;
  let idsAfterOtherMigrator = null;
  db.exec = function execAfterOtherMigrator(sql) {
    if (!otherMigrator) {
      otherMigrator = spawnSync(process.execPath, ['--input-type=module', '-e', `
        const { closeDb, setDbPath } = await import(process.env.DB_MODULE_URL);
        const { default: migrateConsolidate } = await import(process.env.CONSOLIDATE_MODULE_URL);
        setDbPath(process.env.MIGRATE_DB_PATH);
        if (!migrateConsolidate()) throw new Error('the other migrator found nothing to do');
        closeDb();
      `], {
        cwd: root,
        env: {
          ...process.env,
          DB_MODULE_URL: pathToFileURL(join(root, 'db.js')).href,
          CONSOLIDATE_MODULE_URL: pathToFileURL(join(root, 'migrate-consolidate.js')).href,
          MIGRATE_DB_PATH: dbPath,
        },
        encoding: 'utf8',
        windowsHide: true,
      });
      idsAfterOtherMigrator = db.prepare('SELECT id, delivery_scope FROM completion_debts ORDER BY task_label').all();
    }
    return originalExec.call(this, sql);
  };
  try {
    migrateConsolidate();
  } finally {
    db.exec = originalExec;
  }

  assert.equal(otherMigrator?.status, 0, otherMigrator?.stderr);
  assert.equal(idsAfterOtherMigrator.length, 1, 'the other migrator rebuilt completion_debts');
  assert.match(idsAfterOtherMigrator[0].id, /^[0-9a-f]{32}$/);
  // Before the fix this process repeated the legacy rebuild from its earlier
  // reading of the schema and gave the debt a new random id.
  assert.deepEqual(
    db.prepare('SELECT id, delivery_scope FROM completion_debts ORDER BY task_label').all(),
    idsAfterOtherMigrator,
    'the completion debt keeps the id the first migration gave it',
  );
});

test('an upgrade interrupted after the fallback ALTER is repaired on the next start (review M1)', async () => {
  const dbPath = createLegacyDb('legacy-interrupted-fallback', { withRows: true });
  const db = await openDb(dbPath);
  assert.equal(migrateConsolidate(), false, 'the upgraded database is a consolidation no-op');

  // A start that added the columns without a default (the fallback ALTER
  // commits on its own) and stopped before the backfill transaction
  // committed: no insert triggers, timestamps still NULL.
  for (const [table, column] of LEGACY_TIMESTAMP_COLUMNS) {
    db.exec(`DROP TRIGGER trg_legacy_${table}_${column}_default`);
  }
  db.exec('UPDATE messages SET created_at = NULL');

  // Before the fix the no-op check passed and the repair never ran again.
  assert.equal(migrateConsolidate(), true, 'consolidation runs again to finish the repair');
  for (const [table, column] of LEGACY_TIMESTAMP_COLUMNS) {
    assert.equal(
      db.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'trigger' AND name = ?")
        .get(`trg_legacy_${table}_${column}_default`).count,
      1,
      `${table}.${column} has its insert trigger again`,
    );
  }
  assert.equal(
    db.prepare('SELECT COUNT(*) AS count FROM messages WHERE created_at IS NULL').get().count,
    0,
    'existing messages are stamped again',
  );
  const message = sendMessage({ from_agent: 'a', to_agent: 'b', body: 'after the repair' });
  assert.ok(
    db.prepare('SELECT created_at FROM messages WHERE id = ?').get(message.id).created_at,
    'a message inserted after the repair has created_at',
  );
  assert.equal(migrateConsolidate(), false, 'the repaired database is a no-op again');
});
