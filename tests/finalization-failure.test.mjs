import './isolate-environment.mjs';
import test, { after, before, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setDbPath, initDb, closeDb, getDb } from '../db.js';
import {
  createJob, getJob, updateJob, deleteJob, nextRunFromCron, shouldRetry, scheduleRetry,
  canEnqueueDispatch, getDispatchBacklogCount,
} from '../jobs.js';
import { createRun, getRun, finishRun } from '../runs.js';
import { enqueueDispatch, getDispatch, setDispatchStatus, claimDispatch } from '../dispatch-queue.js';
import { completeRunFenced, commitCompletionBookkeeping, shouldRunPostCompletionEffects } from '../run-completion.js';
import { transitionRunTerminal } from '../run-state.js';
import { createDeliveryHelpers } from '../dispatcher-delivery.js';
import { finalizeDispatch } from '../dispatcher-strategies.js';
import { createScheduleBookkeeping } from '../dispatcher-maintenance.js';
import { sqliteNow, getBackoffMs } from '../dispatcher-utils.js';
import {
  claimIdempotencyKey, getIdempotencyEntry, releaseIdempotencyKey, updateIdempotencyResultHash,
} from '../idempotency.js';

const tempRoot = mkdtempSync(join(tmpdir(), 'scheduler-finalization-failure-'));
let dbCounter = 0;

before(() => {
  process.env.SCHEDULER_ARTIFACTS_DIR = join(tempRoot, 'artifacts');
});
after(() => {
  delete process.env.SCHEDULER_ARTIFACTS_DIR;
  rmSync(tempRoot, { recursive: true, force: true });
});
beforeEach(async () => {
  dbCounter += 1;
  setDbPath(join(tempRoot, `scheduler-${dbCounter}.db`));
  await initDb();
});
afterEach(() => closeDb());

const { updateJobAfterRun, scheduledDispatchId } = createScheduleBookkeeping({
  getDb, getJob, updateJob, deleteJob, sqliteNow, nextRunFromCron, getBackoffMs, log: () => {},
});

function fixture(overrides = {}) {
  const job = createJob({
    name: 'Synthetic finalization job',
    schedule_cron: '0 7 * * *',
    session_target: 'shell',
    payload_kind: 'shellCommand',
    payload_message: 'printf synthetic',
    delivery_mode: 'none',
    delivery_opt_out_reason: 'test',
    run_timeout_ms: 300_000,
    origin: 'system',
  });
  return updateJob(job.id, { ...overrides, next_run_at: sqliteNow(-60_000) });
}

function claimedOccurrence(job) {
  const dispatch = enqueueDispatch(job.id, {
    id: scheduledDispatchId(job.id, 'schedule', job.next_run_at),
    kind: 'schedule',
    scheduled_for: job.next_run_at,
  });
  const claimed = claimDispatch(dispatch.id);
  assert.ok(claimed);
  const run = createRun(job.id, { dispatch_queue_id: claimed.id });
  const idemKey = `finalization-failure:${run.id}`;
  assert.equal(claimIdempotencyKey(idemKey, job.id, run.id, sqliteNow(60 * 60 * 1000)), true);
  return { claimed, run, idemKey };
}

function setup(job, run, dispatchRecord, idemKey) {
  const { handleDelivery } = createDeliveryHelpers({ log: () => {}, resolveDeliveryAlias: () => null });
  const alerts = [];
  const deps = {
    getDb, getJob, updateJob, deleteJob, finishRun, completeRunFenced, transitionRunTerminal,
    commitCompletionBookkeeping, shouldRunPostCompletionEffects, updateJobAfterRun, shouldRetry,
    scheduleRetry, canEnqueueDispatch, getDispatchBacklogCount, enqueueDispatch, setDispatchStatus,
    sqliteNow, handleDelivery, alertTransitFailure: async payload => { alerts.push(payload); return { sent: true }; },
    log: () => {}, updateIdempotencyResultHash, releaseIdempotencyKey, setAgentStatus: () => {},
    handleTriggeredChildren: () => {}, dequeueJob: () => false,
  };
  const ctx = { run, dispatchRecord, idemKey, v02Outcomes: null, v4Artifact: null };
  return { deps, ctx, alerts };
}

function result(status, content, extra = {}) {
  return {
    status,
    summary: content,
    content,
    errorMessage: status === 'error' ? content : null,
    runFinishFields: {},
    skipAgentCleanup: true,
    skipChildren: false,
    skipDequeue: true,
    skipJobUpdate: false,
    skipDelivery: false,
    idemAction: 'keep',
    ...extra,
  };
}

