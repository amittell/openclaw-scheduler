import './isolate-environment.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';

import { closeDb, getDb, initDb, setDbPath } from '../db.js';
import { createJob, deleteJob, getJob, nextRunFromCron, updateJob } from '../jobs.js';
import { executeShell } from '../dispatcher-strategies.js';
import { createScheduleBookkeeping } from '../dispatcher-maintenance.js';
import { getBackoffMs, sqliteNow } from '../dispatcher-utils.js';
import { normalizeShellResult } from '../shell-result.js';

// Review D1 / High #2: dispatch/index.mjs names completion delivery watchers
// `${agentBrand}-deliver:<label>`, where the brand is the agent's configured
// name, the agent id for any non-main agent, config.name, or "dispatch". The
// scheduler used to recognise only `dispatch-` and `chilisaus-` prefixes, so a
// pending tick of e.g. `coder-deliver:<label>` was an ordinary `ok` shell run
// and delete_after_run removed the watcher before the session finished.

after(() => { closeDb(); });

async function memoryDb() {
  setDbPath(':memory:');
  await initDb();
}

// Same shape as the command scheduleDeliveryWatcherJob() writes.
function watcherCommand(label) {
  return "DISPATCH_CONFIG_DIR='/opt/openclaw/dispatch' "
    + "DISPATCH_STATE_DIR='/home/u/.openclaw/dispatch' "
    + "DISPATCH_LABELS_PATH='/home/u/.openclaw/dispatch/labels.json' "
    + "DISPATCH_INDEX_PATH='/opt/openclaw/dispatch/index.mjs' "
    + "'/usr/local/bin/node' '/opt/openclaw/dispatch/watcher.mjs' "
    + `--label '${label}' --timeout 420 --poll-interval 20 --idle-threshold 300 --once`;
}

// Same fields as scheduleDeliveryWatcherJob() writes (minus source context).
function watcherLikeJob(name, payloadMessage) {
  return createJob({
    name,
    schedule_kind: 'cron',
    schedule_cron: '* * * * *',
    next_run_at: sqliteNow(),
    session_target: 'shell',
    payload_kind: 'shellCommand',
    payload_message: payloadMessage,
    delivery_mode: 'announce-always',
    delivery_channel: 'telegram',
    delivery_to: '123456789',
    delivery_guarantee: 'at-least-once',
    ttl_hours: 48,
    overlap_policy: 'skip',
    run_timeout_ms: 120_000,
    delete_after_run: 1,
    origin: 'system',
  });
}

function pendingTick(job) {
  return executeShell(job, { run: { id: `run-${job.id}` } }, {
    runShellCommand: async () => ({
      stdout: '',
      stderr: '[watcher] WATCHER_PENDING label=lbl reason=target still running\n',
      error: null,
      exitCode: 0,
    }),
    normalizeShellResult,
    log: () => {},
  });
}

function bookkeeping() {
  return createScheduleBookkeeping({
    getDb, getJob, updateJob, deleteJob, sqliteNow, nextRunFromCron, getBackoffMs, log: () => {},
  });
}

test('a non-main agent watcher (coder-deliver:<label>) survives a pending tick', async () => {
  await memoryDb();
  const label = 'coder-pending-label';
  const job = watcherLikeJob(`coder-deliver:${label}`, watcherCommand(label));

  const result = await pendingTick(job);
  assert.equal(result.status, 'skipped', 'a pending tick is not a successful terminal run');
  assert.equal(result.skipDelivery, true);
  assert.equal(result.idemAction, 'release');
  assert.equal(result.content, '');

  bookkeeping().updateJobAfterRun(job, result.status);
  const stored = getJob(job.id);
  assert.ok(stored, 'delete_after_run must not delete a watcher that is still pending');
  assert.equal(stored.last_status, 'skipped');
  assert.equal(stored.enabled, 1);
});

test('custom brands and handoff watchers are recognised too', async () => {
  await memoryDb();
  for (const name of ['Coder Bot-deliver:lbl', 'myteam-deliver:lbl:handoff:1734567890123', 'dispatch-deliver:lbl']) {
    const job = watcherLikeJob(name, watcherCommand('lbl'));
    const result = await pendingTick(job);
    assert.equal(result.status, 'skipped', `${name} is treated as a completion watcher`);
  }
});

test('a job whose name merely contains "deliver" is not treated as a watcher', async () => {
  await memoryDb();
  const cases = [
    // "-deliver:" in the name but the payload is not the watcher script.
    watcherLikeJob('coder-deliver:nightly', './deliver-report.sh'),
    // Runs something called watcher.mjs but is not named like a watcher.
    watcherLikeJob('nightly-delivery-report', watcherCommand('lbl')),
  ];
  for (const job of cases) {
    const result = await pendingTick(job);
    assert.equal(result.status, 'ok', `${job.name} keeps ordinary shell semantics`);
    assert.notEqual(result.idemAction, 'release');
    assert.ok(String(result.deliveryOverride || '').includes('WATCHER_PENDING'),
      `${job.name} delivers its output like any announce-always shell job`);
  }
});
