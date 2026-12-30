import './isolate-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

import { applyBundledSchema, closeDb, setDbPath } from '../db.js';
import {
  hasActiveDeliveryWatcherRun,
  isDeliveryWatcherJobForLabel,
  probeActiveDeliveryWatcher,
} from '../dispatch/watcher-jobs.mjs';

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_PATH = join(REPO_DIR, 'dispatch', 'index.mjs');
const SESSION_KEY = 'agent:main:subagent:11111111-2222-4333-8444-555555555555';

function makeRoot(t, name) {
  const root = mkdtempSync(join(tmpdir(), `dispatch-watcher-lookup-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function runningLabel(overrides = {}) {
  return {
    sessionKey: SESSION_KEY,
    runId: 'run-1',
    status: 'running',
    agent: 'main',
    mode: 'fresh',
    spawnedAt: new Date(Date.now() - 20 * 60_000).toISOString(),
    timeoutSeconds: 600,
    ...overrides,
  };
}

function runDispatch(fix, args, env = {}) {
  return spawnSync(process.execPath, [INDEX_PATH, ...args], {
    encoding: 'utf8',
    timeout: 45_000,
    env: {
      ...process.env,
      HOME: fix.root,
      PATH: `${fix.binDir}:${process.env.PATH || ''}`,
      DISPATCH_CONFIG_DIR: fix.root,
      DISPATCH_STATE_DIR: fix.stateDir,
      DISPATCH_LABELS_PATH: fix.labelsPath,
      SCHEDULER_DB: join(fix.root, 'scheduler.db'),
      OPENCLAW_GATEWAY_TOKEN: '',
      ...env,
    },
  });
}

const readLabels = (fix) => JSON.parse(readFileSync(fix.labelsPath, 'utf8'));

test('watcher jobs match a label exactly, never by substring or wildcard', () => {
  const job = (name, id = 'job-1') => ({ id, name });
  assert.equal(isDeliveryWatcherJobForLabel(job('dispatch-deliver:backup'), 'backup'), true);
  assert.equal(isDeliveryWatcherJobForLabel(job('coder-deliver:backup'), 'backup'), true);
  assert.equal(isDeliveryWatcherJobForLabel(job('dispatch-deliver:backup:handoff:2'), 'backup'), true);
  assert.equal(isDeliveryWatcherJobForLabel(job('dispatch-deliver:backup-extra'), 'backup'), false);
  assert.equal(isDeliveryWatcherJobForLabel(job('dispatch-deliver:aXb'), 'a_b'), false);
  assert.equal(isDeliveryWatcherJobForLabel(job('dispatch-deliver:abc'), 'a%'), false);
  // The watcher of the valid label `other-deliver:backup` is not `backup`'s.
  assert.equal(isDeliveryWatcherJobForLabel(job('dispatch-deliver:other-deliver:backup'), 'backup'), false);
  assert.equal(isDeliveryWatcherJobForLabel(job('dispatch-deliver:other-deliver:backup'), 'other-deliver:backup'), true);
  assert.equal(isDeliveryWatcherJobForLabel(job('dispatch-deliver:x-backup'), 'backup'), false);
  assert.equal(isDeliveryWatcherJobForLabel(job('-deliver:backup'), 'backup'), false);
  // A recorded job id is authoritative for the label's current run.
  assert.equal(isDeliveryWatcherJobForLabel(job('dispatch-deliver:backup', 'old'), 'backup', { deliveryWatcherJobId: 'new' }), false);
  assert.equal(isDeliveryWatcherJobForLabel(job('renamed', 'new'), 'backup', { deliveryWatcherJobId: 'new' }), true);
});

function createSchedulerDb(dbPath, watcherJobName) {
  mkdirSync(dirname(dbPath), { recursive: true });
  setDbPath(dbPath);
  try { applyBundledSchema(); } finally { closeDb(); }
  const db = new Database(dbPath);
  try {
    if (watcherJobName) {
      const now = new Date().toISOString().replace('T', ' ').slice(0, 19);
      db.prepare(`
        INSERT INTO jobs (
          id, name, enabled, schedule_cron, schedule_tz, session_target, agent_id,
          payload_kind, payload_message, payload_timeout_seconds, overlap_policy,
          run_timeout_ms, delivery_mode, delivery_channel, delivery_to, created_at,
          updated_at, delete_after_run, payload_scope, delivery_guarantee, job_type,
          execution_intent, execution_read_only, ttl_hours, origin
        ) VALUES (
          'watcher-job', ?, 1, '* * * * *', 'UTC', 'shell', 'main',
          'shellCommand', 'true', 120, 'skip', 120000, 'announce-always', 'telegram', '1',
          ?, ?, 1, 'own', 'at-least-once', 'standard', 'execute', 0, 48, 'system'
        )
      `).run(watcherJobName, now, now);
      db.prepare(`
        INSERT INTO runs (id, job_id, status, started_at, last_heartbeat, run_timeout_ms)
        VALUES ('watcher-run', 'watcher-job', 'running', ?, ?, 120000)
      `).run(now, now);
    }
  } finally {
    db.close();
  }
}

function stuckFixture(t, name) {
  const root = makeRoot(t, name);
  const stateDir = join(root, 'dispatch-state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(root, 'config.json'), JSON.stringify({ name: 'watcher-lookup-test' }));
  const labelsPath = join(stateDir, 'labels.json');
  writeFileSync(labelsPath, JSON.stringify({
    backup: runningLabel({ spawnedAt: new Date(Date.now() - 2 * 3600_000).toISOString(), timeoutSeconds: 60 }),
  }, null, 2));
  return { root, stateDir, labelsPath, binDir: join(root, 'bin') };
}

test('the probe and the shared lookup find a live watcher run', (t) => {
  const root = makeRoot(t, 'probe');
  const dbPath = join(root, 'scheduler.db');
  createSchedulerDb(dbPath, 'dispatch-deliver:backup');
  const db = new Database(dbPath, { readonly: true });
  try {
    assert.equal(hasActiveDeliveryWatcherRun(db, 'backup'), true);
    assert.equal(hasActiveDeliveryWatcherRun(db, 'back'), false);
  } finally {
    db.close();
  }
  assert.equal(probeActiveDeliveryWatcher('backup', null, { env: { SCHEDULER_DB: dbPath } }).active, true);
  assert.equal(probeActiveDeliveryWatcher('backup', null, { env: { SCHEDULER_DB: join(root, 'missing.db') } }).active, false);
});

test('the probe reports unknown, not "no watcher", when the DB path cannot be looked up', {
  skip: process.platform === 'win32' || process.getuid?.() === 0
    ? 'directory permissions are not enforced here'
    : false,
}, (t) => {
  const root = makeRoot(t, 'probe-eacces');
  const lockedDir = join(root, 'locked');
  const dbPath = join(lockedDir, 'scheduler.db');
  createSchedulerDb(dbPath, 'dispatch-deliver:backup');
  chmodSync(lockedDir, 0o000);
  let probe;
  try {
    probe = probeActiveDeliveryWatcher('backup', null, { env: { SCHEDULER_DB: dbPath } });
  } finally {
    // Restore before makeRoot's cleanup removes the tree.
    chmodSync(lockedDir, 0o700);
  }
  assert.equal(probe.active, null);
  assert.equal(probe.error?.code, 'EACCES');
});

test('stuck finds the watcher in the DB resolved through SCHEDULER_HOME', { timeout: 60_000 }, (t) => {
  const fix = stuckFixture(t, 'home');
  const schedulerHome = join(fix.root, 'scheduler-home');
  createSchedulerDb(join(schedulerHome, 'scheduler.db'), 'dispatch-deliver:backup');
  const env = { ...process.env };
  delete env.SCHEDULER_DB;
  const result = spawnSync(process.execPath, [INDEX_PATH, 'stuck', '--threshold-min', '0'], {
    encoding: 'utf8',
    timeout: 45_000,
    env: {
      ...env,
      HOME: fix.root,
      SCHEDULER_HOME: schedulerHome,
      DISPATCH_CONFIG_DIR: fix.root,
      DISPATCH_STATE_DIR: fix.stateDir,
      DISPATCH_LABELS_PATH: fix.labelsPath,
      OPENCLAW_GATEWAY_TOKEN: '',
    },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const out = JSON.parse(result.stdout);
  assert.deepEqual(out.watcher_skipped, [{ label: 'backup', reason: 'active dispatch-deliver watcher' }]);
  assert.equal(out.stuck_count, 0);
});

test('stuck does not treat another label\'s watcher as this label\'s', { timeout: 60_000 }, (t) => {
  const fix = stuckFixture(t, 'substring');
  const dbPath = join(fix.root, 'scheduler.db');
  createSchedulerDb(dbPath, 'dispatch-deliver:backup-extra');
  const result = runDispatch(fix, ['stuck', '--threshold-min', '0'], { SCHEDULER_DB: dbPath });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /stuck session/);
  assert.match(result.stdout, /backup/);
});

test('stuck leaves a label alone when the scheduler DB cannot be read', { timeout: 60_000 }, (t) => {
  const fix = stuckFixture(t, 'unreadable');
  const dbPath = join(fix.root, 'scheduler.db');
  writeFileSync(dbPath, 'this is not a sqlite database, just text that is long enough to have a header\n'.repeat(4));
  const result = runDispatch(fix, ['stuck', '--threshold-min', '0'], { SCHEDULER_DB: dbPath });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.stuck_count, 0);
  assert.deepEqual(out.watcher_skipped, [{ label: 'backup', reason: 'watcher state unknown (scheduler DB unreadable)' }]);
  assert.equal(readLabels(fix).backup.status, 'running');
});
