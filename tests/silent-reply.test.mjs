import './isolate-environment.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { closeDb, getDb, initDb, setDbPath } from '../db.js';
import { createJob, deleteJob, getJob, updateJob, nextRunFromCron } from '../jobs.js';
import { createRun, finishRun, getRun } from '../runs.js';
import { enqueueDispatch, setDispatchStatus } from '../dispatch-queue.js';
import { shouldRetry, scheduleRetry, canEnqueueDispatch, getDispatchBacklogCount } from '../jobs.js';
import { commitCompletionBookkeeping, completeRunFenced, shouldRunPostCompletionEffects } from '../run-completion.js';
import { transitionRunTerminal } from '../run-state.js';
import { createDeliveryHelpers } from '../dispatcher-delivery.js';
import { executeShell, finalizeDispatch } from '../dispatcher-strategies.js';
import { createScheduleBookkeeping } from '../dispatcher-maintenance.js';
import { getBackoffMs, sqliteNow } from '../dispatcher-utils.js';
import { normalizeShellResult } from '../shell-result.js';
import { isSilentReplyText, SILENT_REPLY_TOKEN } from '../silent-reply.js';

// Measured 2026-12-19: the AILY CI watcher job ended a pending tick with the
// gateway's silence convention and the scheduler posted the literal token to
// the group (msg 7705). The gateway's chat-completions lane resolves the run's
// reply text verbatim — the silent classification is not in that contract — so
// the scheduler must honor the token itself. These tests pin the semantics to
// the gateway's `isSilentReplyText` (trim, upper-case, exact token only).

const TOKEN_LINE = 'Checks still pending; will report when the run settles.';

async function memoryDb() {
  setDbPath(':memory:');
  await initDb();
  return getDb();
}

after(() => { closeDb(); });

function agentJob(overrides = {}) {
  return createJob({
    name: 'pr-ci-watch',
    schedule_cron: '*/15 * * * *',
    session_target: 'isolated',
    payload_kind: 'agentTurn',
    payload_message: 'Check CI; announce only when it settles.',
    delivery_mode: 'announce-always',
    delivery_channel: 'telegram',
    delivery_to: '123456789',
    delivery_summary: 'none',
    run_timeout_ms: 300_000,
    origin: 'system',
    ...overrides,
  });
}

function finalizeFixture(job, extraDeps = {}) {
  const logs = [];
  const log = (level, msg, meta) => logs.push({ level, msg, meta });
  const { updateJobAfterRun } = createScheduleBookkeeping({
    getDb, getJob, updateJob, deleteJob, sqliteNow, nextRunFromCron, getBackoffMs, log: () => {},
  });
  const { handleDelivery } = createDeliveryHelpers({ log: () => {}, resolveDeliveryAlias: () => null });
  const run = createRun(job.id);
  const deps = {
    getDb, getJob, updateJob, deleteJob, finishRun, completeRunFenced, transitionRunTerminal,
    commitCompletionBookkeeping, shouldRunPostCompletionEffects, updateJobAfterRun, shouldRetry,
    scheduleRetry, canEnqueueDispatch, getDispatchBacklogCount,
    enqueueDispatch, setDispatchStatus,
    sqliteNow, handleDelivery, log, alertTransitFailure: async () => ({ sent: true }),
    updateIdempotencyResultHash: () => {}, releaseIdempotencyKey: () => {}, setAgentStatus: () => {},
    handleTriggeredChildren: () => {}, dequeueJob: () => false,
    ...extraDeps,
  };
  const ctx = { run, dispatchRecord: null, idemKey: null, v02Outcomes: null, v4Artifact: null };
  return { run, deps, ctx, logs };
}

function agentResult(content, status = 'ok', overrides = {}) {
  return {
    status,
    summary: content.slice(0, 5000),
    content,
    errorMessage: status === 'error' ? 'Agent signalled TASK_FAILED' : null,
    runFinishFields: {},
    deliveryOverride: null,
    skipDelivery: false,
    skipJobUpdate: false,
    skipChildren: true,
    skipDequeue: true,
    skipAgentCleanup: true,
    idemAction: 'noop',
    ...overrides,
  };
}