const deliveryRows = jobId => getDb()
  .prepare('SELECT * FROM delivery_outbox WHERE job_id = ? ORDER BY rowid ASC')
  .all(jobId);
const retryRows = jobId => getDb()
  .prepare("SELECT * FROM job_dispatch_queue WHERE job_id = ? AND dispatch_kind = 'retry'")
  .all(jobId);

for (const status of ['ok', 'error']) {
  test(`failed bookkeeping for a ${status} run records a terminal error instead of leaving it running`, async () => {
    // A non-numeric target with no channel and no alias makes handleDelivery
    // throw inside the bookkeeping transaction.
    const job = fixture({ delivery_mode: 'announce', delivery_to: 'not-an-id', max_retries: 2 });
    const { claimed, run, idemKey } = claimedOccurrence(job);
    const { deps, ctx, alerts } = setup(job, run, claimed, idemKey);

    await assert.rejects(
      finalizeDispatch(job, ctx, result(status, 'synthetic work finished'), deps),
      /requires both channel and target/,
    );

    const finished = getRun(run.id);
    assert.equal(finished.status, 'error', 'the run is terminal, not left running for the health check');
    assert.match(finished.error_message, /Completion bookkeeping failed after the run finished with status/);
    assert.match(finished.error_message, /requires both channel and target/);
    assert.equal(getDispatch(claimed.id).status, 'failed', 'the dispatch is not left claimed');
    assert.equal(getIdempotencyEntry(idemKey).status, 'released');
    assert.equal(retryRows(job.id).length, 0, 'no retry re-runs work that may have completed');
    assert.equal(finished.retry_count, 0);
    assert.equal(deliveryRows(job.id).length, 0);
    assert.equal(alerts.length, 0);

    const updated = getJob(job.id);
    assert.equal(updated.last_status, 'error');
    assert.equal(updated.consecutive_errors, 1);
    assert.notEqual(updated.next_run_at, job.next_run_at, 'the cron occurrence is consumed so the job keeps firing');
  });
}

test('a job the failed run asked to disable stays disabled after the fallback', async () => {
  const job = fixture({ delivery_mode: 'announce', delivery_to: 'not-an-id' });
  const { claimed, run, idemKey } = claimedOccurrence(job);
  const { deps, ctx } = setup(job, run, claimed, idemKey);

  await assert.rejects(
    finalizeDispatch(job, ctx, result('error', 'Credential cleanup failed', { cleanupFailed: true }), deps),
    /requires both channel and target/,
  );

  assert.equal(getRun(run.id).status, 'error');
  assert.equal(getJob(job.id).enabled, 0, 'the rolled-back disable is applied again');
  assert.equal(retryRows(job.id).length, 0);
});

test('a run whose error evidence cannot be recorded is quarantined, not left running', async () => {
  const job = fixture({ delivery_mode: 'announce', delivery_to: 'not-an-id' });
  const { claimed, run, idemKey } = claimedOccurrence(job);
  const { deps, ctx } = setup(job, run, claimed, idemKey);
  let evidenceAttempts = 0;
  // Stands in for a declared evidence provider that cannot produce evidence
  // for the fallback's error status (a signed v4 provider, for example).
  deps.persistTerminalEvidence = () => {
    evidenceAttempts += 1;
    throw new Error('synthetic provider requires signed evidence');
  };

  await assert.rejects(
    finalizeDispatch(job, ctx, result('ok', 'synthetic work finished'), deps),
    /requires both channel and target/,
  );

  assert.equal(evidenceAttempts, 1, 'the evidence failure is not retried with other fields');
  const quarantined = getRun(run.id);
  assert.equal(quarantined.status, 'recovery_blocked', 'the run is not left running');
  assert.match(quarantined.error_message, /Terminal evidence could not be recorded: synthetic provider/);
  assert.equal(getJob(job.id).enabled, 0, 'the job waits for an operator');
  assert.equal(getDispatch(claimed.id).status, 'failed', 'the dispatch is not left claimed');
  assert.equal(getIdempotencyEntry(idemKey).status, 'released');
  assert.equal(retryRows(job.id).length, 0);
  assert.equal(deliveryRows(job.id).length, 0);
});

