import './isolate-environment.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before } from 'node:test';
import Database from 'better-sqlite3';

import { closeDb, getDb, initDb, setDbPath } from '../db.js';
import { acquireDispatcherLease, getDispatcherLease } from '../runtime-lease.js';
import {
  BACKUP_EXIT_MC_MISSING,
  BackupError,
  DISPATCHER_LEASE_NAME,
  classifyBackupFailure,
  createConsistentSnapshot,
} from '../backup.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const backupScript = join(repoRoot, 'backup.js');
const tempRoot = mkdtempSync(join(tmpdir(), 'scheduler-backup-safety-'));
const schedulerDb = join(tempRoot, 'scheduler.db');
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX shell stubs and modes only' : false };

function fakeMcDir(name, script) {
  const dir = join(tempRoot, name);
  mkdirSync(dir, { recursive: true });
  const mcPath = join(dir, 'mc');
  writeFileSync(mcPath, `#!/bin/sh\n${script}\n`);
  chmodSync(mcPath, 0o755);
  return dir;
}

function runBackup(args, { path, staging = join(tempRoot, 'staging'), db = schedulerDb } = {}) {
  return spawnSync(process.execPath, [backupScript, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: path,
      SCHEDULER_DB: db,
      SCHEDULER_BACKUP_STAGING_DIR: staging,
    },
  });
}

before(async () => {
  setDbPath(schedulerDb);
  await initDb();
});

