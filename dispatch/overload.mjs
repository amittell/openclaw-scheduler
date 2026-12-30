/**
 * Shared 529/overload classification, the `send` outcome the 529 retry
 * paths rely on, the current retry attempt boundary and the in-flight retry
 * claim (watcher.mjs, 529-recovery.mjs, index.mjs).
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
 * status. Call it from every write that records a terminal outcome (status
 * error, interrupted or done), even when the new values equal the old ones. A
 * writer that only re-reports the outcome the row already holds (a watcher
 * echoing the status it just read) records nothing new: it checks
 * recordsTerminalOutcome and skips the write instead. Returns the row.
 */
export function noteTerminalOutcome(entry) {
  if (entry && typeof entry === 'object' && TERMINAL_LABEL_STATUSES.has(entry.status)) {
    entry.outcomeRevision = terminalOutcomeRevision(entry) + 1;
  }
  return entry;
}

/**
 * True when a label row already holds the terminal `status` with these field
 * values (missing and null compare equal). Writing the same outcome again
 * would bump the outcome revision, which invalidates a live in-flight retry
 * claim without any new failure, so such a write is skipped.
 */
export function recordsTerminalOutcome(entry, status, fields = {}) {
  if (!entry || typeof entry !== 'object' || entry.status !== status) return false;
  return Object.entries(fields).every(([field, value]) => (entry[field] ?? null) === (value ?? null));
}

// -- In-flight retry claim -------------------------------------------------
//
// Recording `retryAttemptAt` alone leaves the row a retryable 529 error until
// the send returns and the row is reconciled to running. Meanwhile the other
// retry path (a once-mode watcher whose backoff ran out, or the 529-recovery
// safety net) would see the same retryable row and send a second
// continuation; so would any later tick when the post-send save failed. Each
// retry path therefore writes a `retryInFlight` claim in the same locked write
// as the boundary, and neither sends while a claim for the row's current
// attempt and outcome is live. Reconciling the attempt (the exact-state check
// both paths already make) clears it. A new outcome (the continuation recorded
// done, interrupted or a newer error), a new attempt or a replacement run
// makes it stale, and so does age, so a crashed sender cannot block retries
// for good. The claim only ever gates a send. status, sync and stuck resolve
// only running rows, so a claimed error row is never taken for a dead one, and
// they write what they observed only while the row is still the one they read,
// so a delayed poll cannot land on a row claimed meanwhile. A watcher that
// sees a claimed row waits for it instead of reporting the error. The one
// path that rewrites an error row (false spawn-failure recovery) skips a row
// with a live claim, and so do the watcher's error and interrupted marks and
// the decisions it made from an earlier read (giving up, scheduling a retry
// or a redispatch; see isUnclaimedInspectedRow). Writers that would only
// re-record the claimed outcome skip the write (recordsTerminalOutcome), so
// none of them invalidates it.

/**
 * How long an unreconciled in-flight retry claim blocks further sends: 20x
 * the 30 s continuation send timeout both retry paths use.
 */
export const RETRY_IN_FLIGHT_TTL_MS = 20 * 30_000;

/**
 * Record that `owner` is about to send the continuation for the row's current
 * attempt. Call it under the labels lock, after setting retryAttemptAt, in the
 * same write. Returns the row.
 */
export function claimRetryInFlight(entry, owner, nowMs = Date.now()) {
  if (entry && typeof entry === 'object') {
    entry.retryInFlight = {
      ...retryAttemptIdentity(entry),
      status: entry.status ?? null,
      error: entry.error ?? null,
      outcomeRevision: terminalOutcomeRevision(entry),
      owner: owner ?? null,
      claimedAt: new Date(nowMs).toISOString(),
    };
  }
  return entry;
}

/**
 * The live in-flight retry claim of a label row, or null when there is none:
 * no claim, one for another attempt, run or outcome (status, error or
 * terminal-outcome revision), or one older than
 * RETRY_IN_FLIGHT_TTL_MS. While this returns a claim, no retry path sends.
 */
export function activeRetryInFlight(entry, nowMs = Date.now()) {
  const claim = entry?.retryInFlight;
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) return null;
  if (!isSameRetryAttempt(entry, claim)) return null;
  // A writer that predates the outcome revision still changes status or error.
  if ((entry.status ?? null) !== (claim.status ?? null) || (entry.error ?? null) !== (claim.error ?? null)) return null;
  if ((Number.isInteger(claim.outcomeRevision) ? claim.outcomeRevision : 0) !== terminalOutcomeRevision(entry)) {
    return null;
  }
  const claimedMs = timestampMs(claim.claimedAt);
  if (claimedMs === null || Math.abs(nowMs - claimedMs) >= RETRY_IN_FLIGHT_TTL_MS) return null;
  return claim;
}

/** Drop the row's in-flight retry claim (on reconcile). Returns the row. */
export function clearRetryInFlight(entry) {
  if (entry && typeof entry === 'object') delete entry.retryInFlight;
  return entry;
}

// -- Fresh-session fallback expectation -------------------------------------
//
// When the continuation send is refused, a retry path starts a fresh session
// with `enqueue --force-retry`, which bypasses the in-flight guard. The parent
// checks the row is still the claimed 529 error first, but an enqueue or adopt
// can replace the label between that check and the child's reservation. So
// the parent passes the state it claimed (`--expect-retry <json>`) and enqueue
// checks it under the same labels lock that reserves the fresh spawn, refusing
// with RETRY_EXPECTATION_MISMATCH_EXIT_CODE when the row no longer matches.

/** `dispatch enqueue` exit status when --expect-retry no longer matches the label. */
export const RETRY_EXPECTATION_MISMATCH_EXIT_CODE = 6;