test('a failure releasing the key after quarantine leaves the run running, not terminal with its key claimed', async () => {
  const job = fixture({ delivery_mode: 'announce', delivery_to: 'not-an-id' });
  const { claimed, run, idemKey } = claimedOccurrence(job);
  const { deps, ctx } = setup(job, run, claimed, idemKey);
  let evidenceFailed = false;
  deps.persistTerminalEvidence = () => {
    evidenceFailed = true;
    throw new Error('synthetic provider requires signed evidence');
  };
  const release = deps.releaseIdempotencyKey;
  deps.releaseIdempotencyKey = key => {
    // Stands in for SQLITE_BUSY while the quarantine releases the key.
    if (evidenceFailed) throw new Error('synthetic database is locked');
    return release(key);
  };

  await assert.rejects(
    finalizeDispatch(job, ctx, result('ok', 'synthetic work finished'), deps),
    /requires both channel and target/,
  );

  assert.equal(evidenceFailed, true);
  assert.equal(getRun(run.id).status, 'running', 'the quarantine is rolled back so run-health recovery still sees the run');
  assert.equal(getIdempotencyEntry(idemKey).status, 'claimed');
  assert.equal(getJob(job.id).enabled, 1);
  assert.equal(getDispatch(claimed.id).status, 'claimed');
});

test('fallback evidence describes the full output, not the stored excerpt', async () => {
  const job = fixture({ delivery_mode: 'announce', delivery_to: 'not-an-id' });
  const { claimed, run, idemKey } = claimedOccurrence(job);
  const { deps, ctx } = setup(job, run, claimed, idemKey);
  const evidenceCalls = [];
  deps.persistTerminalEvidence = (...args) => {
    evidenceCalls.push(args[5]);
    return null;
  };
  const evidenceOutput = {
    stdout_sha256: 'a'.repeat(64),
    stderr_sha256: 'b'.repeat(64),
    stdout_bytes: 70_000,
    stderr_bytes: 12,
  };

  await assert.rejects(
    finalizeDispatch(job, ctx, result('ok', 'synthetic excerpt', { evidenceOutput }), deps),
    /requires both channel and target/,
  );

  assert.equal(getRun(run.id).status, 'error');
  assert.equal(evidenceCalls.length, 1);
  const options = evidenceCalls[0];
  assert.equal(options.output, 'synthetic excerpt');
  assert.equal(options.stdout_sha256, evidenceOutput.stdout_sha256);
  assert.equal(options.stderr_sha256, evidenceOutput.stderr_sha256);
  assert.equal(options.stdout_bytes, 70_000, 'the full output size, not the excerpt size');
  assert.equal(options.stderr_bytes, 12);
});

test('fallback evidence for agent output hashes the completed output', async () => {
  const job = fixture({ delivery_mode: 'announce', delivery_to: 'not-an-id' });
  const { claimed, run, idemKey } = claimedOccurrence(job);
  const { deps, ctx } = setup(job, run, claimed, idemKey);
  const evidenceCalls = [];
  deps.persistTerminalEvidence = (...args) => {
    evidenceCalls.push(args[5]);
    return null;
  };

  await assert.rejects(
    finalizeDispatch(job, ctx, result('ok', 'agent reply text'), deps),
    /requires both channel and target/,
  );

  assert.equal(evidenceCalls.length, 1);
  assert.equal(evidenceCalls[0].output, 'agent reply text', 'the output is passed so its hash is not null');
  assert.equal(evidenceCalls[0].stdout_bytes, Buffer.byteLength('agent reply text', 'utf8'));
});

test('a self-destructing watchdog whose delete rolls back stays disabled', async () => {
  const job = fixture();
  const { claimed, run, idemKey } = claimedOccurrence(job);
  const otherRun = createRun(job.id);
  const { deps, ctx } = setup(job, run, claimed, idemKey);

  await assert.rejects(
    finalizeDispatch(job, ctx, result('ok', 'watchdog target finished', {
      skipJobUpdate: true,
      selfDestructJob: true,
      skipDelivery: true,
    }), deps),
    error => error.code === 'JOB_ACTIVE_RUNS',
  );

  assert.equal(getRun(run.id).status, 'error');
  assert.equal(getRun(otherRun.id).status, 'running');
  const kept = getJob(job.id);
  assert.ok(kept, 'the job is kept while another run is active');
  assert.equal(kept.enabled, 0, 'the watchdog does not fire again');
});

test('a delete_after_run job with another active run still ends its finished run', async () => {
  const job = fixture({ delete_after_run: 1 });
  const { claimed, run, idemKey } = claimedOccurrence(job);
  const otherRun = createRun(job.id);
  const { deps, ctx } = setup(job, run, claimed, idemKey);

  await assert.rejects(
    finalizeDispatch(job, ctx, result('ok', 'synthetic work finished'), deps),
    error => error.code === 'JOB_ACTIVE_RUNS',
  );

  assert.equal(getRun(run.id).status, 'error');
  assert.equal(getRun(otherRun.id).status, 'running', 'the other run is untouched');
  assert.equal(getDispatch(claimed.id).status, 'failed');
  assert.equal(getIdempotencyEntry(idemKey).status, 'released');
  assert.ok(getJob(job.id), 'the job is kept while another run is active');
});