after(() => {
  closeDb();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('snapshots include commits a checkpoint cannot reach while a reader is open', () => {
  const src = join(tempRoot, 'live.db');
  const writer = new Database(src);
  writer.pragma('journal_mode = WAL');
  writer.pragma('wal_autocheckpoint = 0');
  writer.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  writer.prepare('INSERT INTO t (v) VALUES (?)').run('before reader');

  // A long-lived reader pins an older WAL snapshot, so wal_checkpoint cannot
  // copy later frames into the main file. A raw file copy would miss them.
  const reader = new Database(src);
  reader.exec('BEGIN');
  assert.equal(reader.prepare('SELECT count(*) AS n FROM t').get().n, 1);
  const insert = writer.prepare('INSERT INTO t (v) VALUES (?)');
  for (let i = 0; i < 50; i += 1) insert.run(`after reader ${i}`);

  const dest = join(tempRoot, 'snapshot-copy.db');
  try {
    assert.equal(createConsistentSnapshot(src, dest), dest);
  } finally {
    reader.exec('COMMIT');
    reader.close();
    writer.close();
  }

  const copy = new Database(dest, { readonly: true, fileMustExist: true });
  try {
    assert.equal(copy.prepare('SELECT count(*) AS n FROM t').get().n, 51);
    assert.equal(copy.pragma('quick_check', { simple: true }), 'ok');
  } finally {
    copy.close();
  }
  if (process.platform !== 'win32') assert.equal(statSync(dest).mode & 0o777, 0o600);
});

test('a failed snapshot throws instead of falling back to a raw copy', () => {
  const dest = join(tempRoot, 'missing-source-copy.db');
  assert.throws(
    () => createConsistentSnapshot(join(tempRoot, 'does-not-exist.db'), dest),
    error => error instanceof BackupError && error.code === 'BACKUP_SNAPSHOT_FAILED',
  );
  assert.equal(existsSync(dest), false);
});

test('only the dedicated exit code turns backups off', () => {
  assert.equal(classifyBackupFailure(null), 'ok');
  assert.equal(classifyBackupFailure(Object.assign(new Error('exit 3'), { code: BACKUP_EXIT_MC_MISSING })), 'mc-missing');
  assert.equal(classifyBackupFailure(Object.assign(new Error('DB not found: /x/scheduler.db'), { code: 1 })), 'failed');
  assert.equal(classifyBackupFailure(Object.assign(new Error('404 Not Found'), { code: 1 })), 'failed');
  assert.equal(classifyBackupFailure(Object.assign(new Error('timed out'), { code: null, killed: true })), 'failed');
});

test('backup.js exits 3 when mc is missing, 1 when the upload fails, 0 when it ships', posixOnly, () => {
  const emptyBin = join(tempRoot, 'empty-bin');
  mkdirSync(emptyBin, { recursive: true });
  const missing = runBackup(['snapshot'], { path: emptyBin });
  assert.equal(missing.status, BACKUP_EXIT_MC_MISSING, missing.stderr);
  assert.match(missing.stderr, /mc binary not found/);

  const failingStaging = join(tempRoot, 'staging-failing');
  const failing = runBackup(['snapshot'], {
    path: fakeMcDir('mc-failing', 'echo "upload refused" >&2; exit 1'),
    staging: failingStaging,
  });
  assert.equal(failing.status, 1, failing.stderr);
  assert.match(failing.stderr, /Failed to upload snapshot/);
  assert.deepEqual(readdirSync(failingStaging), [], 'the staged copy is removed after a failed upload');

  const rollupFailing = runBackup(['rollup'], { path: fakeMcDir('mc-failing-rollup', 'exit 1') });
  assert.equal(rollupFailing.status, 1, rollupFailing.stderr);
  assert.match(rollupFailing.stderr, /Failed to upload rollup/);

  const shippedStaging = join(tempRoot, 'staging-ok');
  const shipped = runBackup(['snapshot'], {
    path: fakeMcDir('mc-ok', 'exit 0'),
    staging: shippedStaging,
  });
  assert.equal(shipped.status, 0, shipped.stderr);
  assert.match(shipped.stderr, /Snapshot shipped/);
  assert.equal(statSync(shippedStaging).mode & 0o777, 0o700);
});

test('restore refuses while the dispatcher lease is held and never touches the DB', posixOnly, () => {
  const lease = acquireDispatcherLease(DISPATCHER_LEASE_NAME, 'dispatcher:fixture-host:1', 120_000);
  assert.ok(lease, 'fixture dispatcher holds the lease');
  const callLog = join(tempRoot, 'restore-mc-calls.log');
  const mcDir = fakeMcDir('mc-restore', `echo "$@" >> '${callLog}'; exit 0`);
  getDb().exec("CREATE TABLE IF NOT EXISTS restore_probe (v TEXT); INSERT INTO restore_probe VALUES ('live data')");

  const run = runBackup(['restore'], { path: mcDir });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /Refusing to restore: the dispatcher lease is held by dispatcher:fixture-host:1/);
  assert.equal(existsSync(callLog), false, 'no backup is listed or downloaded');
  assert.equal(getDb().prepare('SELECT v FROM restore_probe').get().v, 'live data');
  const held = getDispatcherLease(DISPATCHER_LEASE_NAME);
  assert.equal(held.owner_id, 'dispatcher:fixture-host:1', 'the running dispatcher keeps its lease');
  assert.equal(held.fencing_token, lease.fencing_token);
  assert.equal(
    readdirSync(tempRoot).some(name => name.startsWith('scheduler.db.pre-restore.')),
    false,
  );
});

function markerDb(path, value, { leases = false, jobs = false, activeLeaseOwner = null } = {}) {
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE marker (v TEXT)');
  db.prepare('INSERT INTO marker (v) VALUES (?)').run(value);
  if (jobs) db.exec("CREATE TABLE jobs (id TEXT); INSERT INTO jobs VALUES ('a'), ('b')");
  if (leases) {
    db.exec(`CREATE TABLE dispatcher_leases (
      name TEXT PRIMARY KEY, owner_id TEXT NOT NULL, fencing_token INTEGER NOT NULL,
      acquired_at TEXT NOT NULL, renewed_at TEXT NOT NULL, expires_at TEXT NOT NULL
    )`);
    if (activeLeaseOwner) {
      db.prepare(`INSERT INTO dispatcher_leases VALUES (?, ?, 1, datetime('now'), datetime('now'), datetime('now', '+10 minutes'))`)
        .run(DISPATCHER_LEASE_NAME, activeLeaseOwner);
    }
  }
  db.close();
}

function readMarker(path) {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try { return db.prepare('SELECT v FROM marker').get().v; } finally { db.close(); }
}

// A stub MinIO bucket holding one rollup, plus a stub sqlite3 for the
// download check, so restore runs end to end without network or binaries.
function servingBin(name, fixture, callLog, { afterDownload = '' } = {}) {
  const dir = fakeMcDir(name, [
    `echo "$@" >> '${callLog}'`,
    'case "$1" in',
    '  ls)',
    '    case "$2" in',
    `      */rollups/) echo '{"key":"2026-12-19/"}' ;;`,
    `      */rollups/2026-12-19/) echo '{"key":"10.db"}' ;;`,
    '      *) exit 1 ;;',
    '    esac ;;',
    `  cp) /bin/cp '${fixture}' "$3"${afterDownload ? ` && ${afterDownload}` : ''} ;;`,
    '  *) exit 1 ;;',
    'esac',
  ].join('\n'));
  const sqlite = join(dir, 'sqlite3');
  writeFileSync(sqlite, '#!/bin/sh\necho 2\n');
  chmodSync(sqlite, 0o755);
  return dir;
}

test('restore swaps in the backup owner-only and keeps a pre-restore copy', posixOnly, () => {
  const target = join(tempRoot, 'restore-target.db');
  const fixture = join(tempRoot, 'restore-fixture.db');
  markerDb(target, 'before restore', { leases: true });
  markerDb(fixture, 'from backup', { jobs: true });
  const callLog = join(tempRoot, 'restore-ok-calls.log');

  const run = runBackup(['restore'], { path: servingBin('bin-restore-ok', fixture, callLog), db: target });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readMarker(target), 'from backup');
  assert.equal(statSync(target).mode & 0o777, 0o600);
  assert.equal(existsSync(`${target}.restore-tmp`), false);
  const preRestore = readdirSync(tempRoot).filter(name => name.startsWith('restore-target.db.pre-restore.'));
  assert.equal(preRestore.length, 1, preRestore.join(','));
  assert.equal(readMarker(join(tempRoot, preRestore[0])), 'before restore');
  assert.equal(statSync(join(tempRoot, preRestore[0])).mode & 0o777, 0o600);
});

