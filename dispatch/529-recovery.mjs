#!/usr/bin/env node
/**
 * dispatch 529 recovery -- scheduler safety net for 529/overload errors.
 *
 * Scans labels.json for sessions in 'error' state with 529/overload patterns.
 * If retryCount < MAX_RETRIES and the watcher hasn't already handled it,
 * re-enqueues the session.
 *
 * Idempotency:
 *   - Checks retryCount + lastRetryAt to avoid double-retrying if the watcher
 *     already handled it (watcher updates retryCount and status immediately).
 *   - If status is already 'running', skip (watcher handled it).
 *   - If retryCount >= MAX, skip (already exhausted).
 *
 * Run by scheduler every 10 minutes as a safety net.
 *
 * Send outcome:
 *   A continuation `send` that fails is only followed by a fresh session when
 *   `send` proves nothing was delivered (exit 5, or an argument/attribution
 *   refusal). A timeout or any other failure may have delivered the message,
 *   so the label is set back to running for the watcher's next tick instead of
 *   starting a second session on it.
 *
 * Exit codes:
 *   0 -- all good (nothing to retry, or retries dispatched)
 *   1 -- error, including an unreadable labels.json (reported, never treated
 *        as an empty ledger)
 */

import { existsSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { execFileSync } from 'child_process';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { homedir } from 'os';
import { resolveLabelsPath } from './paths.mjs';
import { withLabelsLock } from './label-lock.mjs';
import {
  activeRetryInFlight,
  claimRetryInFlight,
  classifySendFailure,
  clearRetryInFlight,
  isOverloadError,
  isSameRetryAttempt,
  RETRY_EXPECTATION_MISMATCH_EXIT_CODE,
  retryAttemptIdentity,
  retryContinuationSendArgs,
  retryExpectation,
  terminalOutcomeRevision,
} from './overload.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOME_DIR = process.env.HOME || homedir();
const LABELS_PATH = resolveLabelsPath({ legacyCandidates: [join(__dirname, 'labels.json')] });
const INDEX_PATH  = process.env.DISPATCH_INDEX_PATH  || join(__dirname, 'index.mjs');

const MAX_RETRIES = 3;
// Only recover errors that happened within the last 60 minutes
// (don't revive ancient failures)
const MAX_ERROR_AGE_MS = 60 * 60 * 1000;
// Minimum time since last retry before the safety net triggers
// (give the watcher time to handle it first -- 5 minutes)
const MIN_SINCE_LAST_UPDATE_MS = 5 * 60 * 1000;

const is529Error = isOverloadError;

/**
 * A missing ledger is an empty one. A ledger that exists but cannot be parsed
 * is an error: treating it as empty would turn this safety net off while
 * reporting "no 529 errors found".
 */
function loadLabels() {
  let raw;
  try {
    raw = readFileSync(LABELS_PATH, 'utf-8');
  } catch (error) {
    if (error?.code === 'ENOENT') return {};
    throw new Error(`cannot read labels ledger ${LABELS_PATH}: ${error.message}`, { cause: error });
  }
  let labels;
  try {
    labels = JSON.parse(raw);
  } catch (error) {
    throw new Error(`invalid labels ledger ${LABELS_PATH}: ${error.message}`, { cause: error });
  }
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) {
    throw new Error(`invalid labels ledger ${LABELS_PATH}: expected a JSON object`);
  }
  return labels;
}

function saveLabels(labels) {
  const tmp = LABELS_PATH + '.tmp.' + process.pid;
  writeFileSync(tmp, JSON.stringify(labels, null, 2) + '\n');
  renameSync(tmp, LABELS_PATH);
}

function retryRejection(entry, now) {
  if (!entry || entry.status !== 'error' || !is529Error(entry.error)) {
    return 'label changed since scan';
  }
  // A continuation for this very error is already being sent (by a watcher
  // or another recovery run) or was sent and its row never reconciled.
  if (activeRetryInFlight(entry, now)) return 'a 529 retry is already in flight';
  const updatedAt = entry.updatedAt ? new Date(entry.updatedAt).getTime() : 0;
  const errorAge = now - updatedAt;
  if (!Number.isFinite(errorAge)) return 'invalid error timestamp';
  if (errorAge > MAX_ERROR_AGE_MS) {
    return `error too old (${Math.round(errorAge / 60000)}min)`;
  }
  if (errorAge < MIN_SINCE_LAST_UPDATE_MS) {
    return `updated ${Math.round(errorAge / 1000)}s ago (watcher may be handling)`;
  }
  const retryCount = entry.retryCount || 0;
  if (!Number.isInteger(retryCount) || retryCount < 0) return 'invalid retry count';
  if (retryCount >= MAX_RETRIES) {
    return `max retries exhausted (${retryCount}/${MAX_RETRIES})`;
  }
  return null;
}

