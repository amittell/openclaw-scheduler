import './isolate-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { setDbPath, initDb, closeDb, getDb } from '../db.js';
import {
  AT_JOB_CRON_SENTINEL,
  createJob,
  deleteJob,
  getDispatchBacklogCount,
  getDueAtJobs,
  getDueJobs,
  getJob,
  nextRunFromCron,
  updateJob,
} from '../jobs.js';
import { createRun, getRun } from '../runs.js';
import {
  claimDispatch,
  enqueueDispatch,
  getDispatch,
  releaseDispatch,
  setDispatchStatus,
} from '../dispatch-queue.js';
import {
  countPendingApprovalsForJob,
  createApproval,
  getApprovalForDispatch,
  getPendingApproval,
} from '../approval.js';
import { claimInboxForRun, getMessage, markDelivered, recordMessageAttempt, sendMessage } from '../messages.js';
import {
  checkRunHealth,
  createScheduleBookkeeping,
  materializeDueSchedules,
  processSpawnMessages,
  reconcileCompletedDueSchedules,
} from '../dispatcher-maintenance.js';
import { prepareDispatch } from '../dispatcher-strategies.js';
import {
  adaptiveDeferralMs,
  getBackoffMs,
  guardTimerCallback,
  isHealthAbortExemptPhase,
  resolveAgentIdempotencyKey,
  sqliteNow,
} from '../dispatcher-utils.js';

const dispatcherSource = readFileSync(new URL('../dispatcher.js', import.meta.url), 'utf8');

const { updateJobAfterRun, scheduledDispatchId } = createScheduleBookkeeping({
  getDb, getJob, updateJob, deleteJob, sqliteNow, nextRunFromCron, getBackoffMs, log: () => {},
});

test.beforeEach(async () => { setDbPath(':memory:'); await initDb(); });
test.afterEach(() => closeDb());

function shellJob(name, extra = {}) {
  return createJob({
    name,
    schedule_cron: '0 7 * * *',
    session_target: 'shell',
    payload_kind: 'shellCommand',
    payload_message: 'printf synthetic',
    run_timeout_ms: 30_000,
    delivery_mode: 'none',
    origin: 'system',
    ...extra,
  });
}

function collectingLog() {
  const entries = [];
  const log = (level, message, meta) => { entries.push({ level, message, meta }); };
  return { entries, log };
}

// -- review A3: spawn messages ---------------------------------------------

function spawnDeps(overrides = {}) {
  const { entries, log } = collectingLog();
  return {
    entries,
    deps: {
      log,
      getDb,
      createJob,
      markDelivered,
      recordMessageAttempt,
      sqliteNow,
      atJobCronSentinel: AT_JOB_CRON_SENTINEL,
      ...overrides,
    },
  };
}

function sendSpawn(body, extra = {}) {
  return sendMessage({
    from_agent: 'main',
    to_agent: 'scheduler',
    kind: 'spawn',
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...extra,
  });
}

test('A3: the documented spawn request from a running job becomes a due one-shot job', () => {
  const sender = shellJob('spawn-sender');
  const msg = sendSpawn(
    { name: 'Dynamic Task', payload_message: 'analyze results', delete_after_run: true },
    { job_id: sender.id },
  );
  const { deps } = spawnDeps();
  const result = processSpawnMessages(deps);
  assert.deepEqual(result, { spawned: 1, failed: 0, deferred: 0 });

  const spawned = getDb().prepare("SELECT * FROM jobs WHERE name = 'Dynamic Task'").get();
  assert.ok(spawned, 'spawned job exists');
  assert.equal(spawned.schedule_kind, 'at');
  assert.equal(spawned.parent_id, null);
  assert.equal(spawned.delete_after_run, 1);
  assert.equal(spawned.agent_id, 'main', 'to_agent "scheduler" is not used as the job agent');
  assert.ok(getDueAtJobs().some(job => job.id === spawned.id), 'spawned job is due now');

  const stored = getMessage(msg.id);
  assert.equal(stored.status, 'delivered');
  assert.ok(stored.delivered_at);

  // A second pass does not spawn the same request again.
  assert.deepEqual(processSpawnMessages(deps), { spawned: 0, failed: 0, deferred: 0 });
  assert.equal(getDb().prepare("SELECT COUNT(*) AS c FROM jobs WHERE name = 'Dynamic Task'").get().c, 1);
});

