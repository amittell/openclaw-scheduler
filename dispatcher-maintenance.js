import { createHash } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { transitionRunTerminal } from './run-state.js';
import { persistTerminalEvidence, quarantineRunRecovery } from './runs.js';
import { pruneTerminalDeliveries } from './delivery-outbox.js';
import {
  DEFAULT_DISPATCH_PRUNE_BATCH_SIZE,
  DEFAULT_DISPATCH_RETENTION_DAYS,
  pruneTerminalDispatches,
} from './dispatch-queue.js';

// Shared with lifecycle tests through static imports; importing this module does not start the service.
export function createScheduleBookkeeping({
  getDb, getJob, updateJob, deleteJob, sqliteNow, nextRunFromCron, getBackoffMs, log,
}) {
  function updateJobAfterRun(job, status) {
    // Re-read from DB to get current state (avoids stale consecutive_errors during retries)
    const freshJob = getJob(job.id);
    if (!freshJob) return; // Job was already deleted (e.g. delete_after_run race)
    const currentErrors = freshJob?.consecutive_errors || 0;
    const patch = { last_run_at: sqliteNow(), last_status: status };
    const hasChildren = Boolean(getDb().prepare(
      'SELECT 1 FROM jobs WHERE parent_id = ? LIMIT 1',
    ).get(freshJob.id));

    if (status === 'error' || status === 'timeout') {
      patch.consecutive_errors = currentErrors + 1;
    } else if (status === 'ok') {
      patch.consecutive_errors = 0;
    }

    // At-jobs (one-shot): don't advance cron schedule -- delete or disable
    if (freshJob.schedule_kind === 'at') {
      if (freshJob.delete_after_run && !hasChildren) {
        getDb().transaction(() => {
          updateJob(job.id, patch);
          deleteJob(job.id);
        })();
        log('info', `Deleting one-shot at-job: ${job.name}`, { jobId: job.id });
      } else {
        patch.enabled = 0; // Disable so it won't fire again via getDueAtJobs
        updateJob(job.id, patch);
        log('info', hasChildren
          ? `Disabling completed at-job until its workflow children are retired: ${job.name}`
          : `Disabling completed at-job: ${job.name}`, { jobId: job.id });
      }
      return;
    }

    // Cron job: advance schedule
    const nextRun = nextRunFromCron(freshJob.schedule_cron, freshJob.schedule_tz);
    patch.next_run_at = nextRun;

    // Backoff for errors
    if (patch.consecutive_errors > 0 && nextRun) {
      const backoffMs = getBackoffMs(patch.consecutive_errors);
      const backoffDate = new Date(Date.now() + backoffMs);
      const nextDate = new Date(nextRun);
      if (backoffDate > nextDate) patch.next_run_at = backoffDate.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
    }

    if (status === 'ok' && freshJob.delete_after_run && !hasChildren) {
      getDb().transaction(() => {
        updateJob(job.id, patch);
        deleteJob(freshJob.id);
      })();
      log('info', `Deleting one-shot: ${freshJob.name}`);
    } else {
      if (status === 'ok' && freshJob.delete_after_run && hasChildren) patch.enabled = 0;
      updateJob(job.id, patch);
    }
  }

  function scheduledDispatchId(jobId, kind, scheduledFor) {
    const digest = createHash('sha256')
      .update(`${jobId}\0${kind}\0${scheduledFor}`)
      .digest('hex');
    return `scheduled-${digest}`;
  }

  return { updateJobAfterRun, scheduledDispatchId };
}

export function pruneDeliveryHistory({
  log,
  getDb,
  retentionDays,
  limit,
  artifactsDir,
  pruneDeliveries = pruneTerminalDeliveries,
}) {
  if (typeof getDb !== 'function') throw new Error('getDb is required');
  const result = pruneDeliveries({
    db: getDb(),
    retentionDays,
    limit,
    artifactsDir,
  });
  if (result.pruned > 0 && typeof log === 'function') {
    log('info', `Pruned ${result.pruned} terminal delivery outbox row(s)`, {
      attachmentRowsPruned: result.attachmentRowsPruned,
      attachmentBytesPruned: result.attachmentBytesPruned,
      filesRemoved: result.filesRemoved,
      directoriesRemoved: result.directoriesRemoved,
      cutoff: result.cutoff,
    });
  }
  if (result.skippedUnsafePaths > 0 && typeof log === 'function') {
    log('warn', `Skipped ${result.skippedUnsafePaths} unsafe delivery attachment path(s) during pruning`);
  }
  return result;
}

