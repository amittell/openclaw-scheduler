#!/usr/bin/env node
/**
 * dispatch watcher -- polls a session until done, outputs the result.
 *
 * Used by scheduler shell jobs for async delivery with retry + audit trail.
 * The scheduler runs this as a shell job with delivery_mode='announce-always',
 * so stdout is delivered via handleDelivery (retry, alias, audit).
 *
 * Detection strategy:
 *   1. Check `status --label` -- if auto-resolved to 'done', use it
 *   2. If status says 'running' but session is idle (no activity for >60s),
 *      also check `result --label` for a lastReply -- if found, session completed
 *      but status hasn't caught up yet (auto-resolve has 10min threshold)
 *
 * 529/Overload auto-retry:
 *   When a session errors with a 529/FailoverError/overload pattern, the watcher
 *   will automatically retry up to MAX_529_RETRIES times with exponential backoff
 *   (30s * retryCount). It respawns via `dispatch enqueue --mode reuse` to continue
 *   the same session, and tracks retryCount in labels.json.
 *
 * Interrupted auto-redispatch:
 *   When a session auto-resolves as 'interrupted' (transcript readable but no
 *   terminal reply, e.g. a reasoning-only turn the harness did not retry), the
 *   watcher re-dispatches via `dispatch enqueue --mode reuse` with a continuation
 *   prompt, up to DISPATCH_INTERRUPT_RETRIES times (default 2). It tracks a
 *   separate interruptRetryCount in labels.json (independent of the 529 and
 *   gateway-restart counters) and backs off 60s * retryCount before the next
 *   attempt. At max retries the label keeps its 'interrupted' terminal status.
 *   The counter resets on a clean done.
 *
 * Usage: node watcher.mjs --label <label> [--timeout <seconds>] [--poll-interval <seconds>]
 *
 * Exit codes:
 *   0 -- session completed, result on stdout
 *   1 -- timeout or error
 *   2 -- argument error
 */

import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync, renameSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import { withLabelsLock } from './label-lock.mjs';
import {
  extractTerminalAssistantReplyFromEntries,
  hasCompletionSignal,
  boundCompletionDeliveryText, resolveCompletionDelivery,
} from './completion.mjs';
import {
  claimCompletionDelivery,
  enqueueCompletionNotification,
  labelCompletionIdentity,
  recordCompletionDelivered,
  recordCompletionDeliveryDebt,
} from './hooks.mjs';
import { getDispatchLivenessPolicy } from './liveness.mjs';
import { probeModelAvailability } from './default-model.mjs';
import { resolveContainedFilePath, resolveLabelsPath } from './paths.mjs';
import { assertRouteMatchesSource, effectiveDeliveryTarget, parseOriginRoute, parseSourceContext } from './source-context.mjs';
import { callGatewayRpc, killSessionViaGateway, steerSessionViaGateway } from './gateway-rpc.mjs';
import { resolveOpenClawGatewayToken } from './openclaw-env.mjs';
import {
  activeRetryInFlight,
  claimRetryInFlight,
  classifySendFailure,
  clearRetryInFlight,
  isOverloadError,
  isRateLimitError,
  isSameRetryAttempt,
  isUnclaimedInspectedRow,
  matchesRetryExpectation,
  noteTerminalOutcome,
  recordsTerminalOutcome,
  retryAttemptBoundMs,
  RETRY_BUDGET_EXHAUSTED_PREFIX,
  RETRY_EXPECTATION_MISMATCH_EXIT_CODE,
  retryAttemptIdentity,
  retryContinuationSendArgs,
  retryExhaustionDecision,
  retryExpectation,
  terminalOutcomeRevision,
} from './overload.mjs';
import {
  projectOpenClawTranscriptEntries,
  readOpenClawSessionStore,
  readOpenClawTranscriptTail,
} from './session-store.mjs';
import { getJsonlTurnAbortReason } from './turn-abort.mjs';
import { runVerifyCommand } from './verify-cmd.mjs';
import { sendMessage } from '../messages.js';
import { ensureArtifactsDir, resolveArtifactsDir } from '../paths.js';
import {
  agentIdFromSessionKey as validatedAgentIdFromSessionKey,
  assertValidAgentId,
  assertValidSessionId,
  assertValidSessionKey,
  assertSessionKeyForAgent,
  toNullPrototypeRecord,
} from '../identifiers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = process.env.DISPATCH_INDEX_PATH || join(__dirname, 'index.mjs');
const LABELS_PATH = resolveLabelsPath({ legacyCandidates: [join(__dirname, 'labels.json')] });
const HOME_DIR = process.env.HOME || homedir();
let labelsCache = null;
let labelsCacheSignature = null;
let labelsCacheError = null;

const MAX_529_RETRIES = 3;
// Owner recorded on the in-flight claims this watcher process makes.
const WATCHER_RETRY_CLAIM_OWNER = `watcher:${process.pid}`;
const RETRY_BASE_DELAY_MS = 30000; // 30 seconds

const MAX_GW_RESTART_RETRIES = 2; // Max retries for gateway-restart-kill recovery

// Interrupted auto-redispatch: separate budget from the 529 and gateway-restart
// counters. DISPATCH_INTERRUPT_RETRIES=0 disables the redispatch entirely.
const MAX_INTERRUPT_RETRIES = (() => {
  const raw = process.env.DISPATCH_INTERRUPT_RETRIES;
  const n = raw === undefined ? 2 : parseInt(raw, 10);
  return Number.isInteger(n) && n >= 0 ? n : 2;
})();
const INTERRUPT_RETRY_BASE_DELAY_MS = (() => {
  const raw = process.env.DISPATCH_INTERRUPT_RETRY_BASE_DELAY_MS;
  const n = raw === undefined ? 60000 : parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : 60000;
})();

const FLAT_WINDOW_MS = 3 * 60 * 1000; // 3 min flat = genuinely stuck
const ACTIVITY_POLL_MS = 30_000;
const COMPLETION_INLINE_LIMIT_BYTES = parsePositiveEnvInt('DISPATCH_COMPLETION_INLINE_LIMIT_BYTES', 60 * 1024);

/** How often the watcher writes lastPing to labels.json (heartbeat signal).
 *  The watchdog guard in index.mjs treats pings older than 3x this as stale,
 *  so PING_INTERVAL_MS must stay well below PING_STALE_MS (3 * 60_000). */
const PING_INTERVAL_MS = 60_000; // 60 seconds

function parsePositiveEnvInt(name, fallback) {
  const value = Number.parseInt(String(process.env[name] ?? ''), 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function byteLength(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8');
}

function completionArtifactPath(label) {
  const safeLabel = String(label || 'completion')
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'completion';
  const dir = ensureArtifactsDir(join(resolveArtifactsDir({ env: process.env }), 'dispatch-completions'));
  const fileName = `${new Date().toISOString().replace(/[:.]/g, '-')}-${safeLabel}.txt`;
  return resolveContainedFilePath(dir, fileName, 'completion artifact file name');
}

function formatCompletionStdout(label, deliveryText, { fullDeliveryText = deliveryText, completion, runId } = {}) {
  const header = `🌶️ *dispatch* [${label}] completed:\n\n`;
  const body = String(deliveryText ?? '');
  const fullBody = String(fullDeliveryText ?? body);
  const bodyBytes = byteLength(fullBody);

  if (bodyBytes <= COMPLETION_INLINE_LIMIT_BYTES) {
    return `${header}${body}\n`;
  }

  let artifactNote;
  let artifactFallback;
  try {
    const artifactPath = completionArtifactPath(label);
    writeFileSync(artifactPath, fullBody, 'utf8');
    artifactFallback = `Full completion report saved locally (${bodyBytes} bytes).`;
    artifactNote = `Full completion report saved to ${artifactPath} (${bodyBytes} bytes). Inline delivery capped at ${COMPLETION_INLINE_LIMIT_BYTES} bytes to avoid dumping an oversized report.`;
  } catch (err) {
    artifactFallback = `Saving the full completion report failed (${bodyBytes} bytes).`;
    artifactNote = `Full completion report was ${bodyBytes} bytes, but saving the oversized report failed: ${err.message}. Inline delivery capped at ${COMPLETION_INLINE_LIMIT_BYTES} bytes.`;
  }

  const inlineBody = boundCompletionDeliveryText(fullBody, {
    completion, runId, maxBytes: COMPLETION_INLINE_LIMIT_BYTES,
    additionalNote: { text: artifactNote, fallback: artifactFallback },
  });
  return `${header}${inlineBody}\n`;
}

// Honors OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH like the session store reader.
const GW_TOKEN = resolveOpenClawGatewayToken({ env: process.env, homeDir: HOME_DIR });

// -- Gateway RPC (sync, matches index.mjs pattern) -----------

/**
 * Sync gateway RPC call via `openclaw gateway call`.
 * Returns parsed JSON or null on failure.
 */
function gatewayCall(method, params = {}, opts = {}) {
  try {
    return callGatewayRpc(method, params, {
      ...opts,
      gatewayToken: GW_TOKEN,
    });
  } catch {
    return null;
  }
}

function agentFromSessionKey(sessionKey, fallbackAgentId = 'main') {
  try {
    return validatedAgentIdFromSessionKey(sessionKey, fallbackAgentId, 'watcher sessionKey');
  } catch (error) {
    process.stderr.write(`[watcher] refusing unsafe session metadata: ${error.message}\n`);
    return null;
  }
}

/**
 * Get current totalTokens for a session.
 * Tries the SQLite-first compatibility store, then sessions.list.
 * Returns number or null if unavailable.
 */
function getSessionTokens(sessionKey) {
  try {
    assertValidSessionKey(sessionKey, 'watcher sessionKey');
  } catch (error) {
    process.stderr.write(`[watcher] refusing unsafe session metadata: ${error.message}\n`);
    return null;
  }
  // Primary: canonical local store read
  const agent = agentFromSessionKey(sessionKey);
  if (!agent) return null;
  const store = readSessionsStore(agent, sessionKey);
  if (store && sessionKey in store) {
    const tokens = store[sessionKey]?.totalTokens;
    if (typeof tokens === 'number') return tokens;
  }
  // Fallback: gateway sessions.list API (may not see dispatcher-spawned sessions)
  const result = gatewayCall('sessions.list', { activeMinutes: 1440 }, { timeout: 8000 });
  const session = result?.sessions?.find(s => s.key === sessionKey);
  return session?.totalTokens ?? null;
}

/** Returns the canonical local session entry, or null if not found. */
function getSessionStoreEntry(sessionKey) {
  if (!sessionKey) return null;
  let agent;
  try {
    agent = agentFromSessionKey(sessionKey);
    if (!agent) return null;
  } catch (error) {
    process.stderr.write(`[watcher] refusing unsafe session metadata: ${error.message}\n`);
    return null;
  }
  const store = readSessionsStore(agent, sessionKey);
  return (store && sessionKey in store) ? store[sessionKey] : null;
}

/** Parse --flag value pairs from argv (supports both --flag value and --flag=value) */
function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a.startsWith('--')) {
      const eqIdx = a.indexOf('=');
      if (eqIdx > 0) {
        flags[a.slice(2, eqIdx)] = a.slice(eqIdx + 1);
      } else if (next && !next.startsWith('--')) {
        flags[a.slice(2)] = next;
        i++;
      } else {
        flags[a.slice(2)] = true;
      }
    }
  }
  return flags;
}

/**
 * Run a dispatch subcommand and return parsed JSON, or null on failure.
 */
function dispatch(subcmd, args) {
  try {
    const result = execFileSync(process.execPath, [INDEX_PATH, subcmd, ...args], {
      encoding: 'utf-8',
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return JSON.parse(result.trim());
  } catch {
    return null;
  }
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// -- 529/Overload Detection & Retry --------------------------

/**
 * Check if an error message matches a 529/overload pattern (shared classifier
 * in overload.mjs). The watcher also retries provider rate limiting.
 */
function is529Error(errorMsg) {
  return isOverloadError(errorMsg) || isRateLimitError(errorMsg);
}

/**
 * Regex patterns that indicate the session was not found in the sessions store.
 * This is the telltale signature of a gateway-restart-kill: the gateway restarted,
 * wiped in-flight sessions, and the status command auto-resolved the label as 'done'
 * because the sessionKey disappeared from the canonical local store.
 */
const GW_KILL_PATTERNS = [
  /session not found in sessions store/i,
  /session not found in gateway store/i,
  /session never found/i,
  /Auto-resolved.*session not found/i,
  /Auto-resolved.*never found/i,
];

/**
 * Check if a status summary indicates the session was killed by a gateway restart.
 */
function isGatewayRestartKill(summary) {
  if (!summary || typeof summary !== 'string') return false;
  return GW_KILL_PATTERNS.some(p => p.test(summary));
}

/**
 * Load labels.json directly (avoids going through CLI for speed).
 */
function getLabelsSignature() {
  try {
    const stats = statSync(LABELS_PATH);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return 'missing';
  }
}

function assertValidWatcherLabelMetadata(name, entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`label ${JSON.stringify(name)} must contain an object`);
  }
  const explicitAgent = entry.agent === null || entry.agent === undefined
    ? null
    : assertValidAgentId(entry.agent, `agent for label ${JSON.stringify(name)}`);
  const sessionKey = entry.sessionKey === null || entry.sessionKey === undefined
    ? null
    : assertValidSessionKey(entry.sessionKey, `sessionKey for label ${JSON.stringify(name)}`);
  if (entry.sessionId !== null && entry.sessionId !== undefined) {
    assertValidSessionId(entry.sessionId, `sessionId for label ${JSON.stringify(name)}`);
  }
  if (sessionKey?.startsWith('agent:') && explicitAgent) {
    assertSessionKeyForAgent(sessionKey, explicitAgent, `sessionKey for label ${JSON.stringify(name)}`);
  }
  if (entry.sourceContext != null) {
    const source = parseSourceContext(entry.sourceContext, `sourceContext for label ${JSON.stringify(name)}`);
    assertRouteMatchesSource(
      source,
      entry.deliverChannel,
      entry.deliverTo,
      `delivery route for label ${JSON.stringify(name)}`,
    );
    const origin = parseOriginRoute(entry.origin, `origin for label ${JSON.stringify(name)}`);
    if (!origin) throw new Error(`origin for label ${JSON.stringify(name)} must match sourceContext`);
    assertRouteMatchesSource(source, origin.channel, origin.target, `origin for label ${JSON.stringify(name)}`);
  }
  return entry;
}

function rejectUnsafeWatcherMetadata(labels) {
  let changed = false;
  for (const [name, candidate] of Object.entries(labels)) {
    try {
      assertValidWatcherLabelMetadata(name, candidate);
    } catch (error) {
      const reason = `Rejected unsafe legacy session metadata for label ${JSON.stringify(name)}: ${error.message}`;
      const entry = candidate && typeof candidate === 'object' && !Array.isArray(candidate)
        ? candidate
        : {};
      delete entry.agent;
      delete entry.sessionKey;
      delete entry.sessionId;
      delete entry.origin;
      delete entry.deliverTo;
      delete entry.deliverChannel;
      delete entry.sourceContext;
      entry.deliveryMode = 'none';
      entry.deliveryDisabled = true;
      entry.deliveryDisabledReason = 'unsafe persisted routing metadata';
      entry.status = 'error';
      entry.error = reason;
      entry.summary = reason;
      entry.metadataRejectedAt = new Date().toISOString();
      noteTerminalOutcome(entry);
      labels[name] = entry;
      process.stderr.write(`[watcher] ${reason}\n`);
      changed = true;
    }
  }
  return changed;
}

function loadLabels() {
  // Reading may sanitize unsafe persisted routing metadata and save it.
  // That repair must serialize with every other labels writer too.
  return withLabelsLock(LABELS_PATH, loadLabelsWithinLock);
}

function loadLabelsWithinLock() {
  const signature = getLabelsSignature();
  if (labelsCache && labelsCacheSignature === signature) {
    return labelsCache;
  }
  try {
    const labels = toNullPrototypeRecord(
      JSON.parse(readFileSync(LABELS_PATH, 'utf-8')),
      'labels ledger',
    );
    if (rejectUnsafeWatcherMetadata(labels)) {
      saveLabels(labels);
      return labels;
    }
    labelsCache = labels;
    labelsCacheSignature = signature;
    labelsCacheError = null;
    return labels;
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      process.stderr.write(`[watcher] Refusing invalid labels ledger: ${error.message}\n`);
      labelsCacheError = error;
    } else {
      labelsCacheError = null;
    }
    labelsCache = Object.create(null);
    labelsCacheSignature = signature;
    return labelsCache;
  }
}

/**
 * Save labels.json directly.
 */
function saveLabels(labels) {
  const tmp = LABELS_PATH + '.tmp.' + process.pid;
  writeFileSync(tmp, JSON.stringify(labels, null, 2) + '\n');
  renameSync(tmp, LABELS_PATH);
  labelsCache = labels;
  labelsCacheSignature = getLabelsSignature();
  labelsCacheError = null;
}

function mutateLabels(mutator) {
  // Cross-process lock: every watcher tick, heartbeat ping, and terminal
  // marker is a read-modify-write on labels.json shared with the enqueue CLI
  // and status/result/sync CLIs. Serializing here is what keeps concurrent
  // writers from dropping each other's fields (sessionKey, delivery route,
  // lastPing) — the cascade that turned a benign read race into a false
  // "terminal failure (unknown)" alarm.
  return withLabelsLock(LABELS_PATH, () => {
    // A same-size write can retain the filesystem timestamp: do not reuse a
    // pre-acquisition cache during a read-modify-write transaction.
    labelsCache = null;
    const labels = loadLabels();
    if (labelsCacheError) {
      throw new Error(
        `Refusing to mutate invalid labels ledger: ${labelsCacheError.message}`,
        { cause: labelsCacheError },
      );
    }
    const changed = mutator(labels);
    if (changed !== false) {
      try {
        saveLabels(labels);
      } catch (error) {
        // The mutator edited the cached ledger in place: drop it so later
        // reads see what is on disk, not a write that never landed.
        labelsCache = null;
        throw error;
      }
    }
    return labels;
  });
}