test('A3: a spawn request with schedule_cron becomes a recurring job that is due now', () => {
  sendSpawn({ name: 'Recurring spawn', payload_message: 'tick', schedule_cron: '*/5 * * * *', delete_after_run: false });
  const { deps } = spawnDeps();
  assert.equal(processSpawnMessages(deps).spawned, 1);
  const spawned = getDb().prepare("SELECT * FROM jobs WHERE name = 'Recurring spawn'").get();
  assert.equal(spawned.schedule_kind, 'cron');
  assert.equal(spawned.schedule_cron, '*/5 * * * *');
  assert.ok(getDueJobs().some(job => job.id === spawned.id), 'recurring spawn fires once immediately');
});

test('A3: invalid spawn requests are marked failed with a reason, not delivered', () => {
  const badJson = sendSpawn('{not json');
  const noPayload = sendSpawn({ name: 'no payload' });
  const announceWithoutTarget = sendSpawn({ name: 'bad route', payload_message: 'x', delivery_mode: 'announce' });
  const { deps, entries } = spawnDeps();

  const result = processSpawnMessages(deps);
  assert.deepEqual(result, { spawned: 0, failed: 3, deferred: 0 });
  for (const msg of [badJson, noPayload, announceWithoutTarget]) {
    const stored = getMessage(msg.id);
    assert.equal(stored.status, 'failed', `message ${msg.id} is failed`);
    assert.equal(stored.delivered_at, null);
    assert.match(stored.last_error, /^Spawn request rejected: /);
  }
  assert.match(getMessage(announceWithoutTarget.id).last_error, /delivery_to/);
  assert.equal(entries.filter(entry => entry.level === 'error').length, 3);
  assert.equal(getDb().prepare("SELECT COUNT(*) AS c FROM jobs WHERE name IN ('no payload', 'bad route')").get().c, 0);

  // Failed requests are not picked up again.
  assert.deepEqual(processSpawnMessages(deps), { spawned: 0, failed: 0, deferred: 0 });
});

test('A3: a spawn hit by a busy database stays pending for the next pass', () => {
  const msg = sendSpawn({ name: 'busy spawn', payload_message: 'later' });
  const { deps } = spawnDeps({
    createJob: () => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    },
  });
  assert.deepEqual(processSpawnMessages(deps), { spawned: 0, failed: 0, deferred: 1 });
  assert.equal(getMessage(msg.id).status, 'pending');

  const { deps: realDeps } = spawnDeps();
  assert.equal(processSpawnMessages(realDeps).spawned, 1);
  assert.equal(getMessage(msg.id).status, 'delivered');
});

test('A3: a recurring spawn is kept after it runs unless it asks for deletion', () => {
  sendSpawn({ name: 'Recurring default', payload_message: 'tick', schedule_cron: '*/5 * * * *' });
  sendSpawn({ name: 'Recurring delete', payload_message: 'tick', schedule_cron: '*/5 * * * *', delete_after_run: true });
  sendSpawn({ name: 'One-shot default', payload_message: 'once' });
  const { deps } = spawnDeps();
  assert.equal(processSpawnMessages(deps).spawned, 3);
  const flag = name => getDb().prepare('SELECT delete_after_run FROM jobs WHERE name = ?').get(name).delete_after_run;
  assert.equal(flag('Recurring default'), 0, 'a recurring spawn is not deleted after its first run');
  assert.equal(flag('Recurring delete'), 1);
  assert.equal(flag('One-shot default'), 1);
});

test('A3: a spawn with a non-string schedule_cron is failed, not run as a one-shot', () => {
  const asArray = sendSpawn({ name: 'array cron', payload_message: 'x', schedule_cron: ['0 9 * * *'] });
  const asNumber = sendSpawn({ name: 'number cron', payload_message: 'x', schedule_cron: 123 });
  const { deps } = spawnDeps();
  assert.deepEqual(processSpawnMessages(deps), { spawned: 0, failed: 2, deferred: 0 });
  for (const msg of [asArray, asNumber]) {
    const stored = getMessage(msg.id);
    assert.equal(stored.status, 'failed');
    assert.equal(stored.delivered_at, null);
    assert.match(stored.last_error, /schedule_cron must be a cron expression string/);
  }
  assert.equal(getDb().prepare("SELECT COUNT(*) AS c FROM jobs WHERE name IN ('array cron', 'number cron')").get().c, 0);
});