function claimRetry(name) {
  return withLabelsLock(LABELS_PATH, () => {
    const labels = loadLabels();
    const entry = labels[name];
    const reason = retryRejection(entry, Date.now());
    if (reason) return { reason };
    entry.retryCount = (entry.retryCount || 0) + 1;
    entry.updatedAt = new Date().toISOString();
    // Attempt boundary, recorded before the continuation is sent: lane errors
    // logged before it (the 529 being retried) no longer fail the session.
    entry.retryAttemptAt = entry.updatedAt;
    // Exclusive claim, in the same write: no other retry path sends for this
    // attempt until it is reconciled (or the claim goes stale).
    claimRetryInFlight(entry, `529-recovery:${process.pid}`);
    saveLabels(labels);
    return { entry, attempt: retryAttemptIdentity(entry) };
  });
}

// The child CLI, a status poll or another watcher may update a claimed label
// while we dispatch. It is still the error this process claimed only with the
// same retry attempt, error and terminal-outcome revision: a terminal state, a
// newer error (even one with the same overload text), another retry or a
// replacement run (a fresh --force-retry enqueue, a pending adoption) is not.
// Unrelated metadata such as a refreshed sessionId does not matter.
function isClaimedError(entry, claim) {
  return Boolean(entry)
    && isSameRetryAttempt(entry, claim.attempt)
    && entry.status === 'error'
    && entry.error === claim.entry.error
    && terminalOutcomeRevision(entry) === terminalOutcomeRevision(claim.entry)
    && entry.retryCount === claim.entry.retryCount
    && entry.retryAttemptAt === claim.entry.retryAttemptAt;
}

/** The claimed row as it is now, or null when it is no longer the claimed error. */
function currentClaimedEntry(name, claim) {
  return withLabelsLock(LABELS_PATH, () => {
    const entry = loadLabels()[name];
    return isClaimedError(entry, claim) ? entry : null;
  });
}

function reconcileRetry(name, claim) {
  return withLabelsLock(LABELS_PATH, () => {
    const labels = loadLabels();
    const entry = labels[name];
    // Reconcile only while the row is still the claimed error, so whatever
    // was written meanwhile is kept as written.
    if (!isClaimedError(entry, claim)) return false;
    entry.status = 'running';
    entry.error = null;
    entry.updatedAt = new Date().toISOString();
    clearRetryInFlight(entry);
    saveLabels(labels);
    return true;
  });
}

function resolveSchedulerCliPath() {
  const candidates = [
    process.env.OPENCLAW_SCHEDULER_CLI,
    process.env.SCHEDULER_CLI,
    join(__dirname, '..', 'cli.js'),
    join(HOME_DIR, '.openclaw', 'packages', 'openclaw-scheduler', 'node_modules', 'openclaw-scheduler', 'cli.js'),
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {}
  }

  return join(__dirname, '..', 'cli.js');
}

