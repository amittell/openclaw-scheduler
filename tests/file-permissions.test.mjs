import './isolate-environment.mjs';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

import { closeDb, getDb, restrictDbFilePermissions, setDbPath } from '../db.js';
import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  ensureArtifactsDir,
  ensurePrivateDir,
  ensureSchedulerDbParent,
  resolveSchedulerLogPath,
} from '../paths.js';
import { storeRunArtifact } from '../shell-result.js';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = mkdtempSync(join(tmpdir(), 'scheduler-file-permissions-'));
const posixOnly = { skip: process.platform === 'win32' ? 'POSIX modes only' : false };

function mode(path) {
  return statSync(path).mode & 0o777;
}

after(() => {
  closeDb();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('private directories are created owner-only and existing ones are tightened', posixOnly, () => {
  assert.equal(PRIVATE_DIR_MODE, 0o700);
  assert.equal(PRIVATE_FILE_MODE, 0o600);

  const fresh = join(tempRoot, 'private-fresh', 'nested');
  ensurePrivateDir(fresh);
  assert.equal(mode(fresh), 0o700);
  assert.equal(mode(dirname(fresh)), 0o700, 'missing parents are created owner-only too');

  const existing = join(tempRoot, 'private-existing');
  mkdirSync(existing, { mode: 0o755 });
  chmodSync(existing, 0o755);
  ensurePrivateDir(existing);
  assert.equal(mode(existing), 0o700);

  const artifacts = join(tempRoot, 'artifacts-fresh', 'runs', 'run-1');
  ensureArtifactsDir(artifacts);
  assert.equal(mode(artifacts), 0o700);
  assert.equal(mode(join(tempRoot, 'artifacts-fresh')), 0o700);

  const dbParent = join(tempRoot, 'db-home-fresh');
  ensureSchedulerDbParent(join(dbParent, 'scheduler.db'));
  assert.equal(mode(dbParent), 0o700);
});

test('service logs default to the scheduler home, never a fixed /tmp path', () => {
  assert.equal(
    resolveSchedulerLogPath({ SCHEDULER_HOME: '/srv/scheduler-home' }),
    join('/srv/scheduler-home', 'logs', 'scheduler.log'),
  );
  assert.equal(
    resolveSchedulerLogPath({ HOME: '/home/fixture' }),
    join('/home/fixture', '.openclaw', 'scheduler', 'logs', 'scheduler.log'),
  );

  const setupSource = readFileSync(join(repoRoot, 'setup.mjs'), 'utf8');
  assert.doesNotMatch(setupSource, /\/tmp\/openclaw-scheduler\.log/);
  assert.match(setupSource, /resolveSchedulerLogPath\(process\.env\)/);
  for (const template of ['openclaw-scheduler.service', 'ai.openclaw.scheduler.plist']) {
    const text = readFileSync(join(repoRoot, template), 'utf8');
    assert.doesNotMatch(text, /\/tmp\//, `${template} must not log under /tmp`);
    assert.match(text, /\.openclaw\/scheduler\/logs\/scheduler\.log/);
  }
});

test('opening the database makes it and its WAL files owner-only', posixOnly, () => {
  const dbDir = join(tempRoot, 'db-existing');
  mkdirSync(dbDir, { mode: 0o755 });
  const dbPath = join(dbDir, 'scheduler.db');
  writeFileSync(dbPath, '');
  chmodSync(dbPath, 0o644);

  setDbPath(dbPath);
  const db = getDb();
  db.exec('CREATE TABLE IF NOT EXISTS permission_probe (id INTEGER PRIMARY KEY, value TEXT)');
  db.prepare('INSERT INTO permission_probe (value) VALUES (?)').run('secret output');

  assert.equal(mode(dbPath), 0o600, 'an existing world-readable database is tightened on open');
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${dbPath}${suffix}`;
    if (existsSync(sidecar)) assert.equal(mode(sidecar), 0o600, `${suffix} inherits the database mode`);
  }
  closeDb();

  // A database that does not exist yet is created owner-only.
  const freshDb = join(dbDir, 'fresh.db');
  setDbPath(freshDb);
  getDb().exec('CREATE TABLE IF NOT EXISTS permission_probe (id INTEGER PRIMARY KEY)');
  assert.equal(mode(freshDb), 0o600);
  closeDb();

  // Sidecar files left world-readable by an older version are tightened too.
  const stale = join(dbDir, 'stale.db');
  writeFileSync(stale, '');
  writeFileSync(`${stale}-wal`, '');
  writeFileSync(`${stale}-shm`, '');
  for (const filePath of [stale, `${stale}-wal`, `${stale}-shm`]) chmodSync(filePath, 0o644);
  restrictDbFilePermissions(stale);
  for (const filePath of [stale, `${stale}-wal`, `${stale}-shm`]) assert.equal(mode(filePath), 0o600, filePath);
  restrictDbFilePermissions(':memory:');
});

test('offloaded run output is written 0600 under an owner-only artifacts root', posixOnly, () => {
  const artifactsRoot = join(tempRoot, 'artifacts-existing');
  mkdirSync(artifactsRoot, { mode: 0o755 });
  chmodSync(artifactsRoot, 0o755);

  const filePath = storeRunArtifact('stdout', 'run-permissions-1', 'private job output', artifactsRoot);
  assert.ok(filePath);
  assert.equal(readFileSync(filePath, 'utf8'), 'private job output');
  assert.equal(mode(filePath), 0o600);
  assert.equal(mode(dirname(filePath)), 0o700);
  assert.equal(mode(artifactsRoot), 0o700);
});