test('A3: a spawn that declares a security setting it cannot carry is failed, not run without it', () => {
  const approval = sendSpawn({ name: 'needs approval', payload_message: 'x', session_target: 'shell', approval_required: true });
  const network = sendSpawn({ name: 'no network', payload_message: 'x', contract_network: 'none' });
  const paths = sendSpawn({ name: 'path limited', payload_message: 'x', contract_allowed_paths: '["/tmp"]' });
  const handoff = sendSpawn({ name: 'handoff v4', payload_message: 'x', handoff_version: 4 });
  const plain = sendSpawn({ name: 'plain spawn', payload_message: 'x', approval_required: false });
  const { deps } = spawnDeps();
  assert.deepEqual(processSpawnMessages(deps), { spawned: 1, failed: 4, deferred: 0 });
  for (const [msg, field] of [
    [approval, 'approval_required'],
    [network, 'contract_network'],
    [paths, 'contract_allowed_paths'],
    [handoff, 'handoff_version'],
  ]) {
    const stored = getMessage(msg.id);
    assert.equal(stored.status, 'failed');
    assert.match(stored.last_error, new RegExp(`spawn does not support ${field}`));
  }
  assert.equal(
    getDb().prepare("SELECT COUNT(*) AS c FROM jobs WHERE name IN ('needs approval', 'no network', 'path limited', 'handoff v4')").get().c,
    0,
    'no job runs without the safeguard it asked for',
  );
  assert.equal(getMessage(plain.id).status, 'delivered', 'an explicit false declaration is not a safeguard request');
});

test('A3: an expired spawn is left for the expiry pass, not run', () => {
  const expired = sendSpawn({ name: 'expired spawn', payload_message: 'x' }, { expires_at: sqliteNow(-60_000) });
  const live = sendSpawn({ name: 'live spawn', payload_message: 'x' }, { expires_at: sqliteNow(60 * 60_000) });
  const { deps } = spawnDeps();
  assert.deepEqual(processSpawnMessages(deps), { spawned: 1, failed: 0, deferred: 0 });
  assert.equal(getMessage(expired.id).status, 'pending', 'left for expireMessages');
  assert.equal(getMessage(live.id).status, 'delivered');
  assert.equal(getDb().prepare("SELECT COUNT(*) AS c FROM jobs WHERE name = 'expired spawn'").get().c, 0);
});

test('A3: a recurring spawn keeps its schedule_tz', () => {
  sendSpawn({ name: 'NY spawn', payload_message: 'x', schedule_cron: '0 9 * * *', schedule_tz: 'America/New_York' });
  sendSpawn({ name: 'Bad tz spawn', payload_message: 'x', schedule_cron: '0 9 * * *', schedule_tz: 'Not/AZone' });
  const { deps } = spawnDeps();
  assert.deepEqual(processSpawnMessages(deps), { spawned: 1, failed: 1, deferred: 0 });
  const spawned = getDb().prepare("SELECT * FROM jobs WHERE name = 'NY spawn'").get();
  assert.equal(spawned.schedule_tz, 'America/New_York');
  assert.equal(getDb().prepare("SELECT COUNT(*) AS c FROM jobs WHERE name = 'Bad tz spawn'").get().c, 0);
});

test('A3: an agent prompt claim does not take a spawn addressed to that agent', () => {
  const spawn = sendSpawn({ name: 'Agent-addressed spawn', payload_message: 'x' }, { to_agent: 'main' });
  const broadcast = sendSpawn({ name: 'Broadcast spawn', payload_message: 'y' }, { to_agent: 'broadcast' });
  const note = sendMessage({ from_agent: 'scheduler', to_agent: 'main', body: 'ordinary note' });

  const claimed = claimInboxForRun('main', 'run-prompt', { limit: 5 });
  assert.deepEqual(claimed.map(message => message.id), [note.id], 'only the ordinary message is claimed');
  assert.equal(getMessage(spawn.id).status, 'pending');
  assert.equal(getMessage(broadcast.id).status, 'pending');

  const { deps } = spawnDeps();
  assert.equal(processSpawnMessages(deps).spawned, 2, 'the spawn handler still creates both jobs');
  assert.equal(getMessage(spawn.id).status, 'delivered');
});

