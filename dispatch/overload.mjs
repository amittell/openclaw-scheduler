/**
 * Shared 529/overload classification, the `send` outcome the 529 retry
 * paths rely on, and the current retry attempt boundary (watcher.mjs,
 * 529-recovery.mjs, index.mjs).
 *
 * A bare /529/ also matches ids, ports and byte counts, and a false match
 * starts an automatic "continue" (and possibly a fresh session), so the status
 * code only counts in a status-code context.
 */

const OVERLOAD_PATTERNS = Object.freeze([
  // "status 529", "status: 529", "HTTP 529", "code=529", "error 529", "statusCode: 529"
  /\b(?:status(?:[\s_-]?code)?|http|code|error)["']?\s*[:=]?\s*529\b/i,
  // "FailoverError (529)", "Error [529]": brackets alone are not a status
  // context ("job [529] not found", "task (529) failed"), so they must follow
  // an error/failover word.
  /(?:error|failover)\s*[([]529[)\]]/i,
  // "529 Overloaded", "529 Too Many Requests", "529 service unavailable"
  /\b529\s+(?:overloaded|too\s+many|service|server|error)\b/i,
  /failover\s*error/i,
  // also covers "temporarily overloaded", "service overloaded" and the
  // provider's typed "overloaded_error"
  /overload/i,
]);

// Only the watcher treats rate limiting as a retryable overload; the recovery
// safety net and the gateway-log check never did. Kept separate so each caller
// keeps its documented scope.
const RATE_LIMIT_PATTERNS = Object.freeze([
  /rate.limit/i,
  /too.many.requests/i,
]);

/** True when an error message describes a 529/overload failure. */
export function isOverloadError(errorMsg) {
  if (!errorMsg || typeof errorMsg !== 'string') return false;
  return OVERLOAD_PATTERNS.some((pattern) => pattern.test(errorMsg));
}

/** True when an error message describes provider rate limiting. */
export function isRateLimitError(errorMsg) {
  if (!errorMsg || typeof errorMsg !== 'string') return false;
  return RATE_LIMIT_PATTERNS.some((pattern) => pattern.test(errorMsg));
}

/**
 * `dispatch send` exit status when the message was definitely NOT delivered:
 * the label has no session, or the gateway returned a typed pre-mutation
 * refusal. Every other failure (exit 1, a signal, a timeout) is uncertain.
 */
export const SEND_NOT_DELIVERED_EXIT_CODE = 5;

// 2 = argument error, 3 = attribution refusal: both refuse before any turn starts.
const DEFINITE_SEND_FAILURE_EXIT_CODES = new Set([2, 3, SEND_NOT_DELIVERED_EXIT_CODE]);

/**
 * Classify a failed `execFileSync(node index.mjs send ...)` call.
 * Returns 'not-delivered' only when the child exited on its own with a status
 * that proves nothing was sent; 'unknown' when the message may have arrived
 * (timeout, kill, transport error, any other exit).
 */
export function classifySendFailure(error) {
  if (!error || typeof error !== 'object') return 'unknown';
  if (error.code === 'ETIMEDOUT' || error.signal) return 'unknown';
  if (typeof error.status === 'number' && DEFINITE_SEND_FAILURE_EXIT_CODES.has(error.status)) {
    return 'not-delivered';
  }
  return 'unknown';
}

// -- The current 529 retry attempt -----------------------------------------
//
// A 529 retry sends a continuation into the same session. Until the
// continuation writes something, every signal for that session (store row,
// transcript tail, lane errors, liveness age) still describes the attempt
// being retried. Both retry paths record `retryAttemptAt` before sending; the
// helpers below are the one place that boundary is read.

function timestampMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * When the current 529 retry was sent for this label row, in ms, or 0 when
 * there is none. A value left from before this run's spawn (a fresh fallback,
 * or an older run) is ignored.
 */