export const DISPATCH_PRUNE_MAX_BATCHES = 25;

const yieldToEventLoop = () => new Promise(resolve => setImmediate(resolve));

/**
 * Prune terminal job_dispatch_queue rows past the retention window in bounded
 * batches. Each batch is one short transaction; between batches the event
 * loop runs (lease renewal, workers), so a large first pass cannot stall the
 * dispatcher. Batches advance a cursor past already-examined candidates, so
 * a row kept by a protection predicate is examined at most once per pass.
 * At most maxBatches * batchSize rows go per pass; the rest wait for the next.
 */
export async function pruneDispatchQueueHistory({
  log,
  retentionDays = DEFAULT_DISPATCH_RETENTION_DAYS,
  batchSize = DEFAULT_DISPATCH_PRUNE_BATCH_SIZE,
  maxBatches = DISPATCH_PRUNE_MAX_BATCHES,
  now = Date.now(),
  shouldContinue = () => true,
  pruneBatch = pruneTerminalDispatches,
  pause = yieldToEventLoop,
} = {}) {
  if (!Number.isSafeInteger(maxBatches) || maxBatches <= 0) {
    throw new Error('maxBatches must be a positive integer');
  }
  if (!Number.isSafeInteger(retentionDays) || retentionDays <= 0) {
    throw new Error('retentionDays must be a positive integer');
  }
  const before = now - retentionDays * 24 * 60 * 60 * 1000;
  let pruned = 0;
  let batches = 0;
  let cutoff = null;
  let exhausted = false;
  let afterScheduledFor = null;
  let afterRowid = null;
  while (batches < maxBatches) {
    if (batches > 0) {
      await pause();
      if (!shouldContinue()) break;
    }
    const result = pruneBatch({
      retentionDays,
      limit: batchSize,
      before,
      ...(afterScheduledFor != null ? { afterScheduledFor, afterRowid } : {}),
    });
    batches += 1;
    pruned += result.pruned;
    cutoff = result.cutoff;
    if (typeof result.afterScheduledFor === 'string' && Number.isSafeInteger(result.afterRowid)) {
      afterScheduledFor = result.afterScheduledFor;
      afterRowid = result.afterRowid;
    }
    if (result.pruned < batchSize) {
      exhausted = true;
      break;
    }
  }
  if (pruned > 0 && typeof log === 'function') {
    log('info', `Pruned ${pruned} terminal dispatch queue row(s)`, {
      batches,
      batchSize,
      retentionDays,
      cutoff,
      more: !exhausted,
    });
  }
  return { pruned, batches, cutoff, more: !exhausted };
}

const RECONCILABLE_TERMINAL_STATUSES = [
  'ok',
  'error',
  'timeout',
  'skipped',
  'cancelled',
  'crashed',
];

export function reconcileCompletedDueSchedules({
  log,
  getDb,
  getDueJobs,
  getDueAtJobs,
  getDispatch,
  scheduledDispatchId,
  updateJobAfterRun,
}) {
  const db = getDb();
  const terminalRunForDispatch = db.prepare(`
    SELECT id, status
    FROM runs
    WHERE dispatch_queue_id = ?
      AND status IN (${RECONCILABLE_TERMINAL_STATUSES.map(() => '?').join(', ')})
    ORDER BY COALESCE(terminal_transition_at, finished_at, started_at) DESC, id DESC
    LIMIT 1
  `);
  const dueSchedules = [
    ...getDueJobs().map(job => ({ job, kind: 'schedule', scheduledFor: job.next_run_at })),
    ...getDueAtJobs().map(job => ({ job, kind: 'at', scheduledFor: job.schedule_at })),
  ];
  let repaired = 0;
  for (const { job, kind, scheduledFor } of dueSchedules) {
    if (!scheduledFor) continue;
    const dispatch = getDispatch(scheduledDispatchId(job.id, kind, scheduledFor));
    if (!dispatch || dispatch.status !== 'done') continue;
    const terminalRun = terminalRunForDispatch.get(
      dispatch.id,
      ...RECONCILABLE_TERMINAL_STATUSES,
    );
    if (!terminalRun) continue;
    try {
      // Savepoint per job: a job whose bookkeeping throws (for example
      // deleteJob refusing a delete_after_run job with another active run)
      // rolls back alone and does not stop the repair of the others.
      db.transaction(() => updateJobAfterRun(job, terminalRun.status))();
    } catch (err) {
      log('error', `Could not reconcile ${kind} dispatch bookkeeping: ${job.name}: ${err.message}`, {
        jobId: job.id,
        runId: terminalRun.id,
        dispatchId: dispatch.id,
      });
      continue;
    }
    repaired += 1;
    log('warn', `Reconciled terminal ${kind} dispatch bookkeeping: ${job.name}`, {
      jobId: job.id,
      runId: terminalRun.id,
      dispatchId: dispatch.id,
      status: terminalRun.status,
      scheduledFor,
    });
  }
  return repaired;
}