test('restore over a damaged database needs --force and then keeps the raw files', posixOnly, () => {
  const target = join(tempRoot, 'damaged.db');
  const damaged = Buffer.from('this is not a sqlite database\n'.repeat(200));
  writeFileSync(target, damaged);
  const fixture = join(tempRoot, 'damaged-fixture.db');
  markerDb(fixture, 'from backup', { jobs: true });

  const refusedLog = join(tempRoot, 'damaged-refused-calls.log');
  const refused = runBackup(['restore'], { path: servingBin('bin-damaged-refused', fixture, refusedLog), db: target });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /Cannot read the dispatcher lease .*restore --force/);
  assert.equal(existsSync(refusedLog), false, 'nothing is listed or downloaded without --force');
  assert.deepEqual(readFileSync(target), damaged);

  const forcedLog = join(tempRoot, 'damaged-forced-calls.log');
  const forced = runBackup(['restore', '--force'], { path: servingBin('bin-damaged-forced', fixture, forcedLog), db: target });
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(readMarker(target), 'from backup');
  const preRestore = readdirSync(tempRoot).filter(name => /^damaged\.db\.pre-restore\.\d+$/.test(name));
  assert.equal(preRestore.length, 1);
  assert.deepEqual(readFileSync(join(tempRoot, preRestore[0])), damaged, 'the damaged file is archived as-is');
});

test('restore refuses to drop a WAL that another open connection keeps it from checkpointing', posixOnly, () => {
  const target = join(tempRoot, 'busy-target.db');
  const fixture = join(tempRoot, 'busy-fixture.db');
  markerDb(target, 'before restore', { leases: true });
  markerDb(fixture, 'from backup', { jobs: true });

  // An open read transaction blocks wal_checkpoint(TRUNCATE), so the WAL
  // (holding the restore lease and anything else committed) cannot be emptied.
  const reader = new Database(target);
  let run;
  try {
    reader.exec('BEGIN');
    assert.equal(reader.prepare('SELECT v FROM marker').get().v, 'before restore');
    run = runBackup(['restore'], {
      path: servingBin('bin-restore-busy', fixture, join(tempRoot, 'restore-busy-calls.log')),
      db: target,
    });
  } finally {
    reader.exec('COMMIT');
    reader.close();
  }
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /WAL could not be checkpointed; nothing was replaced/);
  assert.equal(readMarker(target), 'before restore');
  assert.equal(existsSync(`${target}.restore-tmp`), false);
  const db = new Database(target, { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare(`
      SELECT owner_id, julianday(expires_at) > julianday('now') AS active FROM dispatcher_leases WHERE name = ?
    `).get(DISPATCHER_LEASE_NAME);
    assert.match(row.owner_id, /^backup-restore:/);
    assert.equal(row.active, 0, 'the restore gives its lease back');
  } finally {
    db.close();
  }
});

test('restore into a missing DB refuses when a database appears before the swap', posixOnly, () => {
  const target = join(tempRoot, 'appeared.db');
  const fixture = join(tempRoot, 'appeared-fixture.db');
  const live = join(tempRoot, 'appeared-live.db');
  markerDb(fixture, 'from backup', { jobs: true });
  markerDb(live, 'created meanwhile', { leases: true });

  // The stub download also creates the DB, as a dispatcher starting during
  // the download would.
  const run = runBackup(['restore'], {
    path: servingBin('bin-restore-appeared', fixture, join(tempRoot, 'appeared-calls.log'), {
      afterDownload: `/bin/cp '${live}' '${target}'`,
    }),
    db: target,
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /A database was created at .* while the restore ran/);
  assert.equal(readMarker(target), 'created meanwhile');
  assert.equal(existsSync(`${target}.restore-tmp`), false);
});

test('restore over a DB without a lease table refuses when a dispatcher takes the lease meanwhile', posixOnly, () => {
  const target = join(tempRoot, 'legacy-target.db');
  const fixture = join(tempRoot, 'legacy-fixture.db');
  const migrated = join(tempRoot, 'legacy-migrated.db');
  markerDb(target, 'legacy before restore');
  markerDb(fixture, 'from backup', { jobs: true });
  markerDb(migrated, 'migrated by a dispatcher', { leases: true, activeLeaseOwner: 'dispatcher:fixture-host:2' });

  const run = runBackup(['restore'], {
    path: servingBin('bin-restore-legacy', fixture, join(tempRoot, 'legacy-calls.log'), {
      afterDownload: `/bin/cp '${migrated}' '${target}'`,
    }),
    db: target,
  });
  assert.equal(run.status, 1, run.stderr);
  assert.match(run.stderr, /lease was taken by dispatcher:fixture-host:2 during the restore/);
  assert.equal(readMarker(target), 'migrated by a dispatcher');
  assert.equal(existsSync(`${target}.restore-tmp`), false);
});
