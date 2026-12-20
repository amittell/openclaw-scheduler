/**
 * Shared 529/overload classification and the `send` outcome the 529 retry
 * paths rely on (watcher.mjs, 529-recovery.mjs, index.mjs).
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