/**
 * Materialize every due schedule occurrence into the durable dispatch queue.
 * Each job is materialized in its own savepoint, so one job that throws is
 * logged and skipped instead of aborting materialization for every job.
 */
export function materializeDueSchedules({
  log,
  getDb,
  getDueJobs,
  getDueAtJobs,
  getDispatch,
  enqueueDispatch,
  scheduledDispatchId,
  updateJobAfterRun,
}) {
  const materialize = (job, kind, scheduledFor) => {
    if (!scheduledFor) return null;
    const id = scheduledDispatchId(job.id, kind, scheduledFor);
    const existing = getDispatch(id);
    if (existing) return existing;
    const dispatch = enqueueDispatch(job.id, {
      id,
      kind,
      scheduled_for: scheduledFor,
    });
    log('debug', `Materialized due ${kind} dispatch: ${job.name}`, {
      jobId: job.id,
      dispatchId: dispatch.id,
      scheduledFor,
    });
    return dispatch;
  };

  const db = getDb();
  return db.transaction(() => {
    reconcileCompletedDueSchedules({
      log,
      getDb,
      getDueJobs,
      getDueAtJobs,
      getDispatch,
      scheduledDispatchId,
      updateJobAfterRun,
    });
    let created = 0;
    const due = [
      ...getDueJobs().map(job => ({ job, kind: 'schedule', scheduledFor: job.next_run_at })),
      ...getDueAtJobs().map(job => ({ job, kind: 'at', scheduledFor: job.schedule_at })),
    ];
    for (const { job, kind, scheduledFor } of due) {
      try {
        const isNew = db.transaction(() => {
          if (!scheduledFor) return false;
          const before = getDispatch(scheduledDispatchId(job.id, kind, scheduledFor));
          materialize(job, kind, scheduledFor);
          return !before;
        })();
        if (isNew) created += 1;
      } catch (err) {
        log('error', `Could not materialize due ${kind} dispatch: ${job.name}: ${err.message}`, {
          jobId: job.id,
          scheduledFor,
        });
      }
    }
    return created;
  })();
}

const VALID_SPAWN_SESSION_TARGETS = ['isolated', 'shell'];
const VALID_SPAWN_DELIVERY_MODES = ['none', 'announce', 'announce-always'];
const NON_AGENT_SPAWN_RECIPIENTS = new Set(['scheduler', 'broadcast']);
// Security declarations the spawn path does not carry into the job. A spawn
// that sets one is rejected rather than run without that safeguard.
const UNSUPPORTED_SPAWN_DECLARATION_PREFIXES = [
  'approval_', 'contract_', 'identity', 'authorization', 'evidence', 'execution_', 'verify_',
  'handoff_',
];
const UNSUPPORTED_SPAWN_DECLARATIONS = new Set([
  'child_credential_policy', 'shell_env_policy', 'effective_task_hash',
]);

function unsupportedSpawnDeclarations(spec) {
  return Object.keys(spec).filter(key => (
    (UNSUPPORTED_SPAWN_DECLARATIONS.has(key)
      || UNSUPPORTED_SPAWN_DECLARATION_PREFIXES.some(prefix => key.startsWith(prefix)))
    && spec[key] != null
    && spec[key] !== false
  ));
}

function isTransientSqliteError(err) {
  return typeof err?.code === 'string'
    && (err.code.startsWith('SQLITE_BUSY') || err.code.startsWith('SQLITE_LOCKED'));
}