function notify(message) {
  try {
    const cliPath = resolveSchedulerCliPath();
    execFileSync(process.execPath, [cliPath, 'msg', 'send', 'scheduler', 'main', message], {
      encoding: 'utf-8',
      timeout: 10000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {}
}

function respawnSession(label, claim) {
  const continuationMsg = `[Auto-retry after 529 overload -- scheduler safety net] This is an automatic retry. Please continue your previous task from where you left off.`;

  // Try send (reuse session) first. Scheduler-originated retries keep the
  // Gateway route explicitly; an OpenClaw agent-shell handoff has no agent to
  // act on it here. The send is bound to the session this process claimed: an
  // enqueue or adopt that replaces the label after the claim does not receive
  // the continuation. A claim with no session is a refusal (fresh fallback).
  try {
    execFileSync(process.execPath, retryContinuationSendArgs(INDEX_PATH, {
      label,
      sessionKey: claim.attempt.sessionKey,
      message: continuationMsg,
    }), {
      encoding: 'utf-8',
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return 'send';
  } catch (err) {
    // The continuation may already be running in the original session (for
    // example a send that timed out after the gateway accepted it). A fresh
    // --force-retry spawn here would put a second session on the label.
    if (classifySendFailure(err) !== 'not-delivered') {
      process.stderr.write(`[529-recovery] send outcome unknown for [${label}]; not starting a fresh session: ${err.message}\n`);
      return 'send-unconfirmed';
    }
  }

  // Fallback: fresh enqueue. This spawns a NEW session on a row the 529 path
  // already classified as failed, so it is the designed takeover and passes
  // the fresh in-flight guard with --force-retry. The primary `send` route
  // above reuses the same session and is left unchanged. A row that completed,
  // failed anew or was replaced (a pending adoption) while the send waited is
  // not taken over.
  try {
    const entry = currentClaimedEntry(label, claim);
    if (!entry) {
      process.stderr.write(`[529-recovery] [${label}] changed during the refused send; not starting a fresh session\n`);
      return 'skipped';
    }
    const args = [
      INDEX_PATH, 'enqueue',
      '--label', label,
      '--message', continuationMsg,
      '--mode', 'fresh',
      '--spawn-via', 'gateway',
      '--force-retry',
      // The check above runs before the child: enqueue checks the claimed
      // state again under the lock that reserves the fresh spawn, so a run
      // that replaces the label in between is not overwritten.
      '--expect-retry', JSON.stringify(retryExpectation(claim.entry, { withRetryCount: true })),
    ];
    if (entry?.model) args.push('--model', entry.model);
    if (entry?.thinking) args.push('--thinking', entry.thinking);
    if (entry?.origin) args.push('--origin', entry.origin);
    if (entry?.sourceContext) args.push('--source-context', JSON.stringify(entry.sourceContext));
    if (entry?.deliverTo) {
      args.push('--deliver-to', entry.deliverTo);
      if (entry?.deliveryMode) args.push('--delivery-mode', entry.deliveryMode);
      if (entry?.deliverChannel) args.push('--deliver-channel', entry.deliverChannel);
    }

    execFileSync(process.execPath, args, {
      encoding: 'utf-8',
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return 'fresh';
  } catch (err) {
    if (err?.status === RETRY_EXPECTATION_MISMATCH_EXIT_CODE && !err?.signal) {
      process.stderr.write(`[529-recovery] [${label}] changed before the fresh session was reserved; not starting a fresh session\n`);
      return 'skipped';
    }
    return null;
  }
}

// -- Main ----------------------------------------------------

let labels;
try {
  labels = loadLabels();
} catch (error) {
  process.stderr.write(`[529-recovery] ${error.message}\n`);
  process.stdout.write(`🌶️ 529 Recovery: labels ledger unreadable, scan skipped (${error.message})\n`);
  process.exit(1);
}
const results = [];
for (const [name, entry] of Object.entries(labels)) {
  // Only look at error-state sessions
  if (entry?.status !== 'error') continue;

  const errorMsg = entry.error || '';
  if (!is529Error(errorMsg)) continue;

  // Re-read and revalidate under ownership: a watcher or competing recovery
  // process may have handled this error since the initial scan.
  const claim = claimRetry(name);
  if (claim.reason) {
    results.push({ label: name, action: 'skip', reason: claim.reason });
    continue;
  }

  const newRetryCount = claim.entry.retryCount;
  process.stderr.write(`[529-recovery] retrying [${name}] (attempt ${newRetryCount}/${MAX_RETRIES})\n`);

  // Child dispatch and notifications can also write labels. Do not hold the
  // synchronous mutex over subprocess work or wait on our own child owner.
  const method = respawnSession(name, claim);
  if (method === 'skipped') {
    results.push({ label: name, action: 'skip', reason: 'label changed during the refused send' });
  } else if (method) {
    reconcileRetry(name, claim);
    notify(`🌶️ Dispatch 529 recovery: [${name}] retried (${newRetryCount}/${MAX_RETRIES}) via ${method}`);
    results.push({ label: name, action: 'retried', method, retryCount: newRetryCount });
  } else {
    notify(`🌶️ Dispatch 529 recovery: [${name}] retry FAILED (${newRetryCount}/${MAX_RETRIES})`);
    results.push({ label: name, action: 'retry_failed', retryCount: newRetryCount });
  }
}

// Output summary -- scheduler delivers stdout if non-empty and delivery_mode=announce
if (results.length > 0) {
  const retried = results.filter(r => r.action === 'retried');
  const skipped = results.filter(r => r.action === 'skip');
  const failed = results.filter(r => r.action === 'retry_failed');

  const lines = [];
  if (retried.length) lines.push(`✅ Retried: ${retried.map(r => r.label).join(', ')}`);
  if (failed.length) lines.push(`❌ Failed: ${failed.map(r => r.label).join(', ')}`);
  if (skipped.length) lines.push(`⏭️ Skipped: ${skipped.map(r => `${r.label} (${r.reason})`).join(', ')}`);

  // Only produce stdout (which triggers delivery) if we actually retried or failed something
  if (retried.length || failed.length) {
    process.stdout.write(`🌶️ 529 Recovery:\n${lines.join('\n')}\n`);
  } else {
    process.stderr.write(`[529-recovery] scan complete: ${skipped.length} skipped\n`);
  }
} else {
  process.stderr.write('[529-recovery] scan complete: no 529 errors found\n');
}