// -- review A5: approval backlog cancel advances the occurrence -------------

function approvalDeps() {
  return {
    claimDispatch,
    releaseDispatch,
    setDispatchStatus,
    countPendingApprovalsForJob,
    getPendingApproval,
    createApproval,
    getApprovalForDispatch,
    getDispatchBacklogCount,
    createRun,
    getRun,
    getDb,
    sqliteNow,
    adaptiveDeferralMs,
    advanceNextRun: job => updateJob(job.id, { next_run_at: nextRunFromCron(job.schedule_cron, job.schedule_tz) }),
    updateJobAfterRun,
    handleDelivery: () => ({ ok: true }),
    TICK_INTERVAL_MS: 100,
    log: () => {},
  };
}

test('A5: a scheduled dispatch cancelled by the approval backlog limit moves next_run_at forward', async () => {
  const staleDue = '2000-01-01 00:00:00';
  let job = shellJob('approval-backlog-cron', { approval_required: 1, max_pending_approvals: 1 });
  job = updateJob(job.id, { next_run_at: staleDue });
  createApproval(job.id, null, null);
  assert.equal(countPendingApprovalsForJob(job.id), 1);

  const dispatch = enqueueDispatch(job.id, {
    id: scheduledDispatchId(job.id, 'schedule', staleDue),
    kind: 'schedule',
    scheduled_for: staleDue,
  });
  const ctx = await prepareDispatch(getJob(job.id), { dispatchRecord: dispatch }, approvalDeps());
  assert.equal(ctx, null);
  assert.equal(getDispatch(dispatch.id).status, 'cancelled');

  const after = getJob(job.id);
  assert.notEqual(after.next_run_at, staleDue, 'next_run_at moved past the cancelled occurrence');
  assert.ok(after.next_run_at > sqliteNow(), 'next_run_at is in the future');
  assert.ok(!getDueJobs().some(due => due.id === job.id), 'job is no longer stuck on the cancelled occurrence');
});

test('A5: an at-job dispatch cancelled by the approval backlog limit is recorded as skipped', async () => {
  const scheduleAt = sqliteNow(-60_000);
  const job = shellJob('approval-backlog-at', {
    approval_required: 1,
    max_pending_approvals: 1,
    schedule_kind: 'at',
    schedule_at: scheduleAt,
    schedule_cron: AT_JOB_CRON_SENTINEL,
  });
  createApproval(job.id, null, null);
  const dispatch = enqueueDispatch(job.id, {
    id: scheduledDispatchId(job.id, 'at', scheduleAt),
    kind: 'at',
    scheduled_for: scheduleAt,
  });
  assert.equal(await prepareDispatch(getJob(job.id), { dispatchRecord: dispatch }, approvalDeps()), null);
  assert.equal(getDispatch(dispatch.id).status, 'cancelled');
  const after = getJob(job.id);
  assert.equal(after.last_status, 'skipped');
  assert.equal(after.enabled, 1, 'the at-job is not disabled while an approval is pending');
  assert.equal(countPendingApprovalsForJob(job.id), 1, 'the pending approval is kept');
  assert.ok(!getDueAtJobs().some(due => due.id === job.id), 'the skipped occurrence is consumed');
});