/**
 * Turn pending `spawn` messages into jobs. A spawn without `schedule_cron`
 * becomes a one-shot `at` job due now (deleted after it runs, by default);
 * a spawn with `schedule_cron` becomes a recurring root cron job that also
 * fires once now (kept unless `delete_after_run` is true). A request that
 * cannot become a job is marked `failed` with the reason in `last_error`,
 * never `delivered`.
 */
export function processSpawnMessages({
  log,
  getDb,
  createJob,
  markDelivered,
  recordMessageAttempt = null,
  sqliteNow,
  atJobCronSentinel,
}) {
  const db = getDb();
  const spawnMsgs = db.prepare(`
    SELECT * FROM messages
    WHERE kind = 'spawn' AND delivered_at IS NULL AND status = 'pending'
      AND (expires_at IS NULL OR expires_at >= datetime('now'))
    ORDER BY created_at ASC, rowid ASC
  `).all();
  const markFailed = (msg, reason) => {
    try {
      const changed = db.prepare(`
        UPDATE messages SET status = 'failed', last_error = ?
        WHERE id = ? AND status = 'pending'
      `).run(reason, msg.id).changes;
      if (changed > 0 && typeof recordMessageAttempt === 'function') {
        recordMessageAttempt(msg.id, { ok: false, actor: 'dispatcher', error: reason });
      }
    } catch (err) {
      log('error', `Could not mark spawn message failed: ${err.message}`, { msgId: msg.id });
    }
  };
  const result = { spawned: 0, failed: 0, deferred: 0 };
  for (const msg of spawnMsgs) {
    let spec;
    try {
      spec = JSON.parse(msg.body);
    } catch (err) {
      const reason = `Spawn request rejected: body is not valid JSON (${err.message})`;
      log('error', reason, { msgId: msg.id, fromAgent: msg.from_agent });
      markFailed(msg, reason);
      result.failed += 1;
      continue;
    }
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
      const reason = 'Spawn request rejected: body must be a JSON object';
      log('error', reason, { msgId: msg.id, fromAgent: msg.from_agent });
      markFailed(msg, reason);
      result.failed += 1;
      continue;
    }
    if (!spec.payload_message || typeof spec.payload_message !== 'string' || !spec.payload_message.trim()) {
      const reason = 'Spawn request rejected: payload_message is required';
      log('error', reason, { msgId: msg.id, fromAgent: msg.from_agent });
      markFailed(msg, reason);
      result.failed += 1;
      continue;
    }

    const unsupported = unsupportedSpawnDeclarations(spec);
    if (unsupported.length > 0) {
      const reason = `Spawn request rejected: spawn does not support ${unsupported.join(', ')}; `
        + 'create the job directly to use these settings';
      log('error', reason, { msgId: msg.id, fromAgent: msg.from_agent });
      markFailed(msg, reason);
      result.failed += 1;
      continue;
    }

    let sessionTarget = spec.session_target || 'isolated';
    if (!VALID_SPAWN_SESSION_TARGETS.includes(sessionTarget)) {
      log('warn', `Spawn: invalid session_target "${sessionTarget}", defaulting to "isolated"`, {
        msgId: msg.id, fromAgent: msg.from_agent,
      });
      sessionTarget = 'isolated';
    }

    let deliveryMode = spec.delivery_mode || 'none';
    if (!VALID_SPAWN_DELIVERY_MODES.includes(deliveryMode)) {
      log('warn', `Spawn: invalid delivery_mode "${deliveryMode}", defaulting to "none"`, {
        msgId: msg.id, fromAgent: msg.from_agent,
      });
      deliveryMode = 'none';
    }

    // An omitted schedule (absent, null or blank) means a one-shot job. A
    // schedule of any other type is malformed: reject it rather than run the
    // payload immediately as a one-shot.
    if (spec.schedule_cron != null && typeof spec.schedule_cron !== 'string') {
      const reason = 'Spawn request rejected: schedule_cron must be a cron expression string';
      log('error', reason, { msgId: msg.id, fromAgent: msg.from_agent });
      markFailed(msg, reason);
      result.failed += 1;
      continue;
    }
    const recurring = typeof spec.schedule_cron === 'string' && spec.schedule_cron.trim() !== '';
    // One-shot spawns are deleted after they run unless the body says
    // otherwise; a recurring spawn is kept unless the body asks for deletion.
    const deleteAfterRun = recurring ? spec.delete_after_run === true : spec.delete_after_run !== false;
    const runAt = sqliteNow(-1000);
    try {
      // Job creation and the message ack share one transaction, so a crash
      // between the two cannot leave an unacked spawn that replays.
      const job = db.transaction(() => {
        const created = createJob({
          name: spec.name || `Spawned by ${msg.from_agent}`,
          ...(recurring
            ? {
              schedule_kind: 'cron',
              schedule_cron: spec.schedule_cron,
              ...(spec.schedule_tz != null ? { schedule_tz: spec.schedule_tz } : {}),
              next_run_at: runAt,
            }
            : { schedule_kind: 'at', schedule_at: runAt, schedule_cron: atJobCronSentinel }),
          payload_message: spec.payload_message,
          session_target: sessionTarget,
          // to_agent is normally 'scheduler' (the spawn handler itself), which
          // is not an agent that can run the job.
          agent_id: spec.agent_id
            || (msg.to_agent && !NON_AGENT_SPAWN_RECIPIENTS.has(msg.to_agent) ? msg.to_agent : 'main'),
          delivery_mode: deliveryMode,
          delivery_channel: spec.delivery_channel,
          delivery_to: spec.delivery_to,
          delivery_opt_out_reason: spec.delivery_opt_out_reason
            || (deliveryMode === 'none' ? 'spawned-child' : null),
          delete_after_run: deleteAfterRun ? 1 : 0,
          enabled: true,
          run_timeout_ms: spec.run_timeout_ms || 300_000,
          origin: spec.origin || 'system',
        });
        markDelivered(msg.id);
        return created;
      })();
      result.spawned += 1;
      log('info', `Spawned job: ${job.name}`, {
        jobId: job.id,
        scheduleKind: job.schedule_kind,
        spawnedByJobId: msg.job_id || null,
        msgId: msg.id,
      });
    } catch (err) {
      if (isTransientSqliteError(err)) {
        // Leave the message pending; the next pass retries it.
        result.deferred += 1;
        log('warn', `Spawn deferred by a busy database: ${err.message}`, { msgId: msg.id, fromAgent: msg.from_agent });
        continue;
      }
      const reason = `Spawn request rejected: ${err.message}`;
      log('error', reason, { msgId: msg.id, fromAgent: msg.from_agent });
      markFailed(msg, reason);
      result.failed += 1;
    }
  }
  return result;
}