test('a missing [IMAGE:] file is skipped with a note and the run completes ok', async () => {
  const presentPath = join(tempRoot, 'present-chart.png');
  writeFileSync(presentPath, Buffer.from('synthetic png bytes'));
  const missingPath = join(tempRoot, 'missing-chart.png');
  const job = fixture({ delivery_mode: 'announce', delivery_channel: 'telegram', delivery_to: '123456' });
  const { claimed, run, idemKey } = claimedOccurrence(job);
  const { deps, ctx } = setup(job, run, claimed, idemKey);

  await finalizeDispatch(job, ctx, result('ok', 'daily report text', {
    imageAttachments: [missingPath, presentPath],
  }), deps);

  assert.equal(getRun(run.id).status, 'ok');
  assert.equal(getDispatch(claimed.id).status, 'done');
  assert.equal(getIdempotencyEntry(idemKey).status, 'claimed', 'a successful run keeps its key');
  const deliveries = deliveryRows(job.id);
  assert.equal(deliveries.length, 1, 'the text delivery is enqueued');
  assert.equal(
    deliveries[0].body,
    'daily report text\n\nattachment missing-chart.png skipped: file not found',
  );
  const attachments = getDb()
    .prepare('SELECT name FROM delivery_attachments WHERE outbox_id = ? ORDER BY ordinal ASC')
    .all(deliveries[0].id);
  assert.deepEqual(attachments.map(row => row.name), ['present-chart.png'], 'the readable attachment is kept');
});

test('an [IMAGE:] path below a regular file is skipped without its path in the note', async () => {
  const notADirectory = join(tempRoot, 'report.txt');
  writeFileSync(notADirectory, 'synthetic text');
  const job = fixture({ delivery_mode: 'announce', delivery_channel: 'telegram', delivery_to: '123456' });
  const { claimed, run, idemKey } = claimedOccurrence(job);
  const { deps, ctx } = setup(job, run, claimed, idemKey);

  await finalizeDispatch(job, ctx, result('ok', 'daily report text', {
    imageAttachments: [join(notADirectory, 'chart.png')],
  }), deps);

  assert.equal(getRun(run.id).status, 'ok');
  const deliveries = deliveryRows(job.id);
  assert.equal(deliveries.length, 1);
  // lstat fails with ENOTDIR, whose message holds the full quoted path.
  assert.equal(deliveries[0].body, 'daily report text\n\nattachment chart.png skipped: file not found');
  assert.ok(!deliveries[0].body.includes(tempRoot), 'the source path is not in the delivered text');
});

const failedPostCompletionPaths = [
  {
    name: 'a drain retry whose retry enqueue fails',
    extra: { drainRetry: true, skipDelivery: true, skipChildren: true, idemAction: 'release' },
    inject: deps => {
      deps.enqueueDispatch = () => { throw new Error('synthetic retry enqueue failure'); };
    },
    error: /synthetic retry enqueue failure/,
  },
  {
    name: 'a gateway deferral whose dispatch release fails',
    extra: { deferUntil: sqliteNow(60_000), skipDelivery: true, skipChildren: true, idemAction: 'release' },
    inject: deps => {
      deps.releaseDispatch = () => { throw new Error('synthetic dispatch release failure'); };
    },
    error: /synthetic dispatch release failure/,
  },
];

for (const path of failedPostCompletionPaths) {
  test(`${path.name} still consumes the cron occurrence`, async () => {
    const job = fixture({ overlap_policy: 'allow' });
    const { claimed, run, idemKey } = claimedOccurrence(job);
    const { deps, ctx } = setup(job, run, claimed, idemKey);
    path.inject(deps);

    await assert.rejects(
      finalizeDispatch(job, ctx, result('error', 'synthetic gateway draining', {
        skipJobUpdate: true,
        ...path.extra,
      }), deps),
      path.error,
    );

    assert.equal(getRun(run.id).status, 'error');
    assert.equal(getDispatch(claimed.id).status, 'failed');
    assert.equal(retryRows(job.id).length, 0, 'the dropped retry is not enqueued');
    const updated = getJob(job.id);
    assert.equal(updated.enabled, 1);
    assert.equal(updated.last_status, 'error');
    assert.notEqual(
      updated.next_run_at,
      job.next_run_at,
      'the failed occurrence dispatch is never materialized again, so the schedule must advance',
    );
  });
}