test('A5: a delete_after_run at-job at the approval backlog keeps its pending approval run', async () => {
  const scheduleAt = sqliteNow(-60_000);
  const job = shellJob('approval-backlog-at-delete', {
    approval_required: 1,
    max_pending_approvals: 1,
    delete_after_run: 1,
    schedule_kind: 'at',
    schedule_at: scheduleAt,
    schedule_cron: AT_JOB_CRON_SENTINEL,
  });
  const approvalRun = createRun(job.id, { status: 'awaiting_approval', evidence_required: false });
  createApproval(job.id, approvalRun.id, null);
  const dispatch = enqueueDispatch(job.id, {
    id: scheduledDispatchId(job.id, 'at', scheduleAt),
    kind: 'at',
    scheduled_for: scheduleAt,
  });

  // Deleting the job here would throw JOB_ACTIVE_RUNS (the approval run is active).
  assert.equal(await prepareDispatch(getJob(job.id), { dispatchRecord: dispatch }, approvalDeps()), null);
  assert.equal(getDispatch(dispatch.id).status, 'cancelled');
  assert.ok(getJob(job.id), 'the at-job is kept');
  assert.equal(getRun(approvalRun.id).status, 'awaiting_approval');
  assert.equal(countPendingApprovalsForJob(job.id), 1);
  assert.ok(!getDueAtJobs().some(due => due.id === job.id));
});

test('A5: a backlog cancel whose bookkeeping throws leaves the dispatch claimed', async () => {
  const staleDue = '2000-01-01 00:00:00';
  let job = shellJob('approval-backlog-atomic', { approval_required: 1, max_pending_approvals: 1 });
  job = updateJob(job.id, { next_run_at: staleDue });
  createApproval(job.id, null, null);
  const dispatch = enqueueDispatch(job.id, {
    id: scheduledDispatchId(job.id, 'schedule', staleDue),
    kind: 'schedule',
    scheduled_for: staleDue,
  });
  const deps = {
    ...approvalDeps(),
    advanceNextRun: () => { throw new Error('synthetic schedule failure'); },
  };

  await assert.rejects(prepareDispatch(getJob(job.id), { dispatchRecord: dispatch }, deps), /synthetic schedule failure/);
  assert.equal(getDispatch(dispatch.id).status, 'claimed', 'the cancel rolled back with the bookkeeping');
  assert.equal(getJob(job.id).next_run_at, staleDue);
});

// -- review A6: agent-facing idempotency key --------------------------------

test('A6: retries and replays show the agent the original occurrence key', () => {
  const job = shellJob('idempotency-lineage', { delivery_guarantee: 'at-least-once' });
  const original = createRun(job.id, { idempotency_key: 'occurrence-key' });
  const firstRetry = createRun(job.id, { idempotency_key: 'retry-ledger-1', retry_of: original.id });
  const replay = createRun(job.id, { idempotency_key: 'replay-ledger-2', retry_of: firstRetry.id });

  assert.equal(resolveAgentIdempotencyKey(getRun(original.id), getRun), 'occurrence-key');
  assert.equal(resolveAgentIdempotencyKey(getRun(firstRetry.id), getRun), 'occurrence-key');
  assert.equal(resolveAgentIdempotencyKey(getRun(replay.id), getRun), 'occurrence-key');
  // The ledger key itself stays fresh.
  assert.equal(getRun(replay.id).idempotency_key, 'replay-ledger-2');
});

test('A6: a long replay chain still resolves to the original occurrence key', () => {
  const runs = { r0: { id: 'r0', idempotency_key: 'occurrence-key', retry_of: null } };
  for (let i = 1; i <= 60; i += 1) {
    runs[`r${i}`] = { id: `r${i}`, idempotency_key: `ledger-${i}`, retry_of: `r${i - 1}` };
  }
  assert.equal(resolveAgentIdempotencyKey(runs.r60, id => runs[id]), 'occurrence-key');
});

test('A6: the agent key falls back safely on missing or cyclic lineage', () => {
  assert.equal(resolveAgentIdempotencyKey(null, () => null), null);
  assert.equal(resolveAgentIdempotencyKey({ id: 'r1', idempotency_key: null, retry_of: 'r0' }, () => null), null);
  assert.equal(
    resolveAgentIdempotencyKey({ id: 'r2', idempotency_key: 'k2', retry_of: 'gone' }, () => null),
    'k2',
  );
  const runs = {
    a: { id: 'a', idempotency_key: 'ka', retry_of: 'b' },
    b: { id: 'b', idempotency_key: 'kb', retry_of: 'a' },
  };
  assert.equal(resolveAgentIdempotencyKey(runs.a, id => runs[id]), 'kb');
  assert.match(dispatcherSource, /resolveAgentIdempotencyKey\(run, getRun\)/);
  assert.match(dispatcherSource, /\[IDEMPOTENCY KEY: \$\{agentIdempotencyKey\}\]/);
});