function outboxBodies(runId) {
  return getDb().prepare('SELECT body FROM delivery_outbox WHERE run_id = ? ORDER BY part_index').all(runId)
    .map(row => row.body);
}

function warnings(logs) {
  return logs.filter(entry => entry.level === 'warn');
}

function silentLogs(logs) {
  return logs.filter(entry => /Silent reply \(NO_REPLY\)/.test(entry.msg));
}

// -- classification ---------------------------------------------------------

test('isSilentReplyText mirrors the gateway: trimmed, upper-cased, token only', () => {
  assert.equal(SILENT_REPLY_TOKEN, 'NO_REPLY');
  assert.equal(isSilentReplyText('NO_REPLY'), true);
  assert.equal(isSilentReplyText('no_reply'), true);
  assert.equal(isSilentReplyText('No_RePlY'), true);
  assert.equal(isSilentReplyText('  NO_REPLY\n\n'), true);
  // Everything else is content, not silence:
  assert.equal(isSilentReplyText(''), false);
  assert.equal(isSilentReplyText('   '), false);
  assert.equal(isSilentReplyText(null), false);
  assert.equal(isSilentReplyText(undefined), false);
  assert.equal(isSilentReplyText('NO_REPLY.'), false);
  assert.equal(isSilentReplyText('NO_REPLY!'), false);
  assert.equal(isSilentReplyText(`${TOKEN_LINE}\n\n${SILENT_REPLY_TOKEN}`), false);
  assert.equal(isSilentReplyText('The NO_REPLY convention means silence.'), false);
  assert.equal(isSilentReplyText('NO_REPLYx'), false);
  // Raw shell stdout carrying a separate attachment output is not silence:
  assert.equal(isSilentReplyText('NO_REPLY\n[IMAGE:/tmp/chart.png]'), false);
});

test('the published package ships silent-reply.js', () => {
  const pkg = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));
  assert.ok(pkg.files.includes('silent-reply.js'), 'files allowlist must ship the new module');
});

// -- agent announce path -----------------------------------------------------

test('a token-only reply announces nothing', async () => {
  await memoryDb();
  const job = agentJob();
  const { run, deps, ctx, logs } = finalizeFixture(job);
  await finalizeDispatch(job, ctx, agentResult('NO_REPLY'), deps);
  assert.deepEqual(outboxBodies(run.id), []);
  assert.equal(getRun(run.id).status, 'ok', 'the run still completes successfully');
  assert.equal(silentLogs(logs).length, 1);
  assert.deepEqual(warnings(logs), [], 'a silent run logs no warnings');
});

test('case and surrounding whitespace do not defeat silence', async () => {
  await memoryDb();
  const job = agentJob({ name: 'pr-ci-watch-case' });
  const { run, deps, ctx, logs } = finalizeFixture(job);
  await finalizeDispatch(job, ctx, agentResult('\n no_reply \n'), deps);
  assert.deepEqual(outboxBodies(run.id), []);
  assert.equal(silentLogs(logs).length, 1);
});

test('prose with a trailing token is delivered verbatim, like the gateway treats it', async () => {
  await memoryDb();
  const job = agentJob({ name: 'pr-ci-watch-leak' });
  const reply = `${TOKEN_LINE}\n\nNO_REPLY`;
  const { run, deps, ctx, logs } = finalizeFixture(job);
  await finalizeDispatch(job, ctx, agentResult(reply), deps);
  assert.deepEqual(outboxBodies(run.id), [reply], 'not silence in the gateway either; delivered unchanged');
  assert.deepEqual(silentLogs(logs), []);
});

test('a report that merely mentions the token is delivered', async () => {
  await memoryDb();
  const job = agentJob({ name: 'pr-ci-watch-doc' });
  const reply = 'Reminder: end quiet ticks with NO_REPLY so the lane stays silent.';
  const { run, deps, ctx } = finalizeFixture(job);
  await finalizeDispatch(job, ctx, agentResult(reply), deps);
  assert.deepEqual(outboxBodies(run.id), [reply]);
});