/**
 * The claimed retry state to pass as `enqueue --expect-retry`: the run and
 * retry attempt identity, status, error and terminal-outcome revision of the
 * row as claimed, plus its retry count when `withRetryCount` is set.
 */
export function retryExpectation(entry, { withRetryCount = false } = {}) {
  const expectation = {
    attempt: retryAttemptIdentity(entry),
    status: entry?.status ?? null,
    error: entry?.error ?? null,
    outcomeRevision: terminalOutcomeRevision(entry),
  };
  if (withRetryCount) expectation.retryCount = entry?.retryCount ?? null;
  return expectation;
}

/**
 * Parse an `--expect-retry` value. Throws on anything but a JSON object with
 * an `attempt` object.
 */
export function parseRetryExpectation(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw));
  } catch (error) {
    throw new Error(`--expect-retry must be JSON: ${error.message}`, { cause: error });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
    || !parsed.attempt || typeof parsed.attempt !== 'object' || Array.isArray(parsed.attempt)) {
    throw new Error('--expect-retry must be a JSON object with an "attempt" object');
  }
  return parsed;
}

/**
 * True while a label row is still the retry state `expected` describes (a
 * retryExpectation snapshot): the same run and retry attempt, status, error
 * and terminal-outcome revision, and the same retry count when one is given.
 */
export function matchesRetryExpectation(entry, expected) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (!expected || typeof expected !== 'object') return false;
  if (!isSameRetryAttempt(entry, retryAttemptIdentity(expected.attempt))) return false;
  if ((entry.status ?? null) !== (expected.status ?? null)) return false;
  if ((entry.error ?? null) !== (expected.error ?? null)) return false;
  const revision = Number.isInteger(expected.outcomeRevision) ? expected.outcomeRevision : 0;
  if (terminalOutcomeRevision(entry) !== revision) return false;
  if (Object.hasOwn(expected, 'retryCount') && (entry.retryCount ?? null) !== (expected.retryCount ?? null)) {
    return false;
  }
  return true;
}

// -- Decisions made from a row read earlier -----------------------------------
//
// A watcher decides what to do about a label (give up on its 529 retries,
// schedule a retry or a redispatch) from a row it read without holding the
// labels lock, and writes that decision later under the lock. Another retry
// path can claim the row in between: a write made then would bump the outcome
// revision or the retry count and invalidate the live claim, so the sender
// could not reconcile its continuation. Each such write therefore re-checks,
// under the lock, that the row is still the one the decision was made on
// (`inspected`, a retryExpectation snapshot of it) and holds no live in-flight
// claim, and writes nothing otherwise; the next tick decides afresh.

/**
 * True while `entry` is still the row `inspected` (retryExpectation of the row
 * a decision was made on) describes and no retry path holds a live in-flight
 * claim on it. Call it under the labels lock, in the write that records the
 * decision.
 */
export function isUnclaimedInspectedRow(entry, inspected, nowMs = Date.now()) {
  if (!matchesRetryExpectation(entry, inspected)) return false;
  return !activeRetryInFlight(entry, nowMs);
}

/** Prefix of the error recorded once a label's 529 retry budget is spent. */
export const RETRY_BUDGET_EXHAUSTED_PREFIX = 'max_retries_exceeded';

/**
 * Whether a watcher that read `inspected` (retryExpectation(row, {
 * withRetryCount: true })) and found the 529 retry budget spent may record
 * that on `entry`, the row as it is now under the labels lock:
 *
 * - 'record': still that row, a retryable 529/overload error with no live
 *   in-flight claim and `maxRetries` retries charged; write the exhaustion.
 * - 'recorded': the same, but the row already records the exhaustion; report
 *   it without writing it again (a rewrite would bump the outcome revision).
 * - 'pending': anything else (a retry was claimed, the count or the attempt
 *   moved, the row changed); write nothing and leave it to the next tick.
 */
export function retryExhaustionDecision(entry, inspected, maxRetries, nowMs = Date.now()) {
  if (!inspected || !Object.hasOwn(inspected, 'retryCount')) return 'pending';
  if (!isUnclaimedInspectedRow(entry, inspected, nowMs)) return 'pending';
  if (entry.status !== 'error') return 'pending';
  const error = typeof entry.error === 'string' ? entry.error : '';
  if (!isOverloadError(error) && !isRateLimitError(error)) return 'pending';
  if ((entry.retryCount || 0) < maxRetries) return 'pending';
  return error.startsWith(RETRY_BUDGET_EXHAUSTED_PREFIX) ? 'recorded' : 'record';
}

// -- Sending the continuation ----------------------------------------------

/**
 * Arguments for `dispatch send` that deliver a 529 continuation to the session
 * the retry claimed (`sessionKey`, from the claimed attempt's identity), not to
 * whatever session the label points at when the child runs: an enqueue or
 * adopt that replaces the label after the claim must not receive it. A claimed
 * attempt with no session has nothing to continue; this throws the error a
 * `send` refusal would (exit SEND_NOT_DELIVERED_EXIT_CODE), so the caller takes
 * its usual fresh-session fallback without `send` looking the label up again.
 */
export function retryContinuationSendArgs(indexPath, { label, sessionKey, message }) {
  if (typeof sessionKey !== 'string' || sessionKey.length === 0) {
    const error = new Error(`No session recorded for the claimed retry of label "${label}"; continuation not sent`);
    error.status = SEND_NOT_DELIVERED_EXIT_CODE;
    error.signal = null;
    throw error;
  }
  return [
    indexPath, 'send',
    '--label', label,
    '--session-key', sessionKey,
    '--message', message,
    '--send-via', 'gateway',
  ];
}