// -- review A8: maintenance isolation ----------------------------------------

test('A8: one job that fails to materialize does not stop the others', () => {
  const staleDue = '2000-01-01 00:00:00';
  const broken = updateJob(shellJob('materialize-broken').id, { next_run_at: staleDue });
  const healthy = updateJob(shellJob('materialize-healthy').id, { next_run_at: staleDue });
  const { entries, log } = collectingLog();

  const created = materializeDueSchedules({
    log,
    getDb,
    getDueJobs,
    getDueAtJobs,
    getDispatch,
    enqueueDispatch: (jobId, opts) => {
      if (jobId === broken.id) throw new Error('synthetic enqueue failure');
      return enqueueDispatch(jobId, opts);
    },
    scheduledDispatchId,
    updateJobAfterRun,
  });

  assert.equal(created, 1);
  assert.ok(getDispatch(scheduledDispatchId(healthy.id, 'schedule', staleDue)), 'healthy job was materialized');
  assert.equal(getDispatch(scheduledDispatchId(broken.id, 'schedule', staleDue)), null);
  assert.ok(entries.some(entry => entry.level === 'error' && /synthetic enqueue failure/.test(entry.message)));
});

test('A8: one job whose reconcile bookkeeping throws rolls back alone', () => {
  const staleDue = '2000-01-01 00:00:00';
  const jobs = ['reconcile-broken', 'reconcile-healthy'].map(name => {
    const job = updateJob(shellJob(name).id, { next_run_at: staleDue });
    const dispatch = enqueueDispatch(job.id, {
      id: scheduledDispatchId(job.id, 'schedule', staleDue),
      kind: 'schedule',
      scheduled_for: staleDue,
    });
    const run = createRun(job.id, { dispatch_queue_id: dispatch.id });
    getDb().prepare(`
      UPDATE runs SET status = 'ok', finished_at = datetime('now'), terminal_transition_at = datetime('now')
      WHERE id = ?
    `).run(run.id);
    getDb().prepare("UPDATE job_dispatch_queue SET status = 'done', processed_at = datetime('now') WHERE id = ?")
      .run(dispatch.id);
    return job;
  });
  const [broken, healthy] = jobs;
  const { entries, log } = collectingLog();

  const repaired = getDb().transaction(() => reconcileCompletedDueSchedules({
    log,
    getDb,
    getDueJobs,
    getDueAtJobs,
    getDispatch,
    scheduledDispatchId,
    updateJobAfterRun: (job, status) => {
      if (job.id === broken.id) {
        getDb().prepare("UPDATE jobs SET last_status = 'partial' WHERE id = ?").run(job.id);
        throw new Error('synthetic bookkeeping failure');
      }
      return updateJobAfterRun(job, status);
    },
  }))();

  assert.equal(repaired, 1);
  assert.equal(getJob(healthy.id).last_status, 'ok');
  assert.notEqual(getJob(healthy.id).next_run_at, staleDue);
  assert.notEqual(getJob(broken.id).last_status, 'partial', 'the failing job write was rolled back to its savepoint');
  assert.equal(getJob(broken.id).next_run_at, staleDue);
  assert.ok(entries.some(entry => entry.level === 'error' && /synthetic bookkeeping failure/.test(entry.message)));
});

test('A8: a run whose timeout bookkeeping throws does not block the other runs', async () => {
  const broken = shellJob('health-broken');
  const healthy = shellJob('health-healthy');
  const brokenRun = createRun(broken.id, { run_timeout_ms: 1 });
  const healthyRun = createRun(healthy.id, { run_timeout_ms: 1 });
  const { entries, log } = collectingLog();

  await checkRunHealth({
    log,
    getDb,
    getRunningRuns: () => [brokenRun, healthyRun],
    getStaleRuns: () => [],
    getTimedOutRuns: () => [
      { ...brokenRun, job_name: broken.name, run_timeout_ms: 1 },
      { ...healthyRun, job_name: healthy.name, run_timeout_ms: 1 },
    ],
    getJob,
    updateJobAfterRun: job => {
      if (job.id === broken.id) throw new Error('synthetic timeout bookkeeping failure');
    },
    handleDelivery: () => null,
    dequeueJob: () => false,
    shouldRetry: () => false,
    scheduleRetry: () => null,
    staleThresholdSeconds: 90,
  });

  assert.equal(getRun(brokenRun.id).status, 'running', 'the failing run rolled back');
  assert.equal(getRun(healthyRun.id).status, 'timeout', 'the next run was still timed out');
  assert.ok(entries.some(entry => entry.level === 'error' && /synthetic timeout bookkeeping failure/.test(entry.message)));
});