test('a failed run is never silenced: the token-only error body still announces', async () => {
  await memoryDb();
  const job = agentJob({ name: 'pr-ci-watch-fail' });
  const { run, deps, ctx, logs } = finalizeFixture(job);
  await finalizeDispatch(job, ctx, agentResult('NO_REPLY', 'error'), deps);
  assert.ok(outboxBodies(run.id).length >= 1, 'a broken job stays visible');
  assert.deepEqual(silentLogs(logs), []);
});

test('a silent run with delivery_from set announces without a missing-marker warning', async () => {
  await memoryDb();
  const job = agentJob({ name: 'daily-status-silent', delivery_from: '**AILY daily status**' });
  const { run, deps, ctx, logs } = finalizeFixture(job);
  await finalizeDispatch(job, ctx, agentResult('NO_REPLY'), deps);
  assert.deepEqual(outboxBodies(run.id), []);
  assert.deepEqual(warnings(logs), [], 'the marker check must not run ahead of the token check');
  assert.equal(silentLogs(logs).length, 1);
});

test('a delivery_from marker that selects a token-only report announces nothing', async () => {
  await memoryDb();
  const job = agentJob({ name: 'marker-selects-token', delivery_from: SILENT_REPLY_TOKEN });
  const { run, deps, ctx, logs } = finalizeFixture(job);
  await finalizeDispatch(job, ctx, agentResult(`${TOKEN_LINE}\n\nNO_REPLY`), deps);
  assert.deepEqual(outboxBodies(run.id), []);
  assert.equal(silentLogs(logs).length, 1);
});

test('a deliveryOverride whose effective body is the token announces nothing', async () => {
  await memoryDb();
  const job = agentJob({ name: 'marker-selects-token-override' });
  const { run, deps, ctx, logs } = finalizeFixture(job);
  await finalizeDispatch(job, ctx, agentResult(`${TOKEN_LINE}\n\nNO_REPLY`, 'ok', {
    deliveryOverride: 'NO_REPLY',
  }), deps);
  assert.deepEqual(outboxBodies(run.id), []);
  assert.equal(silentLogs(logs).length, 1);
});

test('token-induced silence is revoked when verification later fails the run', async () => {
  await memoryDb();
  const job = agentJob({ name: 'quiet-then-broken-verify' });
  const { run, deps, ctx, logs } = finalizeFixture(job);
  await finalizeDispatch(job, ctx, agentResult('NO_REPLY', 'error', {
    skipDelivery: true,
    tokenSilenced: true,
    deliveryOverride: `Job soft-failed: ${'quiet-then-broken-verify'}\n\nverify_shell exited 9`,
  }), deps);
  assert.ok(outboxBodies(run.id).length >= 1, 'the failure notification goes out');
  assert.ok(logs.some(entry => /Silent reply revoked/.test(entry.msg)));
});

// -- shell announce path -----------------------------------------------------

function runShell(job, stdout, failed) {
  return executeShell(job, { run: { id: `run-${job.name}` } }, {
    runShellCommand: async () => ({
      stdout,
      stderr: '',
      error: failed ? Object.assign(new Error('Command failed'), { code: 1 }) : null,
      exitCode: failed ? 1 : 0,
    }),
    normalizeShellResult,
    log: () => {},
  });
}

test('a shell job that prints only the token skips delivery', async () => {
  const base = {
    payload_message: 'check.sh',
    run_timeout_ms: 30_000,
    shell_env_policy: 'minimal',
    delivery_mode: 'announce-always',
  };
  const quiet = await runShell({ ...base, id: 'shell-quiet', name: 'shell-quiet' }, 'NO_REPLY\n', false);
  assert.equal(quiet.skipDelivery, true);

  const loud = await runShell({ ...base, id: 'shell-loud', name: 'shell-loud' }, `${TOKEN_LINE}\n\nNO_REPLY\n`, false);
  assert.equal(loud.skipDelivery, false, 'prose with a trailing token is not silence');
  assert.ok(loud.deliveryOverride.includes('NO_REPLY'), 'delivered unchanged, like the gateway');

  const failed = await runShell({ ...base, id: 'shell-failed', name: 'shell-failed' }, 'NO_REPLY\n', true);
  assert.equal(failed.status, 'error');
  assert.equal(failed.skipDelivery, false, 'a failed shell job is never silenced');
  assert.ok(failed.deliveryOverride.includes('Shell job failed'));
});