export function retryAttemptBoundMs(entry) {
  const attemptMs = timestampMs(entry?.retryAttemptAt);
  const spawnedMs = timestampMs(entry?.spawnedAt);
  if (!attemptMs || (spawnedMs && attemptMs <= spawnedMs)) return 0;
  return attemptMs;
}

/** True when an observation made at `atMs` predates the retry bound `boundMs`. */
export function predatesRetryAttempt(atMs, boundMs) {
  const at = timestampMs(atMs);
  return Number.isFinite(boundMs) && boundMs > 0 && at !== null && at < boundMs;
}

/**
 * When a transcript entry or gateway history message was itself written, in
 * ms, or null when it carries no time of its own.
 */
export function transcriptEntryTimestampMs(entry) {
  return timestampMs(
    entry?.timestamp
    ?? entry?.message?.timestamp
    ?? entry?.payload?.timestamp
    ?? entry?.payload?.message?.timestamp
    ?? entry?.createdAt
    ?? null,
  );
}

/**
 * True when a reply entry can be attributed to the current retry attempt
 * (`boundMs`, see retryAttemptBoundMs): always without a bound; with one, only
 * by the entry's own time, at or after the bound. A reply that cannot be dated
 * may be the retried attempt's, so it does not count. Transcript or store
 * freshness does not stand in for the entry's time: other writes (a session
 * window update, the continuation's prompt) refresh those too.
 */
export function postdatesRetryAttempt(entry, boundMs) {
  if (!(Number.isFinite(boundMs) && boundMs > 0)) return true;
  const at = transcriptEntryTimestampMs(entry);
  return at !== null && at >= boundMs;
}

// The run (and retry attempt) a label row belongs to. A new run of the label
// (a fresh or --force-retry enqueue, an adopt) changes the run fields; another
// retry changes retryAttemptAt.
const RETRY_ATTEMPT_IDENTITY_FIELDS = Object.freeze([
  'sessionKey', 'runId', 'spawnedAt', 'preparedAt', 'retryAttemptAt',
]);

/** Snapshot of the run and retry attempt a label row belongs to. */
export function retryAttemptIdentity(entry) {
  const identity = {};
  for (const field of RETRY_ATTEMPT_IDENTITY_FIELDS) identity[field] = entry?.[field] ?? null;
  return identity;
}

/**
 * True while a label row still belongs to the run and retry attempt captured
 * by retryAttemptIdentity, so a write made after an async send cannot land on
 * a replacement run or a later retry.
 */
export function isSameRetryAttempt(entry, identity) {
  if (!entry || !identity) return false;
  return RETRY_ATTEMPT_IDENTITY_FIELDS.every((field) => (entry[field] ?? null) === identity[field]);
}

// -- Terminal outcome revision ---------------------------------------------
//
// A continuation can fail again with the very same overload text while the
// retry's `send` is still waiting, so status, error and attempt identity alone
// cannot tell "the failure we claimed" from "a new failure". Every write of a
// terminal label state (error, interrupted, done) bumps `outcomeRevision`;
// metadata updates (sessionId, updatedAt, lastPing) leave it alone. A retry
// reconciles only while the revision it claimed is unchanged.

const TERMINAL_LABEL_STATUSES = Object.freeze(new Set(['error', 'interrupted', 'done']));

/** The terminal-outcome revision of a label row (0 when none was recorded). */
export function terminalOutcomeRevision(entry) {
  const revision = entry?.outcomeRevision;
  return Number.isInteger(revision) && revision > 0 ? revision : 0;
}

/**
 * Bump the row's terminal-outcome revision when it now holds a terminal
 * status. Call it from every write that sets status to error, interrupted or
 * done, even when the new values equal the old ones. Returns the row.
 */
export function noteTerminalOutcome(entry) {
  if (entry && typeof entry === 'object' && TERMINAL_LABEL_STATUSES.has(entry.status)) {
    entry.outcomeRevision = terminalOutcomeRevision(entry) + 1;
  }
  return entry;
}
