// The scheduler gateway client's error envelope around OpenClaw core's
// provider-failover strings (see the comment at its use in
// TRANSIENT_ERROR_PATTERNS below).
const GATEWAY_ERROR_ENVELOPE_PATTERN = /\bchat\s+completions\s+(?:stream\s+error|failed(?:\s*\(\d{3}\))?)[\s:]*.*\bupstream\s+provider\s+(?:timeout|error|overloaded)\b/i;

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
  GATEWAY_ERROR_ENVELOPE_PATTERN,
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

// A completed agent turn is classified as a transient failure only when its
// reply is the gateway's own error envelope or, as a whole, a short provider
// error notice (OpenClaw can return "The AI service is temporarily
// overloaded..." as the reply text of a failed turn). Report prose that merely
// mentions these words ("API error rate is 0.1%", "no rate limits hit") is the
// agent's real answer and must stay `ok`: classifying it as an error re-ran
// the job, sent a soft-failure delivery and bumped consecutive_errors.
// Thrown transport errors keep going through detectTransientError().
const REPLY_NOTICE_MAX_CHARS = 300;
// A transient phrase preceded by a negation/quantifier ("no rate limits",
// "zero API errors") reports on the absence of a failure.
const REPORT_CONTEXT_BEFORE = /\b(?:no|zero|without|never|any|none|0)\s+(?:[\w-]+\s+){0,2}$/i;
// A transient phrase followed by a metric or setting noun, or by a verb that
// reports a value or a change ("API error rate is 0.1%", "the rate limit is
// 100/min", "API timeout was raised to 30s"), is the subject of a report
// sentence, not a failure notice. A bare auxiliary is not enough: "Rate limit
// has been exceeded" and "API error has occurred" are notices. "now" only
// modifies the predicate ("is now 100/min" reports, "is now exceeded" does not).
const REPORT_CONTEXT_AFTER = new RegExp([
  '^\\s*(?:rates?|counts?|ratios?|budgets?|metrics?|dashboards?|alerts?|spikes?|trends?|graphs?',
  '|headroom|usage|percent(?:ages?)?|levels?|thresholds?|settings?|configs?|configuration',
  '|polic(?:y|ies)|handling|retries|fell|dropped|rose|remained|stayed)\\b',
  '|^\\s*(?:is|are|was|were|has\\s+been|have\\s+been|had\\s+been)\\s+(?:now\\s+)?(?:\\d',
  '|(?:set|raised|lowered|increased|decreased|configured|changed|updated|at|about|around',
  '|under|below|above|within|fine|ok|normal|healthy|stable|unchanged|low|high|zero|none)\\b)',
].join(''), 'i');

function hasNoticeMatch(text, pattern) {
  const flags = pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`;
  const re = new RegExp(pattern.source, flags);
  for (const match of text.matchAll(re)) {
    const before = text.slice(0, match.index);
    const after = text.slice(match.index + match[0].length);
    if (REPORT_CONTEXT_BEFORE.test(before) || REPORT_CONTEXT_AFTER.test(after)) continue;
    return true;
  }
  return false;
}

export function detectTransientReply(content) {
  if (content == null) return false;
  const trimmed = String(content).trim();
  if (!trimmed) return false;
  // The gateway envelope counts when it opens the reply; quoted inside a
  // report ("Previous log: Chat completions stream error: ...") it does not.
  if (/^\W*chat\s+completions\b/i.test(trimmed)
    && GATEWAY_ERROR_ENVELOPE_PATTERN.test(trimmed.slice(0, 500))) return true;
  // A provider error notice is one short paragraph. Anything longer, or with
  // paragraph breaks, is a report written by the agent.
  if (trimmed.length > REPLY_NOTICE_MAX_CHARS || /\n\s*\n/.test(trimmed)) return false;
  return TRANSIENT_ERROR_PATTERNS.some(pattern => pattern !== GATEWAY_ERROR_ENVELOPE_PATTERN
    && hasNoticeMatch(trimmed, pattern));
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

/**
 * Where a retry chain ran: the session recorded by the nearest earlier run
 * that has one, and otherwise the id of the first run the retry_of links name
 * (retry, drain retry, and crash replay all set retry_of).
 */
function resolveRetryOrigin(run, getRunById) {
  let rootId = run.id;
  let previousId = run.retry_of;
  const seen = new Set([run.id]);
  while (previousId && !seen.has(previousId)) {
    seen.add(previousId);
    rootId = previousId;
    const previous = getRunById(previousId);
    if (previous?.session_key) return { rootId, sessionKey: previous.session_key };
    previousId = previous?.retry_of;
  }
  return { rootId, sessionKey: null };
}

/**
 * Session key for a job's agent turn: a recorded key with its agent prefix, or
 * a new one without it. The default is one stable session per job.
 * fresh_session gives each run its own. A retry continues in the session its
 * source run recorded, so neither pruned history nor a setting changed while
 * the retry waited can move it. Jobs that never used fresh_session always
 * follow their current settings, and handoff v4 jobs never use it.
 */
export function resolveJobSessionKey(job, run, getRunById) {
  const stableKey = `scheduler:${job.id}`;
  if (Number(job.handoff_version) === 4) return job.preferred_session_key ?? stableKey;

  const { rootId, sessionKey } = resolveRetryOrigin(run, getRunById);
  const agentPrefix = `agent:${job.agent_id ?? 'main'}:`;
  if (sessionKey?.startsWith(agentPrefix)
    && (job.fresh_session || sessionKey.startsWith(`${agentPrefix}${stableKey}:run:`))) {
    return sessionKey;
  }

  if (job.preferred_session_key != null) return job.preferred_session_key;
  return job.fresh_session ? `${stableKey}:run:${rootId}` : stableKey;
}