// -- silence revoked when a post-run step fails the run -----------------------

function shellAnnounceJob(overrides = {}) {
  return createJob({
    name: 'shell-quiet-watch',
    schedule_cron: '*/15 * * * *',
    session_target: 'shell',
    payload_kind: 'shellCommand',
    payload_message: 'check.sh',
    shell_env_policy: 'minimal',
    delivery_mode: 'announce-always',
    delivery_channel: 'telegram',
    delivery_to: '123456789',
    delivery_summary: 'none',
    run_timeout_ms: 30_000,
    origin: 'system',
    ...overrides,
  });
}

async function quietShellResult(job, ctx) {
  return executeShell(job, ctx, {
    runShellCommand: async () => ({ stdout: 'NO_REPLY\n', stderr: '', error: null, exitCode: 0 }),
    normalizeShellResult,
    log: () => {},
  });
}

test('a shell job that prints the token and then fails verify_shell still announces the failure', async () => {
  await memoryDb();
  const job = shellAnnounceJob({ name: 'shell-quiet-bad-verify', verify_shell: 'exit 9', verify_on_failure: 'error' });
  const { run, deps, ctx, logs } = finalizeFixture(job, {
    runShellCommand: async () => ({ stdout: '', stderr: '', error: null, exitCode: 9 }),
  });
  const result = await quietShellResult(job, ctx);
  assert.equal(result.skipDelivery, true, 'executeShell chose silence before verification');
  await finalizeDispatch(job, ctx, result, deps);
  assert.equal(getRun(run.id).status, 'error');
  const bodies = outboxBodies(run.id);
  assert.ok(bodies.length >= 1, 'the failure notification goes out');
  assert.ok(bodies.join('\n').includes('Verification failed with exit code 9'));
  assert.ok(logs.some(entry => /Silent reply revoked/.test(entry.msg)));
});

test('a token-silenced run whose credential cleanup fails still announces the failure', async () => {
  await memoryDb();
  const job = shellAnnounceJob({ name: 'shell-quiet-bad-cleanup' });
  const { run, deps, ctx, logs } = finalizeFixture(job, {
    cleanupCredentialMaterialization: async () => { throw new Error('credential store unreachable'); },
    materializationCleanupRetryDelaysMs: [0],
  });
  ctx.v4CredentialMaterialization = { materialized: true };
  const result = await quietShellResult(job, ctx);
  assert.equal(result.skipDelivery, true);
  await finalizeDispatch(job, ctx, result, deps);
  assert.equal(getRun(run.id).status, 'error');
  const bodies = outboxBodies(run.id);
  assert.ok(bodies.length >= 1, 'the cleanup failure is announced, not silenced');
  assert.ok(bodies.join('\n').includes('Credential cleanup failed'));
  assert.ok(logs.some(entry => /Silent reply revoked/.test(entry.msg)));
});

test('a token-silenced run cancelled during verification stays quiet', async () => {
  await memoryDb();
  const job = shellAnnounceJob({ name: 'shell-quiet-cancelled-verify', verify_shell: 'sleep 60' });
  const { run, deps, ctx, logs } = finalizeFixture(job, {
    runShellCommand: async () => ({ stdout: '', stderr: '', error: null, exitCode: null, aborted: true }),
    isRunCancellationRequested: () => true,
  });
  const result = await quietShellResult(job, ctx);
  await finalizeDispatch(job, ctx, result, deps);
  assert.deepEqual(outboxBodies(run.id), [], 'a cancel keeps its own deliberate skip');
  assert.equal(logs.some(entry => /Silent reply revoked/.test(entry.msg)), false);
});
