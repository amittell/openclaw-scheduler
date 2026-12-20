const TRANSIENT_ERROR_PATTERNS = [
  /\btemporarily overloaded\b/i,
  /\bservice\s+(?:is\s+)?unavailable\b/i,
  /\brate\s*limit(?:ed|s?)?\b/i,
  /\btoo\s+many\s+requests\b/i,
  /\b5[0-9]{2}\b[):]*\s*(?:internal\s+)?server\s+error\b/i,
  /\bgateway\s+timeout\b/i,
  /\bbad\s+gateway\b/i,
  /\bmodel\s+(?:is\s+)?(?:overloaded|unavailable)\b/i,
  /\bAPI\s+(?:error|unavailable|timeout)\b/i,
  /\bcapacity\s+(?:exceeded|limit)\b/i,
  // "retry after" / "retry in" require a number with a word boundary after it:
  // gateway rate-limit/overload notices say "retry after 30 seconds" (or
  // surface a Retry-After value), while agent reports can contain the prose
  // "the retry after this morning's attempt" (observed false positive:
  // Morning Daily Brief 2026-09-08, run 60c3cebf). The trailing \b (on \d+) is
  // preserved from the original combined pattern so e.g. "retry in 2FA" does
  // not match.
  /\bretry\s+after\s+\d+\b/i,
  /\bretry\s+in\s+\d+\b/i,
  /\bretry\s+later\b/i,
  /\bcontext\s+(?:length|window)\s+exceeded\b/i,
  /\btoken\s+limit\s+exceeded\b/i,
  /gateway\s+is\s+draining/i,
  /new\s+tasks\s+are\s+not\s+accepted/i,
  /gateway.*draining.*restart/i,
  // OpenClaw core's provider-failover layer emits exactly these three strings
  // (messageForReason in the openai-compat error envelope): "upstream provider
  // timeout" (timeout, 504), "upstream provider error" (server_error, 502),
  // "upstream provider overloaded" (overloaded, 502). The scheduler's gateway
  // client always wraps them in its error prefix (gateway.js): "Chat completions
  // stream error: ...", "Chat completions failed: ...", and "Chat completions
  // failed (NNN): ...". Observed in prod (rh-bot, 2026-09-09, Daily Brief):
  // "Chat completions stream error: upstream provider timeout" soft-failed with
  // no retry because no existing pattern covered this form. The pattern is
  // anchored to that envelope prefix (review fix: the bare token matched report
  // prose such as "Upstream provider error rate fell to 0.1%"), so prose stays
  // unflagged; verified 0 false-positives across all 1,740 historical ok-run
  // summaries in the prod scheduler DB, and it matches all three distinct prod
  // error strings recorded on 2026-09-09 (stream + 408 + 504 envelopes).
  /\bchat\s+completions\s+(?:stream\s+error|failed(?:\s*\(\d{3}\))?)[\s:]*.*\bupstream\s+provider\s+(?:timeout|error|overloaded)\b/i,
];

const DRAIN_PATTERNS = [
  /gateway\s+is\s+draining/i,
  /new\s+tasks\s+are\s+not\s+accepted/i,
];

export function isDrainError(errorMessage) {
  const trimmed = String(errorMessage ?? '').trim();
  if (!trimmed) return false;
  return DRAIN_PATTERNS.some(p => p.test(trimmed));
}

export function sqliteNow(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

export function adaptiveDeferralMs(backlogDepth, baseMs = 10000) {
  const safeDepth = Number.isFinite(backlogDepth) ? backlogDepth : 0;
  const multiplier = Math.max(1, Math.min(12, safeDepth + 1));
  return Math.min(300000, baseMs * multiplier);
}

export function buildExecutionIntentNote(job) {
  if (job.execution_intent !== 'plan' && !job.execution_read_only) return '';
  const lines = [
    '[SYSTEM NOTE -- execution boundary]',
    job.execution_intent === 'plan'
      ? 'This run is planning-only. Analyze, reason, and propose actions, but do not execute external side effects.'
      : 'This run is read-only. Inspect and summarize state, but do not execute external side effects.',
  ];
  if (job.execution_read_only) {
    lines.push('Treat every write, send, post, mutation, or shelling out for side effects as forbidden.');
  }
  lines.push('If a concrete change is needed, describe it as a recommendation instead of performing it.');
  lines.push('[END SYSTEM NOTE]');
  return lines.join('\n');
}

/**
 * Check if content matches a sentinel token at the start of the string.
 * Matches "TOKEN" exactly, or "TOKEN" followed by whitespace/colon.
 */
export function matchesSentinel(content, token) {
  if (!content) return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`^${escaped}(?:$|[\\s:])`);
  return re.test(content.trim());
}

export function detectTransientError(content) {
  if (!content || !content.trim()) return false;
  const trimmed = content.trim();
  // Check only the first 500 chars: transient errors from the gateway/model API appear
  // at the start of the response. Long agent responses may discuss errors in their analysis
  // without being actual errors -- checking more would cause false positives.
  const testStr = trimmed.length > 500 ? trimmed.slice(0, 500) : trimmed;
  return TRANSIENT_ERROR_PATTERNS.some(pattern => pattern.test(testStr));
}

export function getBackoffMs(n) {
  const backoff = [30_000, 60_000, 300_000, 900_000, 3_600_000];
  return backoff[Math.min(Math.max(n, 1) - 1, backoff.length - 1)];
}

// Phases of an active run in which the periodic health check must not abort
// it. 'verification' has its own timeout. 'finalizing' runs after the agent
// turn has returned (summary, evidence, cleanup), when the run's agent
// heartbeat has already stopped; a health abort then would only send a
// gateway abort to a session that is no longer running this job (for main
// session jobs, the user's own session).
const HEALTH_ABORT_EXEMPT_PHASES = new Set(['verification', 'finalizing']);

export function isHealthAbortExemptPhase(phase) {
  return HEALTH_ABORT_EXEMPT_PHASES.has(phase);
}

/**
 * Wrap a timer callback so an exception is logged instead of escaping the
 * timer as an uncaught exception that would stop the process.
 */
export function guardTimerCallback(name, fn, log) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (err) {
      try {
        log?.('error', `${name} failed: ${err?.message || err}`);
      } catch {}
      return undefined;
    }
  };
}

/**
 * The idempotency key shown to the agent in the prompt. A retry or an
 * at-least-once replay gets a fresh ledger key so it can claim the ledger
 * again, but the agent must see the key of the original occurrence, or it
 * can never recognise that it already handled this execution. Walk the
 * whole retry_of chain back to the oldest run that has a key; crash replay
 * chains have no length limit, and the `seen` set stops a cycle.
 */
export function resolveAgentIdempotencyKey(run, getRunById, maxDepth = Infinity) {
  if (!run?.idempotency_key) return null;
  let key = run.idempotency_key;
  let current = run;
  const seen = new Set([run.id]);
  for (let depth = 0; depth < maxDepth && current?.retry_of; depth += 1) {
    if (seen.has(current.retry_of)) break;
    seen.add(current.retry_of);
    const previous = getRunById(current.retry_of);
    if (!previous) break;
    if (previous.idempotency_key) key = previous.idempotency_key;
    current = previous;
  }
  return key;
}
