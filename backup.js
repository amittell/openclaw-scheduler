#!/usr/bin/env node
/**
 * Scheduler DB Backup -- Ship SQLite snapshots to MinIO
 * 
 * Modes:
 *   snapshot  -- Full DB copy to MinIO (5-min granularity)
 *   rollup    -- Tagged hourly snapshot + prune old 5-min snapshots
 *   restore   -- Pull latest snapshot from MinIO and restore
 *   status    -- Show backup status (latest snapshot, count, size)
 *   prune     -- Remove snapshots older than retention policy
 * 
 * Storage layout on MinIO:
 *   scheduler-backups/scheduler/snapshots/YYYY-MM-DD/HH-MM.db
 *   scheduler-backups/scheduler/rollups/YYYY-MM-DD/HH.db
 * 
 * Retention:
 *   snapshots: 24 hours (288 files max at 5-min intervals)
 *   rollups:   7 days (168 files max)
 * 
 * Requires: MinIO client (`mc`) binary in PATH or ~/bin/mc.
 * Install: https://min.io/docs/minio/linux/reference/minio-mc.html
 *
 * Usage:
 *   node backup.js snapshot     # Ship current DB
 *   node backup.js rollup       # Hourly rollup + prune old snapshots
 *   node backup.js restore      # Restore from latest (refuses while the dispatcher runs)
 *   node backup.js restore --force  # Restore over a damaged DB whose lease cannot be read
 *   node backup.js status       # Show backup stats
 */

import Database from 'better-sqlite3';
import { execFileSync } from 'child_process';
import {
  chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, renameSync, statSync, unlinkSync,
} from 'fs';
import { join } from 'path';
import { homedir } from 'os';
import { closeDb, getDb, setDbPath } from './db.js';
import { resolveBackupStagingDir, resolveSchedulerDbPath } from './paths.js';
import {
  acquireDispatcherLease,
  getDispatcherLease,
  releaseDispatcherLease,
  renewDispatcherLease,
} from './runtime-lease.js';

const DB_PATH = resolveSchedulerDbPath({ env: process.env });
const STAGING_DIR = resolveBackupStagingDir(process.env);
const MC_ALIAS = process.env.SCHEDULER_BACKUP_MC_ALIAS || 'backupstore';
const BUCKET = process.env.SCHEDULER_BACKUP_BUCKET || 'scheduler-backups';
const PREFIX = process.env.SCHEDULER_BACKUP_PREFIX || 'scheduler';

// Find mc binary -- may be in ~/bin on some hosts
const MC_BIN = existsSync(join(homedir(), 'bin', 'mc'))
  ? join(homedir(), 'bin', 'mc')
  : 'mc';

// Retention
const SNAPSHOT_RETENTION_HOURS = 24;
const ROLLUP_RETENTION_DAYS = 7;

const LOG_PREFIX = '[backup]';

function log(level, msg) {
  const ts = new Date().toISOString();
  process.stderr.write(`${ts} ${LOG_PREFIX} [${level}] ${msg}\n`);
}

function now() {
  return new Date();
}

function mcPath(subpath) {
  return `${MC_ALIAS}/${BUCKET}/${PREFIX}/${subpath}`;
}

// The dispatcher's singleton lease (dispatcher-runtime.js).
export const DISPATCHER_LEASE_NAME = 'scheduler-dispatcher';

// Exit codes the dispatcher reads from the backup child process.
export const BACKUP_EXIT_FAILED = 1;
export const BACKUP_EXIT_MC_MISSING = 3;

export class BackupError extends Error {
  constructor(message, code = 'BACKUP_FAILED', options = {}) {
    super(message, options);
    this.name = 'BackupError';
    this.code = code;
  }
}

/**
 * Write a transactionally consistent copy of a live WAL-mode database with
 * VACUUM INTO. It reads one snapshot inside a read transaction, so writers
 * keep going and the copy can never be torn or miss committed WAL frames.
 * The destination is created owner-only before SQLite fills it. Throws on
 * failure; there is no raw-file fallback.
 */