export async function checkRunHealth({
  log,
  getDb,
  getRunningRuns,
  getStaleRuns,
  getTimedOutRuns,
  getJob,
  updateJobAfterRun,
  handleDelivery,
  dequeueJob,
  shouldRetry,
  scheduleRetry,
  staleThresholdSeconds,
  dispatcherOwnerId = null,
  dispatcherFencingToken = null,
  transitionRunTerminalFn = transitionRunTerminal,
  activeRunIds = [],
}) {
  if (!(activeRunIds instanceof Set) && !Array.isArray(activeRunIds)) {
    throw new Error('activeRunIds must be a Set or array');
  }
  const activeRunIdSet = activeRunIds instanceof Set ? activeRunIds : new Set(activeRunIds);
  const fencing = dispatcherOwnerId && dispatcherFencingToken
    ? { ownerId: dispatcherOwnerId, fencingToken: dispatcherFencingToken }
    : {};
  const transitionWithEvidence = (run, status, fields, commitTerminalBookkeeping = null) => {
    const db = getDb();
    const persistRecoveryEvidence = (...args) => {
      try {
        return persistTerminalEvidence(...args);
      } catch (cause) {
        const error = new Error(`Recovery evidence persistence failed: ${cause.message}`, { cause });
        error.code = 'RECOVERY_EVIDENCE_PERSIST_FAILED';
        throw error;
      }
    };
    const commit = () => {
      const transition = transitionRunTerminalFn(run.id, status, fields, fencing);
      let terminalBookkeeping = null;
      if (transition?.changed) {
        const job = getJob(run.job_id);
        persistRecoveryEvidence(job, run.id, transition.run.status, fields, {}, { db });
        if (typeof commitTerminalBookkeeping === 'function') {
          terminalBookkeeping = commitTerminalBookkeeping(job, transition);
        }
      }
      return terminalBookkeeping == null
        ? transition
        : { ...transition, terminalBookkeeping };
    };
    const transaction = db.transaction(commit);
    try {
      return db.inTransaction ? transaction() : transaction.immediate();
    } catch (error) {
      if (error?.code !== 'RECOVERY_EVIDENCE_PERSIST_FAILED') throw error;
      const reason = `Recovery could not persist required terminal evidence: ${error.message}`;
      const quarantine = quarantineRunRecovery(run.id, reason, {
        db,
        dispatcherFence: Object.keys(fencing).length > 0 ? {
          ownerId: dispatcherOwnerId,
          fencingToken: dispatcherFencingToken,
        } : null,
      });
      if (quarantine.changed) {
        log('error', `Recovery blocked and job disabled: ${run.job_name}`, {
          runId: run.id,
          jobId: run.job_id,
          evidenceError: error.message,
        });
      }
      return quarantine;
    }
  };
  const commitTimeout = (run, fields) => transitionWithEvidence(
    run,
    'timeout',
    fields,
    job => {
      if (!job) return { job: null, retry: null };
      let retry = null;
      if (shouldRetry(job, run.id)) {
        const candidate = scheduleRetry(job, run.id, { lastStatus: 'timeout' });
        if (candidate && !candidate.skipped) {
          getDb().prepare('UPDATE runs SET retry_count = ? WHERE id = ?')
            .run(candidate.retryCount, run.id);
          retry = candidate;
        }
      }
      if (!retry) updateJobAfterRun(job, 'timeout');
      return { job, retry };
    },
  );
  const runningRuns = getRunningRuns();
  if (runningRuns.length === 0) return;

  log('debug', `Checking ${runningRuns.length} running run(s)`);

  const staleRuns = getStaleRuns(staleThresholdSeconds);
  for (const run of staleRuns) {
    try {
      if (activeRunIdSet.has(run.id)) {
        log('debug', `Deferring stale-run finalization to active execution: ${run.job_name}`, {
          runId: run.id,
        });
        continue;
      }
      log('warn', `Stale run: ${run.job_name}`, { runId: run.id });
      const transition = commitTimeout(run, {
        error_message: `No activity for ${staleThresholdSeconds}s`,
      });
      if (!transition?.changed || transition.run?.status !== 'timeout') {
        log('debug', `Skipped stale timeout side effects after losing terminal transition: ${run.job_name}`, {
          runId: run.id,
          status: transition?.run?.status || null,
        });
        continue;
      }
      const { job, retry } = transition.terminalBookkeeping || {};
      if (!job) continue;
      if (retry) {
        if (['announce', 'announce-always'].includes(job.delivery_mode)) {
          await handleDelivery(
            job,
            `[timeout] Job timed out (stale, will retry): ${job.name}\n\nNo activity for ${staleThresholdSeconds}s\nRetry ${retry.retryCount}/${job.max_retries} in ${retry.delaySec}s`,
            { runId: run.id }
          );
        }
        if (dequeueJob(job.id)) {
          log('info', `Dequeued pending dispatch for ${job.name} (after stale timeout retry scheduling)`);
        }
        log('info', `Scheduled retry ${retry.retryCount} for timed-out stale run: ${job.name}`, { runId: run.id, delaySec: retry.delaySec });
        continue;
      }
      if (['announce', 'announce-always'].includes(job.delivery_mode)) {
        await handleDelivery(
          job,
          `[timeout] Job timed out (stale): ${job.name}\n\nNo activity for ${staleThresholdSeconds}s`,
          { runId: run.id }
        );
      }
      if (dequeueJob(job.id)) {
        log('info', `Dequeued pending dispatch for ${job.name} (after stale timeout)`);
      }
    } catch (err) {
      // Isolate each run: one run whose timeout bookkeeping keeps throwing
      // must not block timeout handling for every run after it.
      log('error', `Stale run handling failed for ${run.job_name}: ${err.message}`, {
        runId: run.id,
        jobId: run.job_id,
      });
    }
  }

  const staleRunIds = new Set(staleRuns.map(r => r.id));
  const timedOut = getTimedOutRuns();
  for (const run of timedOut) {
    try {
      if (staleRunIds.has(run.id)) continue; // already handled above
      if (activeRunIdSet.has(run.id)) {
        log('debug', `Deferring timeout finalization to active execution: ${run.job_name}`, {
          runId: run.id,
        });
        continue;
      }
      log('warn', `Timed out: ${run.job_name}`, { runId: run.id, timeoutMs: run.run_timeout_ms });
      const transition = commitTimeout(run, {
        error_message: `Exceeded ${run.run_timeout_ms}ms timeout`,
      });
      if (!transition?.changed || transition.run?.status !== 'timeout') {
        log('debug', `Skipped timeout side effects after losing terminal transition: ${run.job_name}`, {
          runId: run.id,
          status: transition?.run?.status || null,
        });
        continue;
      }
      const { job, retry } = transition.terminalBookkeeping || {};
      if (!job) continue;
      if (retry) {
        if (['announce', 'announce-always'].includes(job.delivery_mode)) {
          await handleDelivery(
            job,
            `[timeout] Job timed out (will retry): ${job.name}\n\nExceeded ${run.run_timeout_ms}ms timeout\nRetry ${retry.retryCount}/${job.max_retries} in ${retry.delaySec}s`,
            { runId: run.id }
          );
        }
        if (dequeueJob(job.id)) {
          log('info', `Dequeued pending dispatch for ${job.name} (after timeout retry scheduling)`);
        }
        log('info', `Scheduled retry ${retry.retryCount} for timed-out run: ${job.name}`, { runId: run.id, delaySec: retry.delaySec });
        continue;
      }
      if (['announce', 'announce-always'].includes(job.delivery_mode)) {
        await handleDelivery(
          job,
          `[timeout] Job timed out: ${job.name}\n\nExceeded ${run.run_timeout_ms}ms timeout`,
          { runId: run.id }
        );
      }
      if (dequeueJob(job.id)) {
        log('info', `Dequeued pending dispatch for ${job.name} (after absolute timeout)`);
      }
    } catch (err) {
      // Isolate each run: one run whose timeout bookkeeping keeps throwing
      // must not block timeout handling for every run after it.
      log('error', `Timed-out run handling failed for ${run.job_name}: ${err.message}`, {
        runId: run.id,
        jobId: run.job_id,
      });
    }
  }
}

