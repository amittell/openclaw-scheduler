import './isolate-environment.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync,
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

function runBackup(args, { path, staging = join(tempRoot, 'staging') } = {}) {
  return spawnSync(process.execPath, [backupScript, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      PATH: path,
      SCHEDULER_DB: schedulerDb,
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