export function createConsistentSnapshot(srcPath, destPath) {
  try { unlinkSync(destPath); } catch {}
  const fd = openSync(destPath, 'wx', 0o600);
  closeSync(fd);
  try {
    const src = new Database(srcPath, { fileMustExist: true });
    try {
      src.pragma('busy_timeout = 5000');
      src.prepare('VACUUM INTO ?').run(destPath);
    } finally {
      src.close();
    }
    if (process.platform !== 'win32') chmodSync(destPath, 0o600);
  } catch (err) {
    try { unlinkSync(destPath); } catch {}
    throw new BackupError(`Database snapshot failed: ${err.message}`, 'BACKUP_SNAPSHOT_FAILED', { cause: err });
  }
  return destPath;
}

/**
 * Classify a failed backup child process for the dispatcher. Only the
 * dedicated exit code means `mc` is missing; any other failure (including
 * messages that merely contain "not found") is an error to report, not a
 * reason to turn backups off.
 */
export function classifyBackupFailure(err) {
  if (!err) return 'ok';
  return err.code === BACKUP_EXIT_MC_MISSING ? 'mc-missing' : 'failed';
}

function hasSqlite3() {
  try {
    execFileSync('sqlite3', ['--version'], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

function runFile(bin, args, opts = {}) {
  try {
    return execFileSync(bin, args, { encoding: 'utf8', timeout: 30000, stdio: 'pipe', ...opts }).trim();
  } catch (err) {
    if (err.code === 'ENOENT' && bin === MC_BIN) {
      throw new BackupError(`mc binary not found (${MC_BIN}); install the MinIO client to use backups`, 'MC_NOT_FOUND', { cause: err });
    }
    if (!opts.ignoreError) {
      log('error', `Command failed: ${bin} ${args.join(' ')}\n${err.stderr || err.message}`);
    }
    return null;
  }
}

function runSqlite3(dbPath, sqlCmd, opts = {}) {
  return runFile('sqlite3', [dbPath, sqlCmd], opts);
}

function runMc(args, opts = {}) {
  return runFile(MC_BIN, args, opts);
}

// -- Snapshot (5-min) ----------------------------------------
function ensureStagingDir() {
  mkdirSync(STAGING_DIR, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    try { chmodSync(STAGING_DIR, 0o700); } catch {}
  }
}

// Per-invocation staging names: a manual backup and the dispatcher's can
// overlap, and neither may delete or overwrite the other's staged file.
function stagingName(kind) {
  return `scheduler-${kind}-${process.pid}-${Date.now()}.db`;
}

function requireDb() {
  if (!existsSync(DB_PATH)) throw new BackupError(`DB not found: ${DB_PATH}`, 'DB_NOT_FOUND');
}

/** Snapshot the DB to staging and upload it. Throws BackupError on failure. */
function shipSnapshot(stagingName, remotePath, label) {
  requireDb();
  ensureStagingDir();
  const stagingFile = join(STAGING_DIR, stagingName);
  try {
    createConsistentSnapshot(DB_PATH, stagingFile);
    const size = statSync(stagingFile).size;
    const uploadResult = runMc(['cp', stagingFile, remotePath]);
    if (uploadResult === null) {
      throw new BackupError(`Failed to upload ${label} to ${remotePath}`, 'BACKUP_UPLOAD_FAILED');
    }
    log('info', `${label[0].toUpperCase()}${label.slice(1)} shipped: ${remotePath} (${(size / 1024).toFixed(1)}KB)`);
    return { remotePath, size };
  } finally {
    try { unlinkSync(stagingFile); } catch {}
  }
}

function snapshot() {
  const d = now();
  const dateStr = d.toISOString().slice(0, 10);
  const timeStr = `${String(d.getUTCHours()).padStart(2, '0')}-${String(d.getUTCMinutes()).padStart(2, '0')}`;
  return shipSnapshot(stagingName('snapshot'), mcPath(`snapshots/${dateStr}/${timeStr}.db`), 'snapshot');
}

// -- Rollup (hourly) -----------------------------------------
function rollup() {
  const d = now();
  const dateStr = d.toISOString().slice(0, 10);
  const hourStr = String(d.getUTCHours()).padStart(2, '0');
  // Throws before pruning when the upload fails, so the only copies are kept.
  const result = shipSnapshot(stagingName('rollup'), mcPath(`rollups/${dateStr}/${hourStr}.db`), 'rollup');
  pruneSnapshots();
  pruneRollups();
  return result;
}

// -- Prune ---------------------------------------------------
function pruneSnapshots() {
  const cutoff = new Date(Date.now() - SNAPSHOT_RETENTION_HOURS * 3600 * 1000);
  const cutoffDate = cutoff.toISOString().slice(0, 10);

  // List snapshot date directories
  const listing = runMc(['ls', mcPath('snapshots/'), '--json'], { ignoreError: true });
  if (!listing) return;

  let pruned = 0;
  for (const line of listing.split('\n').filter(Boolean)) {
    try {
      const obj = JSON.parse(line);
      const dirName = obj.key?.replace(/\/$/, '');
      if (dirName && dirName < cutoffDate) {
        runMc(['rm', '--recursive', '--force', mcPath(`snapshots/${dirName}/`)], { ignoreError: true });
        pruned++;
        log('info', `Pruned snapshot dir: ${dirName}`);
      }
    } catch {}
  }
  if (pruned > 0) log('info', `Pruned ${pruned} old snapshot dir(s)`);
}

function pruneRollups() {
  const cutoff = new Date(Date.now() - ROLLUP_RETENTION_DAYS * 86400 * 1000);
  const cutoffDate = cutoff.toISOString().slice(0, 10);

  const listing = runMc(['ls', mcPath('rollups/'), '--json'], { ignoreError: true });
  if (!listing) return;

  let pruned = 0;
  for (const line of listing.split('\n').filter(Boolean)) {
    try {
      const obj = JSON.parse(line);
      const dirName = obj.key?.replace(/\/$/, '');
      if (dirName && dirName < cutoffDate) {
        runMc(['rm', '--recursive', '--force', mcPath(`rollups/${dirName}/`)], { ignoreError: true });
        pruned++;
        log('info', `Pruned rollup dir: ${dirName}`);
      }
    } catch {}
  }
  if (pruned > 0) log('info', `Pruned ${pruned} old rollup dir(s)`);
}

// -- Restore -------------------------------------------------
/**
 * Take the dispatcher's singleton lease so a running dispatcher is detected
 * and a starting one waits while the DB file is replaced. Throws when a live
 * dispatcher holds the lease. Returns { confirmAndClose, release }, or null
 * when the DB predates the lease table (or, with force, cannot be read); the
 * restore then re-checks with assertNoDispatcherStarted before the swap.
 */
export function holdDispatcherLeaseForRestore(dbPath, { ttlMs = 15 * 60_000, force = false } = {}) {
  setDbPath(dbPath);
  const ownerId = `backup-restore:${process.pid}:${Date.now()}`;
  let lease;
  try {
    lease = acquireDispatcherLease(DISPATCHER_LEASE_NAME, ownerId, ttlMs);
  } catch (err) {
    closeDb();
    if (/no such table/i.test(err.message)) return null;
    // A damaged database is exactly when a restore is needed, but then the
    // lease cannot be read. Require the operator to confirm the service is
    // stopped instead of guessing.
    if (force) {
      log('warn', `Cannot read the dispatcher lease (${err.message}); continuing because --force was given`);
      return null;
    }
    throw new BackupError(
      `Cannot read the dispatcher lease (${err.message}). If the database is damaged, stop the scheduler `
      + 'service and re-run: node backup.js restore --force',
      'LEASE_CHECK_FAILED',
      { cause: err },
    );
  }
  if (!lease) {
    const holder = getDispatcherLease(DISPATCHER_LEASE_NAME);
    closeDb();
    throw new BackupError(
      `Refusing to restore: the dispatcher lease is held by ${holder?.owner_id || 'another process'} `
      + `until ${holder?.expires_at || 'unknown'}. Stop the scheduler service first.`,
      'DISPATCHER_RUNNING',
    );
  }
  return {
    // Re-check and extend the lease right before the destructive steps, then
    // close the connection but keep the lease, so no dispatcher can start
    // before the file is swapped (the restored file replaces the lease row).
    // The WAL must be fully checkpointed first: the lease row and any other
    // commit then live in the main file, so removing the WAL loses nothing.
    confirmAndClose() {
      const renewed = renewDispatcherLease(DISPATCHER_LEASE_NAME, ownerId, lease.fencing_token, ttlMs);
      const checkpointed = renewed && checkpointForReplace();
      closeDb();
      if (!renewed) {
        throw new BackupError('Restore lost the dispatcher lease before replacing the DB; nothing was replaced', 'LEASE_LOST');
      }
      if (!checkpointed) throw walBusyError();
    },
    // Give the lease back after a restore that did not replace the DB.
    release() {
      try {
        setDbPath(dbPath);
        releaseDispatcherLease(DISPATCHER_LEASE_NAME, ownerId, lease.fencing_token);
      } catch {}
      closeDb();
    },
  };
}

/** Checkpoint the open DB's WAL completely; false when a reader blocks it. */
function checkpointForReplace() {
  try {
    const [result] = getDb().pragma('wal_checkpoint(TRUNCATE)');
    return Boolean(result) && result.busy === 0;
  } catch {
    return false;
  }
}

function walBusyError() {
  return new BackupError(
    'Another process still has the database open, so its WAL could not be checkpointed; nothing was replaced. '
    + 'Stop every scheduler process and retry.',
    'DB_BUSY',
  );
}

/**
 * Without a lease to hold (no DB when the restore started, or one that
 * predates the lease table), check right before the swap that no dispatcher
 * started while the backup was downloaded and verified.
 */
export function assertNoDispatcherStarted(dbPath, { dbExisted, force = false } = {}) {
  if (!dbExisted) {
    if (existsSync(dbPath)) {
      throw new BackupError(
        `A database was created at ${dbPath} while the restore ran (is the scheduler running?); nothing was replaced. `
        + 'Stop the scheduler service and retry.',
        'DISPATCHER_RUNNING',
      );
    }
    return;
  }
  setDbPath(dbPath);
  let holder = null;
  let checkpointed = false;
  let readable = true;
  try {
    try {
      holder = getDispatcherLease(DISPATCHER_LEASE_NAME);
    } catch (err) {
      if (!/no such table/i.test(err.message)) {
        readable = false;
        // --force: the operator confirmed the service is stopped and the DB is damaged.
        if (!force) {
          throw new BackupError(
            `Cannot re-check the dispatcher lease (${err.message}); nothing was replaced`,
            'LEASE_CHECK_FAILED',
            { cause: err },
          );
        }
      }
    }
    if (readable && !holder?.active) checkpointed = checkpointForReplace();
  } finally {
    closeDb();
  }
  if (holder?.active) {
    throw new BackupError(
      `Refusing to replace the DB: the dispatcher lease was taken by ${holder.owner_id} during the restore; `
      + 'nothing was replaced. Stop the scheduler service first.',
      'DISPATCHER_RUNNING',
    );
  }
  if (readable && !checkpointed) throw walBusyError();
}

function restore({ force = false } = {}) {
  // Refuse before touching anything while a dispatcher is running against
  // this DB; replacing the file under it corrupts or loses data.
  const dbExisted = existsSync(DB_PATH);
  const lease = dbExisted ? holdDispatcherLeaseForRestore(DB_PATH, { force }) : null;
  let replaced = false;
  try {
    return restoreLatest({
      beforeReplace: () => (lease
        ? lease.confirmAndClose()
        : assertNoDispatcherStarted(DB_PATH, { dbExisted, force })),
      afterReplace: () => { replaced = true; },
    });
  } finally {
    if (!replaced) lease?.release();
  }
}

function restoreLatest({ beforeReplace, afterReplace } = {}) {
  // Find latest rollup first, then latest snapshot
  let latest = null;

  // Try rollups first (more reliable)
  const rollupDirs = runMc(['ls', mcPath('rollups/'), '--json'], { ignoreError: true });
  if (rollupDirs) {
    const dirs = rollupDirs.split('\n').filter(Boolean).map(l => {
      try { return JSON.parse(l).key?.replace(/\/$/, ''); } catch { return null; }
    }).filter(Boolean).sort().reverse();

    for (const dir of dirs) {
      const files = runMc(['ls', mcPath(`rollups/${dir}/`), '--json'], { ignoreError: true });
      if (files) {
        const fList = files.split('\n').filter(Boolean).map(l => {
          try { return JSON.parse(l).key; } catch { return null; }
        }).filter(Boolean).sort().reverse();
        if (fList.length > 0) {
          latest = { type: 'rollup', path: mcPath(`rollups/${dir}/${fList[0]}`) };
          break;
        }
      }
    }
  }

  // Try snapshots if no rollup found
  if (!latest) {
    const snapDirs = runMc(['ls', mcPath('snapshots/'), '--json'], { ignoreError: true });
    if (snapDirs) {
      const dirs = snapDirs.split('\n').filter(Boolean).map(l => {
        try { return JSON.parse(l).key?.replace(/\/$/, ''); } catch { return null; }
      }).filter(Boolean).sort().reverse();

      for (const dir of dirs) {
        const files = runMc(['ls', mcPath(`snapshots/${dir}/`), '--json'], { ignoreError: true });
        if (files) {
          const fList = files.split('\n').filter(Boolean).map(l => {
            try { return JSON.parse(l).key; } catch { return null; }
          }).filter(Boolean).sort().reverse();
          if (fList.length > 0) {
            latest = { type: 'snapshot', path: mcPath(`snapshots/${dir}/${fList[0]}`) };
            break;
          }
        }
      }
    }
  }

  if (!latest) {
    throw new BackupError('No backups found to restore from', 'NO_BACKUPS');
  }

  log('info', `Restoring from ${latest.type}: ${latest.path}`);

  // Download and verify before touching the current DB
  ensureStagingDir();
  const downloadPath = join(STAGING_DIR, 'restore.db');
  try { unlinkSync(downloadPath); } catch {}
  const dlResult = runMc(['cp', latest.path, downloadPath]);
  if (dlResult === null) {
    throw new BackupError('Download failed', 'RESTORE_DOWNLOAD_FAILED');
  }
  if (process.platform !== 'win32') chmodSync(downloadPath, 0o600);

  // Verify the downloaded DB
  if (!hasSqlite3()) {
    throw new BackupError('sqlite3 not found in PATH; cannot verify downloaded DB integrity', 'RESTORE_VERIFY_UNAVAILABLE');
  }
  const verify = runSqlite3(downloadPath, 'SELECT count(*) FROM jobs');
  if (verify === null) {
    throw new BackupError('Downloaded DB failed verification (corrupt or missing expected tables)', 'RESTORE_VERIFY_FAILED');
  }

  // Keep a consistent copy of the current DB (dispatcher is stopped: we hold its lease)
  if (existsSync(DB_PATH)) {
    const backupPath = `${DB_PATH}.pre-restore.${Date.now()}`;
    try {
      createConsistentSnapshot(DB_PATH, backupPath);
    } catch (err) {
      // A damaged DB cannot be vacuumed. The dispatcher is stopped (lease
      // held, or --force), so keep the raw files instead of blocking recovery.
      log('warn', `${err.message}; keeping a raw copy of the current files instead`);
      for (const suffix of ['', '-wal', '-shm']) {
        if (!existsSync(`${DB_PATH}${suffix}`)) continue;
        copyFileSync(`${DB_PATH}${suffix}`, `${backupPath}${suffix}`);
        if (process.platform !== 'win32') chmodSync(`${backupPath}${suffix}`, 0o600);
      }
    }
    log('info', `Current DB backed up to ${backupPath}`);
  }

  // Stage the replacement next to the DB first (the download is already
  // 0600, so the copy is created owner-only), then re-check the lease, drop
  // the old WAL/SHM so they are not replayed onto the restored file, and
  // swap atomically. Everything committed before this point is in the
  // pre-restore copy above.
  const replacement = `${DB_PATH}.restore-tmp`;
  // A leftover from an earlier failed run would keep its old mode.
  try { unlinkSync(replacement); } catch {}
  copyFileSync(downloadPath, replacement);
  if (process.platform !== 'win32') chmodSync(replacement, 0o600);
  try {
    beforeReplace?.();
  } catch (err) {
    try { unlinkSync(replacement); } catch {}
    throw err;
  }
  try { unlinkSync(`${DB_PATH}-wal`); } catch {}
  try { unlinkSync(`${DB_PATH}-shm`); } catch {}
  renameSync(replacement, DB_PATH);
  afterReplace?.();
  try { unlinkSync(downloadPath); } catch {}

  log('info', `Restored: ${verify} jobs from ${latest.type}`);
  console.log(`Restored ${verify} jobs from ${latest.path}`);
}

// -- Status --------------------------------------------------
function status() {
  console.log('=== Scheduler Backup Status ===\n');

  // Current DB
  if (existsSync(DB_PATH)) {
    const st = statSync(DB_PATH);
    console.log(`Local DB: ${(st.size / 1024).toFixed(1)}KB, modified ${st.mtime.toISOString()}`);
    if (hasSqlite3()) {
      const jobCount = runSqlite3(DB_PATH, 'SELECT count(*) FROM jobs') || '?';
      console.log(`Jobs: ${jobCount}`);
    } else {
      console.log('Jobs: ? (sqlite3 not found in PATH)');
    }
  }

  // Snapshots
  console.log('\nSnapshots (last 24h):');
  const snapDirs = runMc(['ls', mcPath('snapshots/')], { ignoreError: true });
  if (snapDirs) {
    console.log(snapDirs);
  } else {
    console.log('  (none)');
  }

  // Rollups
  console.log('\nRollups (last 7d):');
  const rollupDirsOut = runMc(['ls', mcPath('rollups/')], { ignoreError: true });
  if (rollupDirsOut) {
    console.log(rollupDirsOut);
  } else {
    console.log('  (none)');
  }

  // Total size
  const du = runMc(['du', mcPath('')], { ignoreError: true });
  if (du) console.log(`\nTotal backup size: ${du}`);
}

// -- Exports for programmatic consumers -----------------------
export { snapshot, rollup, restore, status, pruneSnapshots, pruneRollups };

// -- Main (only runs when executed directly, not when imported) --
import { fileURLToPath } from 'url';
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2] || 'status';

  try {
    switch (command) {
      case 'snapshot': snapshot(); break;
      case 'rollup': rollup(); break;
      case 'restore': restore({ force: process.argv.includes('--force') }); break;
      case 'status': status(); break;
      case 'prune': pruneSnapshots(); pruneRollups(); break;
      default:
        console.error(`Unknown command: ${command}`);
        console.error('Usage: node backup.js [snapshot|rollup|restore|status|prune]');
        process.exit(BACKUP_EXIT_FAILED);
    }
  } catch (err) {
    log('error', err.message);
    process.exit(err.code === 'MC_NOT_FOUND' ? BACKUP_EXIT_MC_MISSING : BACKUP_EXIT_FAILED);
  }
}