export async function checkTaskTrackers({
  log,
  getDb,
  getAllSubAgentSessions,
  touchAgentHeartbeat,
  checkDeadAgents,
  listActiveTaskGroups,
  checkGroupCompletion,
  getTaskGroupStatus,
  resolveDeliveryAlias,
  deliverMessage,
}) {
  try {
    try {
      const db = getDb();
      // The session list is used only to match an active agent's registered
      // session_key below; NULL or '' never matches a listed session. Without
      // such an agent every result is discarded, so skip the gateway round
      // trip (sessions_list via /tools/invoke).
      const correlatable = db.prepare(`
        SELECT 1
        FROM task_tracker_agents a
        JOIN task_tracker t ON a.tracker_id = t.id
        WHERE a.status IN ('pending', 'running') AND t.status = 'active'
          AND a.session_key <> ''
        LIMIT 1
      `).get();
      const activeSessions = correlatable ? await getAllSubAgentSessions(10) : [];
      if (activeSessions.length > 0) {
        for (const session of activeSessions) {
          const sessionKey = session.key || session.sessionKey;
          if (!sessionKey) continue;

          const agent = db.prepare(`
            SELECT a.tracker_id, a.agent_label
            FROM task_tracker_agents a
            JOIN task_tracker t ON a.tracker_id = t.id
            WHERE a.session_key = ? AND a.status IN ('pending', 'running') AND t.status = 'active'
          `).get(sessionKey);

          if (agent) {
            touchAgentHeartbeat(agent.tracker_id, agent.agent_label);
            log('debug', `Auto-heartbeat: ${agent.agent_label} (session active)`);
          }
        }
      }
    } catch (corrErr) {
      log('debug', `Session auto-correlation skipped: ${corrErr.message}`);
    }

    const deadAgents = checkDeadAgents();
    if (deadAgents.length > 0) {
      log('warn', `Marked ${deadAgents.length} dead agent(s)`, {
        agents: deadAgents.map(d => `${d.tracker_id.slice(0, 8)}/${d.agent_label}`),
      });
    }

    const activeGroups = listActiveTaskGroups();
    for (const group of activeGroups) {
      const result = checkGroupCompletion(group.id);
      if (!result) continue;
      const status = getTaskGroupStatus(group.id);
      const statusTag = result.status === 'completed' ? '[ok]' : '[FAILED]';
      const msg = `${statusTag} Task group "${group.name}" ${result.status}\n\n${result.summary || ''}`;
      log('info', `Task group ${result.status}: ${group.name}`, {
        trackerId: group.id,
        status: status?.status || result.status,
      });

      if (group.delivery_channel && group.delivery_to) {
        try {
          let channel = group.delivery_channel;
          let target = group.delivery_to;
          const resolved = resolveDeliveryAlias(target);
          if (resolved) {
            channel = resolved.channel;
            target = resolved.target;
          }
          await deliverMessage(channel, target, msg);
          log('info', `Task tracker summary delivered`, { channel, target, trackerId: group.id });
        } catch (err) {
          log('error', `Task tracker delivery failed: ${err.message}`, { trackerId: group.id });
        }
      }
    }
  } catch (err) {
    log('error', `Task tracker check error: ${err.message}`);
  }
}