function updateExistingLabel(label, mutator) {
  return mutateLabels((labels) => {
    if (!labels[label]) return false;
    const changed = mutator(labels[label], labels);
    if (changed === false) return false;
    labels[label].updatedAt = new Date().toISOString();
    return true;
  });
}

/**
 * Get the current gateway-restart retry count for a label (default 0).
 */
function getGwRestartRetryCount(label) {
  const labels = loadLabels();
  return labels[label]?.gwRestartRetryCount || 0;
}

/**
 * Update the gateway-restart retry count for a label.
 */
function setGwRestartRetryCount(label, count) {
  updateExistingLabel(label, (entry) => {
    entry.gwRestartRetryCount = count;
  });
}

/**
 * Get the current interrupted-redispatch count for a label (default 0).
 * Separate from retryCount (529) and gwRestartRetryCount (gateway restart).
 */
function getInterruptRetryCount(label) {
  const labels = loadLabels();
  return labels[label]?.interruptRetryCount || 0;
}

/**
 * Decide whether an interrupted terminal resolution should be re-dispatched.
 * Pure: reads the per-label counter and returns the next count and backoff
 * delay, or null when the budget is exhausted (or redispatch is disabled).
 */
function getInterruptRedispatchDecision(label, maxRetries = MAX_INTERRUPT_RETRIES) {
  const retryCount = getInterruptRetryCount(label);
  if (retryCount >= maxRetries) return null;
  const newRetryCount = retryCount + 1;
  const delayMs = INTERRUPT_RETRY_BASE_DELAY_MS * newRetryCount;
  return { retryCount, newRetryCount, delayMs };
}

/**
 * Schedule the next interrupted redispatch of `label`: charge `newRetryCount`,
 * open the backoff window and set the row back to running, all in one locked
 * write. `inspected` is retryExpectation of the row the decision was made on
 * and `retryCount` the interrupted-redispatch count it was decided from. The
 * write happens only while the row is still that one, with that count and no
 * live in-flight 529 claim: a label that a retry path claimed, another tick
 * charged or a replacement run took over since it was read is left as it is
 * (setting it to running would overwrite that state). Returns true when the
 * redispatch was scheduled.
 */
function scheduleInterruptRedispatch(label, inspected, retryCount, newRetryCount, delayMs) {
  let scheduled = false;
  try {
    updateExistingLabel(label, (current) => {
      if (!isUnclaimedInspectedRow(current, inspected)) return false;
      if ((current.interruptRetryCount || 0) !== retryCount) return false;
      current.interruptRetryCount = newRetryCount;
      current.watcherRetryAfter = new Date(Date.now() + delayMs).toISOString();
      current.status = 'running';
      delete current.error;
      scheduled = true;
    });
  } catch (err) {
    process.stderr.write(`[watcher] could not schedule the interrupted redispatch for [${label}]: ${err.message}\n`);
    // The mutator ran, but nothing reached disk.
    return false;
  }
  return scheduled;
}

/**
 * Send a notification via the scheduler messages table.
 */
function notify(message) {
  if (process.env.OPENCLAW_SCHEDULER_NOTIFY_DISABLED === '1') {
    process.stderr.write(`[watcher] notify suppressed (test mode): ${message}\n`);
    return;
  }
  try {
    sendMessage({
      from_agent: 'dispatch',
      to_agent: 'main',
      body: message,
      kind: 'text',
    });
  } catch (err) {
    process.stderr.write(`[watcher] notify failed: ${err.message}\n`);
  }
}

/**
 * Record that the 529 retry budget of `label` is spent, deciding again under
 * the labels lock. `inspected` is retryExpectation(row, { withRetryCount:
 * true }) of the row the caller read and found exhausted. Between that read
 * and this write another retry path can claim a retry (529-recovery charging
 * the last one, or a watcher sending a retry already charged): recording the
 * exhaustion then would bump the outcome revision and invalidate the live
 * claim, so its continuation could never be reconciled. The exhaustion is
 * written only while the row is still the inspected one, still a retryable
 * 529 error with the budget spent and no live in-flight claim.
 *
 * Returns 'exhausted' when the budget is spent and recorded (now or before),
 * and 'pending' when nothing was written: the row changed or is claimed, and
 * the next poll decides afresh.
 */
function recordRetryBudgetExhausted(label, inspected, errorMsg) {
  let outcome = 'pending';
  try {
    updateExistingLabel(label, (entry) => {
      const decision = retryExhaustionDecision(entry, inspected, MAX_529_RETRIES);
      if (decision === 'recorded') outcome = 'exhausted';
      if (decision !== 'record') return false;
      const error = `${RETRY_BUDGET_EXHAUSTED_PREFIX} (${entry.retryCount || 0}x 529): ${errorMsg}`;
      entry.status = 'error';
      entry.error = error;
      entry.summary = error;
      noteTerminalOutcome(entry);
      outcome = 'exhausted';
    });
  } catch (err) {
    process.stderr.write(
      `[watcher] could not record the spent 529 retry budget for [${label}]; leaving it for the next tick: ${err.message}\n`
    );
    return 'pending';
  }
  if (outcome === 'exhausted') {
    notify(`🌶️ Dispatch: [${label}] hit max retries (${MAX_529_RETRIES}x 529 overload) -- giving up`);
  } else {
    process.stderr.write(
      `[watcher] [${label}] changed since its 529 retry budget was read (a retry was claimed or the label moved on); ` +
      'not recording max retries\n'
    );
  }
  return outcome;
}

/**
 * Decide the next 529 retry of `label` from `inspected`, retryExpectation(row,
 * { withRetryCount: true }) of the row the caller read (with no live in-flight
 * claim on it).
 *
 * Returns { retry: false, exhausted: true } once the budget is spent and
 * recorded, { retry: false, pending: true } when nothing was decided because
 * the row changed or was claimed since it was read (nothing is written; the
 * next tick decides afresh), and { retry: true, delayMs, newRetryCount }
 * otherwise.
 *
 * With `persist` (once mode), the retry is scheduled here: the charged count
 * and the backoff window (watcherRetryAfter) are written together under the
 * lock, only while the row is still the inspected one with no live claim. The
 * polling watcher passes persist=false and charges the count in the boundary
 * write instead (respawnSession's retryCount), so an attempt that is deferred
 * or skipped before anything is sent costs no budget.
 */
function attempt529Retry(label, inspected, errorMsg, { persist = true } = {}) {
  const retryCount = inspected?.retryCount || 0;
  if (retryCount >= MAX_529_RETRIES) {
    return recordRetryBudgetExhausted(label, inspected, errorMsg) === 'exhausted'
      ? { retry: false, exhausted: true }
      : { retry: false, pending: true };
  }

  const newRetryCount = retryCount + 1;
  const delayMs = RETRY_BASE_DELAY_MS * newRetryCount;

  if (persist) {
    let scheduled = false;
    try {
      updateExistingLabel(label, (entry) => {
        if (!isUnclaimedInspectedRow(entry, inspected)) return false;
        entry.retryCount = newRetryCount;
        entry.watcherRetryAfter = new Date(Date.now() + delayMs).toISOString();
        scheduled = true;
      });
    } catch (err) {
      process.stderr.write(`[watcher] could not schedule the 529 retry for [${label}]: ${err.message}\n`);
      scheduled = false;
    }
    if (!scheduled) return { retry: false, pending: true };
  }

  process.stderr.write(
    `[watcher] 529 detected for [${label}] (attempt ${newRetryCount}/${MAX_529_RETRIES}). ` +
    `Waiting ${delayMs / 1000}s before retry...\n`
  );
  notify(`🌶️ Dispatch: [${label}] hit 529 overload -- retry ${newRetryCount}/${MAX_529_RETRIES} in ${delayMs / 1000}s`);

  return { retry: true, delayMs, newRetryCount };
}

/**
 * Re-enqueue a label via dispatch enqueue --mode reuse.
 * Uses the original label's message from the gateway session.
 */
/** The run, retry attempt and label outcome a 529 retry claims before sending. */
function claimedRetryState(entry) {
  return {
    attempt: retryAttemptIdentity(entry),
    status: entry?.status ?? null,
    error: entry?.error ?? null,
    outcomeRevision: terminalOutcomeRevision(entry),
  };
}

/**
 * Set a label back to running after a 529 continuation was (or may have been)
 * sent. Only the state claimed before sending is reconciled: the same run and
 * retry attempt, still with the same status, error and terminal-outcome
 * revision. While `send` waits, a fresh `enqueue --force-retry` can prepare or
 * spawn a replacement run, and the continuation can record done, interrupted
 * or a newer error (possibly with the very same overload text, which only the
 * revision tells apart); none of those changes the attempt, and each is left
 * as written (as 529-recovery.mjs reconcileRetry does), so completion and
 * failure paths still see it. Metadata updates (sessionId, lastPing) do not
 * bump the revision and still reconcile.
 */
function markRetryDispatched(label, claim) {
  updateExistingLabel(label, (entry) => {
    if (entry.status === 'done') return false;
    if (!isSameRetryAttempt(entry, claim?.attempt)) return false;
    if ((entry.status ?? null) !== claim.status || (entry.error ?? null) !== claim.error) return false;
    if (terminalOutcomeRevision(entry) !== claim.outcomeRevision) return false;
    entry.status = 'running';
    entry.error = null;
    clearRetryInFlight(entry);
  });
}

/**
 * True while a label row is still the retryable 529 error a retry was decided
 * on: the same run and retry attempt, the same error and the same
 * terminal-outcome revision as `expected` (a claimedRetryState snapshot).
 * A label that completed, was interrupted, failed anew or was replaced by
 * another run since then is not.
 */
function isClaimedRetryableError(entry, expected) {
  if (!entry || !expected) return false;
  if (entry.status !== 'error' || !is529Error(entry.error || '')) return false;
  if (expected.status !== 'error' || (entry.error ?? null) !== expected.error) return false;
  if (!isSameRetryAttempt(entry, expected.attempt)) return false;
  return terminalOutcomeRevision(entry) === expected.outcomeRevision;
}

/**
 * Send the 529 continuation for `label`, retrying the state captured in
 * `expected` (claimedRetryState of the row the watcher decided to retry).
 *
 * Its outcome is 'dispatched' when the continuation was sent (or may have been) or a
 * fresh session was started, 'skipped' when the row is no longer that
 * retryable error (nothing is sent and the row is left as is), 'deferred' when
 * the attempt boundary could not be recorded (nothing is sent; the next tick
 * tries again), 'in-flight' when another retry of this attempt holds a live
 * in-flight claim (nothing is sent), and 'failed' when neither the send nor
 * the fallback worked.
 *
 * With `retryCount`, the retry budget is charged in the boundary write itself,
 * so it is spent only once that write (and the in-flight claim) is durable,
 * and only while the row still holds the count before it (retryCount - 1).
 *
 * Returns { outcome, claim }: `outcome` is one of the above and `claim` the
 * claimedRetryState this attempt recorded with its in-flight claim (null when
 * none was recorded), for a later write that must still find that claim.
 */