test('A8: the tick submits queued dispatches even when materialization fails', () => {
  const tick = dispatcherSource.slice(
    dispatcherSource.indexOf('materialized = materializeDueSchedules();'),
    dispatcherSource.indexOf('const submitted = submitDueDispatches();'),
  );
  assert.match(tick, /catch \(err\)/, 'materialization has its own catch before submission');
});

// -- review A9: timer callbacks ----------------------------------------------

test('A9: a throwing timer callback is logged instead of escaping the timer', () => {
  const { entries, log } = collectingLog();
  const guarded = guardTimerCallback('Cancellation poll for run r1', () => {
    throw new Error('database is locked');
  }, log);
  assert.doesNotThrow(() => guarded());
  assert.equal(entries.length, 1);
  assert.equal(entries[0].level, 'error');
  assert.match(entries[0].message, /Cancellation poll for run r1 failed: database is locked/);
  assert.equal(guardTimerCallback('ok', value => value * 2, log)(21), 42);
  assert.doesNotThrow(() => guardTimerCallback('no log', () => { throw new Error('x'); }, () => {
    throw new Error('logger failed');
  })());
  assert.match(dispatcherSource, /setInterval\(\s*guardTimerCallback\(`Cancellation poll/);
  assert.doesNotMatch(dispatcherSource, /setInterval\(observeCancellation/);
});

// -- review A10: next_run_at / last_run_at normalization ---------------------

test('A10: ISO next_run_at and last_run_at are stored in SQLite UTC form', () => {
  const job = shellJob('iso-next-run', { next_run_at: '2000-01-02T03:04:05Z' });
  assert.equal(getJob(job.id).next_run_at, '2000-01-02 03:04:05');
  assert.ok(getDueJobs().some(due => due.id === job.id), 'normalized past value is due');

  const updated = updateJob(job.id, {
    next_run_at: '2099-06-01T12:00:00.000Z',
    last_run_at: '2001-02-03T04:05:06+00:00',
  });
  assert.equal(updated.next_run_at, '2099-06-01 12:00:00');
  assert.equal(updated.last_run_at, '2001-02-03 04:05:06');

  assert.throws(() => updateJob(job.id, { next_run_at: 'not a date' }), /next_run_at must be a valid datetime/);
  assert.equal(updateJob(job.id, { next_run_at: '2000-01-01 00:00:00' }).next_run_at, '2000-01-01 00:00:00');
  assert.equal(updateJob(job.id, { next_run_at: null }).next_run_at, null);
});

// -- review A11: finalizing phase is exempt from health aborts ---------------

test('A11: verification and finalizing phases are exempt from health aborts', () => {
  assert.equal(isHealthAbortExemptPhase('verification'), true);
  assert.equal(isHealthAbortExemptPhase('finalizing'), true);
  assert.equal(isHealthAbortExemptPhase('execution'), false);
  assert.equal(isHealthAbortExemptPhase('preparing'), false);
  assert.equal(isHealthAbortExemptPhase(undefined), false);

  assert.match(dispatcherSource, /isHealthAbortExemptPhase\(activeRunControllers\.get\(run\.id\)\?\.phase\)/);
  const strategyCall = dispatcherSource.indexOf('const result = await executeStrategy(job, ctx, deps);');
  const finalizeCall = dispatcherSource.indexOf('await finalizeDispatch(job, ctx, result, deps);', strategyCall);
  assert.ok(strategyCall >= 0 && finalizeCall > strategyCall);
  assert.match(
    dispatcherSource.slice(strategyCall, finalizeCall),
    /activeEntry\.phase = 'finalizing'/,
    'the run is marked finalizing before finalizeDispatch',
  );
});