export function expireStaleMessages({ expireMessages }) {
  expireMessages();
}

/**
 * Validate that a value does not contain shell metacharacters that could
 * enable injection when interpolated into a shell command string.
 */
function assertSafeShellArg(val, name) {
  if (typeof val !== 'string') return;
  if (/[`$\\;|&<>(){}[\]!#~\n\r]/.test(val)) {
    throw new Error(`${name} contains unsafe shell characters: ${val}`);
  }
}

/**
 * Shell-safe single-quote escaping. Returns a fully-quoted token wrapped
 * in single quotes. Embedded single quotes use the standard bash idiom
 * 'foo'\''bar' which ends the current single-quoted string, inserts an
 * escaped single quote, and reopens single quoting.
 */
function sq(val) {
  return "'" + String(val).replace(/'/g, "'\\''") + "'";
}

export function ensureAgentInboxJobs({ log, getDb, createJob }) {
  try {
    const db = getDb();

    // Find agents with delivery config
    const agents = db.prepare(`
      SELECT id, delivery_channel, delivery_to, brand_name
      FROM agents
      WHERE delivery_channel IS NOT NULL AND delivery_to IS NOT NULL
    `).all();

    if (agents.length === 0) return;

    for (const agent of agents) {
      const jobName = `inbox-consumer:${agent.id}`;

      // Check if job already exists
      const existing = db.prepare('SELECT id FROM jobs WHERE name = ?').get(jobName);
      if (existing) continue;

      // Validate args are free of shell metacharacters before interpolation
      assertSafeShellArg(agent.id, 'agent.id');
      assertSafeShellArg(agent.delivery_to, 'delivery_to');
      assertSafeShellArg(agent.delivery_channel, 'delivery_channel');

      // Use the bin command registered in package.json so the job does not
      // embed an absolute filesystem path that would break after upgrades.
      // The dispatcher drains the durable outbox itself, so the job handles
      // only legacy routed rows. Its minimal shell environment has no
      // SCHEDULER_DB, so pin the database this dispatcher uses.
      const dbArg = typeof db.name === 'string' && db.name && db.name !== ':memory:' && !db.memory
        ? ` --db ${sq(resolvePath(db.name))}`
        : '';
      const consumerCmd = `openclaw-inbox-consumer --agent ${sq(agent.id)} --to ${sq(agent.delivery_to)} --channel ${sq(agent.delivery_channel)}${dbArg} --legacy-only`;

      createJob({
        name:             jobName,
        schedule_cron:    '*/5 * * * *',
        session_target:   'shell',
        payload_kind:     'shellCommand',
        payload_message:  consumerCmd,
        delivery_mode:    'none',
        overlap_policy:   'skip',
        enabled:          1,
        run_timeout_ms:   120_000,  // 2 min: inbox consumer shell script should be fast
        origin:           'system',
      });

      log('info', `Created inbox consumer job: ${jobName} -> ${agent.delivery_channel}:${agent.delivery_to}`);
    }
  } catch (err) {
    log('error', `ensureAgentInboxJobs error: ${err.message}`);
  }
}