function respawnSession(label, expected, { retryCount = null } = {}) {
  // Attempt boundary, recorded before sending: `status` ignores lane errors,
  // transcript aborts and terminal store rows from before it, so the 529
  // being retried cannot fail the continuation. It is recorded only while the
  // row is still the retryable error the watcher decided to retry: a label
  // that completed during the backoff or was replaced by another run keeps its
  // outcome (and its reply stays visible), and gets no continuation. The run,
  // attempt and label state it belongs to are captured with it, so the
  // reconcile below cannot land on a replacement run or overwrite a newer
  // outcome. Without the boundary nothing is sent: the continuation could not
  // be monitored apart from the 529 being retried. That is not a failed send.
  let attempt = null;
  let inFlight = false;
  try {
    updateExistingLabel(label, (current) => {
      if (!isClaimedRetryableError(current, expected)) return false;
      // Another retry path is sending (or sent, unreconciled) a continuation
      // for this very error: a second one would run twice in the session.
      if (activeRetryInFlight(current)) {
        inFlight = true;
        return false;
      }
      // The budget is charged here only from the count the retry was decided
      // on: a count another path charged since then (its own retry of this
      // error) is not charged again over it.
      if (Number.isInteger(retryCount) && (current.retryCount || 0) !== retryCount - 1) return false;
      current.retryAttemptAt = new Date().toISOString();
      if (Number.isInteger(retryCount)) current.retryCount = retryCount;
      claimRetryInFlight(current, WATCHER_RETRY_CLAIM_OWNER);
      attempt = claimedRetryState(current);
    });
  } catch (markErr) {
    process.stderr.write(
      `[watcher] could not record the retry attempt for [${label}]; not sending, leaving it for the next tick: ${markErr.message}\n`
    );
    return { outcome: 'deferred', claim: null };
  }
  if (inFlight) {
    process.stderr.write(`[watcher] a 529 retry for [${label}] is already in flight; not sending another continuation\n`);
    return { outcome: 'in-flight', claim: null };
  }
  if (!attempt) {
    process.stderr.write(`[watcher] [${label}] changed since the 529 retry was decided; not sending a continuation\n`);
    return { outcome: 'skipped', claim: attempt };
  }

  try {
    // We need to re-enqueue. Since we're using mode=reuse, the session key
    // is preserved and we send a continuation message.
    const continuationMsg = `[Auto-retry after 529 overload] Please continue your previous task. Pick up where you left off.`;

    // Scheduler-originated retries keep the Gateway route explicitly. If this
    // process ever inherits an OpenClaw agent-shell marker, the CLI refusal
    // fails the retry here instead of leaving an awaiting-spawn row no agent
    // will act on. The send goes to the session this attempt claimed, never
    // to one an enqueue or adopt put on the label after the claim; with no
    // claimed session it is a refusal and takes the fresh-session fallback.
    execFileSync(process.execPath, retryContinuationSendArgs(INDEX_PATH, {
      label,
      sessionKey: attempt.attempt.sessionKey,
      message: continuationMsg,
    }), {
      encoding: 'utf-8',
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // Reload labels after execFileSync (child may have modified labels.json)
    markRetryDispatched(label, attempt);

    process.stderr.write(`[watcher] respawned [${label}] via send (reuse session)\n`);
    return { outcome: 'dispatched', claim: attempt };
  } catch (err) {
    process.stderr.write(`[watcher] respawn via send failed: ${err.message}\n`);

    // A timeout or any failure that does not prove the message was refused may
    // have delivered the continuation: the original session can be running it
    // now. Starting a fresh --force-retry session on top would double-dispatch
    // the label. Treat the retry as dispatched (the retry budget was already
    // charged) and let the next tick observe the session's real state.
    if (classifySendFailure(err) !== 'not-delivered') {
      process.stderr.write(`[watcher] send outcome for [${label}] unknown; not starting a fresh session\n`);
      try {
        markRetryDispatched(label, attempt);
      } catch (markErr) {
        process.stderr.write(`[watcher] could not mark [${label}] running after unconfirmed send: ${markErr.message}\n`);
      }
      return { outcome: 'dispatched', claim: attempt };
    }

    // Fallback: the send was refused (no session, or a typed gateway
    // refusal), so nothing reached the old session: start a fresh one, but
    // only on the attempt claimed above. A row that completed, failed anew or
    // was replaced (a pending adoption, another run) while the send waited is
    // not taken over by a --force-retry spawn.
    try {
      const entry = loadLabels()[label];
      if (!isClaimedRetryableError(entry, attempt)) {
        process.stderr.write(`[watcher] [${label}] changed during the refused send; not starting a fresh session\n`);
        return { outcome: 'skipped', claim: attempt };
      }
      const continuationMsg = `[Auto-retry after 529 overload] This is a retry of a previous task that failed due to API overload. Please continue the task from the beginning.`;

      // Build enqueue args from original label data
      const enqueueArgs = [
        INDEX_PATH, 'enqueue',
        '--label', label,
        '--message', continuationMsg,
        '--mode', 'fresh',
        '--spawn-via', 'gateway',
        // The 529 retry is the designed takeover of a row the recovery paths
        // already classified as failed: an explicit --force-retry bypasses the
        // fresh in-flight guard without wedging behind a half-alive row.
        '--force-retry',
        // ...but only while the label is still the claimed error: enqueue
        // checks this under the lock that reserves the fresh spawn, so an
        // enqueue or adopt that replaces the label after the check above is
        // not overwritten (exit RETRY_EXPECTATION_MISMATCH_EXIT_CODE).
        // `attempt` is the claimedRetryState snapshot, the shape enqueue takes.
        '--expect-retry', JSON.stringify(attempt),
      ];
      if (entry?.model) enqueueArgs.push('--model', entry.model);
      if (entry?.thinking) enqueueArgs.push('--thinking', entry.thinking);
      if (entry?.origin) enqueueArgs.push('--origin', entry.origin);
      if (entry?.sourceContext) enqueueArgs.push('--source-context', JSON.stringify(entry.sourceContext));
      if (entry?.deliverTo) {
        enqueueArgs.push('--deliver-to', entry.deliverTo);
        if (entry?.deliveryMode) enqueueArgs.push('--delivery-mode', entry.deliveryMode);
        if (entry?.deliverChannel) enqueueArgs.push('--deliver-channel', entry.deliverChannel);
      }

      execFileSync(process.execPath, enqueueArgs, {
        encoding: 'utf-8',
        timeout: 30000,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      process.stderr.write(`[watcher] respawned [${label}] via fresh enqueue (fallback)\n`);
      return { outcome: 'dispatched', claim: attempt };
    } catch (err2) {
      if (err2?.status === RETRY_EXPECTATION_MISMATCH_EXIT_CODE && !err2?.signal) {
        process.stderr.write(`[watcher] [${label}] changed before the fresh session was reserved; not starting a fresh session\n`);
        return { outcome: 'skipped', claim: attempt };
      }
      process.stderr.write(`[watcher] respawn fallback also failed: ${err2.message}\n`);
      return { outcome: 'failed', claim: attempt };
    }
  }
}

/**
 * Re-enqueue a label after a gateway-restart kill.
 * Always uses fresh mode since the original session is gone (the gateway restart
 * wiped it). Resets label status to 'running' on success so the watcher can
 * continue polling the new session.
 */
function respawnAfterGwRestart(label) {
  try {
    const labels = loadLabels();
    const entry = labels[label];
    if (!entry) throw new Error(`label "${label}" not found`);

    const continuationMsg =
      `[Auto-retry after gateway restart] Previous run was killed by gateway restart. ` +
      `Resume from the beginning.`;

    const enqueueArgs = [
      INDEX_PATH, 'enqueue',
      '--label', label,
      '--message', continuationMsg,
      '--mode', 'fresh',
      '--spawn-via', 'gateway',
      // The original session is gone (gateway restart wiped it); this is the
      // designed takeover and must pass the fresh in-flight guard.
      '--force-retry',
    ];
    if (entry?.model) enqueueArgs.push('--model', entry.model);
    if (entry?.thinking) enqueueArgs.push('--thinking', entry.thinking);
    if (entry?.origin) enqueueArgs.push('--origin', entry.origin);
    if (entry?.sourceContext) enqueueArgs.push('--source-context', JSON.stringify(entry.sourceContext));
    if (entry?.deliverTo) {
      enqueueArgs.push('--deliver-to', entry.deliverTo);
      if (entry?.deliveryMode) enqueueArgs.push('--delivery-mode', entry.deliveryMode);
      if (entry?.deliverChannel) enqueueArgs.push('--deliver-channel', entry.deliverChannel);
    }

    execFileSync(process.execPath, enqueueArgs, {
      encoding: 'utf-8',
      timeout: 30000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    // enqueue sets the label to 'running' with a new sessionKey -- also reset
    // error field. Best-effort: the fresh session is already enqueued, so a
    // failed save here must not be reported as a failed respawn.
    try {
      updateExistingLabel(label, (entry) => {
        entry.error = null;
      });
    } catch (resetErr) {
      process.stderr.write(`[watcher] could not clear the error of [${label}] after the gateway-restart respawn: ${resetErr.message}\n`);
    }

    process.stderr.write(`[watcher] respawned [${label}] via fresh enqueue after gateway restart\n`);
    return true;
  } catch (err) {
    process.stderr.write(`[watcher] respawn after gw restart failed: ${err.message}\n`);
    return false;
  }
}

// -- Gateway Steer & Kill -------------------------------------

/**
 * Send a steer message into a running session via gateway API (sync).
 */
function steerSession(sessionKey, message) {
  try {
    sessionKey = assertValidSessionKey(sessionKey, 'watcher steer sessionKey');
  } catch (error) {
    process.stderr.write(`[watcher] steer refused unsafe session metadata: ${error.message}\n`);
    return false;
  }
  if (!GW_TOKEN) {
    process.stderr.write(`[watcher] steer skipped: no gateway token\n`);
    return false;
  }
  // Not gatewayCall(): that wrapper turns every failure into null, which made
  // a refused or timed-out steer look delivered.
  return steerSessionViaGateway(sessionKey, message, {
    gatewayToken: GW_TOKEN,
    log: (line) => process.stderr.write(`[watcher] ${line}\n`),
  });
}

/**
 * Kill a session via gateway subagents API (sync).
 */
function killSession(sessionKey) {
  try {
    sessionKey = assertValidSessionKey(sessionKey, 'watcher kill sessionKey');
  } catch (error) {
    process.stderr.write(`[watcher] kill refused unsafe session metadata: ${error.message}\n`);
    return false;
  }
  if (!GW_TOKEN) {
    process.stderr.write(`[watcher] kill skipped: no gateway token\n`);
    return false;
  }
  return killSessionViaGateway(sessionKey, {
    gatewayToken: GW_TOKEN,
    log: (line) => process.stderr.write(`[watcher] ${line}\n`),
  });
}

/**
 * Read the current OpenClaw SQLite session store, with legacy JSON fallback.
 *
 * @param {string} agent - Agent ID (default: 'main')
 * @param {string|null} [sessionKey] - Only this session is needed: keyed read
 * @returns {Object|null} - Sessions store object, or null on read error
 */
function readSessionsStore(agent = 'main', sessionKey = null) {
  try {
    const snapshot = readOpenClawSessionStore(agent, {
      env: process.env,
      homeDir: HOME_DIR,
      ...(sessionKey ? { sessionKey } : {}),
    });
    if (snapshot.entries) return snapshot.entries;
    if (snapshot.error && !snapshot.error?.code) {
      process.stderr.write(`[watcher] session store unavailable: ${snapshot.error.message}\n`);
    }
    return null;
  } catch (error) {
    process.stderr.write(`[watcher] refusing unsafe sessions store path: ${error.message}\n`);
    return null;
  }
}

/**
 * Get the latest transcript activity timestamp in milliseconds.
 *
 * Current OpenClaw exposes transcript freshness through SQLite; older versions
 * fall back to the JSONL file mtime. Use this as an activity signal when token
 * counters and session-entry timestamps are flat.
 *
 * Fix rationale: for spawned subagent sessions, OpenClaw may not refresh
 * totalTokens or session-entry timestamps during active turns. Transcript
 * activity advances on model/tool events, making it a much more reliable
 * liveness signal. Without this, the watcher hits FLAT_WINDOW_MS mid-turn and
 * marks the session done prematurely, causing zombie sessions with no delivery.
 *
 * @param {string} sessionId - Internal session UUID from the local session entry
 * @param {string} agentDir - Agent directory (default: 'main')
 * @returns {number|null} mtimeMs if file exists, null otherwise
 */
function getSessionJsonlMtime(sessionId, agentDir = 'main') {
  if (!sessionId) return null;
  try {
    return readOpenClawTranscriptTail(agentDir, sessionId, {
      env: process.env,
      homeDir: HOME_DIR,
      limit: 1,
    }).updatedAtMs;
  } catch (error) {
    if (!error?.code) {
      process.stderr.write(`[watcher] refusing unsafe session transcript path: ${error.message}\n`);
    }
    return null;
  }
}


/**
 * Read the last N non-empty lines from a session's JSONL file and return them
 * as parsed objects. Returns null if file doesn't exist or is unreadable.
 *
 * @param {string} sessionId - Internal session UUID
 * @param {string} agentDir - Agent directory (default: 'main')
 * @param {number} n - Number of lines to read from end (default: 3)
 * @returns {Array|null} parsed JSON objects, or null
 */
function readJsonlLastLines(sessionId, agentDir = 'main', n = 3) {
  if (!sessionId) return null;
  try {
    const transcript = readOpenClawTranscriptTail(agentDir, sessionId, {
      env: process.env,
      homeDir: HOME_DIR,
      limit: n,
    });
    return projectOpenClawTranscriptEntries(transcript.events);
  } catch (error) {
    if (!error?.code) {
      process.stderr.write(`[watcher] refusing unsafe session transcript path: ${error.message}\n`);
    }
    return null;
  }
}

function readJsonlTailEntries(sessionId, agentDir = 'main', n = 200) {
  return readJsonlLastLines(sessionId, agentDir, n);
}

// With `notBeforeMs` (the current 529 retry attempt) only a reply dated at or
// after it counts; see extractTerminalAssistantReplyFromEntries.
function getSessionTerminalReply(sessionId, agentDir = 'main', notBeforeMs = 0) {
  const entries = readJsonlTailEntries(sessionId, agentDir, 200);
  return extractTerminalAssistantReplyFromEntries(entries, { notBeforeMs });
}

function formatDiagnosticSnippet(reply) {
  if (!reply || typeof reply !== 'string') return '';
  const normalized = reply.trim();
  if (!normalized) return '';

  const maxLen = 1200;
  const clipped = normalized.length > maxLen
    ? normalized.slice(0, maxLen) + '\n\n..[truncated]'
    : normalized;

  return `\n\nLast assistant report observed:\n${clipped}`;
}

function entryArtifactEvidenceReason(entry) {
  if (!entry || typeof entry !== 'object') return null;

  if (entry.role === 'toolResult' && entry.isError !== true) {
    return 'successful tool result observed in JSONL';
  }
  if (entry.type === 'tool_result' && entry.isError !== true) {
    return 'successful tool result observed in JSONL';
  }

  const payload = entry.payload || {};
  if (payload.type === 'patch_apply_end' && payload.success === true) {
    return 'successful patch/tool event observed in JSONL';
  }
  if (payload.type === 'function_call_output') {
    return 'completed tool output observed in JSONL';
  }
  if (payload.type === 'custom_tool_call' && payload.status === 'completed') {
    return `completed tool call observed in JSONL${payload.name ? ` (${payload.name})` : ''}`;
  }
  if (payload.type === 'custom_tool_call_output') {
    const output = typeof payload.output === 'string' ? payload.output : '';
    if (!/aborted by user/i.test(output)) return 'completed tool output observed in JSONL';
  }

  if (Array.isArray(entry.content)) {
    const toolResult = entry.content.find(part => part?.type === 'tool_result' || part?.type === 'toolResult');
    if (toolResult && toolResult.isError !== true) return 'successful tool result observed in JSONL';
  }

  return null;
}

function getJsonlArtifactEvidenceFromEntries(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const reason = entryArtifactEvidenceReason(entries[i]);
    if (reason) return { found: true, reason };
  }

  return null;
}

/**
 * Check if a session is currently mid-turn by inspecting its JSONL tail.
 * Returns a reason string if mid-turn is detected, null if safe to proceed.
 *
 * Mid-turn signals:
 *   - Last entry is role=assistant with content containing type=tool_use
 *     -> assistant dispatched a tool call, tool hasn't returned yet
 *   - Last entry is role=user with content containing type=tool_result
 *     -> tool result just delivered, assistant hasn't replied yet
 *   - JSONL modified within FLAT_WINDOW_MS (combined with above)
 *
 * Safe signals (return null):
 *   - JSONL doesn't exist or hasn't been modified in >FLAT_WINDOW_MS
 *   - Last assistant entry has type=text only (complete reply)
 *
 * @param {string} sessionId - Internal session UUID
 * @param {string} agentDir - Agent directory (default: 'main')
 * @returns {string|null} reason string if mid-turn, null if safe to proceed
 */
function getJsonlMidTurnReason(sessionId, agentDir = 'main') {
  if (!sessionId) return null;
  const mtimeMs = getSessionJsonlMtime(sessionId, agentDir);
  if (mtimeMs === null) return null;

  // If JSONL hasn't been modified in >FLAT_WINDOW_MS, session isn't actively running
  if (Date.now() - mtimeMs > FLAT_WINDOW_MS) {
    return null;
  }

  const lastLines = readJsonlLastLines(sessionId, agentDir, 3);
  if (!lastLines || lastLines.length === 0) return null;

  const last = lastLines[lastLines.length - 1];

  // Check last entry: role=assistant with tool_use in content array
  // (assistant dispatched a tool call, awaiting tool result)
  if (last?.role === 'assistant') {
    const content = Array.isArray(last.content) ? last.content : [];
    const hasToolUse = content.some(c => c?.type === 'tool_use');
    if (hasToolUse) {
      const toolName = content.find(c => c?.type === 'tool_use')?.name || 'unknown';
      return `last assistant entry has tool_use (${toolName}) -- awaiting tool result`;
    }
    // Top-level type=tool_use (non-array content format)
    if (last.type === 'tool_use') {
      return `last entry is tool_use (${last.name || 'unknown'}) -- awaiting tool result`;
    }
  }

  // Check last entry: role=user with tool_result in content
  // (tool result just delivered, assistant hasn't replied yet)
  if (last?.role === 'user') {
    const content = Array.isArray(last.content) ? last.content : [];
    if (content.some(c => c?.type === 'tool_result')) {
      return 'last entry is tool_result (tool executed, awaiting assistant reply)';
    }
  }

  // Top-level type=tool_result (alternative format)
  if (last?.type === 'tool_result') {
    return 'last entry is tool_result (tool executed, awaiting assistant reply)';
  }

  return null; // Last assistant entry appears to be a complete text reply -- safe to proceed
}

/**
 * Check the JSONL tail for a pending tool handoff without requiring recent
 * file activity. Long-running tool calls can leave the transcript flat for
 * minutes, so stale mtime alone is not enough to declare the agent stuck.
 *
 * @param {string} sessionId - Internal session UUID
 * @param {string} agentDir - Agent directory (default: 'main')
 * @returns {string|null} reason string if a tool handoff appears pending
 */
function getJsonlPendingToolReason(sessionId, agentDir = 'main') {
  const lastLines = readJsonlLastLines(sessionId, agentDir, 3);
  if (!lastLines || lastLines.length === 0) return null;

  const last = lastLines[lastLines.length - 1];

  if (last?.role === 'assistant') {
    const content = Array.isArray(last.content) ? last.content : [];
    const toolUse = content.find(c => c?.type === 'tool_use');
    if (toolUse) {
      return `last assistant entry has tool_use (${toolUse.name || 'unknown'}) -- awaiting tool result`;
    }
    if (last.type === 'tool_use') {
      return `last entry is tool_use (${last.name || 'unknown'}) -- awaiting tool result`;
    }
  }

  if (last?.role === 'user') {
    const content = Array.isArray(last.content) ? last.content : [];
    if (content.some(c => c?.type === 'tool_result')) {
      return 'last entry is tool_result (tool executed, awaiting assistant reply)';
    }
  }

  if (last?.type === 'tool_result') {
    return 'last entry is tool_result (tool executed, awaiting assistant reply)';
  }

  return null;
}

function parseTimestampMs(value) {
  if (!value) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Detect an agent session that has stopped making progress even though the
 * watcher process itself is still alive and writing lastPing.
 *
 * This closes the failure mode where OpenClaw's Codex app-server retires a
 * timed-out turn, but dispatch status keeps reporting "running" because the
 * delivery watcher is still polling.
 */
function getRunningSessionStallReason(status, thresholdMs) {
  if (!status?.sessionKey) return null;

  const sessionAgent = agentFromSessionKey(status.sessionKey);
  const entry = getSessionStoreEntry(status.sessionKey);
  if (!entry) return null;

  const sessionId = entry.sessionId || null;
  const now = Date.now();
  const activityTimes = [
    parseTimestampMs(entry.updatedAt),
    parseTimestampMs(entry.lastActivityAt),
    parseTimestampMs(entry.sessionStartedAt),
    parseTimestampMs(entry.startedAt),
  ].filter(t => typeof t === 'number');

  const jsonlMtime = sessionId ? getSessionJsonlMtime(sessionId, sessionAgent) : null;
  if (typeof jsonlMtime === 'number') activityTimes.push(jsonlMtime);
  // The current 529 retry send is activity until the continuation writes.
  const retryBoundMs = currentRetryBoundMs(status);
  if (retryBoundMs > 0) activityTimes.push(retryBoundMs);

  if (typeof status?.liveness?.ageMs === 'number' && status.liveness.ageMs < thresholdMs) {
    return null;
  }

  const lastActivityMs = activityTimes.length ? Math.max(...activityTimes) : null;
  if (lastActivityMs !== null && now - lastActivityMs < thresholdMs) {
    return null;
  }

  const pendingToolReason = sessionId ? getJsonlPendingToolReason(sessionId, sessionAgent) : null;
  if (pendingToolReason) {
    process.stderr.write(
      `[watcher] ${status.label || 'session'} stale telemetry but pending tool handoff detected: ${pendingToolReason}\n`
    );
    return null;
  }

  const idleMinutes = lastActivityMs === null
    ? Math.ceil(thresholdMs / 60000)
    : Math.max(1, Math.floor((now - lastActivityMs) / 60000));
  return (
    `agent session stalled: no session/jsonl activity for ~${idleMinutes}min ` +
    `while delivery watcher remained alive; likely app-server turn retired or stopped producing events`
  );
}

function getSessionJsonlEntriesFromStatus(status, maxLines = 200) {
  if (!status?.sessionKey) return null;

  const sessionAgent = agentFromSessionKey(status.sessionKey);
  const entry = getSessionStoreEntry(status.sessionKey);
  const sessionId = entry?.sessionId || status?.liveness?.sessionId || null;
  return sessionId ? readJsonlTailEntries(sessionId, sessionAgent, maxLines) : null;
}

/** The current 529 retry attempt of the watched label (see retryAttemptBoundMs). */
function currentRetryBoundMs(status) {
  return retryAttemptBoundMs(getLabelEntry(status?.label || label));
}

function getSessionTurnAbortReason(status) {
  // An abort from before the current 529 retry ended the retried attempt, not
  // the continuation sent into the same session.
  const notBeforeMs = currentRetryBoundMs(status);
  let transcriptUpdatedAtMs = null;
  if (notBeforeMs > 0 && status?.sessionKey) {
    const sessionId = getSessionStoreEntry(status.sessionKey)?.sessionId || status?.liveness?.sessionId || null;
    transcriptUpdatedAtMs = getSessionJsonlMtime(sessionId, agentFromSessionKey(status.sessionKey));
  }
  return getJsonlTurnAbortReason(getSessionJsonlEntriesFromStatus(status, 80), {
    notBeforeMs,
    transcriptUpdatedAtMs,
  });
}

function getSessionArtifactEvidence(status) {
  return getJsonlArtifactEvidenceFromEntries(getSessionJsonlEntriesFromStatus(status, 200));
}

function getInterruptedArtifactEvidence(result, status, verify = null) {
  if (verify?.configured && verify.ok) {
    return { found: true, reason: `verify-cmd passed (${verify.command || 'configured verification'})` };
  }
  if (result?.artifactEvidence?.found) return result.artifactEvidence;
  if (status?.artifactEvidence?.found) return status.artifactEvidence;
  return getSessionArtifactEvidence(status);
}

/**
 * Read the last assistant entry's stop_reason from the session JSONL.
 * Returns the stop_reason string (e.g. 'end_turn', 'tool_use') or null if unavailable.
 *
 * Uses readJsonlLastLines with n=10 to scan enough history to find the last
 * assistant message even if several tool_result entries follow it.
 *
 * @param {string} sessionId - Internal session UUID
 * @param {string} agentDir - Agent directory (default: 'main')
 * @returns {string|null} stop_reason string or null
 */
function getSessionStopReason(sessionId, agentDir = 'main') {
  const lastLines = readJsonlLastLines(sessionId, agentDir, 10);
  if (!lastLines) return null;
  // Walk backwards to find last role=assistant entry
  for (let i = lastLines.length - 1; i >= 0; i--) {
    const entry = lastLines[i];
    if (entry?.role === 'assistant') {
      return entry?.stop_reason ?? null;
    }
  }
  return null;
}

/**
 * Returns true if the session has cleanly finished with stop_reason=end_turn.
 * Requires:
 *   - stop_reason === 'end_turn' on the last assistant entry
 *   - getJsonlMidTurnReason() returns null (no in-flight tool calls or pending results)
 *
 * Used for Path 2a early delivery: skip FLAT_WINDOW_MS wait when session is
 * verifiably done via JSONL stop_reason signal.
 *
 * @param {string} sessionId - Internal session UUID
 * @param {string} agentDir - Agent directory (default: 'main')
 * @returns {boolean}
 */
function isSessionCleanlyFinished(sessionId, agentDir = 'main') {
  if (getJsonlMidTurnReason(sessionId, agentDir) !== null) return false;
  const stopReason = getSessionStopReason(sessionId, agentDir);
  return stopReason === 'end_turn';
}

// Outcomes of the label mark helpers below. A terminal outcome is reported
// (stdout, a failing exit code) only once the ledger holds it: MARK_RECORDED.
// Anything else keeps the watcher monitoring (see deferTerminalOutcome).
const MARK_RECORDED = 'recorded';
// Another retry path holds a live 529 claim on the row: nothing was written,
// and the continuation it is sending is still to be reconciled.
const MARK_BLOCKED = 'blocked';
// The ledger could not be saved: nothing reached disk.
const MARK_FAILED = 'failed';
// The label is no longer the row the reply was selected from (another run or
// retry attempt, or a new outcome): nothing was written.
const MARK_CHANGED = 'changed';

// -- The row a terminal reply is selected from --------------------------------
//
// The watcher picks the reply it delivers (from status, the transcript or
// `result`) from what it read at the start of a poll, and records done only
// after `result` and the verify command return. A 529 retry claimed in
// between (529-recovery sending a continuation for a failure recorded after
// the read) owns the row: writing done over it would bump the outcome
// revision, so the sender could not reconcile its continuation, and the
// previous attempt's reply would be delivered while the continuation runs.
// So every status read that can lead to a delivery also snapshots the label
// row (retryExpectation: run, retry attempt, status, error, outcome revision),
// and the done write, with the recovery-counter resets it carries, happens only
// while the row is still that one and no other retry path holds a live claim.
// The same holds for every error or interrupted mark the watcher reports from
// what it read: none lands on a row that moved on since, and none is reported
// over a done recorded since (the agent's own done while `result` or the
// verify command ran), which the next poll delivers instead.
//
// The snapshot comes with the status response itself (`retryExpectation`, of
// the very row the response describes): a ledger read made after `status`
// returns can already belong to a replacement run.

/**
 * A reply selection that cannot be tied to the row `status` inspected (the
 * read failed, the label was not found, the response's snapshot is malformed,
 * or the ledger row read in its absence belongs to another run). Every write
 * fenced on it is refused as MARK_CHANGED, so the watcher stays pending.
 */
const UNTIED_REPLY_SELECTION = Object.freeze({ untied: true });

let replySelection = null;

/** True for a well-formed retryExpectation snapshot (as `status` returns it). */
function isRetryExpectationSnapshot(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && Boolean(value.attempt) && typeof value.attempt === 'object' && !Array.isArray(value.attempt);
}

/**
 * The reply selection for a status response: the snapshot it returns of the
 * row it inspected. A response without that field (an index that predates it)
 * falls back to reading the ledger now, unless that row is visibly another
 * run than the one the response reports (its session key or run id differs).
 */
function replySelectionFromStatus(label, status) {
  if (!status || typeof status !== 'object' || status.ok === false || status.found === false) {
    return UNTIED_REPLY_SELECTION;
  }
  if (Object.hasOwn(status, 'retryExpectation')) {
    return isRetryExpectationSnapshot(status.retryExpectation) ? status.retryExpectation : UNTIED_REPLY_SELECTION;
  }
  const entry = getLabelEntry(label);
  if (!entry) return UNTIED_REPLY_SELECTION;
  for (const field of ['sessionKey', 'runId']) {
    if (Object.hasOwn(status, field) && (status[field] ?? null) !== (entry[field] ?? null)) {
      return UNTIED_REPLY_SELECTION;
    }
  }
  return retryExpectation(entry);
}

/**
 * Read the label's status and record the snapshot of the label row a reply
 * would be selected from (see above). Returns the status.
 */
function readStatusForReply(label) {
  // A read that throws leaves no stale snapshot of an earlier read behind.
  replySelection = UNTIED_REPLY_SELECTION;
  const status = dispatch('status', ['--label', label]);
  replySelection = replySelectionFromStatus(label, status);
  return status;
}

/**
 * True while `entry` is still the row `selected` describes (a reply selection,
 * see readStatusForReply). No selection means the write is not fenced.
 */
function isSelectedRow(entry, selected) {
  if (!selected) return true;
  if (selected === UNTIED_REPLY_SELECTION) return false;
  return matchesRetryExpectation(entry, selected);
}

/**
 * For a row that already records done: true while it is the done outcome the
 * reply was selected from, the same run and retry attempt at the same outcome
 * revision. A done recorded after the selection (by another attempt, or by
 * cmdDone with a newer summary or completion) holds a newer reply.
 */
function isSelectedDoneOutcome(entry, selected) {
  if (!selected) return true;
  if (selected === UNTIED_REPLY_SELECTION) return false;
  if (!isSameRetryAttempt(entry, selected.attempt)) return false;
  const revision = Number.isInteger(selected.outcomeRevision) ? selected.outcomeRevision : 0;
  return terminalOutcomeRevision(entry) === revision;
}

// Counters of transient recovery (529 retries, gateway-restart and interrupted
// redispatches) that an authoritative successful completion clears.
const RECOVERY_COUNTER_FIELDS = Object.freeze(['retryCount', 'gwRestartRetryCount', 'interruptRetryCount']);

/** Zero the row's recovery counters; returns what was cleared, for the log. */
function clearRecoveryCounters(entry) {
  const cleared = [];
  for (const field of RECOVERY_COUNTER_FIELDS) {
    if ((entry[field] || 0) > 0) {
      cleared.push(`${field}=${entry[field]}`);
      entry[field] = 0;
    }
  }
  return cleared;
}

/**
 * Update labels.json to mark the watched label as done (atomic write), and
 * clear its recovery counters in the same write. Called before exit to ensure
 * labels.json is reconciled even if sync fails.
 *
 * `selected` is the snapshot of the row the reply was selected from (see
 * readStatusForReply). The write happens only while the row is still that
 * one and no other retry path holds a live 529 claim on it; a row that already
 * records done counts as recorded only while it is the done outcome the reply
 * was selected from: the same run and attempt at the same outcome revision (a
 * later attempt's done, or a newer summary or completion cmdDone recorded
 * meanwhile, holds a newer reply, which another poll selects).
 *
 * Returns { outcome, recorded }: outcome is MARK_RECORDED, MARK_BLOCKED (a
 * live claim), MARK_CHANGED (the row moved on) or MARK_FAILED (the save did
 * not reach disk), and recorded a copy of the done row as written (null when
 * nothing is recorded, or the label is gone).
 */
function markLabelDone(label, summary, selected = null) {
  let outcome = MARK_RECORDED;
  let recorded = null;
  let cleared = [];
  try {
    updateExistingLabel(label, (entry) => {
      if (entry.status === 'done') {
        if (!isSelectedDoneOutcome(entry, selected)) {
          outcome = MARK_CHANGED;
          return false;
        }
        cleared = clearRecoveryCounters(entry);
        recorded = { ...entry };
        return cleared.length > 0;
      }
      if (claimedByAnotherRetry(label, entry)) {
        outcome = MARK_BLOCKED;
        return false;
      }
      if (!isSelectedRow(entry, selected)) {
        outcome = MARK_CHANGED;
        return false;
      }
      cleared = clearRecoveryCounters(entry);
      entry.status = 'done';
      entry.summary = summary || entry.summary || null;
      noteTerminalOutcome(entry);
      recorded = { ...entry };
    });
  } catch (e) {
    process.stderr.write(`[watcher] markLabelDone failed: ${e.message}\n`);
    return { outcome: MARK_FAILED, recorded: null };
  }
  if (outcome === MARK_CHANGED) {
    process.stderr.write(`[watcher] [${label}] changed since its reply was selected; not recording done over it\n`);
  }
  if (outcome === MARK_RECORDED && cleared.length > 0) {
    process.stderr.write(`[watcher] [${label}] completed; reset ${cleared.join(', ')}\n`);
  }
  return { outcome, recorded };
}

/**
 * Record completion-delivery bookkeeping (completionDeliveredAt and `fields`)
 * on the done outcome `recorded` (markLabelDone's row), only while the label
 * still holds it: the same run and attempt, done at the same outcome
 * revision. A replacement run or a newer outcome keeps what it holds.
 * Returns MARK_RECORDED when written, MARK_CHANGED when the row moved on and
 * MARK_FAILED when the save did not reach disk.
 */
function recordCompletionDeliveredAt(label, recorded, fields = {}) {
  let outcome = MARK_CHANGED;
  try {
    updateExistingLabel(label, (entry) => {
      if (recorded && (
        entry.status !== 'done'
        || !isSameRetryAttempt(entry, retryAttemptIdentity(recorded))
        || terminalOutcomeRevision(entry) !== terminalOutcomeRevision(recorded)
      )) return false;
      entry.completionDeliveredAt = new Date().toISOString();
      Object.assign(entry, fields);
      outcome = MARK_RECORDED;
    });
  } catch (e) {
    process.stderr.write(`[watcher] could not record the completion delivery of [${label}]: ${e.message}\n`);
    return MARK_FAILED;
  }
  return outcome;
}

/**
 * True (and logged) when another retry path holds a live in-flight 529 claim
 * on `entry`, read under the labels lock. Every error or interrupted mark this
 * watcher writes comes from something it observed earlier (a status poll, a
 * stall, a timeout); a claim made since then owns the row until its
 * continuation is reconciled, and a new outcome written over it would bump the
 * outcome revision and leave that continuation unreconciled. The mark is
 * skipped instead, as the false spawn-failure recovery in index.mjs does. A
 * claim this watcher made itself does not block its own marks.
 */
function claimedByAnotherRetry(label, entry) {
  const claim = activeRetryInFlight(entry);
  if (!claim || claim.owner === WATCHER_RETRY_CLAIM_OWNER) return false;
  process.stderr.write(
    `[watcher] [${label}] holds a live 529 retry claim (${claim.owner || 'unknown owner'}); not recording an outcome over it\n`
  );
  return true;
}

/**
 * True (and logged) when `entry` records a done outcome that `selected` (the
 * row a failure or interruption was observed on) does not describe: the agent's
 * own done (cmdDone), or another attempt's, landed while the watcher read the
 * result or ran the verify command. That completion is newer than what the
 * watcher observed, so no failure is reported over it; the next poll selects
 * it and delivers it. Without a selection the done row is taken as is.
 */
function doneSinceSelection(label, entry, selected) {
  if (isSelectedDoneOutcome(entry, selected)) return false;
  process.stderr.write(`[watcher] [${label}] recorded done since it was read; not reporting a failure over it\n`);
  return true;
}

/**
 * Update labels.json to mark the watched label as 'error' (best-effort, atomic write).
 * Used instead of markLabelDone for sessions that did NOT complete
 * successfully: gateway-restart-kill, timeout with no result, spawn failure.
 * This ensures the scheduler run status reflects the true failure outcome.
 * A label that already records this very error (a watcher re-reporting the
 * status it just read, e.g. on SIGTERM) is left as is: writing it again would
 * bump the outcome revision and invalidate a live 529 retry claim without any
 * new failure, so the sender could not reconcile its continuation. For the
 * same reason a row another retry path claimed is left alone (see
 * claimedByAnotherRetry), even one that already reads as this error.
 *
 * Returns MARK_RECORDED when the ledger holds a terminal outcome for the label
 * (written now, already recorded, or the done outcome `selected` describes),
 * MARK_BLOCKED when another retry path holds a live claim on it, MARK_CHANGED
 * when `selected` is given and the row is no longer that one (a done recorded
 * after the selection included: see doneSinceSelection) or `shouldMark` refuses
 * the row, and MARK_FAILED when the write did not reach disk. Only
 * MARK_RECORDED may be reported as terminal. `shouldMark` can only narrow the
 * rules above, never lift them.
 */
function markLabelError(label, errorSummary, selected = null, shouldMark = () => true) {
  const error = errorSummary || 'failed without result';
  let outcome = MARK_RECORDED;
  try {
    updateExistingLabel(label, (entry) => {
      if (entry.status === 'done') {
        if (doneSinceSelection(label, entry, selected) || !shouldMark(entry)) outcome = MARK_CHANGED;
        return false;
      }
      if (claimedByAnotherRetry(label, entry)) {
        outcome = MARK_BLOCKED;
        return false;
      }
      // With `selected` (the snapshot of the status read this failure was
      // observed with): only on that row, as markLabelDone.
      if (!isSelectedRow(entry, selected) || !shouldMark(entry)) {
        outcome = MARK_CHANGED;
        return false;
      }
      if (recordsTerminalOutcome(entry, 'error', { error })) return false;
      entry.status = 'error';
      entry.error = error;
      entry.summary = error;
      noteTerminalOutcome(entry);
    });
  } catch (e) {
    process.stderr.write(`[watcher] markLabelError failed: ${e.message}\n`);
    return MARK_FAILED;
  }
  return outcome;
}

/** As markLabelError, for an interrupted outcome; returns the same outcomes. */
function markLabelInterrupted(label, summary, selected = null) {
  const interruptedSummary = summary || 'interrupted before clean completion';
  let outcome = MARK_RECORDED;
  try {
    updateExistingLabel(label, (entry) => {
      if (entry.status === 'done') {
        if (doneSinceSelection(label, entry, selected)) outcome = MARK_CHANGED;
        return false;
      }
      if (claimedByAnotherRetry(label, entry)) {
        outcome = MARK_BLOCKED;
        return false;
      }
      if (!isSelectedRow(entry, selected)) {
        outcome = MARK_CHANGED;
        return false;
      }
      // Already recorded: no new outcome (see markLabelError).
      if (recordsTerminalOutcome(entry, 'interrupted', { summary: interruptedSummary, error: null })) return false;
      entry.status = 'interrupted';
      entry.summary = interruptedSummary;
      delete entry.error;
      noteTerminalOutcome(entry);
    });
  } catch (e) {
    process.stderr.write(`[watcher] markLabelInterrupted failed: ${e.message}\n`);
    return MARK_FAILED;
  }
  return outcome;
}

// How a terminal outcome that was not recorded is deferred. 'exit' (once
// mode, and everywhere outside the polling loop) ends the run as a pending
// tick: empty stdout, WATCHER_PENDING on stderr, exit 0, so the completion
// watcher job is not finalized while the label is still being retried or its
// write is still to land. 'return' (inside the polling loop) hands control
// back to the loop, which polls again.
let terminalDeferral = 'exit';

/**
 * Keep monitoring instead of reporting a terminal outcome the ledger does not
 * hold (`markOutcome` is MARK_BLOCKED, MARK_CHANGED or MARK_FAILED). Exits as pending, or,
 * inside the polling loop, returns false for the caller to poll again.
 */
function deferTerminalOutcome(label, markOutcome, reasonOverride = null) {
  const reason = reasonOverride || (markOutcome === MARK_BLOCKED
    ? 'another 529 retry holds the label; terminal outcome not recorded'
    : markOutcome === MARK_CHANGED
      ? 'label changed since the reply was selected; terminal outcome not recorded'
      : 'terminal outcome could not be saved to labels.json');
  if (terminalDeferral === 'return') {
    process.stderr.write(`[watcher] [${label}] ${reason}; not reporting it\n`);
    return false;
  }
  markWatcherPending(label, reason);
  return false;
}

function getLabelEntry(label) {
  try {
    const labels = loadLabels();
    return labels[label] || null;
  } catch (err) {
    process.stderr.write(`[watcher] label load failed for ${label}: ${err.message}\n`);
    return null;
  }
}

function runVerifyCmd(label, entry) {
  if (!entry?.verifyCmd) return { configured: false, ok: false };

  process.stderr.write(`[watcher] running verify-cmd for ${label}: ${entry.verifyCmd}\n`);
  // Own process group with a group kill on timeout: a timed-out `npm test`
  // or `pytest` must not outlive the watcher (review D6).
  const result = runVerifyCommand(entry.verifyCmd, { timeoutMs: 60000 });
  if (result.ok) {
    process.stderr.write(`[watcher] verify-cmd passed for ${label}\n`);
    return { configured: true, ok: true, command: entry.verifyCmd };
  }
  const stderr = result.stderr.trim() || result.error?.message || '';
  const message = stderr || `exit code ${result.status ?? 1}`;
  process.stderr.write(`[watcher] verify-cmd failed: ${message}\n`);
  return { configured: true, ok: false, message, command: entry.verifyCmd };
}

let exitZeroOnTerminal = false;

/**
 * Format and output the delivery message, then exit 0.
 * Also marks the label as done in labels.json before exiting.
 *
 * If the label has a verifyCmd stored, it is run first.
 * If the verify command exits non-zero, the job is marked as error and
 * an alert is written to stdout (delivery target receives the failure notice).
 *
 * Every outcome is reported only once the ledger holds it: when the done or
 * error mark is blocked by another retry path's live claim, finds the label
 * changed since the reply was selected (readStatusForReply) or is not saved,
 * nothing is reported (see deferTerminalOutcome); inside the polling loop it
 * then returns false and the loop polls again. It never returns otherwise.
 */
function deliverResult(label, lastReply, fallbackSummary, completionPayload = null) {
  // -- verify-cmd check -----------------------------------------------------
  // Run the stored verify-cmd (if any) before declaring the job done.
  // A non-zero exit flips the job to error state and sends an alert instead.
  const entry = getLabelEntry(label);
  // The row the reply was selected from: the snapshot taken with the status
  // read that led here (falls back to this read).
  const selected = replySelection ?? (entry ? retryExpectation(entry) : null);
  const verify = runVerifyCmd(label, entry);
  if (verify.configured && !verify.ok) {
    const errMsg = `verify-cmd failed: ${verify.message || 'non-zero exit'}`;
    const verifyMark = markLabelError(label, errMsg, selected);
    if (verifyMark !== MARK_RECORDED) return deferTerminalOutcome(label, verifyMark);
    // Output failure notice -- scheduler delivers this to the delivery target
    process.stdout.write(
      `🌶️ *dispatch* [${label}] ⚠️ VERIFICATION FAILED\n\n` +
      `The agent session completed but the post-completion verify-cmd exited non-zero.\n\n` +
      `**Verify command:** \`${entry.verifyCmd}\`\n` +
      `**Error:** ${verify.message || 'non-zero exit'}\n\n` +
      `Job marked as \`error\`. The agent may have reported done without completing the actual work.\n`
    );
    process.exit(exitZeroOnTerminal ? 0 : 1);
  }

  // Update labels.json before exiting -- prevents stuck detector false positives.
  // Every authoritative successful completion clears transient recovery debt:
  // the done write resets the recovery counters itself, so neither lands on a
  // row a retry claimed after the reply was selected. Keeping this at the
  // delivery boundary covers normal polling, once mode, and the exact-deadline
  // path uniformly.
  const completion = resolveCompletionDelivery({
    lastReply,
    completion: completionPayload,
    fallbackSummary,
    runId: labelCompletionIdentity(label, entry).runId,
  });
  const { outcome: doneMark, recorded: doneRow } = markLabelDone(label, completion.summary, selected);
  if (doneMark !== MARK_RECORDED) return deferTerminalOutcome(label, doneMark);

  if (completion.deliveryText) {
    // The done row as recorded: a replacement run taking the label over after
    // the done write must not lend its route or identity to this completion.
    const claimEntry = doneRow ?? getLabelEntry(label);
    // A run adopted from an agent's sessions_spawn call keeps the completion
    // scope recorded at prepare, which the done signal also claims under.
    const identity = labelCompletionIdentity(label, claimEntry);
    // The origin (request source) is the programmatic default delivery target:
    // an explicit deliverTo wins, otherwise the recorded origin is used. This
    // guarantees a recorded completion payload is announced to the requester
    // even when the label has no explicit deliverTo (no silent drop).
    const completionTarget = effectiveDeliveryTarget(claimEntry);
    if (completionTarget && claimEntry?.deliveryMode !== 'none') {
      const deliveryResult = enqueueCompletionNotification({
        label,
        summary: completion.summary,
        completion: completionPayload,
        resolvedDelivery: completion,
        deliverTo: completionTarget.target,
        deliveryChannel: completionTarget.channel,
        sessionKey: identity.sessionKey,
        runId: identity.runId,
        deliveryScope: identity.deliveryScope,
        origin: claimEntry.origin || null,
        sourceContext: claimEntry.sourceContext || null,
        metadata: {
          delivery_source: completion.source || 'watcher',
          last_label_status: claimEntry.status || 'done',
        },
      });
      if (deliveryResult.ok) {
        // The completion is durable in the outbox (deduplicated by run), so a
        // bookkeeping write that does not land is not fatal: stay pending and
        // the next tick finds it already delivered.
        const deliveredMark = recordCompletionDeliveredAt(label, doneRow, {
          completionDeliverySource: completion.source || 'watcher',
          completionOutboxIds: deliveryResult.outboxIds,
        });
        if (deliveredMark !== MARK_RECORDED) {
          return deferTerminalOutcome(label, deliveredMark, deliveredMark === MARK_FAILED
            ? 'completion enqueued, but its delivery could not be saved to labels.json'
            : 'completion enqueued, but the label changed before its delivery was recorded');
        }
      }
      if (
        deliveryResult.ok
        || deliveryResult.deduped
        || deliveryResult.reason === 'already-claimed'
      ) {
        markWatcherAlreadyDelivered(label);
        process.exit(0);
      }
      process.stderr.write(
        `[watcher] durable completion enqueue failed for ${label}: ` +
        `${deliveryResult.error || deliveryResult.reason || 'unknown error'}\n`,
      );
      process.exit(1);
    }

    // Atomic guard against the done-path (cmdDone) delivering the same
    // completion. The preflight completionDeliveredAt check narrows the window;
    // this claim closes it -- if the done-path already owns delivery, stand down.
    if (!claimCompletionDelivery({
      label,
      sessionKey: identity.sessionKey,
      runId: identity.runId,
      deliveryScope: identity.deliveryScope,
    })) {
      markWatcherAlreadyDelivered(label);
    }
    // This watcher now holds the delivery claim, which a later tick cannot
    // take again: the completion is printed even when the bookkeeping below
    // does not land (a replacement run took the label, or the save failed).
    // Only the preflight shortcut is lost then; the claim still dedupes.
    if (recordCompletionDeliveredAt(label, doneRow, {
      completionDeliverySource: completion.source || 'watcher',
    }) === MARK_CHANGED) {
      process.stderr.write(`[watcher] [${label}] changed after done was recorded; completion delivery not noted on it\n`);
    }
    recordCompletionDelivered({
      label,
      sessionKey: identity.sessionKey,
      runId: identity.runId,
      deliveryScope: identity.deliveryScope,
      metadata: {
        delivery_source: completion.source || 'watcher',
        last_label_status: 'done',
      },
    });
    process.stdout.write(formatCompletionStdout(label, completion.deliveryText, {
      fullDeliveryText: completion.fullDeliveryText,
      completion: completionPayload,
      runId: identity.runId,
    }));
    process.exit(0);
  }

  const failureSummary = 'completed without a clean user-facing completion';
  process.stderr.write(`[watcher] [${label}] completion delivery suppressed (no meaningful reply or summary)\n`);
  // Fenced on the done row this watcher just recorded (or found): a newer done
  // that cmdDone records meanwhile carries a completion the next poll delivers.
  const failureMark = markLabelError(label, failureSummary, doneRow ? retryExpectation(doneRow) : selected);
  if (failureMark !== MARK_RECORDED) return deferTerminalOutcome(label, failureMark);
  const failedEntry = getLabelEntry(label);
  const failedIdentity = labelCompletionIdentity(label, failedEntry);
  recordCompletionDeliveryDebt({
    label,
    sessionKey: failedIdentity.sessionKey,
    runId: failedIdentity.runId,
    deliveryScope: failedIdentity.deliveryScope,
    openReason: 'no-clean-user-facing-completion',
    noReply: true,
    metadata: {
      last_label_status: failedEntry?.status || 'done',
    },
  });
  process.stdout.write(
    `⚠️ dispatch [${label}] completed, but no clean user-facing completion was captured. ` +
    `Internal diagnostics were suppressed; check scheduler run logs for details.\n`
  );
  process.exit(exitZeroOnTerminal ? 0 : 1);
}

function respawnInterrupted(label) {
  try {
    const labels = loadLabels();
    const entry = labels[label];
    if (!entry) throw new Error(`label "${label}" not found`);

    const continuationMsg =
      `[Auto-redispatch after interrupted session] Your previous run on this session was interrupted before completion. ` +
      `It may have left partial artifacts on disk -- verify the existing state before redoing any work. ` +
      `Continue from where the transcript left off; do not redo completed steps. ` +
      `If the transcript already ends with a complete, verified report and no pending work, the correct continuation is to run the done call immediately with the checklist -- do not redo completed steps.`;

    const enqueueArgs = [
      INDEX_PATH, 'enqueue',
      '--label', label,
      '--message', continuationMsg,
      '--mode', 'reuse',
      '--spawn-via', 'gateway',
      // This redispatch only runs after production auto-resolve classified
      // the session as interrupted (the watcher flips the row back to running
      // before respawning): it is the designed takeover, so it must pass the
      // fresh in-flight guard explicitly.
      '--force-retry',
    ];
    // Carry the original label's agent forward: cmdEnqueue defaults --agent to
    // 'main' and validates the reused sessionKey against that agent, so a label
    // created for a non-main agent would fail redispatch without this.
    if (entry?.agent) {
      try {
        enqueueArgs.push('--agent', assertValidAgentId(entry.agent, `redispatch agent for label ${JSON.stringify(label)}`));
      } catch (agentErr) {
        process.stderr.write(`[watcher] [${label}] invalid persisted agent ${JSON.stringify(entry.agent)} -- redispatching with default agent: ${agentErr.message}\n`);
      }
    }
    // Carry the original verify-cmd forward: cmdEnqueue writes verifyCmd: null
    // when --verify-cmd is omitted, so an interrupted retry would otherwise
    // clear the post-completion verification.
    if (typeof entry?.verifyCmd === 'string' && entry.verifyCmd) {
      enqueueArgs.push('--verify-cmd', entry.verifyCmd);
    }
    if (entry?.model) enqueueArgs.push('--model', entry.model);
    if (entry?.thinking) enqueueArgs.push('--thinking', entry.thinking);
    if (entry?.origin) enqueueArgs.push('--origin', entry.origin);
    if (entry?.sourceContext) enqueueArgs.push('--source-context', JSON.stringify(entry.sourceContext));
    if (entry?.timeoutSeconds) enqueueArgs.push('--timeout', String(entry.timeoutSeconds));
    if (entry?.deliverTo) {
      enqueueArgs.push('--deliver-to', entry.deliverTo);
      if (entry?.deliveryMode) enqueueArgs.push('--delivery-mode', entry.deliveryMode);
      if (entry?.deliverChannel) enqueueArgs.push('--deliver-channel', entry.deliverChannel);
    }

    execFileSync(process.execPath, enqueueArgs, {
      encoding: 'utf-8',
      timeout: 60000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    process.stderr.write(`[watcher] [${label}] re-dispatched via enqueue --mode reuse after interrupted session\n`);
    return true;
  } catch (err) {
    process.stderr.write(`[watcher] [${label}] interrupted re-dispatch failed: ${err.message}\n`);
    return false;
  }
}

async function emitInterruptedOutcome(label, summary, result = null) {
  process.stderr.write(`[watcher] [${label}] session auto-resolved as interrupted -- work may be incomplete\n`);
  const entry = getLabelEntry(label);
  // The row the redispatch below is decided on is the snapshot taken with the
  // status read that led here, never this later read: by now the label can
  // belong to a replacement run (one that recorded done while `result` was
  // read), and scheduling a redispatch on it would flip that row back to
  // running. A label that is no longer that row is left for the next poll,
  // before the verify command runs or anything is scheduled.
  if (!isSelectedRow(entry, replySelection)) return deferTerminalOutcome(label, MARK_CHANGED);
  // The redispatch is scheduled only while the label is still this row (see
  // scheduleInterruptRedispatch).
  const inspected = replySelection ?? retryExpectation(entry);
  const verify = runVerifyCmd(label, entry);
  const statusLike = result?.sessionKey
    ? {
        sessionKey: result.sessionKey,
        artifactEvidence: result?.artifactEvidence || null,
        liveness: result?.recovery?.sessionId ? { sessionId: result.recovery.sessionId } : null,
      }
    : null;
  const artifactEvidence = getInterruptedArtifactEvidence(result, statusLike, verify);
  if (verify.configured && verify.ok) {
    const recoveredReply = result?.lastReply || result?.diagnosticReply || null;
    const completionPayload = result?.completion || (recoveredReply ? null : {
      summary_human: summary
        ? `The session stopped before sending the done signal, but verification passed. ${summary}`
        : 'The session stopped before sending the done signal, but verification passed.',
      details: {
        interrupted: true,
        verify_cmd: entry.verifyCmd,
      },
    });
    // Returns only when the outcome was not recorded (polling loop).
    return deliverResult(
      label,
      recoveredReply,
      'completed after interrupted session; verify-cmd passed',
      completionPayload,
    );
  }

  // -- Artifact evidence: the session died but produced real output. -------
  // NOT automatically "complete": a mid-work death (e.g. an xhigh thinking
  // loop) leaves partial artifacts and the work is unfinished. Do NOT mark
  // terminal here -- fall through to the interrupt auto-redispatch below so
  // the agent continues from the transcript (reuse mode). The label only goes
  // terminal when the redispatch budget is exhausted, and it carries the
  // artifact summary in that case. (Regression: sm-round8-fix, 2026-09-23 --
  // an artifact-interrupt went terminal and nothing re-dispatched the work.)
  const artifactFound = artifactEvidence?.found;
  const artifactSummary = artifactFound
    ? `interrupted after producing artifacts: ${artifactEvidence.reason}`
    : null;
  if (artifactFound) {
    // Pending-path diagnostic: keep it OFF stdout so the completion-watcher
    // pending protocol (stdout empty + WATCHER_PENDING on stderr) is preserved.
    // Non-empty stdout makes the quick-poll job finalize as a terminal result
    // before the backoff tick reaches `enqueue --mode reuse`, so the auto-
    // redispatch would never fire. The user-facing notification is the notify()
    // call below; stdout is reserved for the terminal deliverable (budget
    // exhausted). (Copilot r4084521857, sm-round8-fix, 2026-09-23.)
    process.stderr.write(
      `[watcher] [${label}] interrupted after producing artifacts -- work may be incomplete\n` +
      `Summary: ${artifactEvidence.reason}` +
      `${summary ? `\nContext: ${summary}` : ''}` +
      `${formatDiagnosticSnippet(result?.diagnosticReply || result?.lastReply || null)}\n`
    );
  }

  // -- Model liveness re-probe --------------------------------------------
  // Before spending a redispatch slot on the same model, ask its catalog
  // whether it is still served. A definitive absence goes terminal with the
  // model_not_found error and leaves interruptRetryCount alone: that budget is
  // for transient interruptions. Anything else ('unknown') redispatches.
  const modelProbe = entry?.model
    ? await probeModelAvailability(entry.model)
    : { status: 'unknown' };
  // The probe yields. Neither its answer nor a redispatch may land on a label
  // that another process completed, re-used, claimed or advanced meanwhile.
  const isProbedRow = (current) => current.status === entry.status
    && current.model === entry.model
    && current.interruptRetryCount === entry.interruptRetryCount
    && current.watcherRetryAfter === entry.watcherRetryAfter;
  if (modelProbe.status === 'not_served') {
    const absentMark = markLabelError(label, modelProbe.reason, inspected, isProbedRow);
    if (absentMark !== MARK_RECORDED) return deferTerminalOutcome(label, absentMark);
    process.stderr.write(
      `[watcher] [${label}] ${modelProbe.reason} -- not re-dispatching onto the dead model; marked terminal\n`
    );
    process.stdout.write(
      `⚠️ dispatch [${label}] interrupted -- ${modelProbe.reason}\n` +
      `Summary: ${modelProbe.reason}\n`
    );
    process.exit(exitZeroOnTerminal ? 0 : 1);
  }
  if (entry?.model) {
    const current = getLabelEntry(label);
    if (!isSelectedRow(current, inspected) || !isProbedRow(current)) return deferTerminalOutcome(label, MARK_CHANGED);
    if (claimedByAnotherRetry(label, current)) return deferTerminalOutcome(label, MARK_BLOCKED);
  }

  // -- Interrupted auto-redispatch ----------------------------------------
  // Reached when verify-cmd did not pass, whether or not artifact evidence was
  // found: the session lost its work (transcript readable, no terminal reply).
  // Artifact-producing deaths (mid-work stalls) also continue from the
  // transcript -- the work is incomplete either way. Re-dispatch up to
  // MAX_INTERRUPT_RETRIES times with a continuation prompt.
  // The counter is per-label and independent of the 529 / gateway-restart
  // budgets; it resets on a clean done. The label is only marked terminal
  // when no further redispatch will be scheduled; while a backoff or a
  // respawn failure is pending it stays non-terminal so the 5-min check-in
  // announcements stay accurate.
  const interruptDecision = getInterruptRedispatchDecision(label);
  if (interruptDecision) {
    const retryAfterMs = parseTimestampMs(entry?.watcherRetryAfter);
    if (!retryAfterMs) {
      // First tick: persist the intent (counter + backoff window) and defer the
      // respawn to the tick after the delay, mirroring the 529 once-mode path.
      // The label is reset to non-terminal while the redispatch is pending: the
      // production auto-resolve path (dispatch/index.mjs) persists status
      // 'interrupted' BEFORE this watcher runs, so without this the label
      // stays terminal and check-ins report an interrupted run even though a
      // redispatch is scheduled. (Copilot r4084521899.)
      if (!scheduleInterruptRedispatch(label, inspected, interruptDecision.retryCount, interruptDecision.newRetryCount, interruptDecision.delayMs)) {
        markWatcherPending(label, 'interrupted redispatch not scheduled: label changed since it was read, or the write failed');
      }
      process.stderr.write(
        `[watcher] [${label}] interrupted redispatch ${interruptDecision.newRetryCount}/${MAX_INTERRUPT_RETRIES} ` +
        `scheduled in ${interruptDecision.delayMs / 1000}s\n`
      );
      notify(
        `🌶️ Dispatch: [${label}] interrupted before completion -- ` +
        `re-dispatching (${interruptDecision.newRetryCount}/${MAX_INTERRUPT_RETRIES}) in ${interruptDecision.delayMs / 1000}s`
      );
      markWatcherPending(label, `interrupted redispatch scheduled for future tick (${interruptDecision.delayMs / 1000}s)`);
    }

    if (retryAfterMs && Date.now() < retryAfterMs) {
      markWatcherPending(label, 'interrupted redispatch backoff active');
    }

    if (respawnInterrupted(label)) {
      clearWatcherRetryAfter(label);
      markWatcherPending(label, 'interrupted redispatch dispatched');
    }

    // Respawn failed. If the retry budget is not exhausted, advance the
    // counter and schedule a fresh backoff window so the next tick retries
    // cleanly instead of looping on the stale window. Only mark the label
    // terminal interrupted when the budget is actually exhausted.
    const failedRetryCount = getInterruptRetryCount(label);
    if (failedRetryCount < MAX_INTERRUPT_RETRIES) {
      const nextRetryCount = failedRetryCount + 1;
      const nextDelayMs = INTERRUPT_RETRY_BASE_DELAY_MS * nextRetryCount;
      // Keep the label non-terminal while a retry is pending (same reset as
      // the first-tick branch; production auto-resolve persists 'interrupted'
      // before this watcher runs). (Copilot r4084521899.)
      if (!scheduleInterruptRedispatch(label, inspected, failedRetryCount, nextRetryCount, nextDelayMs)) {
        markWatcherPending(label, 'interrupted redispatch failed, and its retry was not scheduled (the label changed or the write failed); leaving it as it is');
      }
      process.stderr.write(
        `[watcher] [${label}] interrupted redispatch failed -- retry ${nextRetryCount}/${MAX_INTERRUPT_RETRIES} ` +
        `scheduled in ${nextDelayMs / 1000}s\n`
      );
      markWatcherPending(label, `interrupted redispatch failed; retry ${nextRetryCount}/${MAX_INTERRUPT_RETRIES} scheduled in ${nextDelayMs / 1000}s`);
    }
    const exhaustedSummary = artifactSummary || summary || 'interrupted: session went idle without calling done';
    const exhaustedMark = markLabelInterrupted(label, exhaustedSummary, replySelection);
    if (exhaustedMark !== MARK_RECORDED) return deferTerminalOutcome(label, exhaustedMark);
    process.stdout.write(
      `⚠️ dispatch [${label}] interrupted -- re-dispatch failed and retry budget exhausted\n` +
      `Summary: ${exhaustedSummary}\n`
    );
    process.exit(exitZeroOnTerminal ? 0 : 1);
  }

  // Budget exhausted (or redispatch disabled). An artifact-interrupt is an
  // "interrupted" state (the work is on disk, the transcript is readable), so
  // preserve the artifact summary; a plain idle is an "error".
  const finalMark = artifactSummary
    ? markLabelInterrupted(label, artifactSummary, replySelection)
    : markLabelError(label, summary || 'interrupted: session went idle without calling done', replySelection);
  if (finalMark !== MARK_RECORDED) return deferTerminalOutcome(label, finalMark);
  process.stdout.write(
    `⚠️ dispatch [${label}] session went idle before completing -- work may be incomplete` +
    `${formatDiagnosticSnippet(result?.diagnosticReply || result?.lastReply || null)}\n`
  );
  process.exit(exitZeroOnTerminal ? 0 : 1);
}

/**
 * Report a timeout, recorded as `markOutcome` (markLabelError's result). Only
 * called after the polling loop: an outcome the ledger does not hold exits as
 * pending instead (see deferTerminalOutcome).
 */
function emitTimeoutOutcome(label, markOutcome, message, result = null) {
  if (markOutcome !== MARK_RECORDED) deferTerminalOutcome(label, markOutcome);
  process.stdout.write(`${message}${formatDiagnosticSnippet(result?.diagnosticReply || result?.lastReply || null)}\n`);
  process.exit(exitZeroOnTerminal ? 0 : 1);
}

// -- Watcher heartbeat interval ref --------------------------------------
// Populated after label is validated (in main body). Cleared on exit.
// The interval writes lastPing to labels.json so the watchdog guard in
// index.mjs knows this watcher process is alive and actively monitoring.
let _pingInterval = null;

// -- Sync on Exit --------------------------------------------
// Best-effort sync of labels.json with gateway state on every watcher exit.
// Ensures stale 'running' entries are reconciled promptly, preventing
// false positives from the stuck detector.
process.on('exit', () => {
  if (_pingInterval !== null) {
    clearInterval(_pingInterval);
    _pingInterval = null;
  }
  try {
    execFileSync(process.execPath, [INDEX_PATH, 'sync'], {
      encoding: 'utf-8',
      timeout: 15000,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    // Best-effort -- never block exit
  }
});

// -- Main ----------------------------------------------------

const flags = parseFlags(process.argv.slice(2));
const label       = flags.label;
const timeoutS    = parseInt(flags.timeout || '600', 10);
const pollS       = parseInt(flags['poll-interval'] || '20', 10);
const once        = flags.once === true || flags.once === 'true';
exitZeroOnTerminal = once;

function getCurrentLivenessPolicy() {
  const entry = loadLabels()[label] || { timeoutSeconds: timeoutS };
  return getDispatchLivenessPolicy(entry, { defaultTimeoutSeconds: timeoutS });
}

function hasStructuredCompletion(result) {
  return hasCompletionSignal(result?.completion);
}

function getCleanTerminalReply(status) {
  if (!status?.sessionKey) return null;
  const entry = getSessionStoreEntry(status.sessionKey);
  const sessionId = entry?.sessionId || null;
  const sessionAgent = agentFromSessionKey(status.sessionKey);
  // A reply from before the current 529 retry (by its own time) is the
  // retried attempt's, not the continuation's.
  const terminalJsonlReply = sessionId
    ? getSessionTerminalReply(sessionId, sessionAgent, currentRetryBoundMs(status))
    : null;
  if (!sessionId || !terminalJsonlReply) return null;
  return isSessionCleanlyFinished(sessionId, sessionAgent) ? terminalJsonlReply : null;
}

function getStrictTerminalReply(result, status) {
  const terminalJsonlReply = getCleanTerminalReply(status);
  if (!terminalJsonlReply) return null;
  return result?.lastReply || terminalJsonlReply;
}

if (!label) {
  process.stderr.write('[watcher] --label is required\n');
  process.exit(2);
}

function touchWatcherPing(label) {
  updateExistingLabel(label, (entry) => {
    if (entry.status !== 'running') return false;
    entry.lastPing = new Date().toISOString();
  });
}

function markWatcherPending(label, reason = 'target still running') {
  process.stderr.write(`[watcher] WATCHER_PENDING label=${label} reason=${reason}\n`);
  process.exit(0);
}

function markWatcherAlreadyDelivered(label) {
  process.stderr.write(`[watcher] WATCHER_ALREADY_DELIVERED label=${label}\n`);
  process.exit(0);
}

function clearWatcherRetryAfter(label) {
  updateExistingLabel(label, (entry) => {
    if (!entry.watcherRetryAfter) return false;
    delete entry.watcherRetryAfter;
  });
}

/**
 * Record that the 529 continuation this watcher claimed (`claim`, from
 * respawnSession) could not be sent or replaced by a fresh session, only while
 * the row is still that claimed attempt: a row that completed, failed anew or
 * was taken by a replacement run meanwhile (a fallback enqueue that reserved
 * its spawn before failing) keeps what it holds. Drops this watcher's claim
 * with it. Returns true only when the failure was written and saved: when the
 * save fails, nothing reached disk (the claim is still live), so the caller
 * stays pending and a later tick recovers.
 */
function recordRetrySendFailed(label, claim, error) {
  let written = false;
  try {
    updateExistingLabel(label, (entry) => {
      if (!isClaimedRetryableError(entry, claim)) return false;
      entry.status = 'error';
      entry.error = error;
      entry.summary = error;
      clearRetryInFlight(entry);
      noteTerminalOutcome(entry);
      written = true;
    });
  } catch (err) {
    process.stderr.write(`[watcher] could not record the failed 529 retry for [${label}]: ${err.message}\n`);
    return false;
  }
  return written;
}

function handleOnce529(label, errorMsg) {
  const labels = loadLabels();
  const entry = labels[label] || {};

  // This read comes after `status`: decide only while it is still the row the
  // status response described (its snapshot), not a replacement run that took
  // the label in between.
  if (!isSelectedRow(labels[label], replySelection)) {
    markWatcherPending(label, 'label changed since its status was read; 529 retry not decided');
  }

  // A continuation for this error is already being sent (or was sent and its
  // row never reconciled): neither send another nor give up on it.
  if (activeRetryInFlight(entry)) {
    markWatcherPending(label, '529 retry in flight; waiting for it to be reconciled');
  }

  // Every decision below (give up, schedule a retry) is made from this one
  // read, retry count included, and written only while the row is still this
  // one with no live in-flight claim: a retry claimed after this read is
  // waited on, not overwritten.
  const inspected = retryExpectation(entry, { withRetryCount: true });
  const retryCount = entry.retryCount || 0;

  if (retryCount >= MAX_529_RETRIES) {
    if (recordRetryBudgetExhausted(label, inspected, errorMsg) !== 'exhausted') {
      markWatcherPending(label, '529 retry state changed since it was read; not recording max retries');
    }
    process.stdout.write(
      `🌶️ *dispatch* [${label}] failed after ${MAX_529_RETRIES} retries (529 overload)\n` +
      `Error: ${errorMsg}\n`
    );
    process.exit(0);
  }

  const retryAfterMs = parseTimestampMs(entry.watcherRetryAfter);
  if (!retryAfterMs) {
    const retryResult = attempt529Retry(label, inspected, errorMsg);
    if (!retryResult.retry) {
      markWatcherPending(label, '529 retry state changed since it was read; retry not scheduled');
    }
    markWatcherPending(label, `529 retry scheduled for future tick (${retryResult.delayMs / 1000}s)`);
  }

  if (Date.now() < retryAfterMs) {
    markWatcherPending(label, '529 retry backoff active');
  }

  const { outcome, claim } = respawnSession(label, claimedRetryState(entry));
  if (outcome === 'dispatched') {
    clearWatcherRetryAfter(label);
    markWatcherPending(label, '529 retry dispatched');
  }
  if (outcome === 'skipped') {
    markWatcherPending(label, '529 retry skipped: label changed since the retry was decided');
  }
  if (outcome === 'deferred') {
    markWatcherPending(label, '529 retry deferred: attempt boundary not recorded');
  }
  if (outcome === 'in-flight') {
    markWatcherPending(label, '529 retry in flight; not sending another continuation');
  }

  if (!recordRetrySendFailed(label, claim, `529 retry failed -- could not respawn session: ${errorMsg}`)) {
    markWatcherPending(label, '529 retry failed, but its failure was not recorded (the label changed or the write failed); leaving it as it is');
  }
  process.stdout.write(
    `🌶️ *dispatch* [${label}] 529 retry failed -- could not respawn session\n` +
    `Error: ${errorMsg}\n`
  );
  process.exit(0);
}

async function runOnceAndExit() {
  try {
    touchWatcherPing(label);
  } catch {
    // Best-effort -- a quick-poll tick must not fail because heartbeat metadata raced.
  }

  const preflightEntry = getLabelEntry(label);
  if (preflightEntry?.completionDeliveredAt) {
    markWatcherAlreadyDelivered(label);
  }

  const status = readStatusForReply(label);
  if (!status?.ok) {
    markWatcherPending(label, 'status unavailable');
  }

  // A missing / unrecognized status is NEVER terminal. It means the read
  // failed transiently, the label is mid-write, or a field was lost to a
  // concurrent writer. Treat it as "still running, retry next tick" — this is
  // what stops a healthy session from being killed by a false
  // "terminal failure (unknown)" alarm that also disarms delivery.
  if (status.found === false || !status.status) {
    markWatcherPending(label, status.found === false
      ? 'label not observable yet (found=false); retrying next tick'
      : 'status field missing (transient read/write race); retrying next tick');
  }

  // A label prepared from an OpenClaw agent shell has no session of its own
  // until adopt; a stored key there still belongs to the previous run.
  if (status.status === 'awaiting-spawn') {
    markWatcherPending(label, 'label awaiting adopt; no session to watch yet');
  }

  if (status.status === 'error') {
    const errorMsg = status.error || status.summary || '';
    if (is529Error(errorMsg)) {
      handleOnce529(label, errorMsg);
    }
  }

  // Only recognized terminal states end this watcher. `running` and
  // `spawn-warning` (and any unknown value) stay pending and retry.
  const isRecognizedTerminalStatus = status.status === 'done'
    || status.status === 'interrupted'
    || status.status === 'error';
  if (isRecognizedTerminalStatus) {
    const terminalResult = dispatch('result', ['--label', label]);
    const terminalCompletion = terminalResult?.completion || status?.completion || null;

    if (status.status === 'done') {
      // The done write resets the recovery counters, fenced against the row
      // read with this status.
      deliverResult(label, terminalResult?.lastReply, status.summary, terminalCompletion);
    }

    if (status.status === 'interrupted') {
      await emitInterruptedOutcome(label, status.summary, terminalResult);
    }

    const summary = status.error || status.summary || `terminal failure (${status.status || 'unknown'})`;
    // Reported only once recorded: a retry another path claimed after the
    // status read, or a failed save, keeps this job pending.
    const failureMark = markLabelError(label, summary, replySelection);
    if (failureMark !== MARK_RECORDED) deferTerminalOutcome(label, failureMark);
    process.stdout.write(`🌶️ *dispatch* [${label}] failed\nSummary: ${summary}\n`);
    process.exit(0);
  }

  if (status.sessionKey) {
    const terminalJsonlReply = getCleanTerminalReply(status);
    if (terminalJsonlReply) {
      const result = dispatch('result', ['--label', label]);
      if (hasStructuredCompletion(result)) {
        deliverResult(label, result?.lastReply || terminalJsonlReply, 'completed (stop_reason=end_turn)', result?.completion || null);
      }
      deliverResult(label, terminalJsonlReply, 'completed (stop_reason=end_turn)', null);
    }
  }

  const ageMs = status.liveness?.ageMs;
  const livenessPolicy = getCurrentLivenessPolicy();
  const idleResultCheckMs = livenessPolicy.idleProbeMs;
  const idleFailureMs = livenessPolicy.idleFailureMs;
  if (ageMs != null && ageMs >= idleResultCheckMs) {
    const result = dispatch('result', ['--label', label]);
    if (hasStructuredCompletion(result)) {
      deliverResult(label, result?.lastReply || null, null, result?.completion || null);
    }
    const terminalReply = getStrictTerminalReply(result, status);
    if (terminalReply) {
      deliverResult(label, terminalReply, 'completed (stop_reason=end_turn)', null);
    }

    const turnAbortReason = getSessionTurnAbortReason(status);
    if (turnAbortReason) {
      await emitInterruptedOutcome(label, turnAbortReason, {
        ...result,
        sessionKey: status.sessionKey,
        artifactEvidence: result?.artifactEvidence || getSessionArtifactEvidence(status),
      });
    }

    const stallReason = ageMs >= idleFailureMs
      ? getRunningSessionStallReason(status, idleFailureMs)
      : null;
    if (stallReason) {
      const artifactEvidence = result?.artifactEvidence || getSessionArtifactEvidence(status);
      if (artifactEvidence?.found) {
        // Artifact-backed stall: the session produced real output before dying.
        // Route to the interrupted (redispatchable) outcome instead of error.
        // emitInterruptedOutcome always exits (redispatch scheduled, budget
        // exhausted, or verify-cmd passed), so nothing below runs on this path.
        await emitInterruptedOutcome(label, stallReason, {
          ...result,
          sessionKey: status.sessionKey,
          artifactEvidence,
        });
      } else {
        // No artifact evidence: a genuine stall with no recoverable output.
        // Mark the label error and terminate.
        process.stderr.write(`[watcher] [${label}] ${stallReason}\n`);
        const stallMark = markLabelError(label, stallReason, replySelection);
        if (stallMark !== MARK_RECORDED) deferTerminalOutcome(label, stallMark);
        process.stdout.write(
          `❌ *dispatch* [${label}] failed\n` +
          `Summary: ${stallReason}\n`
        );
        process.exit(0);
      }
    }
  }

  markWatcherPending(label);
}

if (once) {
  await runOnceAndExit();
}

// -- Start heartbeat -----------------------------------------------------
// Write lastPing to labels.json every PING_INTERVAL_MS while the session is
// still running. The watchdog guard in index.mjs reads lastPing to know this
// watcher process is alive -- preventing premature auto-resolve during slow
// tool calls, docker builds, long pytest runs, etc.
// Cleared automatically by the process.on('exit') handler above.
//
// Race-condition note: labels.json is cached by file mtime/size to avoid reparsing on
// every heartbeat tick, but each tick still re-validates the on-disk signature before
// patching lastPing. Worst case a concurrent writer wins one tick; the next tick repairs it.
_pingInterval = setInterval(() => {
  try {
    updateExistingLabel(label, (entry) => {
      if (entry.status !== 'running') return false;
      entry.lastPing = new Date().toISOString();
    });
  } catch {
    // Best-effort -- never crash the watcher over a ping failure
  }
}, PING_INTERVAL_MS);
_pingInterval.unref(); // don't prevent Node.js from exiting naturally

const spawnTime = Date.now();
let deadline = spawnTime + timeoutS * 1000;
let consecutiveFailures = 0;
const MAX_CONSECUTIVE_FAILURES = 10;
let recoverySessionKey = null;  // captured during polling for steer/kill

// Module-level state accessible by SIGTERM handler
let lastKnownReply = null;
let lastKnownCompletion = null;

// -- SIGTERM handler (scheduler kills watcher with SIGTERM before SIGKILL) --
// Hand off to a fresh watcher instead of converting the kill into a fake success.
process.on('SIGTERM', () => {
  process.stderr.write(`[watcher] SIGTERM received for ${label} -- attempting watcher handoff\n`);

  let latestStatus = null;
  try {
    latestStatus = readStatusForReply(label);
  } catch {}

  try {
    const result = dispatch('result', ['--label', label]);
    if (result?.lastReply) lastKnownReply = result.lastReply;
    if (result?.completion) lastKnownCompletion = result.completion;
  } catch {}

  // An outcome that is not recorded (another retry path claimed the label, or
  // the save failed) is not reported: the label is handed off below instead.
  terminalDeferral = 'return';
  if (latestStatus?.status === 'done') {
    // Returns only when the done outcome was not recorded.
    deliverResult(label, lastKnownReply, latestStatus.summary || null, lastKnownCompletion || latestStatus?.completion || null);
  } else if (latestStatus?.status === 'interrupted') {
    if (markLabelError(label, latestStatus.summary || 'interrupted: session went idle without calling done', replySelection) === MARK_RECORDED) {
      process.exit(1);
    }
  } else if (latestStatus?.status && latestStatus.status !== 'running' && latestStatus.status !== 'awaiting-spawn') {
    const summary = latestStatus.error || latestStatus.summary || `terminal failure (${latestStatus.status})`;
    if (markLabelError(label, summary, replySelection) === MARK_RECORDED) {
      process.stdout.write(`🌶️ *dispatch* [${label}] failed\nSummary: ${summary}\n`);
      process.exit(1);
    }
  }
  terminalDeferral = 'exit';

  const handoff = dispatch('watcher-handoff', ['--label', label, '--reason', 'sigterm']);
  if (handoff?.ok && (handoff.scheduled || handoff.reason === 'label already terminal' || handoff.reason === 'delivery disabled for this label')) {
    process.stderr.write(`[watcher] SIGTERM handoff ${handoff.scheduled ? 'scheduled' : 'skipped'} for ${label}\n`);
    process.exit(0);
  }

  const failureSummary = 'interrupted by watcher timeout (handoff failed)';
  const handoffFailureMark = markLabelError(label, failureSummary, replySelection);
  if (handoffFailureMark !== MARK_RECORDED) deferTerminalOutcome(label, handoffFailureMark);
  process.stdout.write(`⚠️ dispatch [${label}] watcher interrupted and handoff failed\nSummary: ${failureSummary}\n`);
  process.exit(1);
});

// -- Rolling deadline vars ------------------------------------
let lastTokens = null;
let preDeadlineJsonlMtime = null;  // JSONL mtime sampled each poll cycle for subagent activity signal
let preDeadlineSessionId = null;   // reset on respawn to avoid cross-session mtime comparison
const ROLLING_EXTEND_MS = 5 * 60 * 1000;            // extend by 5min when active
const MAX_DEADLINE_EXTENSION = 4 * 60 * 60 * 1000;  // absolute hard ceiling for any deadline extension

/**
 * Attempt to push the watcher deadline forward by ROLLING_EXTEND_MS, capped at
 * spawnTime + min(timeoutS, MAX_DEADLINE_EXTENSION).  This prevents a watcher
 * from outliving its own timeout boundary via repeated JSONL mtime extensions.
 * MAX_DEADLINE_EXTENSION (4h) is the absolute hard ceiling for any watcher.
 * Returns true if the deadline was actually moved.
 * @param {string} reason - Human-readable reason for the log line
 */
function tryExtendDeadline(reason) {
  const proposed = Date.now() + ROLLING_EXTEND_MS;
  const cap = spawnTime + Math.min(timeoutS * 1000, MAX_DEADLINE_EXTENSION);
  const extension = Math.min(proposed, cap);
  if (extension <= deadline) return false;
  deadline = extension;
  process.stderr.write(
    `[watcher] [${label}] ${reason}, deadline extended to +${Math.round((deadline - Date.now()) / 60000)}min\n`
  );
  return true;
}

// Track whether the session has EVER appeared in the gateway sessions list.
// Used to distinguish spawn failures (session never appeared) from normal
// completions (session appeared, ran, then cleaned up).
let sessionEverFound = false;

// Inside the loop, a terminal outcome that is not recorded is not reported:
// the loop polls again (see deferTerminalOutcome).
terminalDeferral = 'return';
while (Date.now() < deadline) {
  const status = readStatusForReply(label);

  if (!status?.ok) {
    consecutiveFailures++;
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      process.stdout.write(`⚠️ dispatch [${label}] watcher: gave up after ${MAX_CONSECUTIVE_FAILURES} consecutive status failures\n`);
      process.exit(1);
    }
    await sleep(pollS * 1000);
    continue;
  }

  consecutiveFailures = 0;

  // Capture sessionKey for recovery steer/kill
  if (status.sessionKey) recoverySessionKey = status.sessionKey;

  // -- Rolling deadline: extend when session shows token activity --
  const currentTokens = status?.liveness?.tokens ?? null;
  if (currentTokens !== null && lastTokens !== null && currentTokens > lastTokens) {
    tryExtendDeadline(`activity detected (${lastTokens}->${currentTokens} tokens)`);
  }
  if (currentTokens !== null) lastTokens = currentTokens;

  // -- Rolling deadline: extend on JSONL mtime advance (subagent sessions) --
  // Subagent sessions never populate totalTokens in sessions.json, so the token
  // signal above is always null for them. Use JSONL file mtime as an alternative
  // activity signal to prevent killing working subagent sessions mid-task.
  if (status.sessionKey) {
    const storeEntry = getSessionStoreEntry(status.sessionKey);
    const sessionId = storeEntry?.sessionId || null;
    const sessionAgent = agentFromSessionKey(status.sessionKey);

    // Reset mtime baseline when the tracked session changes (e.g. after respawn)
    if (sessionId && preDeadlineSessionId !== null && preDeadlineSessionId !== sessionId) {
      preDeadlineJsonlMtime = null;
    }
    if (sessionId) preDeadlineSessionId = sessionId;

    const curMtime = sessionId ? getSessionJsonlMtime(sessionId, sessionAgent) : null;
    if (curMtime !== null) {
      if (preDeadlineJsonlMtime !== null && curMtime > preDeadlineJsonlMtime + 1000) {
        tryExtendDeadline('JSONL mtime advanced (subagent active)');
      }
      preDeadlineJsonlMtime = curMtime;
    }
  }

  // Track session presence -- two independent signals, either is sufficient.
  // 1. SQLite-first local store (primary ground truth for dispatcher-spawned sessions)
  // 2. Liveness field from dispatch status (secondary; also built from local state
  //    in production, but test mocks may provide it directly)
  if (!sessionEverFound && status.sessionKey) {
    const sessionAgent = status.agent || 'main';
    const watcherStore = readSessionsStore(sessionAgent, status.sessionKey);
    if (watcherStore !== null && status.sessionKey in watcherStore) {
      // Found in the local store -- authoritative
      sessionEverFound = true;
    } else if (status.liveness && !status.liveness.error) {
      // Not in local state (or store unavailable) but liveness says alive --
      // session may still be initializing. Trust liveness as a secondary signal.
      sessionEverFound = true;
    }
  }

  // -- Path 0a: agent-side done signal (push-based) ----------
  // If the agent ran `dispatch done --label <label>`, status is 'done' immediately.
  // This is the fast path -- no need to poll for idle timeout.
  // (Handled by Path 1 below since cmdDone sets status='done' in labels.json)

  // -- Path 0b: 529/overload auto-retry ----------------------
  if (status.status === 'error') {
    const errorMsg = status.error || status.summary || '';
    const retryEntry = is529Error(errorMsg) ? getLabelEntry(label) : null;
    if (is529Error(errorMsg) && !isSelectedRow(retryEntry, replySelection)) {
      // This read comes after `status`: a row that is no longer the one the
      // status response described (a replacement run, a claimed retry) is not
      // the 529 this poll saw; the next poll sees its new state.
      process.stderr.write(`[watcher] [${label}] changed since its status was read; 529 retry not decided\n`);
      await sleep(pollS * 1000);
      continue;
    }
    if (retryEntry && activeRetryInFlight(retryEntry)) {
      // A continuation for this error is already being sent (or was sent and
      // the row never reconciled): not a dead row, and not ours to resend.
      process.stderr.write(`[watcher] [${label}] 529 retry in flight; waiting for it to be reconciled\n`);
      await sleep(pollS * 1000);
      continue;
    }
    if (is529Error(errorMsg)) {
      // The row this retry is decided on: the send after the backoff goes
      // ahead only while the label is still this run's same 529 error. The
      // retry count comes from the same read as the in-flight check above, and
      // any decision taken from it (including giving up) is written only while
      // the row is still this one with no live claim.
      const retryState = claimedRetryState(retryEntry);
      const inspected = retryExpectation(retryEntry, { withRetryCount: true });
      // The budget is charged in the boundary write (respawnSession), not
      // here: a retry deferred or skipped before sending costs nothing.
      const retryResult = attempt529Retry(label, inspected, errorMsg, { persist: false });

      if (retryResult.pending) {
        // Another retry path claimed the row (or it moved on) after it was
        // read: nothing was recorded; the next poll sees its new state.
        await sleep(pollS * 1000);
        continue;
      }

      if (!retryResult.retry) {
        // Max retries exceeded -- deliver error
        process.stdout.write(
          `🌶️ *dispatch* [${label}] failed after ${MAX_529_RETRIES} retries (529 overload)\n` +
          `Error: ${errorMsg}\n`
        );
        process.exit(1);
      }

      // Wait with backoff then respawn
      await sleep(retryResult.delayMs);

      const { outcome, claim } = respawnSession(label, retryState, { retryCount: retryResult.newRetryCount });
      if (outcome === 'dispatched') {
        // Session respawned -- reset consecutive failures for the fresh session
        consecutiveFailures = 0;
        process.stderr.write(`[watcher] [${label}] retry ${retryResult.newRetryCount} dispatched, continuing poll...\n`);
        await sleep(pollS * 1000);
        continue;
      } else if (outcome === 'skipped' || outcome === 'deferred' || outcome === 'in-flight') {
        // Nothing was sent: the label changed (its new state is handled on the
        // next poll), the boundary could not be saved (retried next poll), or
        // another retry of this attempt is in flight.
        await sleep(pollS * 1000);
        continue;
      } else {
        // Respawn failed -- record it (dropping this watcher's claim) and
        // deliver the error. A label that changed during the attempt, or a
        // record that was not saved, is not reported: the next poll sees the
        // label as it is.
        if (!recordRetrySendFailed(label, claim, `529 retry failed -- could not respawn session: ${errorMsg}`)) {
          process.stderr.write(`[watcher] [${label}] 529 retry failed, but its failure was not recorded; polling again\n`);
          await sleep(pollS * 1000);
          continue;
        }
        process.stdout.write(
          `🌶️ *dispatch* [${label}] 529 retry failed -- could not respawn session\n` +
          `Error: ${errorMsg}\n`
        );
        process.exit(1);
      }
    }
  }

  // -- Path 1: status auto-resolved to done ------------------
  if (status.status !== 'running') {
    const terminalResult = dispatch('result', ['--label', label]);
    const terminalCompletion = terminalResult?.completion || status?.completion || null;
    const hasTerminalCompletionEvidence = Boolean(
      terminalResult?.lastReply
      || terminalResult?.completion?.deliveryText
      || terminalResult?.completion?.summary
      || status?.completion?.deliveryText
      || status?.completion?.summary
    );

    // -- Spawn failure detection -----------------------------------------
    // If the session was auto-resolved to 'done' (or 'spawn-warning') but was
    // never seen in the gateway, it never ran -- unless a terminal completion
    // payload/reply proves the work already finished before this watcher saw it.
    if (!sessionEverFound && (status.status === 'spawn-warning' || status.status === 'error' || (status.status === 'done' && !hasTerminalCompletionEvidence))) {
      const spawnErrMsg =
        `[dispatch] SPAWN FAILURE: session ${status.sessionKey || '(unknown)'} never appeared ` +
        `in gateway -- spawn likely failed (auth timeout, quota, or gateway error). Label: ${label}`;
      process.stderr.write(spawnErrMsg + '\n');
      const spawnMark = markLabelError(label, `spawn-failure: session never appeared in gateway`, replySelection);
      if (spawnMark !== MARK_RECORDED) {
        deferTerminalOutcome(label, spawnMark);
        await sleep(pollS * 1000);
        continue;
      }
      process.stdout.write(
        `🌶️ *dispatch* [${label}] SPAWN FAILURE: session never appeared in gateway -- ` +
        `spawn likely failed (auth timeout, quota, or gateway error)\n`
      );
      process.exit(1);
    }

    // -- Gateway-restart-kill detection ----------------------------------
    // Older status implementations could auto-resolve a disappeared in-flight
    // session with a "session not found" summary. This is NOT a real completion.
    // Retain recovery handling for those durable legacy label records.
    //
    // Key distinction vs spawn failure:
    //   spawn failure:          sessionEverFound=false (session never appeared)
    //   gateway-restart-kill:   sessionEverFound=true  (session ran, then was killed)
    //
    // If the session DID produce a lastReply before being killed, deliver it normally.
    if (sessionEverFound && isGatewayRestartKill(status.summary)) {
      const gwCheckResult = dispatch('result', ['--label', label]);
      if (!gwCheckResult?.lastReply && !hasCompletionSignal(gwCheckResult?.completion)) {
        // No result captured -- session was killed before completing
        const retryCount = getGwRestartRetryCount(label);
        if (retryCount >= MAX_GW_RESTART_RETRIES) {
          const gwMaxMark = markLabelError(label,
            `gateway-restart-kill: max retries exceeded (${retryCount}x -- ${status.summary})`, replySelection);
          if (gwMaxMark !== MARK_RECORDED) {
            deferTerminalOutcome(label, gwMaxMark);
            await sleep(pollS * 1000);
            continue;
          }
          notify(`🌶️ Dispatch: [${label}] gateway-restart-kill: max retries exceeded (${MAX_GW_RESTART_RETRIES}x)`);
          process.stdout.write(
            `🌶️ *dispatch* [${label}] failed: session killed by gateway restart, ` +
            `max retries (${MAX_GW_RESTART_RETRIES}) exceeded\n` +
            `Summary: ${status.summary}\n`
          );
          process.exit(1);
        }
        const newRetryCount = retryCount + 1;
        process.stderr.write(
          `[watcher] gateway-restart-kill detected for [${label}] -- ` +
          `attempt ${newRetryCount}/${MAX_GW_RESTART_RETRIES}\n`
        );
        notify(
          `🌶️ Dispatch: [${label}] session killed by gateway restart -- ` +
          `re-dispatching (${newRetryCount}/${MAX_GW_RESTART_RETRIES})`
        );
        setGwRestartRetryCount(label, newRetryCount);
        if (respawnAfterGwRestart(label)) {
          process.stderr.write(
            `[watcher] [${label}] gw-restart retry ${newRetryCount} dispatched, continuing poll...\n`
          );
          await sleep(pollS * 1000);
          continue;
        } else {
          const gwRespawnMark = markLabelError(label,
            `gateway-restart-kill: respawn failed (attempt ${newRetryCount})`, replySelection);
          if (gwRespawnMark !== MARK_RECORDED) {
            deferTerminalOutcome(label, gwRespawnMark);
            await sleep(pollS * 1000);
            continue;
          }
          process.stdout.write(
            `🌶️ *dispatch* [${label}] failed: session killed by gateway restart, respawn failed\n`
          );
          process.exit(1);
        }
      }
      // lastReply or completion payload present -- session completed before/during kill; fall through to normal delivery
    }

    // -- Interrupted: session auto-resolved as incomplete ------------------
    // When cmdStatus auto-resolves a session as 'interrupted' (idle without
    // calling done), deliver the lastReply for diagnostics but exit non-zero
    // so the scheduler run is marked as error, not success.
    //
    // NOTE: Always resolve as 'interrupted', never 'done'. Only agent-side cmdDone may set status=done.
    if (status.status === 'interrupted') {
      const interruptedResult = dispatch('result', ['--label', label]);
      if (await emitInterruptedOutcome(label, status.summary, interruptedResult) === false) {
        // Returns only when the outcome was not recorded: poll again.
        await sleep(pollS * 1000);
        continue;
      }
    }

    // The recovery counters (529, gateway-restart and interrupted) are reset
    // by the done write itself, fenced against the row this poll read.
    // Returns only when the outcome was not recorded: poll again.
    deliverResult(label, terminalResult?.lastReply, status.summary, terminalCompletion);
    await sleep(pollS * 1000);
    continue;
  }

  // -- Path 2a: stop_reason early delivery (clean end_turn) --
  // If the last assistant message has stop_reason=end_turn and no tool calls
  // are in flight, deliver immediately without waiting for FLAT_WINDOW_MS.
  // This is the fast path for sessions that write stop_reason to JSONL.
  if (status.sessionKey) {
    const _e2a = getSessionStoreEntry(status.sessionKey);
    const _sid2a = _e2a?.sessionId || null;
    const _adir2a = agentFromSessionKey(status.sessionKey);
    const terminalJsonlReply = _sid2a ? getSessionTerminalReply(_sid2a, _adir2a, currentRetryBoundMs(status)) : null;
    if (_sid2a && terminalJsonlReply && isSessionCleanlyFinished(_sid2a, _adir2a)) {
      process.stderr.write(`[watcher] stop_reason=end_turn detected -- delivering early\n`);
      const result = dispatch('result', ['--label', label]);
      if (hasStructuredCompletion(result)) {
        deliverResult(label, result?.lastReply || terminalJsonlReply, 'completed (stop_reason=end_turn)', result?.completion || null);
      } else {
        deliverResult(label, terminalJsonlReply, 'completed (stop_reason=end_turn)', null);
      }
      // deliverResult exits, unless the outcome was not recorded: poll again.
      await sleep(pollS * 1000);
      continue;
    }
  }

  // -- Path 2: status says 'running' but session may be idle -
  // If the session has no recent activity, proactively check for a result.
  // This catches the gap where the session completed but status hasn't
  // auto-resolved yet. The watchdog guard in index.mjs defers auto-resolve
  // while this watcher's lastPing heartbeat is fresh (written every 60s);
  // this path handles normal completion before the ping goes stale.
  const ageMs = status.liveness?.ageMs;
  const livenessPolicy = getCurrentLivenessPolicy();
  const idleResultCheckMs = livenessPolicy.idleProbeMs;
  const idleFailureMs = livenessPolicy.idleFailureMs;
  if (ageMs != null && ageMs >= idleResultCheckMs) {
    // deliverResult and emitInterruptedOutcome exit, unless the outcome was
    // not recorded: then poll again.
    const result = dispatch('result', ['--label', label]);
    if (hasStructuredCompletion(result)) {
      deliverResult(label, result?.lastReply || null, null, result?.completion || null);
      await sleep(pollS * 1000);
      continue;
    }
    const terminalReply = getStrictTerminalReply(result, status);
    if (terminalReply) {
      deliverResult(label, terminalReply, 'completed (stop_reason=end_turn)', null);
      await sleep(pollS * 1000);
      continue;
    }

    const turnAbortReason = getSessionTurnAbortReason(status);
    if (turnAbortReason) {
      await emitInterruptedOutcome(label, turnAbortReason, {
        ...result,
        sessionKey: status.sessionKey,
        artifactEvidence: result?.artifactEvidence || getSessionArtifactEvidence(status),
      });
      await sleep(pollS * 1000);
      continue;
    }

    const stallReason = ageMs >= idleFailureMs
      ? getRunningSessionStallReason(status, idleFailureMs)
      : null;
    if (stallReason) {
      const artifactEvidence = result?.artifactEvidence || getSessionArtifactEvidence(status);
      if (artifactEvidence?.found) {
        // Artifact-backed stall: route to the interrupted (redispatchable)
        // outcome instead of error. emitInterruptedOutcome exits, unless the
        // outcome was not recorded: then poll again.
        await emitInterruptedOutcome(label, stallReason, {
          ...result,
          sessionKey: status.sessionKey,
          artifactEvidence,
        });
        await sleep(pollS * 1000);
        continue;
      } else {
        // No artifact evidence: a genuine stall with no recoverable output.
        // Mark the label error and terminate.
        process.stderr.write(`[watcher] [${label}] ${stallReason}\n`);
        const stallMark = markLabelError(label, stallReason, replySelection);
        if (stallMark !== MARK_RECORDED) {
          deferTerminalOutcome(label, stallMark);
          await sleep(pollS * 1000);
          continue;
        }
        process.stdout.write(
          `❌ *dispatch* [${label}] failed\n` +
          `Summary: ${stallReason}\n`
        );
        process.exit(1);
      }
    }
  }


  await sleep(pollS * 1000);
}
terminalDeferral = 'exit';

// Timed out -- try one last result check (status first: the reply is
// selected from the row read with it).
const finalStatus = readStatusForReply(label);
const finalResult = dispatch('result', ['--label', label]);
if (hasStructuredCompletion(finalResult)) {
  deliverResult(
    label,
    finalResult?.lastReply || null,
    finalStatus?.summary || null,
    finalResult?.completion || finalStatus?.completion || null,
  );
}
if (finalStatus?.status === 'done') {
  deliverResult(
    label,
    finalResult?.lastReply || null,
    finalStatus?.summary || null,
    finalResult?.completion || finalStatus?.completion || null,
  );
}
// If status is interrupted (auto-resolved as incomplete), exit non-zero
if (finalStatus?.status === 'interrupted') {
  process.stderr.write(`[watcher] [${label}] final status=interrupted -- session idle without completion\n`);
  await emitInterruptedOutcome(label, finalStatus?.summary, finalResult);
}

// -- Token-based activity check before steering ----------------------------
// Only steer if tokens have been flat for 3+ minutes post-deadline.
// If the session is still making model calls (tokens growing), stay silent.
function getTokenCount(sessionKey) {
  const gatewayTokens = sessionKey ? getSessionTokens(sessionKey) : null;
  if (typeof gatewayTokens === 'number') return gatewayTokens;
  try {
    const result = dispatch('status', ['--label', label]);
    // sessions.list via gateway would be better but dispatch status has liveness
    const tokens = result?.liveness?.tokens;
    return typeof tokens === 'number' ? tokens : null;
  } catch { return null; }
}

const statusAtDeadline = readStatusForReply(label);
let tokenSessionKey = statusAtDeadline?.sessionKey || recoverySessionKey || null;
let baselineTokens = getTokenCount(tokenSessionKey);
let flatSince = Date.now();

// Capture the internal sessionId (UUID) from the local store. It is distinct
// from the sessionKey (agent:main:subagent:UUID). Transcript freshness is a
// reliable activity signal when token counters/session timestamps are stale.
const _deadlineEntry = getSessionStoreEntry(tokenSessionKey);
const sessionInternalId = _deadlineEntry?.sessionId || null;
const sessionAgent = tokenSessionKey ? agentFromSessionKey(tokenSessionKey) : 'main';
let lastJsonlMtime = getSessionJsonlMtime(sessionInternalId, sessionAgent);

process.stderr.write(`[watcher] deadline hit for ${label} -- watching token activity (baseline: ${baselineTokens})\n`);
if (sessionInternalId) {
  process.stderr.write(`[watcher] ${label} JSONL tracking: sessionId=${sessionInternalId} mtime=${lastJsonlMtime}\n`);
}

// If the session already completed (gateway pruned it -> null tokens), exit cleanly.
if (statusAtDeadline?.status === 'done' || baselineTokens === null) {
  const r = dispatch('result', ['--label', label]);
  if (statusAtDeadline?.status === 'done') {
    // Route the authoritative deadline completion through the same durable
    // outbox path as every other watcher completion, even without a structured
    // payload. deliverResult exits after enqueueing or explicit fallback.
    deliverResult(
      label,
      r?.lastReply || null,
      statusAtDeadline?.summary || 'completed',
      r?.completion || statusAtDeadline?.completion || null,
    );
  }
  if (hasStructuredCompletion(r)) {
    deliverResult(label, r?.lastReply || null, statusAtDeadline?.summary || null, r?.completion || null);
  }
  // Truly no result and no tokens -- telemetry unavailable
  if (baselineTokens === null) {
    // Check if session is actually in the store (just mid-tool-call with no tokens yet)
    const entry = getSessionStoreEntry(tokenSessionKey);
    if (!entry) {
      // Session truly not found -- telemetry unavailable, exit
      process.stderr.write(`[watcher] token telemetry unavailable for ${label}; session not in store\n`);
      const unavailableMark = markLabelError(label, `timed out after ${timeoutS}s -- token telemetry unavailable`, replySelection);
      emitTimeoutOutcome(label, unavailableMark, `⏱ dispatch [${label}] timed out after ${timeoutS}s -- token telemetry unavailable; no steer/kill attempted`, r);
    }
    // Session IS in store but no tokens -- mid-tool-call, fall through to activity window
    // Use updatedAt as activity signal instead of tokens
    process.stderr.write(`[watcher] ${label} in store but no tokens (mid-tool-call?) -- using updatedAt as activity signal\n`);
    baselineTokens = -1; // sentinel: token-free mode
  }
}

while (Date.now() - flatSince < FLAT_WINDOW_MS) {
  await sleep(ACTIVITY_POLL_MS);

  // Delivered?
  const st = readStatusForReply(label);
  if (st?.sessionKey && !tokenSessionKey) tokenSessionKey = st.sessionKey;
  if (st?.status === 'done') {
    const r = dispatch('result', ['--label', label]);
    // deliverResult calls process.exit(0) internally
    deliverResult(label, r?.lastReply || null, st.summary, r?.completion || st?.completion || null);
  }
  const r2 = dispatch('result', ['--label', label]);
  if (hasStructuredCompletion(r2)) {
    // deliverResult calls process.exit(0) internally
    deliverResult(label, r2?.lastReply || null, null, r2?.completion || null);
  }

  // Token growth?
  const cur = getTokenCount(tokenSessionKey);
  if (cur === null) {
    // Check updatedAt as fallback -- if session is still in store and recently updated, keep waiting
    const entry = getSessionStoreEntry(tokenSessionKey);
    if (!entry) {
      process.stderr.write(`[watcher] token telemetry lost for ${label}; session gone from store\n`);
      const lostMark = markLabelError(label, `timed out after ${timeoutS}s -- token telemetry lost`, replySelection);
      const tokenLostResult = dispatch('result', ['--label', label]);
      emitTimeoutOutcome(label, lostMark, `⏱ dispatch [${label}] timed out after ${timeoutS}s -- token telemetry lost; no steer/kill attempted`, tokenLostResult);
    }
    // Still in store -- check if updatedAt advanced (tool call still running)
    // Normalize: updatedAt may be seconds or milliseconds depending on agent framework version
    const rawUpdatedAt = entry.updatedAt;
    const updatedAt = (typeof rawUpdatedAt === 'number' && rawUpdatedAt < 1e12)
      ? rawUpdatedAt * 1000   // seconds -> milliseconds
      : rawUpdatedAt;
    if (typeof updatedAt === 'number' && updatedAt > flatSince) {
      process.stderr.write(`[watcher] ${label} no tokens but updatedAt advanced -- tool call active, resetting flat timer\n`);
      flatSince = Date.now();
    } else {
      process.stderr.write(`[watcher] ${label} no tokens, updatedAt not advancing -- may be stuck\n`);
    }
    // Don't exit -- let FLAT_WINDOW_MS timeout handle the stuck case normally
    continue;
  }
  // Normal token comparison (skip if in token-free sentinel mode)
  if (baselineTokens !== -1 && cur > baselineTokens) {
    process.stderr.write(`[watcher] ${label} still active (${baselineTokens}->${cur} tokens), resetting flat timer\n`);
    baselineTokens = cur;
    flatSince = Date.now();
  } else if (baselineTokens === -1 && cur > 0) {
    // Tokens appeared for the first time -- switch from sentinel to real token tracking
    process.stderr.write(`[watcher] ${label} tokens now available (${cur}), switching to token tracking\n`);
    baselineTokens = cur;
    flatSince = Date.now();
  }

  // -- JSONL mtime check -----------------------------------------------------
  // Most reliable activity signal for spawned subagent sessions: OpenClaw does
  // NOT flush totalTokens or updatedAt in sessions.json during active turns, but
  // the JSONL file IS written continuously. If the mtime advanced since last
  // check by >1s, the session is actively processing -- reset the flat timer.
  const curJsonlMtime = getSessionJsonlMtime(sessionInternalId, sessionAgent);
  if (curJsonlMtime !== null) {
    if (lastJsonlMtime !== null && curJsonlMtime > lastJsonlMtime + 1000) {
      process.stderr.write(
        `[watcher] ${label} JSONL mtime advanced (${lastJsonlMtime}->${curJsonlMtime}ms), ` +
        `session active -- resetting flat timer\n`
      );
      lastJsonlMtime = curJsonlMtime;
      flatSince = Date.now();
    } else if (lastJsonlMtime === null) {
      // First observation -- just record, don't reset yet
      process.stderr.write(`[watcher] ${label} JSONL mtime first observation: ${curJsonlMtime}\n`);
      lastJsonlMtime = curJsonlMtime;
    }
  }
}

// -- Pre-steer JSONL sanity check ------------------------------------------
// Before triggering recovery, verify the session is not currently
// mid-turn. A mid-turn session has an in-flight tool call (JSONL last entry
// is tool_use or tool_result) -- steering or declaring it done would interrupt
// active work and produce a partial/zombie result.
//
// If mid-turn is detected AND the JSONL was modified recently, extend the flat
// window one time to let the turn complete naturally.
if (sessionInternalId) {
  const midTurnReason = getJsonlMidTurnReason(sessionInternalId, sessionAgent);
  if (midTurnReason) {
    process.stderr.write(
      `[watcher] ${label} pre-steer sanity check: ${midTurnReason} -- ` +
      `session is mid-turn, extending flat window once\n`
    );
    notify(`🌶️ Dispatch: [${label}] pre-steer: mid-turn detected (${midTurnReason}), extending wait`);
    flatSince = Date.now();
    // Re-enter the flat window loop for one more FLAT_WINDOW_MS extension
    while (Date.now() - flatSince < FLAT_WINDOW_MS) {
      await sleep(ACTIVITY_POLL_MS);

      // Check for completion
      const stExt = readStatusForReply(label);
      if (stExt?.status === 'done') {
        const rExt = dispatch('result', ['--label', label]);
        // deliverResult calls process.exit(0) internally
        deliverResult(label, rExt?.lastReply || null, stExt.summary, rExt?.completion || stExt?.completion || null);
      }
      const rExt2 = dispatch('result', ['--label', label]);
      if (hasStructuredCompletion(rExt2)) {
        // deliverResult calls process.exit(0) internally
        deliverResult(label, rExt2?.lastReply || null, null, rExt2?.completion || null);
      }

      // JSONL mtime check during extended wait
      const extMtime = getSessionJsonlMtime(sessionInternalId, sessionAgent);
      if (extMtime !== null && lastJsonlMtime !== null && extMtime > lastJsonlMtime + 1000) {
        process.stderr.write(
          `[watcher] ${label} JSONL mtime advanced during extended wait (${lastJsonlMtime}->${extMtime}ms), resetting flat timer\n`
        );
        lastJsonlMtime = extMtime;
        flatSince = Date.now();
      } else if (extMtime !== null) {
        lastJsonlMtime = extMtime;
      }

      // Token growth check during extended wait
      const extTokens = getTokenCount(tokenSessionKey);
      if (extTokens !== null && baselineTokens !== -1 && extTokens > baselineTokens) {
        process.stderr.write(`[watcher] ${label} tokens advanced during extended wait, resetting flat timer\n`);
        baselineTokens = extTokens;
        flatSince = Date.now();
      }
    }
    // Extended window expired -- proceed to steer regardless
    process.stderr.write(`[watcher] ${label} extended mid-turn wait expired -- proceeding to steer\n`);
  }
}

// 3 min of genuinely flat tokens -- now steer
process.stderr.write(`[watcher] ${label} inactive 3min post-deadline -- entering steer\n`);

// Get sessionKey for steer/kill
const statusForSteer = dispatch('status', ['--label', label]);
const steerSessionKey = statusForSteer?.sessionKey || null;

const steerRounds = [
  { waitMs: 30_000,  msg: "Watcher check: if you're done, please send your final reply now. If still working, continue and ignore this." },
  { waitMs: 60_000,  msg: "Watcher final check: please send your final reply now, or the session will be terminated in 2 minutes." },
  { waitMs: 120_000, msg: null }, // kill round
];

for (const round of steerRounds) {
  if (round.msg && steerSessionKey) {
    process.stderr.write(`[watcher] steering ${label}: "${round.msg.slice(0, 60)}..."\n`);
    if (!steerSession(steerSessionKey, round.msg)) {
      process.stderr.write(`[watcher] steer for ${label} was not confirmed; the gateway may still have accepted it\n`);
    }
  }
  await sleep(round.waitMs);

  const st2 = readStatusForReply(label);
  if (st2?.status === 'done') {
    const r3 = dispatch('result', ['--label', label]);
    // deliverResult calls process.exit(0) internally
    deliverResult(label, r3?.lastReply || null, st2.summary, r3?.completion || st2?.completion || null);
  }
  const r3 = dispatch('result', ['--label', label]);
  if (hasStructuredCompletion(r3)) {
    // deliverResult calls process.exit(0) internally
    deliverResult(label, r3?.lastReply || null, null, r3?.completion || null);
  }

  if (!round.msg && steerSessionKey) {
    process.stderr.write(`[watcher] killing stuck session ${label}\n`);
    if (!killSession(steerSessionKey)) {
      process.stderr.write(`[watcher] kill for ${label} was not confirmed; the session may still be running\n`);
    }
    // Wait up to 30s for confirmation
    for (let i = 0; i < 6; i++) {
      await sleep(5000);
      const st3 = readStatusForReply(label);
      if (st3?.status === 'done') {
        // Check if a result was captured before marking as error
        const r4 = dispatch('result', ['--label', label]);
        if (hasStructuredCompletion(r4)) {
          deliverResult(label, r4?.lastReply || null, st3.summary, r4?.completion || st3?.completion || null); // deliverResult calls process.exit(0)
        }
        const killedMark = markLabelError(label, 'timed out -- killed after steer attempts (no result captured)', replySelection);
        emitTimeoutOutcome(label, killedMark, `⏱ dispatch [${label}] killed after steer attempts -- no result captured`, r4);
      }
    }
  }
}

const timeoutMark = markLabelError(label, `timed out after ${timeoutS}s -- killed after steer attempts`, replySelection);
const timeoutResult = dispatch('result', ['--label', label]);
emitTimeoutOutcome(label, timeoutMark, `⏱ dispatch [${label}] timed out after ${timeoutS}s -- session killed after steer attempts`, timeoutResult);
