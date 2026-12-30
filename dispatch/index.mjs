#!/usr/bin/env node
/**
 * dispatch -- Sub-agent dispatch CLI for OpenClaw
 *
 * Spawns and steers isolated agent sessions via the OpenClaw Gateway API.
 * Tracks label->session mappings in a local JSON ledger.
 *
 * Subcommands:
 *   enqueue    Spawn a session via gateway, store label->sessionKey, return immediately
 *              (from an OpenClaw agent shell: prepare a sessions_spawn call instead)
 *   adopt      Record the session an agent started with sessions_spawn for a prepared label
 *   status     Query session status by label
 *   stuck      Find sessions running past threshold with no activity
 *   result     Get last assistant message from a session
 *   route      Get durable authoritative source route for follow-up
 *   send       Send a message INTO a running session (mid-session steering)
 *   steer      Alias for send -- explicitly for mid-session course correction
 *   heartbeat  Check session liveness
 *   list       List all tracked labels
 *   sync       Reconcile labels.json with sessions store state
 *   done       Agent-side completion signal -- set label status=done immediately
 *
 * Exit codes:
 *   0  -- success / nothing stuck
 *   1  -- stuck runs found, or hard error
 *   2  -- argument error
 *   3  -- OpenClaw refused a Gateway turn from an agent shell (ATTRIBUTED_SPAWN_REQUIRED)
 *   4  -- refused: the label already holds a live in-flight run (IN_FLIGHT_REFUSED;
 *          re-run with --force-retry to take over explicitly)
 *   5  -- send: the message was definitely not delivered (no session for the
 *          label, or a typed Gateway refusal); exit 1 means the outcome is unknown
 *
 * Usage: openclaw-scheduler <subcommand> [options]
 */

import { readFileSync, writeFileSync, existsSync, statSync, openSync, readSync, closeSync, renameSync, mkdirSync, unlinkSync } from 'fs';
import { dirname, join, resolve as pathResolve, sep } from 'path';
import { fileURLToPath } from 'url';
import { createHash, randomUUID } from 'crypto';
import { execFileSync } from 'child_process';
import { homedir } from 'os';
import Database from 'better-sqlite3';
import { withLabelsLock } from './label-lock.mjs';
import {
  buildCompletionSignalInstructions,
  buildTerminalCompletionPayload,
  extractLastMeaningfulAssistantReplyFromEntries,
  extractTerminalAssistantReplyFromEntries,
  getCompletionAuthoritativeSummary,
  hasCompletionSignal,
  resolveCompletionDelivery,
  taskRequiresGitSha,
} from './completion.mjs';
import {
  buildAutoResolvedIncompleteSummary,
  getDispatchGatewayTimeoutSeconds,
  getDispatchLivenessPolicy,
} from './liveness.mjs';
import { resolveDispatchStateDir, resolveLabelsPath } from './paths.mjs';
import {
  onStarted,
  onFinished,
  onStuck,
  enqueueCompletionNotification,
  resetCompletionDeliveryClaim,
  labelCompletionIdentity,
} from './hooks.mjs';
import { resolveMessageInput } from './message-input.mjs';
import { resolveDefaultDispatchModel, probeModelAvailability, selectProbeModel } from './default-model.mjs';
import { resolveOpenClawGatewayErrLogPath, resolveOpenClawGatewayToken } from './openclaw-env.mjs';
import {
  activeRetryInFlight,
  isOverloadError,
  matchesRetryExpectation,
  noteTerminalOutcome,
  parseRetryExpectation,
  predatesRetryAttempt,
  recordsTerminalOutcome,
  RETRY_EXPECTATION_MISMATCH_EXIT_CODE,
  retryAttemptBoundMs,
  retryExpectation,
  SEND_NOT_DELIVERED_EXIT_CODE,
} from './overload.mjs';
import {
  assertRouteMatchesSource,
  normalizeRoute,
  parseOriginRoute,
  parseSourceContext,
  sourceContextToOrigin,
  sourceContextToSchedulerFields,
  effectiveDeliveryTarget,
} from './source-context.mjs';
import { callGatewayRpc, GatewayRpcError } from './gateway-rpc.mjs';
import {
  projectOpenClawTranscriptEntries,
  readOpenClawSessionStore,
  readOpenClawTranscriptTail,
} from './session-store.mjs';
import { getJsonlTurnAbortReason } from './turn-abort.mjs';
import { buildDispatchDeliverySurface } from '../scripts/dispatch-cli-utils.mjs';
import { guardVersionMismatch, guardWarningLine, readPackageVersion } from '../version-guard.js';
import {
  agentIdFromSessionKey as validatedAgentIdFromSessionKey,
  assertValidAgentId,
  assertValidSessionId,
  assertValidSessionKey,
  assertSessionKeyForAgent,
  buildGatewayEndpointUrl,
  buildGatewaySessionUrl,
  parseGatewayBaseUrl,
  toNullPrototypeRecord,
} from '../identifiers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Client version stamp: the daemon logs labels enqueued by a CLI copy that
// predates this field (no self-check possible on the client side).
const CLIENT_VERSION = readPackageVersion(dirname(__dirname));
const HOME_DIR = process.env.HOME || homedir();
const GATEWAY_BASE_URL = parseGatewayBaseUrl(
  process.env.OPENCLAW_GATEWAY_URL || 'http://127.0.0.1:18789',
);
const gatewayEndpointUrl = endpoint => buildGatewayEndpointUrl(GATEWAY_BASE_URL, endpoint);
const GATEWAY_TOOLS_INVOKE_URL = gatewayEndpointUrl('tools/invoke');
let labelsCache = null;
let labelsCacheSignature = null;
let labelsCacheError = null;

// -- Invocation Directory -------------------------------------
// When invoked via symlink (e.g. my-brand/index.mjs -> dispatch/index.mjs),
// __dirname resolves to the real path (dispatch/). INVOKE_DIR resolves to the
// symlink's directory so config.json, labels.json, and self-references use the
// wrapper's directory instead of the shared module's.

const INVOKE_DIR = (() => {
  try {
    const argv1 = process.argv[1];
    if (argv1) return dirname(pathResolve(argv1));
  } catch {}
  return __dirname;
})();

// -- Config ---------------------------------------------------

const LABELS_STATE_DIR = resolveDispatchStateDir();
const LABELS_PATH = resolveLabelsPath({
  legacyCandidates: [join(INVOKE_DIR, 'labels.json'), join(__dirname, 'labels.json')],
});

/** Load dispatch config from config.json.
 *  Resolution order:
 *    1. DISPATCH_CONFIG_DIR env var (branded wrapper deployments)
 *    2. INVOKE_DIR (argv[1] dirname -- supports symlink-based branding)
 *    3. __dirname (dispatch module directory -- fallback)
 */
function loadConfig() {
  const searchDirs = [];
  if (process.env.DISPATCH_CONFIG_DIR) searchDirs.push(pathResolve(process.env.DISPATCH_CONFIG_DIR));
  if (!searchDirs.includes(INVOKE_DIR)) searchDirs.push(INVOKE_DIR);
  if (!searchDirs.includes(__dirname)) searchDirs.push(__dirname);

  for (const dir of searchDirs) {
    try {
      const cfgPath = join(dir, 'config.json');
      return JSON.parse(readFileSync(cfgPath, 'utf-8'));
    } catch { /* try next */ }
  }
  return {};
}

const config = loadConfig();
const BRAND = config.name ?? 'dispatch';
const DEFAULT_DISPATCH_MODEL = resolveDefaultDispatchModel({
  dispatchConfig: config,
  env: process.env,
  homeDir: HOME_DIR,
});

/** Load gateway auth token from env or the OpenClaw config (honors OPENCLAW_STATE_DIR/OPENCLAW_CONFIG_PATH). */
const GATEWAY_TOKEN = resolveOpenClawGatewayToken({ env: process.env, homeDir: HOME_DIR });

// -- Helpers --------------------------------------------------

function die(msg, code = 1) {
  process.stderr.write(`[${BRAND}] ${msg}\n`);
  process.exit(code);
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

function deployedSchedulerDispatchPath(fileName) {
  return join(
    HOME_DIR,
    '.openclaw',
    'packages',
    'openclaw-scheduler',
    'node_modules',
    'openclaw-scheduler',
    'dispatch',
    fileName,
  );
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

function currentDirLooksLikeBrandWrapper() {
  return !existsSync(join(__dirname, '..', 'cli.js'));
}

function resolveDispatchScriptPath(fileName) {
  const localPath = join(__dirname, fileName);
  const deployedPath = deployedSchedulerDispatchPath(fileName);
  const preferDeployed = currentDirLooksLikeBrandWrapper();
  const candidates = [
    fileName === 'index.mjs' ? process.env.DISPATCH_INDEX_PATH : null,
    preferDeployed ? deployedPath : localPath,
    preferDeployed ? localPath : deployedPath,
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate;
    } catch {}
  }

  return localPath;
}

function resolvePersistentNodePath() {
  const explicit = process.env.OPENCLAW_NODE_PATH ||
    process.env.OPENCLAW_NODE ||
    process.env.NODE_BINARY;
  if (explicit) return explicit;

  const execPath = process.execPath || 'node';
  const homebrewNode = execPath.startsWith('/opt/homebrew/')
    ? '/opt/homebrew/bin/node'
    : execPath.startsWith('/usr/local/')
      ? '/usr/local/bin/node'
      : null;
  const isVersionedHomebrewPath = /\/(?:Cellar|opt)\/node(?:@[^/]+)?\//.test(execPath);

  if (homebrewNode && isVersionedHomebrewPath) {
    try {
      if (existsSync(homebrewNode)) return homebrewNode;
    } catch {}
  }

  return execPath;
}

function dispatchConfigDirForChild() {
  return process.env.DISPATCH_CONFIG_DIR || INVOKE_DIR;
}

function toTimestampMs(value) {
  if (value == null) return null;
  if (typeof value === 'number') {
    return value < 1e12 ? value * 1000 : value;
  }
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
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

// -- Labels Ledger --------------------------------------------

function getLabelsSignature() {
  try {
    const stats = statSync(LABELS_PATH);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return 'missing';
  }
}

function loadLabels() {
  const signature = getLabelsSignature();
  if (labelsCache && labelsCacheSignature === signature) {
    return labelsCache;
  }
  try {
    const labels = toNullPrototypeRecord(
      JSON.parse(readFileSync(LABELS_PATH, 'utf-8')),
      'labels ledger',
    );
    labelsCache = labels;
    labelsCacheSignature = signature;
    labelsCacheError = null;
    return labels;
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      process.stderr.write(`[${BRAND}] Refusing invalid labels ledger: ${error.message}\n`);
      labelsCacheError = error;
    } else {
      labelsCacheError = null;
    }
    labelsCache = Object.create(null);
    labelsCacheSignature = signature;
    return labelsCache;
  }
}

function saveLabels(labels) {
  const tmp = LABELS_PATH + '.tmp.' + process.pid;
  writeFileSync(tmp, JSON.stringify(labels, null, 2) + '\n');
  renameSync(tmp, LABELS_PATH);
  labelsCache = labels;
  labelsCacheSignature = getLabelsSignature();
  labelsCacheError = null;
}

function mutateLabels(mutator) {
  // Cross-process lock: labels.json is mutated by the enqueue CLI, per-tick
  // watcher processes, and status/result/sync CLIs concurrently. The lock
  // serializes the read-modify-write window so a stale reader can no longer
  // clobber fields another process just wrote. Always re-read the ledger
  // after acquiring the lock.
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
      saveLabels(labels);
    }
    return labels;
  });
}

function assertValidLabelSessionMetadata(name, entry) {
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
    const sourceContext = parseSourceContext(
      entry.sourceContext,
      `sourceContext for label ${JSON.stringify(name)}`,
    );
    assertRouteMatchesSource(
      sourceContext,
      entry.deliverChannel,
      entry.deliverTo,
      `delivery route for label ${JSON.stringify(name)}`,
    );
    const originRoute = parseOriginRoute(entry.origin, `origin for label ${JSON.stringify(name)}`);
    if (!originRoute) {
      throw new Error(`origin for label ${JSON.stringify(name)} must match its authoritative sourceContext`);
    }
    assertRouteMatchesSource(
      sourceContext,
      originRoute.channel,
      originRoute.target,
      `origin for label ${JSON.stringify(name)}`,
    );
  }
  return entry;
}

function quarantineLabelSessionMetadata(name, error) {
  const reason = `Rejected unsafe legacy session metadata for label ${JSON.stringify(name)}: ${error.message}`;
  const labels = mutateLabels((current) => {
    const entry = current[name];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      current[name] = {};
    }
    delete current[name].agent;
    delete current[name].sessionKey;
    delete current[name].sessionId;
    delete current[name].origin;
    delete current[name].deliverTo;
    delete current[name].deliverChannel;
    delete current[name].sourceContext;
    current[name].deliveryMode = 'none';
    current[name].deliveryDisabled = true;
    current[name].deliveryDisabledReason = 'unsafe persisted routing metadata';
    current[name].status = 'error';
    current[name].error = reason;
    current[name].summary = reason;
    current[name].metadataRejectedAt = new Date().toISOString();
    noteTerminalOutcome(current[name]);
  });
  process.stderr.write(`[${BRAND}] ${reason}\n`);
  return labels[name];
}

function getLabel(name) {
  const entry = loadLabels()[name] || null;
  if (!entry) return null;
  try {
    return assertValidLabelSessionMetadata(name, entry);
  } catch (error) {
    return quarantineLabelSessionMetadata(name, error);
  }
}

function loadValidatedLabels() {
  const labels = loadLabels();
  for (const [name, entry] of Object.entries(labels)) {
    try {
      assertValidLabelSessionMetadata(name, entry);
    } catch (error) {
      quarantineLabelSessionMetadata(name, error);
    }
  }
  return loadLabels();
}

// Label statuses whose write records an outcome (see noteTerminalOutcome).
const TERMINAL_OUTCOME_STATUSES = new Set(['error', 'interrupted', 'done']);

/**
 * Merge `data` into label `name` inside a mutateLabels transaction. A write
 * that sets a terminal status records a new outcome (bumps outcomeRevision),
 * unless the row already records that very outcome (the same status and
 * field values): recording it again would invalidate a live 529 retry claim
 * without any new failure, so such a write is skipped. Metadata-only updates
 * never touch the revision. Returns false when nothing was written.
 */
function applyLabelUpdate(current, name, data) {
  const setsStatus = Boolean(data) && Object.prototype.hasOwnProperty.call(data, 'status');
  if (setsStatus && TERMINAL_OUTCOME_STATUSES.has(data.status)) {
    const fields = { ...data };
    delete fields.status;
    if (recordsTerminalOutcome(current[name], data.status, fields)) return false;
  }
  const updated = { ...current[name], ...data, updatedAt: new Date().toISOString() };
  if (setsStatus) noteTerminalOutcome(updated);
  assertValidLabelSessionMetadata(name, updated);
  current[name] = updated;
  return true;
}

function setLabel(name, data) {
  return mutateLabels((current) => applyLabelUpdate(current, name, data))[name];
}

function setLabelDone(name, data) {
  return setLabel(name, { ...data, status: 'done', error: null });
}

// The outcome status, sync and stuck record for a session the store shows completed.
const RECOVERED_DONE_OUTCOME = Object.freeze({
  status: 'done',
  error: null,
  summary: 'Recovered completed session from OpenClaw SQLite state',
});

/**
 * Record a terminal outcome that a status, sync or stuck poll derived from
 * what it observed, only while the label row is still the row it inspected.
 * `seen` is retryExpectation(row) taken when the poll read the row: its run
 * and retry attempt, status, error and outcome revision. A delayed poll can
 * otherwise land after another poll recorded the same failure and a watcher
 * claimed its 529 retry; writing then would bump the outcome revision and
 * invalidate the live claim, so another continuation could be sent while the
 * first is pending. A row that changed since it was read is left alone (the
 * next poll observes it afresh), and so is a row that already records this
 * outcome. Returns true only when the outcome was written: callers disarm the
 * watchdog and report the resolution only then.
 */
function recordObservedOutcome(name, seen, data) {
  let written = false;
  mutateLabels((current) => {
    if (!matchesRetryExpectation(current[name], seen)) return false;
    written = applyLabelUpdate(current, name, data);
    return written;
  });
  return written;
}

function effectiveCompletionSummary(entry, lastReply = null) {
  if (!entry || typeof entry !== 'object') return null;

  if (hasCompletionSignal(entry.completion)) {
    const authoritativeSummary = getCompletionAuthoritativeSummary(entry.completion);
    if (authoritativeSummary) return authoritativeSummary;
  }

  if (entry.summary) return entry.summary;

  if (lastReply) {
    const resolved = resolveCompletionDelivery({
      lastReply,
      completion: null,
      fallbackSummary: null,
    });
    if (resolved?.summary) return resolved.summary;
    return lastReply.slice(0, 500);
  }

  return null;
}

// -- Gateway Calls --------------------------------------------

/**
 * Call a gateway RPC method via `openclaw gateway call`.
 * Returns parsed JSON response.
 */
function gatewayCall(method, params = {}, opts = {}) {
  return callGatewayRpc(method, params, {
    ...opts,
    gatewayToken: GATEWAY_TOKEN,
  });
}

// -- OpenClaw agent exec shells -------------------------------
//
// OpenClaw marks every agent exec shell with OPENCLAW_SHELL=exec, and subagent
// exec shells with OPENCLAW_SUBAGENT_EXEC=1. From 2026.9.6 its CLI refuses a
// Gateway `agent` turn from such a shell because the turn would lose
// inter-session attribution; the supported route is the agent's own attributed
// tool (sessions_spawn, sessions_send). From a marked shell dispatch therefore
// prepares that tool call and records the label instead of starting a turn.
// The markers only deny: dispatch never removes them, never retries through
// another Gateway surface, and never treats them as authority.

const GATEWAY_ROUTES = new Set(['auto', 'gateway', 'tool']);
// Stable text of OpenClaw's refusal (src/gateway/operator-cli-message-input.ts).
const ATTRIBUTION_REFUSAL_TEXT = 'would lose inter-session attribution';
const EXIT_ATTRIBUTED_SPAWN_REQUIRED = 3;
const AWAITING_SPAWN = 'awaiting-spawn';
// The requesting agent calls its tool and adopt within seconds of enqueue.
const AWAITING_SPAWN_STALE_MS = 15 * 60 * 1000;

// -- In-flight guard --------------------------------------------------------
// Two processes must never start two live sessions on the same label (the
// 2026-10-05 double-dispatch race: an unconditional setLabel in both enqueue
// routes let a second fresh spawn clobber a live row). A fresh enqueue is
// therefore refused while the label's row still holds an in-flight run: a
// status in {"", running, queued, awaiting-spawn, unknown} that is FRESH --
// lastPing within 3 min (matching the watcher's FLAT_WINDOW_MS), or, for rows
// with no heartbeat (claims, unmonitored runs, failed activations), the spawn
// anchor within the run's own gateway lifetime plus 3 min; awaiting-spawn rows
// are fresh until 15 min old (AWAITING_SPAWN_STALE_MS).
// Stale or wedged rows are NOT refused: takeover is how a dead run recovers.
// The designed recovery paths (interrupted redispatch, 529 retry, gateway-
// restart respawn) take over explicitly with --force-retry.
const INFLIGHT_STATUSES = new Set(['', 'running', 'queued', 'awaiting-spawn', 'unknown']);
const INFLIGHT_FRESH_MS = 3 * 60 * 1000;
const EXIT_IN_FLIGHT_REFUSED = 4;

class InFlightRefusal extends Error {
  constructor(payload) {
    super(`enqueue refused: label ${JSON.stringify(payload.label)} has an in-flight run`);
    this.name = 'InFlightRefusal';
    this.payload = payload;
  }
}

/**
 * In-flight guard decision: does `entry` hold a live run that a fresh session
 * must not duplicate? Returns a machine-parseable refusal payload, or null
 * when the row may be taken over (missing, terminal, or stale/wedged).
 */
function inflightGuardCheck(label, entry, nowMs = Date.now()) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const status = entry.status == null ? '' : String(entry.status);
  if (!INFLIGHT_STATUSES.has(status)) return null;

  const sessionKey = typeof entry.sessionKey === 'string' && entry.sessionKey ? entry.sessionKey : null;
  const lastPingAt = toTimestampMs(entry.lastPing);
  const lastPingAgeSeconds = lastPingAt == null ? null : Math.round((nowMs - lastPingAt) / 1000);
  let ageMs;
  if (status === AWAITING_SPAWN) {
    // A prepared tool spawn carries no sessionKey yet; the run's age is its
    // preparedAt (written by prepareAttributedSpawn on every record).
    const startedAt = toTimestampMs(entry.preparedAt ?? entry.updatedAt);
    ageMs = startedAt == null ? 0 : Math.max(0, nowMs - startedAt);
    if (ageMs >= AWAITING_SPAWN_STALE_MS) return null;
  } else {
    // An in-flight status without a sessionKey is a wedged or mid-write row,
    // not a live run: take it over.
    if (!sessionKey) return null;
    if (lastPingAt != null) {
      ageMs = Math.max(0, nowMs - lastPingAt);
      if (ageMs >= INFLIGHT_FRESH_MS) return null;
    } else {
      // No heartbeat: a claim row (gateway call in flight, or an uncertain
      // failure), an unmonitored run (--no-monitor or no delivery target arms
      // no watcher, so lastPing stays null while the turn is healthy), or a
      // run whose activation failed. None of these ever pings, so the 3-minute
      // heartbeat window would call a healthy run dead and let a second fresh
      // enqueue duplicate it. Such a row stays live until the gateway has
      // ended the turn: its own gateway lifetime plus the heartbeat window.
      // A row with no usable anchor at all is treated as fresh.
      const anchorAt = toTimestampMs(entry.spawnedAt ?? entry.updatedAt);
      ageMs = anchorAt == null ? 0 : Math.max(0, nowMs - anchorAt);
      if (anchorAt != null && ageMs >= unheartbeatLiveWindowMs(entry)) return null;
    }
  }
  return {
    ok: false,
    refused: 'in-flight',
    label,
    existing: {
      status,
      sessionKey,
      ageSeconds: Math.round(ageMs / 1000),
      lastPingAgeSeconds,
    },
    message: `Refused: label "${label}" already holds an in-flight run (status=${JSON.stringify(status)}, session=${JSON.stringify(sessionKey)}, ${Math.round(ageMs / 1000)}s old${lastPingAt != null ? `, last ping ${lastPingAgeSeconds}s ago` : ''}). ` +
      'Starting a second fresh session on the same label is not allowed. Wait for the in-flight run to settle ' +
      `(${BRAND} status --label "${label}"), or take over explicitly with --force-retry (the designed recovery path).`,
  };
}

/**
 * How long a row with no heartbeat can still hold a live run: the gateway
 * agent timeout of its own spawn (the gateway ends the turn by then) plus the
 * heartbeat window. Claim rows record that timeout before the gateway call;
 * rows without it fall back to the dispatch timeout fields, then 300s.
 */
function unheartbeatLiveWindowMs(entry) {
  const recorded = Number(entry.gatewayTimeoutSeconds);
  const lifetimeSeconds = Number.isFinite(recorded) && recorded > 0
    ? recorded
    : getDispatchGatewayTimeoutSeconds(entry, { lane: 'subagent' });
  return lifetimeSeconds * 1000 + INFLIGHT_FRESH_MS;
}

/** Machine-parseable refusal on stdout + human remedy on stderr, exit 4. */
function emitInFlightRefusal(payload) {
  out(payload);
  process.stderr.write(`[${BRAND}] ${payload.message}\n`);
  process.exit(EXIT_IN_FLIGHT_REFUSED);
}

// -- Retry expectation (--expect-retry) -------------------------------------
// A 529 retry's fresh-session fallback checks the label is still the error it
// claimed and then runs `enqueue --force-retry`. An enqueue or adopt that
// replaces the label in between would be overwritten by the forced spawn, so
// the fallback passes the claimed state and the fresh reservation (the same
// ledger transaction that runs the in-flight guard) refuses when the row no
// longer matches it: nothing is written and no session is started.

class RetryExpectationMismatch extends Error {
  constructor(payload) {
    super(`enqueue refused: label ${JSON.stringify(payload.label)} changed since the retry was claimed`);
    this.name = 'RetryExpectationMismatch';
    this.payload = payload;
  }
}

/** Throw RetryExpectationMismatch unless `entry` still matches `expectRetry` (when given). */
function assertRetryExpectation(label, entry, expectRetry) {
  if (!expectRetry || matchesRetryExpectation(entry, expectRetry)) return;
  const status = entry && typeof entry === 'object' && entry.status != null ? String(entry.status) : null;
  throw new RetryExpectationMismatch({
    ok: false,
    refused: 'retry-changed',
    label,
    existing: { status },
    message: `Refused: label "${label}" is no longer the retry state given with --expect-retry ` +
      `(status=${JSON.stringify(status)}); another run or outcome replaced it, so no fresh session was started.`,
  });
}

/** Machine-parseable refusal on stdout + reason on stderr, exit 6. */
function emitRetryExpectationMismatch(payload) {
  out(payload);
  process.stderr.write(`[${BRAND}] ${payload.message}\n`);
  process.exit(RETRY_EXPECTATION_MISMATCH_EXIT_CODE);
}

/**
 * Gateway route: reserve a fresh spawn on the label BEFORE the gateway call.
 * The ~15s window between a ledger check and the gateway spawn is where a
 * second process would slip in, so the claim runs under the labels lock and
 * re-reads the row after acquisition. The claim row (status running, the new
 * sessionKey, no runId yet) is replaced by the successful spawn's record only
 * while this process still owns it (finalizeFreshSpawn). The claim keeps the
 * row it replaced so a certain refusal can restore it, and records the run's
 * timeouts so the guard knows how long an unheartbeated claim can be live.
 */
function claimFreshSpawn(label, { sessionKey, agent, forceRetry, expectRetry = null, timeoutSeconds, gatewayTimeoutSeconds }) {
  const claimedAt = new Date().toISOString();
  let prior = null;
  mutateLabels((labels) => {
    const existing = labels[label];
    assertRetryExpectation(label, existing, expectRetry);
    const refusal = inflightGuardCheck(label, existing);
    if (refusal && !forceRetry) throw new InFlightRefusal(refusal);
    prior = existing && typeof existing === 'object' && !Array.isArray(existing)
      ? structuredClone(existing)
      : null;
    const data = {
      ...clearedHandoffRunState(),
      sessionKey,
      agent,
      mode:       'fresh',
      status:     'running',
      clientVersion: CLIENT_VERSION,
      spawnedAt:  claimedAt,
      runId:      null,
      claimedAt,
      lastPing:   null,
      summary:    null,
      error:      null,
      completion: null,
      completionDeliveredAt: null,
      timeoutSeconds,
      gatewayTimeoutSeconds,
      timeout:    timeoutSeconds,
      // Only an explicit takeover is a forced retry: clear a stamp an earlier
      // forced run of this label left behind.
      forcedRetryAt: forceRetry ? claimedAt : undefined,
    };
    const updated = { ...existing, ...data, updatedAt: claimedAt };
    assertValidLabelSessionMetadata(label, updated);
    labels[label] = updated;
    return updated;
  });
  return { claimedAt, sessionKey, prior };
}

/**
 * Roll back a failed fresh-spawn claim: the gateway call provably started no
 * run, so the half-claim must not wedge the label. Only the exact claim this
 * process wrote is released; a row that already carries a runId (spawn
 * succeeded) or was replaced by another writer is left untouched. The row the
 * claim replaced (a terminal or stale run, or a live run a --force-retry took
 * over) is restored with its history; a first-ever label is removed.
 */
function releaseFreshSpawnClaim(label, claim) {
  if (!claim) return;
  try {
    mutateLabels((labels) => {
      const entry = labels[label];
      if (!entry || entry.sessionKey !== claim.sessionKey || entry.claimedAt !== claim.claimedAt || entry.runId != null) {
        return false;
      }
      if (claim.prior) labels[label] = claim.prior;
      else delete labels[label];
      return true;
    });
  } catch (err) {
    process.stderr.write(`[${BRAND}] claim rollback for "${label}" failed (row left in place): ${err.message}\n`);
  }
}

/**
 * Record a successful gateway spawn over this process's claim, atomically and
 * only while the claim is still current. A --force-retry takeover during the
 * gateway call replaced it (sessionKey/claimedAt differ): the newer run owns
 * the label, so this one must neither overwrite it nor arm watchers on it. A
 * claim a terminal update already settled keeps its status (it is not reset
 * to running); only the run id is recorded. Returns 'recorded', 'settled' or
 * 'superseded'.
 */
function finalizeFreshSpawn(label, claim, record) {
  let outcome = 'superseded';
  mutateLabels((labels) => {
    const entry = labels[label];
    if (!entry || entry.sessionKey !== claim.sessionKey || entry.claimedAt !== claim.claimedAt || entry.runId != null) {
      return false;
    }
    const status = entry.status == null ? '' : String(entry.status);
    const updatedAt = new Date().toISOString();
    const settled = !INFLIGHT_STATUSES.has(status);
    const updated = settled
      ? { ...entry, runId: record.runId, claimedAt: undefined, updatedAt }
      : { ...entry, ...record, updatedAt };
    assertValidLabelSessionMetadata(label, updated);
    labels[label] = updated;
    outcome = settled ? 'settled' : 'recorded';
    return updated;
  });
  return outcome;
}

// A typed Gateway request error with one of these codes is a refusal before
// any agent turn was accepted -- the same rule callBoundSessionRpc applies to
// session preparation. Every other failure (transport, timeout, other codes)
// is uncertain: the turn may have been accepted.
const DEFINITE_GATEWAY_REJECTION_CODES = new Set(['INVALID_REQUEST', 'FORBIDDEN']);

function isDefiniteGatewayRejection(error) {
  if (!(error instanceof GatewayRpcError)) return false;
  const detail = error.gatewayError;
  if (!detail || typeof detail !== 'object' || detail.type !== 'gateway_request_error') return false;
  return DEFINITE_GATEWAY_REJECTION_CODES.has(error.code);
}

/**
 * Per-run facts of the agent-shell handoff. Every new run of a label, through
 * either route, starts without them, so adopt only ever sees the current run.
 * Undefined removes the key when the ledger is written.
 */
function clearedHandoffRunState() {
  return {
    completedBeforeAdopt: undefined,
    completionScope: undefined,
    adoptedAt: undefined,
    arming: undefined,
    preparedAt: undefined,
    preparedRunId: undefined,
    taskFile: undefined,
    taskSha256: undefined,
    monitor: undefined,
  };
}

function isOpenClawAgentExecShell(env = process.env) {
  return env.OPENCLAW_SHELL === 'exec' || env.OPENCLAW_SUBAGENT_EXEC === '1';
}

/** Resolve --spawn-via / --send-via: `auto` selects the tool handoff only in a marked shell. */
function resolveGatewayRoute(value, flagName) {
  const requested = value === undefined ? 'auto' : value;
  if (!GATEWAY_ROUTES.has(requested)) die(`${flagName} must be auto, gateway, or tool`, 2);
  if (requested !== 'auto') return requested;
  return isOpenClawAgentExecShell() ? 'tool' : 'gateway';
}

function isAttributionRefusal(error) {
  return String(error?.message ?? '').includes(ATTRIBUTION_REFUSAL_TEXT);
}

/** Report OpenClaw's refusal of an explicit Gateway route; the caller has written nothing. */
function failAttributedSpawnRequired({ method, routeFlag, error }) {
  const message =
    `OpenClaw refused Gateway ${method} from this agent shell because the turn would lose ` +
    `inter-session attribution. Re-run with ${routeFlag} tool (or omit ${routeFlag}) so ${BRAND} ` +
    `prepares the call for this agent's attributed session tool. ${BRAND} does not retry ` +
    'through another route.';
  out({
    ok: false,
    error: {
      code: 'ATTRIBUTED_SPAWN_REQUIRED',
      message,
      method,
      gatewayError: error.message,
    },
  });
  process.stderr.write(`[${BRAND}] ATTRIBUTED_SPAWN_REQUIRED: ${message}\n`);
  process.exit(EXIT_ATTRIBUTED_SPAWN_REQUIRED);
}

// -- Gateway Error Log Check ----------------------------------

// A run's own lane error can be logged while the spawn RPC (15s + 5s CLI
// grace) is still in flight, before spawnedAt is recorded.
const LANE_ERROR_SPAWN_SLACK_MS = 30_000;

/**
 * Check the gateway error log for the most recent diagnostic lane task error
 * matching a specific session key.
 *
 * Scans the last N bytes of gateway.err.log for diagnostic lane task errors
 * that reference the session key and returns the newest error line. With
 * spawnedAtMs, timestamped lines older than this run (less a small slack) are
 * ignored, so a reused sessionKey is not failed by the previous run's error.
 * With retryAttemptAtMs, lines older than the current 529 retry attempt are
 * ignored too, so the error that triggered the retry is not counted again.
 *
 * @param {string} sessionKey - The session key to check
 * @param {number} [spawnedAtMs=0] - When this run started (0 = unknown, no bound)
 * @param {number} [retryAttemptAtMs=0] - When the current retry was sent (0 = none)
 * @returns {{ found: boolean, error: string|null, timestamp: string|null }}
 */
function getGatewayLaneTaskError(sessionKey, spawnedAtMs = 0, retryAttemptAtMs = 0) {
  try {
    const logPath = resolveOpenClawGatewayErrLogPath({ env: process.env, homeDir: HOME_DIR });
    const bounds = [];
    if (Number.isFinite(spawnedAtMs) && spawnedAtMs > 0) bounds.push(spawnedAtMs - LANE_ERROR_SPAWN_SLACK_MS);
    if (Number.isFinite(retryAttemptAtMs) && retryAttemptAtMs > 0) bounds.push(retryAttemptAtMs);
    const notBeforeMs = bounds.length ? Math.max(...bounds) : null;
    if (!existsSync(logPath)) return { found: false, error: null, timestamp: null };

    // Read last 512KB of the log (sufficient for recent errors)
    const fileStat = statSync(logPath);
    const readSize = Math.min(fileStat.size, 512 * 1024);
    const fd = openSync(logPath, 'r');
    const buf = Buffer.alloc(readSize);
    readSync(fd, buf, 0, readSize, Math.max(0, fileStat.size - readSize));
    closeSync(fd);

    const tail = buf.toString('utf-8');
    const lines = tail.split('\n');

    // Search backwards for the most recent match
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes(sessionKey)) continue;
      if (!line.includes('lane task error')) continue;

      const errorMatch = line.match(/error="([^"]+)"/);
      if (!errorMatch) continue;

      const tsMatch = line.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z)/);
      if (notBeforeMs !== null && tsMatch && Date.parse(tsMatch[1]) < notBeforeMs) continue;
      return {
        found: true,
        error: errorMatch[1],
        timestamp: tsMatch ? tsMatch[1] : null,
      };
    }

    return { found: false, error: null, timestamp: null };
  } catch {
    return { found: false, error: null, timestamp: null };
  }
}

/**
 * Check the gateway error log for 529/FailoverError/overload errors
 * matching a specific session key.
 *
 * @param {string} sessionKey - The session key to check
 * @param {number} [spawnedAtMs=0] - When this run started (see getGatewayLaneTaskError)
 * @param {number} [retryAttemptAtMs=0] - When the current retry was sent (see getGatewayLaneTaskError)
 * @returns {{ found: boolean, error: string|null, timestamp: string|null }}
 */
function check529InGatewayLog(sessionKey, spawnedAtMs = 0, retryAttemptAtMs = 0) {
  const laneError = getGatewayLaneTaskError(sessionKey, spawnedAtMs, retryAttemptAtMs);
  if (!laneError.found || !laneError.error) return { found: false, error: null, timestamp: null };
  if (!isOverloadError(laneError.error)) return { found: false, error: null, timestamp: null };

  return {
    found: true,
    error: `FailoverError (529): ${laneError.error}`,
    timestamp: laneError.timestamp,
  };
}

// -- OpenClaw Session Store (SQLite-first, legacy fallback) ---

/**
 * Read the current per-agent SQLite session store, with sessions.json fallback
 * for older OpenClaw installations.
 *
 * @param {string} agent - Agent ID (default: 'main')
 * @param {string|null} [sessionKey] - Only this session is needed: keyed read
 * @returns {Object|null} - The sessions store object, or null on error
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
      process.stderr.write(`[${BRAND}] session store unavailable: ${snapshot.error.message}\n`);
    }
    return null;
  } catch (error) {
    process.stderr.write(`[${BRAND}] Refusing unsafe sessions store path: ${error.message}\n`);
    return null;
  }
}

function inspectSessionActivitySignal(sessionKey, sessionsStore) {
  if (!sessionKey || !sessionsStore?.[sessionKey]) {
    return {
      found: false,
      hasStartedSignal: false,
      hasActivitySignal: false,
      messageCount: null,
      jsonlExists: false,
      hasTokens: false,
      updatedAtMs: null,
      sessionStartedAtMs: null,
      sessionId: null,
    };
  }

  const agent = agentFromSessionKey(sessionKey) || 'main';
  const entry = sessionsStore[sessionKey];
  const transcript = entry.sessionId
    ? readOpenClawTranscriptTail(agent, entry.sessionId, {
        env: process.env,
        homeDir: HOME_DIR,
        limit: 1,
      })
    : null;
  const transcriptExists = Boolean(transcript?.events?.length);
  const hasTokens = typeof entry.totalTokens === 'number' && entry.totalTokens > 0;
  const sessionStartedAtMs = toTimestampMs(entry.sessionStartedAt || entry.startedAt);
  const updatedAtMs = toTimestampMs(entry.updatedAt);
  const hasStartedSignal = Boolean(entry.sessionId) || sessionStartedAtMs !== null || updatedAtMs !== null;
  let messageCount = null;

  try {
    const history = gatewayCall('chat.history', { sessionKey }, { timeout: 8000 });
    if (Array.isArray(history?.messages)) {
      messageCount = history.messages.length;
    }
  } catch {}

  return {
    found: true,
    hasStartedSignal,
    hasActivitySignal: transcriptExists || hasTokens || (typeof messageCount === 'number' && messageCount > 0),
    messageCount,
    jsonlExists: transcriptExists,
    hasTokens,
    updatedAtMs,
    sessionStartedAtMs,
    sessionId: entry.sessionId || null,
  };
}

function inspectSessionBootstrapFailure(sessionKey, sessionsStore, spawnedAtMs, startupGraceMs, retryAttemptAtMs = 0) {
  if (!sessionKey || !sessionsStore?.[sessionKey]) {
    return { shouldResolve: false, reason: null, errorMsg: null };
  }

  const ageMs = spawnedAtMs ? Date.now() - spawnedAtMs : Infinity;
  if (ageMs < startupGraceMs) {
    return { shouldResolve: false, reason: null, errorMsg: null };
  }

  const laneError = getGatewayLaneTaskError(sessionKey, spawnedAtMs, retryAttemptAtMs);
  if (laneError.found && laneError.error) {
    return {
      shouldResolve: true,
      reason: `diagnostic lane error: ${laneError.error}`,
      errorMsg: `spawn-failure: ${laneError.error}`,
    };
  }

  // A Codex session can enter the sessions store before chat.history, JSONL, or
  // token counters are written. Treat that as "still booting"; the watcher and
  // job timeout own later failure handling. Only fail fast when the gateway has
  // recorded an explicit lane error above.
  return { shouldResolve: false, reason: null, errorMsg: null };
}

function readJsonlTailEntries(sessionId, agent = 'main', maxLines = 200) {
  if (!sessionId) return null;
  try {
    const transcript = readOpenClawTranscriptTail(agent, sessionId, {
      env: process.env,
      homeDir: HOME_DIR,
      limit: maxLines,
    });
    return projectOpenClawTranscriptEntries(transcript.events);
  } catch (error) {
    if (!error?.code) {
      process.stderr.write(`[${BRAND}] transcript read failed: ${error.message}\n`);
    }
    return null;
  }
}

/**
 * Best-effort transcript-derived token estimate for sessions whose canonical
 * totalTokens field is not yet populated. The gateway only persists a real
 * totalTokens at turn completion, and bootstrap writes 0; long dispatch runs
 * are one long turn (many model calls ending in toolUse), so mid-run the store
 * entry has no totalTokens even though per-call usage already exists in the
 * transcript. Scan the newest 100 entries for the most recent assistant
 * message carrying positive usage and report its totalTokens
 * (fallback: input + cacheRead + cacheWrite + output).
 *
 * Display-only: this backs liveness.tokensEstimate. liveness.tokens stays
 * authoritative for control decisions (watcher deadline extension / steer),
 * so callers must not mix the estimate into that path.
 *
 * The tail comes from readJsonlTailEntries, the same validated and
 * root-contained reader the completion helpers use; a refused or unreadable
 * transcript yields null rather than failing status.
 *
 * @param {Object|null} sessionEntry - Session store entry for the tracked session
 * @param {string} agent - Agent id owning the transcript store
 * @returns {number|null} - Estimated live token count, or null when not derivable
 */
function readTranscriptTokenEstimate(sessionEntry, agent) {
  if (!sessionEntry?.sessionId) return null;
  const entries = readJsonlTailEntries(sessionEntry.sessionId, agent, 100);
  if (!Array.isArray(entries)) return null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || entry.role !== 'assistant') continue;
    const usage = entry.usage;
    if (!usage || typeof usage !== 'object') continue;
    if (Number.isFinite(usage.totalTokens) && usage.totalTokens > 0) {
      return Math.round(usage.totalTokens);
    }
    const partSum = [usage.input, usage.cacheRead, usage.cacheWrite, usage.output]
      .filter((n) => Number.isFinite(n) && n > 0)
      .reduce((a, b) => a + b, 0);
    if (Number.isFinite(partSum) && partSum > 0) return Math.round(partSum);
  }
  return null;
}

// Matches the gateway's resolveFreshSessionTotalTokens semantics (openclaw
// src/config/sessions/types.ts): a stored total only counts as current when it
// is positive, explicitly fresh, and at the current version. A positive total
// with totalTokensFresh === false (compaction/fork paths) or with the flag
// absent (legacy store) is stale, so the transcript estimate may fill the gap.
const SESSION_TOTAL_TOKENS_VERSION = 1;
function hasFreshStoredTotalTokens(sessionEntry) {
  return Boolean(
    sessionEntry
    && Number.isFinite(sessionEntry.totalTokens)
    && sessionEntry.totalTokens > 0
    && sessionEntry.totalTokensFresh === true
    && sessionEntry.totalTokensVersion === SESSION_TOTAL_TOKENS_VERSION,
  );
}

/**
 * Auto-detect the originating channel from the most recently active main session.
 * Reads the SQLite-first compatibility store, finds sessions active within the last 10 minutes,
 * excludes subagent sessions, returns deliveryContext.to of the most recent one.
 *
 * @returns {string|null} - e.g. "telegram:-100200000000", or null if not found
 */
/**
 * Infer the chat type ("group" | "direct" | "") from a session object and its key.
 * Checks session.chatType first, then falls back to key pattern matching.
 * Key patterns:  agent:main:<channel>:group:<id>   → group
 *                agent:main:<channel>:direct:<id>  → direct
 */
function inferChatType(key, session) {
  if (session.chatType) return session.chatType;
  if (key.includes(":group:")) return "group";
  if (key.includes(":direct:")) return "direct";
  return "";
}

function originFromDeliveryTarget(deliverTo, deliverChannel = 'telegram') {
  if (!deliverTo) return null;
  return `${deliverChannel || 'telegram'}:${deliverTo}`;
}

function resolveDispatchRoute({
  sourceContextInput = null,
  inheritedSourceContext = null,
  explicitOrigin = null,
  explicitDeliverTo = null,
  explicitDeliverChannel = null,
}) {
  const sourceContext = sourceContextInput != null
    ? parseSourceContext(sourceContextInput)
    : inheritedSourceContext != null
      ? parseSourceContext(inheritedSourceContext, 'stored sourceContext')
      : null;

  if (sourceContext) {
    if (explicitOrigin != null) {
      const originRoute = parseOriginRoute(explicitOrigin);
      if (!originRoute) {
        throw new Error(
          `--origin ${JSON.stringify(explicitOrigin)} conflicts with authoritative --source-context; ` +
          `use ${sourceContextToOrigin(sourceContext)}`,
        );
      }
      assertRouteMatchesSource(sourceContext, originRoute.channel, originRoute.target, '--origin');
    }
    if (explicitDeliverTo != null || explicitDeliverChannel != null) {
      assertRouteMatchesSource(
        sourceContext,
        explicitDeliverChannel || sourceContext.channel,
        explicitDeliverTo || sourceContext.target,
        'explicit delivery route',
      );
    }
    return {
      sourceContext,
      origin: sourceContextToOrigin(sourceContext),
      deliverTo: sourceContext.target,
      deliverChannel: sourceContext.channel,
    };
  }

  let origin = explicitOrigin;
  if (!origin && explicitDeliverTo) {
    origin = originFromDeliveryTarget(explicitDeliverTo, explicitDeliverChannel || 'telegram');
  }

  let defaultDeliverTo = null;
  let defaultDeliverChannel = explicitDeliverChannel || 'telegram';
  if (origin) {
    const originRoute = parseOriginRoute(origin);
    if (originRoute) {
      if (!explicitDeliverChannel) defaultDeliverChannel = originRoute.channel;
      defaultDeliverTo = originRoute.target;
    }
  }

  const deliverTo = explicitDeliverTo || defaultDeliverTo;
  const deliverChannel = explicitDeliverChannel || defaultDeliverChannel || 'telegram';
  if (deliverTo) {
    const normalized = normalizeRoute(deliverChannel, deliverTo, 'delivery route');
    return {
      sourceContext: null,
      origin,
      deliverTo: normalized.target,
      deliverChannel: normalized.channel,
    };
  }
  return { sourceContext: null, origin, deliverTo: null, deliverChannel };
}

function getActiveOriginFromSessions() {
  const store = readSessionsStore("main");
  if (!store) return null;

  const TEN_MIN_MS = 10 * 60 * 1000;

  /** @type {Array<{origin: string, updatedAt: number, chatType: string}>} */
  const candidates = [];

  for (const [key, session] of Object.entries(store)) {
    // Only consider main sessions, not subagents
    // Pattern: agent:main:<channel>:<type>:<id>  but NOT agent:main:subagent:*
    if (!key.startsWith("agent:main:")) continue;
    if (key.includes(":subagent:")) continue;

    const updatedAt = session.updatedAt
      ? (typeof session.updatedAt === "number"
          ? session.updatedAt
          : new Date(session.updatedAt).getTime())
      : 0;

    // Must be recently active
    if (Date.now() - updatedAt > TEN_MIN_MS) continue;

    // Prefer deliveryContext.to if available
    const deliveryTo = session.deliveryContext?.to || null;
    if (!deliveryTo) continue;

    candidates.push({
      origin: deliveryTo,
      updatedAt,
      chatType: inferChatType(key, session),
    });
  }

  if (candidates.length === 0) return null;

  // Tiebreaker: prefer group sessions over direct/DM sessions.
  // When both a DM and a group session are recently active, the DM session
  // often has a more recent updatedAt (agent just replied there), but the
  // triggering context was the group chat.  Within the same chat type, prefer
  // the most recently updated session.
  const typeScore = (chatType) => {
    if (chatType === "group")  return 2;
    if (chatType === "direct") return 0;
    return 1; // unknown / other
  };

  candidates.sort((a, b) => {
    const scoreDiff = typeScore(b.chatType) - typeScore(a.chatType);
    if (scoreDiff !== 0) return scoreDiff;
    return b.updatedAt - a.updatedAt;
  });

  return candidates[0].origin;
}

/**
 * Parse the agent ID from a session key.
 * Session key format: agent:{agentId}:...
 * Bare validated keys use the main agent; malformed keys are rejected.
 */
function agentFromSessionKey(sessionKey) {
  if (!sessionKey) return assertValidAgentId('main');
  return validatedAgentIdFromSessionKey(sessionKey, 'main');
}

function getSessionJsonlMtimeMs(agent, sessionId) {
  try {
    return readOpenClawTranscriptTail(agent, sessionId, {
      env: process.env,
      homeDir: HOME_DIR,
      limit: 1,
    }).updatedAtMs;
  } catch {
    return null;
  }
}

function getJsonlPendingToolReason(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const last = entries[entries.length - 1];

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

function getJsonlTerminalReplyReason(entries, retryAttemptAtMs = 0) {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  // A reply from before the current 529 retry ended the retried attempt.
  const terminalReply = extractTerminalAssistantReplyFromEntries(entries, { notBeforeMs: retryAttemptAtMs });
  if (!terminalReply) return null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.role === 'assistant') {
      return entry.stop_reason === 'end_turn'
        ? 'terminal assistant reply observed in JSONL'
        : null;
    }
  }

  return null;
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

function getJsonlArtifactEvidence(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const reason = entryArtifactEvidenceReason(entries[i]);
    if (reason) return { found: true, reason };
  }

  return null;
}

function checkSessionTurnAborted(labelEntry, sessionsStore) {
  if (!labelEntry?.sessionKey) return { shouldResolve: false };

  const agent = labelEntry.agent || agentFromSessionKey(labelEntry.sessionKey) || 'main';
  const sessionEntry = sessionsStore?.[labelEntry.sessionKey] || null;
  const sessionId = sessionEntry?.sessionId || labelEntry.sessionId || null;
  if (!sessionId) return { shouldResolve: false };

  const entries = readJsonlTailEntries(sessionId, agent, 80);
  // An abort from before the current 529 retry ended the retried attempt; the
  // continuation sent into this session has not aborted.
  const transcriptUpdatedAtMs = getSessionJsonlMtimeMs(agent, sessionId);
  const reason = getJsonlTurnAbortReason(entries, {
    notBeforeMs: retryAttemptBoundMs(labelEntry),
    transcriptUpdatedAtMs,
  });
  if (!reason) return { shouldResolve: false };

  return {
    shouldResolve: true,
    reason,
    lastActivity: transcriptUpdatedAtMs,
    sessionStatus:
      typeof sessionEntry?.status === 'string' ? sessionEntry.status.trim().toLowerCase() : '',
  };
}

// -- Gateway Session State Check ------------------------------

/**
 * Determine whether canonical local/session signals justify auto-resolution.
 *
 * Decision logic (in priority order):
 *   1. Store unavailable (null)                    -> do NOT resolve (safe default)
 *   2. Session key NOT in store                    -> defer unless an explicit lane error exists
 *   3. Session found but idle past threshold       -> resolve (completed)
 *   4. Session has recent activity                 -> do NOT resolve
 *
 * @param {string}      sessionKey       - The session key to check
 * @param {Object|null} sessionsStore    - SQLite-first compatibility snapshot (null = unavailable)
 * @param {number}      thresholdMs      - Silence threshold in ms
 * @param {boolean}     [sessionEverFound=true] - Whether the session was ever seen in the store.
 *                                                Pass false to get a distinct "spawn likely failed"
 *                                                reason instead of "session not found in sessions store".
 * @param {number}      [spawnedAtMs=0]  - Timestamp (ms) when the session was spawned (0 = unknown)
 * @param {number}      [retryAttemptAtMs=0] - When the current 529 retry was sent (0 = none):
 *                                                counts as activity; a terminal store status, a
 *                                                transcript abort or a lane error older than it is ignored
 * @returns {{ shouldResolve: boolean, reason: string, lastActivity: number|null, is529?: boolean, errorMsg?: string }}
 */
function checkSessionDone(sessionKey, sessionsStore, thresholdMs, sessionEverFound = true, spawnedAtMs = 0, retryAttemptAtMs = 0) {
  // 0. Check gateway error log for 529/overload errors FIRST.
  //    If we find a 529, we should resolve as error, not done.
  const logCheck = check529InGatewayLog(sessionKey, spawnedAtMs, retryAttemptAtMs);

  if (sessionsStore === null) {
    // Store unavailable -- safe default is to NOT auto-resolve
    return {
      shouldResolve: false,
      reason:       'sessions store unavailable for state check',
      lastActivity:  null,
    };
  }

  // 1. Not in sessions store -> session may be delayed, hidden, or cleaned up.
  //    BUT: young sessions (<5 min old) may simply not have propagated yet,
  //    especially right after a gateway restart. Don't auto-resolve those.
  //    Fall back to the gateway sessions.list API for a positive liveness
  //    signal, but never treat an empty list as authoritative: tree visibility
  //    can intentionally hide an externally spawned child.
  const YOUNG_SESSION_MS = 5 * 60 * 1000;
  if (!sessionsStore[sessionKey]) {
    // A 529 retry restarts the wait for the continuation to show up.
    const startedAtMs = Math.max(spawnedAtMs || 0, retryAttemptAtMs || 0);
    const ageMs = startedAtMs ? Date.now() - startedAtMs : Infinity;
    if (ageMs < YOUNG_SESSION_MS) {
      return {
        shouldResolve: false,
        reason:       'session young, not yet in sessions store -- deferring',
        lastActivity:  null,
      };
    }

    // Gateway API fallback: check if session is visibly active.
    try {
      const listResult = gatewayCall('sessions.list', { activeMinutes: 1440 }, { timeout: 8000 });
      const liveSession = listResult?.sessions?.find(s => s.key === sessionKey);
      if (liveSession) {
        // Session is alive in gateway -- do NOT auto-resolve
        return {
          shouldResolve: false,
          reason:       'session absent from local store but confirmed active via gateway API',
          lastActivity:  liveSession.updatedAt || null,
        };
      }
    } catch {
      // Gateway unreachable -- safe default: do NOT auto-resolve
      return {
        shouldResolve: false,
        reason:       'sessions store miss + gateway API unreachable -- deferring',
        lastActivity:  null,
      };
    }

    if (logCheck.found) {
      return {
        shouldResolve: true,
        reason: `529/overload error detected: ${logCheck.error}`,
        lastActivity: null,
        is529: true,
        errorMsg: logCheck.error || null,
      };
    }

    return {
      shouldResolve: false,
      reason: sessionEverFound
        ? 'session absent from local store and not visible through gateway; deferring to timeout policy'
        : 'accepted session not observable yet; deferring to timeout policy',
      lastActivity: null,
    };
  }

  // 2. Session exists in store, check idle time.
  const entry = sessionsStore[sessionKey];
  const agent = agentFromSessionKey(sessionKey) || 'main';
  const updatedAtMs = toTimestampMs(entry.updatedAt);
  const lastActivityAtMs = toTimestampMs(entry.lastActivityAt);
  const jsonlMtimeMs = getSessionJsonlMtimeMs(agent, entry.sessionId);
  // The current 529 retry send is activity whatever the store row says, and a
  // terminal status recorded before it belongs to the retried attempt.
  const staleTerminal = isStaleTerminalSessionEntry(entry, retryAttemptAtMs);
  const activityTimes = [updatedAtMs, lastActivityAtMs, jsonlMtimeMs, retryAttemptAtMs > 0 ? retryAttemptAtMs : null]
    .filter(t => typeof t === 'number');
  const lastActivity = activityTimes.length ? Math.max(...activityTimes) : null;
  const silenceMs = lastActivity === null ? Infinity : Date.now() - lastActivity;
  const sessionStatus = (staleTerminal || typeof entry.status !== 'string') ? '' : entry.status.trim().toLowerCase();

  if (isTerminalAbnormalSessionStatus(sessionStatus)) {
    const terminalReason = entry.abortedLastRun === true
      ? `gateway sessions store status=${sessionStatus} (abortedLastRun=true)`
      : `gateway sessions store status=${sessionStatus}`;
    return {
      shouldResolve: true,
      reason: terminalReason,
      lastActivity,
      sessionStatus,
    };
  }

  if (sessionStatus === 'done') {
    // A session reaching store status=done means the *turn* ended — it does
    // NOT by itself prove the *task* completed. Require the terminal reply
    // wherever one is observable:
    //   - transcript readable + terminal end_turn reply -> completed
    //   - transcript readable + NO terminal reply       -> interrupted
    //     (silently-ended session: context limit / silent stop / gateway
    //      recycled; observed 2026-09-02: #728 finisher reported "done"
    //      with 0 commits / no push)
    //   - transcript unavailable (no sessionId, legacy/missing store) ->
    //     completed (preserves the legacy contract the t8 watchdog test
    //     pins: a clean canonical done must not be narrated as abnormal)
    let entries = null;
    if (entry.sessionId) {
      try {
        entries = readJsonlTailEntries(entry.sessionId, agent, 20);
      } catch {
        entries = null; // unreadable -> legacy branch below
      }
    }
    if (entries) {
      if (getJsonlTerminalReplyReason(entries, retryAttemptAtMs)) {
        return {
          shouldResolve: true,
          completed: true,
          reason: 'OpenClaw session status=done with terminal end_turn reply',
          lastActivity,
          sessionStatus,
        };
      }
      return {
        shouldResolve: true,
        completed: false,
        reason: 'OpenClaw session status=done but no terminal reply observed (possible incomplete run)',
        lastActivity,
        sessionStatus,
      };
    }
    return {
      shouldResolve: true,
      completed: true,
      reason: 'OpenClaw SQLite session status=done',
      lastActivity,
      sessionStatus,
    };
  }

  if (entry.sessionId) {
    const entries = readJsonlTailEntries(entry.sessionId, agent, 20);
    const turnAbortReason = getJsonlTurnAbortReason(entries, {
      notBeforeMs: retryAttemptAtMs,
      transcriptUpdatedAtMs: jsonlMtimeMs,
    });
    if (turnAbortReason) {
      return {
        shouldResolve: true,
        reason:       turnAbortReason,
        lastActivity,
      };
    }

    const pendingToolReason = getJsonlPendingToolReason(entries);
    if (pendingToolReason) {
      return {
        shouldResolve: false,
        reason:       `session JSONL shows pending work: ${pendingToolReason}`,
        lastActivity,
      };
    }

    const terminalReplyReason = getJsonlTerminalReplyReason(entries, retryAttemptAtMs);
    if (terminalReplyReason) {
      return {
        shouldResolve: false,
        reason:       `${terminalReplyReason}; watcher/result path should deliver completion`,
        lastActivity,
      };
    }
  }

  if (silenceMs >= thresholdMs) {
    return {
      shouldResolve: true,
      reason:       logCheck.found
        ? `529/overload error detected: ${logCheck.error}`
        : `session idle ${Math.round(silenceMs / 60000)}min in sessions store (completed)`,
      lastActivity,
      is529:         logCheck.found,
      errorMsg:      logCheck.error || null,
      sessionStatus,
    };
  }

  // Session has recent activity -- might still be working
  return {
    shouldResolve: false,
    reason:       'session has recent activity in sessions store',
    lastActivity,
    sessionStatus,
  };
}

function isRecoverableSpawnFailure(entry) {
  if (!entry || !['error', 'spawn-warning'].includes(entry.status)) return false;
  return /spawn[- ]failure|never (?:produced|appeared)|never found/i.test(
    `${entry.error || ''} ${entry.summary || ''}`,
  );
}

/**
 * The status a false spawn failure would be recovered to from the canonical
 * session store ('done' or 'running'), or null when it must stay as recorded.
 * A 529 retry that holds a live in-flight claim on the error is left to its
 * sender: recovering the row would change the claimed outcome, so the sender
 * could no longer reconcile its continuation. A store row dated before the
 * current retry attempt (see retryAttemptBoundMs) describes the retried
 * attempt, not the continuation: a terminal row by when it ended, any other
 * by its last update. A row with no usable time is not treated as stale.
 */
function falseSpawnRecoveryStatus(entry, sessionsStore, nowMs = Date.now()) {
  if (!isRecoverableSpawnFailure(entry) || !entry.sessionKey) return null;
  if (activeRetryInFlight(entry, nowMs)) return null;
  const canonicalEntry = sessionsStore?.[entry.sessionKey];
  if (!canonicalEntry) return null;
  const canonicalStatus = typeof canonicalEntry.status === 'string'
    ? canonicalEntry.status.trim().toLowerCase()
    : '';
  if (isTerminalAbnormalSessionStatus(canonicalStatus)) return null;

  const retryBoundMs = retryAttemptBoundMs(entry);
  if (canonicalStatus === 'done') {
    return isStaleTerminalSessionEntry(canonicalEntry, retryBoundMs) ? null : 'done';
  }
  return predatesRetryAttempt(canonicalEntry.updatedAt, retryBoundMs) ? null : 'running';
}

function recoverFalseSpawnFailure(label, entry, sessionsStore) {
  if (!falseSpawnRecoveryStatus(entry, sessionsStore)) return null;
  let recoveredStatus = null;
  mutateLabels((current) => {
    // Decide again on the row as it is under the lock: a retry may have
    // claimed it (or another writer changed it) since it was read.
    const live = current[label];
    const target = falseSpawnRecoveryStatus(live, sessionsStore);
    if (!target) return false;
    const canonicalEntry = sessionsStore[live.sessionKey];
    const updated = {
      ...live,
      status: target,
      error: null,
      summary: target === 'done'
        ? 'Recovered completed session from OpenClaw SQLite state'
        : null,
      ...(canonicalEntry.sessionId ? { sessionId: canonicalEntry.sessionId } : {}),
      updatedAt: new Date().toISOString(),
    };
    noteTerminalOutcome(updated);
    assertValidLabelSessionMetadata(label, updated);
    current[label] = updated;
    recoveredStatus = target;
  });
  return recoveredStatus;
}

// openclaw's SessionEntry.status vocabulary is exactly
// running|done|failed|killed|timeout (src/config/sessions/types.ts,
// isTerminalSessionStatus). Only the abnormal terminal states mean the agent
// stopped without signalling done, so only those may short-circuit liveness to
// "interrupted". 'done' is a clean turn end handled by the done path / normal
// idle liveness -- treating it as terminal here would race a late cmdDone and
// emit a spurious "interrupted" announce.
const TERMINAL_ABNORMAL_SESSION_STATUSES = new Set(['timeout', 'failed', 'killed']);
const TERMINAL_SESSION_STATUSES = new Set(['done', ...TERMINAL_ABNORMAL_SESSION_STATUSES]);

function isTerminalAbnormalSessionStatus(status) {
  return TERMINAL_ABNORMAL_SESSION_STATUSES.has(status);
}

/**
 * When a session-store row's terminal state was recorded, in ms: the projected
 * `endedAt` (the SQLite window's ended_at), falling back to `updatedAt` when
 * the row has none. For SQLite sessions `updatedAt` is the newest of the node,
 * window and transcript times, so observing an old ended window refreshes it;
 * it only stands in for the end time when nothing better is recorded.
 */
function terminalSessionEntryTimestampMs(sessionEntry) {
  const endedAtMs = toTimestampMs(sessionEntry?.endedAt);
  return endedAtMs !== null && endedAtMs > 0 ? endedAtMs : toTimestampMs(sessionEntry?.updatedAt);
}

/**
 * A terminal session-store row that ended before the current 529 retry
 * attempt (see retryAttemptBoundMs) is the retried attempt's end state, not
 * the continuation's. A row with no usable end or update time is not treated
 * as stale.
 */
function isStaleTerminalSessionEntry(sessionEntry, retryAttemptAtMs = 0) {
  if (!Number.isFinite(retryAttemptAtMs) || retryAttemptAtMs <= 0) return false;
  const sessionStatus =
    typeof sessionEntry?.status === 'string' ? sessionEntry.status.trim().toLowerCase() : '';
  if (!TERMINAL_SESSION_STATUSES.has(sessionStatus)) return false;
  const terminalAtMs = terminalSessionEntryTimestampMs(sessionEntry);
  return terminalAtMs !== null && terminalAtMs < retryAttemptAtMs;
}

function hasTerminalSessionStoreStatus(sessionEntry, retryAttemptAtMs = 0) {
  const sessionStatus =
    typeof sessionEntry?.status === 'string' ? sessionEntry.status.trim().toLowerCase() : '';
  return TERMINAL_SESSION_STATUSES.has(sessionStatus)
    && !isStaleTerminalSessionEntry(sessionEntry, retryAttemptAtMs);
}

// -- Watchdog Helpers -----------------------------------------

/**
 * Disarm (disable) a watchdog job for a label if one is registered.
 * Best-effort -- failures are logged but don't throw.
 */
function disarmWatchdog(label) {
  const entry = getLabel(label);
  if (!entry?.watchdogJobId) return;
  try {
    const schedulerCli = resolveSchedulerCliPath();
    execFileSync(process.execPath, [schedulerCli, 'jobs', 'delete', entry.watchdogJobId], {
      encoding: 'utf-8',
      timeout:  5000,
      stdio:    ['pipe', 'pipe', 'pipe'],
    });
    process.stderr.write(`[${BRAND}] watchdog deleted for ${label}\n`);
  } catch (err) {
    process.stderr.write(`[${BRAND}] watchdog disarm failed for ${label}: ${err.message}\n`);
  }
}

function disarmDeliveryWatcher(label) {
  const entry = getLabel(label);
  if (!entry?.deliveryWatcherJobId) return;
  try {
    const schedulerCli = resolveSchedulerCliPath();
    execFileSync(process.execPath, [schedulerCli, 'jobs', 'delete', entry.deliveryWatcherJobId], {
      encoding: 'utf-8',
      timeout:  5000,
      stdio:    ['pipe', 'pipe', 'pipe'],
    });
    setLabel(label, { deliveryWatcherJobId: null });
    process.stderr.write(`[${BRAND}] delivery watcher deleted for ${label}\n`);
  } catch (err) {
    process.stderr.write(`[${BRAND}] delivery watcher disarm failed for ${label}: ${err.message}\n`);
  }
}


function quoteForSingleQuotedShell(value) {
  return String(value).replace(/'/g, "'\"'\"'");
}

/**
 * Schedule a quick-poll delivery watcher shell job for a dispatch label.
 * Used both for the initial watcher registration and SIGTERM handoffs.
 */
function scheduleDeliveryWatcherJob({
  label,
  deliverTo,
  deliverChannel = 'telegram',
  sourceContext = null,
  timeoutSeconds = 300,
  idleThresholdSeconds = 300,
  origin = 'system',
  agentBrand = BRAND,
  nameSuffix = '',
}) {
  if (!label) throw new Error('label is required');
  if (!deliverTo) throw new Error('deliverTo is required');
  if (sourceContext) {
    assertRouteMatchesSource(sourceContext, deliverChannel, deliverTo, 'watcher delivery route');
  }

  const schedulerCli = resolveSchedulerCliPath();
  const watcherPath = resolveDispatchScriptPath('watcher.mjs');
  const dispatchIndexPath = resolveDispatchScriptPath('index.mjs');
  const nodePath = resolvePersistentNodePath();
  const watcherTimeoutS = Number(timeoutSeconds) + 120;
  const idleThresholdS = Number(idleThresholdSeconds) || 300;
  const sq = quoteForSingleQuotedShell;
  const watcherCmd =
    `DISPATCH_CONFIG_DIR='${sq(dispatchConfigDirForChild())}' ` +
    `DISPATCH_STATE_DIR='${sq(LABELS_STATE_DIR)}' ` +
    `DISPATCH_LABELS_PATH='${sq(LABELS_PATH)}' ` +
    `DISPATCH_INDEX_PATH='${sq(dispatchIndexPath)}' ` +
    `'${sq(nodePath)}' '${sq(watcherPath)}' ` +
    `--label '${sq(label)}' --timeout ${watcherTimeoutS} ` +
    `--poll-interval 20 --idle-threshold ${idleThresholdS} --once`;

  const nowUtc = new Date().toISOString().replace('T', ' ').slice(0, 19);
  const jobSpec = {
    name:                     `${agentBrand}-deliver:${label}${nameSuffix}`,
    schedule_kind:            'cron',
    schedule_cron:            config.deliver_watcher_cron || '* * * * *',
    next_run_at:              nowUtc,
    session_target:           'shell',
    payload_kind:             'shellCommand',
    payload_message:          watcherCmd,
    delivery_mode:            'announce-always',
    delivery_channel:         deliverChannel,
    delivery_to:              deliverTo,
    delivery_guarantee:       'at-least-once',
    ttl_hours:                config.deliver_watcher_ttl_hours ?? 48,
    overlap_policy:           'skip',
    run_timeout_ms:           120_000,
    delete_after_run:         1,
    origin:                   origin || 'system',
    ...sourceContextToSchedulerFields(sourceContext),
  };

  const raw = execFileSync(process.execPath, [schedulerCli, '--json', 'jobs', 'add', JSON.stringify(jobSpec)], {
    encoding: 'utf-8',
    timeout:  10000,
    stdio:    ['pipe', 'pipe', 'pipe'],
  });

  const parsed = JSON.parse(raw.trim());
  return parsed?.job || null;
}

// -- Session Helpers ------------------------------------------

/** Build a unique session key for a new subagent session. */
function makeSessionKey(agentId) {
  return `agent:${agentId}:subagent:${randomUUID()}`;
}

/**
 * Apply supported session overrides before a turn. sessions.patch is not one
 * of the methods OpenClaw 2026.9.6 refuses from an agent shell. A rejected
 * explicit override aborts instead of silently running on another setting.
 */
function patchSessionOverrides(sessionKey, { model = null, thinking = null } = {}) {
  if (model) {
    try {
      gatewayCall('sessions.patch', { key: sessionKey, model }, { timeout: 10000 });
    } catch (err) {
      die(`sessions.patch (model) failed: ${err.message}`);
    }
  }

  if (thinking) {
    try {
      gatewayCall('sessions.patch', {
        key: sessionKey,
        thinkingLevel: thinking === 'off' ? null : thinking,
      }, { timeout: 10000 });
    } catch (err) {
      die(`sessions.patch (thinking) failed: ${err.message}`);
    }
  }
}

function resolveAgentBrand(agent) {
  return config.agents?.[agent]?.name || (agent !== 'main' ? agent : null) || config.name || 'dispatch';
}

/** A shell command that runs this dispatch CLI against the same config and ledger. */
function buildDispatchCommand(args) {
  const sq = quoteForSingleQuotedShell;
  return [
    `DISPATCH_CONFIG_DIR='${sq(dispatchConfigDirForChild())}'`,
    `DISPATCH_STATE_DIR='${sq(LABELS_STATE_DIR)}'`,
    `DISPATCH_LABELS_PATH='${sq(LABELS_PATH)}'`,
    `'${sq(resolvePersistentNodePath())}'`,
    `'${sq(resolveDispatchScriptPath('index.mjs'))}'`,
    ...args,
  ].join(' ');
}

/**
 * Build the task text sent to the worker. A `handoff` task goes to a child
 * started by the agent's sessions_spawn tool: OpenClaw supplies its subagent
 * context, and the child's message tool is disabled, so the hand-written depth
 * header and the CHECK_IN curl are omitted. Checkpoints stay: they are a local
 * scheduler message write, not a Gateway call.
 */
function buildDispatchTaskMessage({ label, message, deliverTo, deliverChannel, origin, handoff = false }) {
  const parts = handoff ? [] : [
    `[Subagent Context] You are running as a subagent (depth 1/3). Results auto-announce to your requester; do not busy-poll for status.`,
    ``,
  ];

  // -- Checkpoint notify command (mid-run status messages) -----
  // Agents can call this command at logical checkpoints to send status updates
  // that will be delivered to the inbox consumer (and ultimately Telegram).
  const schedulerCliPath = resolveSchedulerCliPath();
  const checkpointNotifyCmd = `node '${schedulerCliPath}' messages send --from '${label.replace(/'/g, "'\\''")}' --to main --kind status --body`;

  // Prepend CHECK_IN template when delivery target is set
  if (deliverTo && !handoff) {
    parts.push(`---`);
    parts.push(`CHECK_IN: To report progress, use curl:`);
    parts.push(`GW_TOKEN=$(node -e "process.stdout.write(JSON.parse(require('fs').readFileSync(require('os').homedir()+'/.openclaw/openclaw.json','utf8')).gateway.auth.token)")`);
    // Sanitize values for safe embedding in JSON inside a shell single-quoted string
    const safeJson = (v) => String(v || '').replace(/[\\'"\n\r]/g, '');
    const safeChannel = safeJson(deliverChannel || 'telegram');
    const safeTarget = safeJson(deliverTo);
    const safeLabel = safeJson(label);
    parts.push(`curl -s -X POST '${GATEWAY_TOOLS_INVOKE_URL}' -H 'Content-Type: application/json' -H "Authorization: Bearer $GW_TOKEN" -d '{"tool":"message","args":{"action":"send","channel":"${safeChannel}","target":"${safeTarget}","message":"[${safeLabel}] <your status here>"},"sessionKey":"main","agentId":"main"}'`);
    parts.push(`Call this every ~5 minutes with a brief progress update.`);
    parts.push(`---`);
    parts.push(``);
  }

  parts.push(`[Subagent Task]: ${message}`);

  // -- Checkpoint notify instructions ---------------------------
  parts.push(``);
  parts.push(`---`);
  parts.push(`CHECKPOINT MESSAGING: You can send mid-run status updates using this command:`);
  parts.push(`  ${checkpointNotifyCmd} "<message>"`);
  parts.push(`Call this at logical checkpoints: start of a major step, on conflict/error, before completing.`);
  parts.push(`Example: ${checkpointNotifyCmd} "Starting step 2: running tests"`);
  parts.push(`---`);
  parts.push(``);

  // Append agent-side done signal instructions (Fix 2 -- push-based completion)
  // Always point to dispatch/index.mjs (__dirname) -- the canonical done handler.
  const doneScriptPath = join(__dirname, 'index.mjs');
  parts.push(``);
  parts.push(`---`);
  parts.push(buildCompletionSignalInstructions({
    label,
    taskPrompt: message,
    doneScriptPath,
  }));
  parts.push(`---`);
  parts.push(``);
  parts.push(`---`);
  parts.push(`DELIVERY RULE: Do NOT use the message tool, sessions_send, or any direct messaging to send updates or results to Telegram or any chat. Do NOT reference chat IDs, user IDs, or delivery targets in your work.`);
  parts.push(`Your ONLY output channel is the done signal above. The scheduler handles delivery automatically. The done call is what completes this task -- follow the completion protocol exactly:`);
  parts.push(`1. The done CLI call is the FINAL action of this task: it must be the last tool call of your final turn.`);
  parts.push(`2. Writing the final prose report is NOT completion. A turn that ends with prose and no done call is classified as interrupted and re-dispatched -- the run is wasted and the owner is alerted. A "result report to the parent" is not the deliverable; the done call is.`);
  parts.push(`3. Call done only when ALL work is complete AND verified, with --summary (one line) and --checklist '{"work_complete":true}' (plus tests_passed/pushed where applicable).`);
  parts.push(`4. If you are about to end your turn without having called done: STOP and call done first.`);
  if (origin) {
    parts.push(`Note: This job will be delivered to origin channel: ${origin}`);
  }
  parts.push(`---`);

  return parts.join('\n');
}

function describeActivation({ verb, delivery, schedulerWatcherOk, deliverTo, gatewaySecondary }) {
  const lead = `Session ${verb}.`;
  if (delivery.status === 'disabled') {
    return `${lead} Delivery intentionally disabled${delivery.reason ? ` (${delivery.reason}).` : '.'}`;
  }
  if (schedulerWatcherOk) {
    return gatewaySecondary
      ? `${lead} Delivery via scheduler (primary) + gateway (secondary).`
      : `${lead} Delivery via scheduler watcher.`;
  }
  if (deliverTo) {
    return gatewaySecondary
      ? `${lead} Delivery via gateway only (scheduler watcher failed).`
      : `${lead} Scheduler watcher not registered; poll status and result for completion.`;
  }
  return `${lead} Delivery target missing or not recorded.`;
}

/**
 * Arm delivery and monitoring for a run whose session exists and whose ledger
 * row is already `running`, then report it. Shared by the Gateway spawn in
 * enqueue and by adopt, so both register the same watcher and watchdog jobs.
 *
 * `arming` is adopt's per-run record (`{ sessionKey, ... }`). Each step that
 * succeeds is written to it, steps it already records are skipped, and
 * `armedAt` is set once every wanted step is done, so a repeated adopt
 * finishes a partial arming without registering a job twice. The Gateway path
 * passes no record and keeps its historical single pass.
 */
async function activateDispatchRun({
  label,
  sessionKey,
  runId,
  jobId,
  agent,
  mode,
  hookMode,
  agentBrand,
  sourceContext,
  origin,
  deliverTo,
  deliverChannel,
  deliverMode,
  deliveryDisabled,
  deliveryDisabledReason,
  timeoutSeconds,
  idleThresholdSeconds,
  monitor,
  announceStart,
  gatewaySecondary,
  verb,
  extraOutput = {},
  arming = null,
  deliveryScope = null,
}) {
  const progress = arming ? { ...arming } : null;
  const recordStep = (patch) => {
    if (!progress) return;
    Object.assign(progress, patch);
    setLabel(label, { arming: progress });
  };
  // The origin (request source) is the programmatic default delivery target
  // for both the completion and failure paths. An explicit deliverTo wins; when
  // none was resolved, the recorded origin's target is used so failure
  // announcements (watcher job delivery_to, watchdog alerts) reach the requester
  // instead of being dropped or defaulting to an unrelated chat.
  const effectiveTarget = effectiveDeliveryTarget({ deliverTo, deliverChannel, origin });
  const watcherWanted = Boolean(effectiveTarget) && deliverMode !== 'none';
  const watchdogWanted = monitor.enabled && Boolean(effectiveTarget);
  const missing = [];

  // Reserve this run's delivery scope before a stale watcher from an earlier
  // use of the same label can claim the fresh completion.
  if (!deliveryDisabled && !progress?.claimReservedAt) {
    let reserved = false;
    try {
      reserved = resetCompletionDeliveryClaim({
        label,
        sessionKey,
        runId,
        ...(deliveryScope ? { deliveryScope } : {}),
      }) !== false;
    } catch (err) {
      process.stderr.write(`[${agentBrand}] completion claim reservation FAILED: ${err.message}\n`);
    }
    if (reserved) recordStep({ claimReservedAt: new Date().toISOString() });
    else if (progress) missing.push('claim');
  }

  // Fire dispatch.started hook (best-effort)
  if (!progress?.startedEventAt) {
    await onStarted({
      label, job_id: jobId, run_id: runId,
      agent, mode: hookMode, session_key: sessionKey,
    }).catch(() => {});
    recordStep({ startedEventAt: new Date().toISOString() });
  }

  // -- Send "Starting" notification via gateway HTTP API -----
  // Only for a session dispatch started itself. An adopted session was started
  // by the requesting agent, which reports that in its own attributed reply.
  if (announceStart && deliverTo && GATEWAY_TOKEN) {
    try {
      await fetch(GATEWAY_TOOLS_INVOKE_URL, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${GATEWAY_TOKEN}`,
        },
        body: JSON.stringify({
          tool: 'message',
          args: {
            action: 'send',
            channel: deliverChannel,
            target: deliverTo,
            message: `🌶️ *${agentBrand}* [${label}] starting...`,
          },
          sessionKey: 'main',
          agentId: 'main',
        }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (err) {
      process.stderr.write(`[${agentBrand}] starting notification failed: ${err.message}\n`);
    }
  }

  // -- Register scheduler watcher for delivery ---------------
  // Creates a quick-poll shell job that runs watcher.mjs once per tick. Empty
  // stdout means "still running" and advances the next tick without delivery.
  // The watcher enqueues terminal output directly into the durable outbox;
  // stdout remains only as a route-less compatibility fallback.
  const sq = s => String(s).replace(/'/g, "'\\''");
  let schedulerWatcherOk = Boolean(progress?.watcherArmedAt);
  if (watcherWanted && !schedulerWatcherOk) {
    try {
      const watcherJob = scheduleDeliveryWatcherJob({
        label,
        deliverTo: effectiveTarget.target,
        deliverChannel: effectiveTarget.channel,
        sourceContext,
        timeoutSeconds,
        idleThresholdSeconds,
        origin: origin || 'system',
        agentBrand,
      });
      schedulerWatcherOk = true;
      if (watcherJob?.id) {
        setLabel(label, { deliveryWatcherJobId: watcherJob.id });
      }
      recordStep({ watcherArmedAt: new Date().toISOString(), watcherJobId: watcherJob?.id || null });
      process.stderr.write(
        `[${agentBrand}] scheduler watcher registered: ${agentBrand}-deliver:${label}` +
        `${watcherJob?.id ? ` (${watcherJob.id})` : ''}\n`
      );
    } catch (err) {
      process.stderr.write(`[${agentBrand}] scheduler watcher FAILED (gateway fallback active): ${err.message}\n`);
    }
  }
  if (watcherWanted && !schedulerWatcherOk && progress) missing.push('watcher');

  // -- Register watchdog monitoring job ---------------------
  let watchdogJobOk = Boolean(progress?.watchdogArmedAt);
  let watchdogJobId = progress?.watchdogJobId ?? null;
  if (watchdogWanted && !watchdogJobOk) {
    try {
      const checkCmd =
        `DISPATCH_CONFIG_DIR='${sq(dispatchConfigDirForChild())}' ` +
        `DISPATCH_STATE_DIR='${sq(LABELS_STATE_DIR)}' ` +
        `DISPATCH_LABELS_PATH='${sq(LABELS_PATH)}' ` +
        `'${sq(resolvePersistentNodePath())}' '${sq(resolveDispatchScriptPath('index.mjs'))}' result --label '${sq(label)}'`;
      const alertChannel = effectiveTarget.channel;
      const alertTarget  = effectiveTarget.target;
      const watchdogSpec = JSON.stringify({
        name:                     `watchdog:${label}`,
        job_type:                 'watchdog',
        schedule_cron:            monitor.interval,
        session_target:           'shell',
        payload_kind:             'shellCommand',
        payload_message:          checkCmd,
        delivery_mode:            'none',
        run_timeout_ms:           120_000,  // 2 min: watchdog shell check should be fast
        watchdog_target_label:    label,
        watchdog_check_cmd:       checkCmd,
        watchdog_timeout_min:     monitor.timeoutMin,
        watchdog_alert_channel:   alertChannel,
        watchdog_alert_target:    alertTarget,
        watchdog_self_destruct:   1,
        watchdog_started_at:      new Date().toISOString(),
        delete_after_run:         1,             // auto-delete after watchdog fires
        origin:                   origin || 'system',
        ...sourceContextToSchedulerFields(sourceContext),
      });
      const schedulerCli = resolveSchedulerCliPath();
      const addResult = execFileSync(process.execPath, [schedulerCli, 'jobs', 'add', watchdogSpec, '--watchdog', '--json'], {
        encoding: 'utf-8',
        timeout:  10000,
        stdio:    ['pipe', 'pipe', 'pipe'],
      });
      try {
        const parsed = JSON.parse(addResult.trim());
        watchdogJobId = parsed?.job?.id || null;
      } catch {}
      watchdogJobOk = true;

      // Store watchdog job ID in labels ledger for later cleanup
      if (watchdogJobId) {
        setLabel(label, { watchdogJobId });
      }
      recordStep({ watchdogArmedAt: new Date().toISOString(), watchdogJobId });

      process.stderr.write(`[${agentBrand}] watchdog registered: ${monitor.interval}, timeout: ${monitor.timeoutMin}min\n`);
    } catch (err) {
      process.stderr.write(`[${agentBrand}] watchdog registration FAILED: ${err.message}\n`);
    }
  }
  if (watchdogWanted && !watchdogJobOk && progress) missing.push('watchdog');

  if (progress && missing.length === 0 && !progress.armedAt) {
    recordStep({ armedAt: new Date().toISOString() });
  }

  // The response surface must report what was actually armed: the effective
  // target (explicit --deliver-to, else the recorded origin). Without this, an
  // origin-only label arms a watcher but comes back as
  // delivery.status:"missing" / "Delivery target missing". An explicit opt-out
  // (deliveryDisabled) keeps its disabled surface: nothing is armed for it and
  // the effective target would falsely report enabled.
  const surfaceTarget = deliveryDisabled ? null : effectiveTarget;
  const delivery = buildDispatchDeliverySurface({
    deliverTo: surfaceTarget?.target ?? deliverTo,
    deliverChannel: surfaceTarget?.channel ?? deliverChannel,
    deliveryMode: deliverMode,
    deliveryDisabled,
    deliveryDisabledReason,
    ...(surfaceTarget ? {
      scheduler: schedulerWatcherOk,
      gateway: gatewaySecondary,
    } : {}),
  });

  const incomplete = missing.length > 0;
  const incompleteNote = `Arming incomplete (missing: ${missing.join(', ')}); run adopt again ` +
    'with the same session key to finish. Steps already done are not repeated.';
  out({
    ok:         !incomplete,
    label,
    sessionKey,
    runId,
    mode,
    agent,
    status:     'accepted',
    ...extraOutput,
    ...(progress ? { arming: { complete: !incomplete, missing } } : {}),
    ...(incomplete ? { error: { code: 'ADOPT_ARMING_INCOMPLETE', missing, message: incompleteNote } } : {}),
    sourceContext: sourceContext || null,
    delivery,
    watchdog:   monitor.enabled ? {
      enabled:  watchdogJobOk,
      jobId:    watchdogJobId,
      interval: monitor.interval,
      timeout:  monitor.timeoutMin,
      ...(monitor.enabled && !effectiveTarget ? { skipped: true, reason: 'no delivery target (explicit --deliver-to or origin)' } : {}),
    } : null,
    message:    describeActivation({ verb, delivery, schedulerWatcherOk, deliverTo: surfaceTarget?.target ?? deliverTo, gatewaySecondary }) +
      (incomplete ? ` ${incompleteNote}` : ''),
  });
  if (incomplete) process.stderr.write(`[${agentBrand}] ${incompleteNote}\n`);

  // -- Post-spawn verification (Fix 3) --------------------------------
  // Canary: inspect the SQLite-first compatibility store immediately, then
  // wait up to 3 intervals to
  // confirm the session appeared in the store. A session store entry with
  // sessionId or startedAt/sessionStartedAt is enough: long first turns may not
  // flush JSONL, token counts, or chat.history until the model call completes.
  // The delivery watcher owns later completion/failure handling.
  const configuredSpawnPollMax = Number(config.spawnPollMax);
  const configuredSpawnPollDelayMs = Number(config.spawnPollDelayMs);
  const SPAWN_POLL_MAX = Number.isInteger(configuredSpawnPollMax)
    ? Math.min(12, Math.max(0, configuredSpawnPollMax))
    : 3;
  const SPAWN_POLL_DELAY_MS = Number.isFinite(configuredSpawnPollDelayMs)
    ? Math.min(60_000, Math.max(1, configuredSpawnPollDelayMs))
    : 10_000;
  let spawnConfirmed = false;
  for (let spawnPoll = 0; spawnPoll <= SPAWN_POLL_MAX; spawnPoll++) {
    const spawnStore = readSessionsStore(agent);
    const signal = inspectSessionActivitySignal(sessionKey, spawnStore);
    if (signal.hasStartedSignal || signal.hasActivitySignal) {
      spawnConfirmed = true;
      break;
    }
    if (spawnPoll < SPAWN_POLL_MAX) {
      await sleep(SPAWN_POLL_DELAY_MS);
    }
  }
  if (!spawnConfirmed) {
    const laneError = getGatewayLaneTaskError(sessionKey, toTimestampMs(getLabel(label)?.spawnedAt) || 0);
    if (laneError.found && laneError.error) {
      const spawnError = `spawn-failure: ${laneError.error}`;
      process.stderr.write(`[${agentBrand}] WARNING: ${spawnError}\n`);
      setLabel(label, {
        status: 'error',
        error: spawnError,
        summary: spawnError,
      });
      disarmWatchdog(label);
    } else {
      // The session was accepted. Visibility policies and delayed database
      // persistence can hide a healthy child from both local and gateway
      // reads, so the watcher/job timeout owns eventual failure.
      process.stderr.write(
        `[${agentBrand}] session ${sessionKey} is not observable yet after ` +
        `${(SPAWN_POLL_MAX * SPAWN_POLL_DELAY_MS) / 1000}s; leaving accepted run active\n`,
      );
    }
  }
  return { complete: !incomplete, missing };
}

/**
 * sessions_send parameters for a dispatch continuation (OpenClaw 2026.9.6
 * src/agents/tools/sessions-send-tool.ts). Omitted, timeoutSeconds defaults to
 * 30 for followup, so the requesting agent would wait for the child's reply
 * and receive it inline. 0 returns as soon as the turn is accepted (steer
 * always runs with 0), leaving the done signal and the scheduler watcher as the
 * delivery path. With 0, OpenClaw still hands a followup reply to a top-level
 * requester once if the child's turn ends within its 30 second announce
 * window; a dispatch task normally runs longer. steer only reaches an active
 * run.
 */
function buildSessionsSendParams({ sessionKey, message, mode }) {
  return { sessionKey, message, mode, timeoutSeconds: 0 };
}

const SESSIONS_SEND_REPLY_NOTE =
  'The call returns once accepted; if OpenClaw still hands you the reply, do not repost it, ' +
  'because dispatch delivers the completion.';

/** Keep the full handoff task beside the ledger, private to this user, with its digest. */
function writeSpawnTaskFile(taskMessage) {
  const dir = join(LABELS_STATE_DIR, 'spawn-tasks');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${randomUUID()}.txt`);
  writeFileSync(path, taskMessage, { mode: 0o600, flag: 'wx' });
  return { path, sha256: createHash('sha256').update(taskMessage).digest('hex') };
}

/** Remove a task file writeSpawnTaskFile made, refusing any path outside spawn-tasks/. */
function removeSpawnTaskFile(path) {
  const dir = pathResolve(LABELS_STATE_DIR, 'spawn-tasks');
  const resolved = pathResolve(path);
  if (!resolved.startsWith(dir + sep)) {
    throw new Error(`refusing to remove ${resolved}: it is not inside ${dir}`);
  }
  unlinkSync(resolved);
}

/**
 * Tool route of enqueue: record the label as awaiting-spawn and print the
 * sessions_spawn (or, to continue a session, sessions_send) call for the
 * requesting agent to make. Nothing here calls the Gateway. OpenClaw's tool
 * records the parent-child attribution; `adopt` arms delivery and monitoring
 * once the agent has the session key.
 */
function prepareAttributedSpawn({
  label,
  message,
  agent,
  agentBrand,
  isFresh,
  sessionKey,
  model,
  thinking,
  origin,
  sourceContext,
  deliverTo,
  deliverChannel,
  deliverMode,
  deliveryDisabled,
  deliveryDisabledReason,
  verifyCmd,
  timeoutS,
  gatewayTimeoutS,
  idleThresholdSeconds,
  monitor,
  requestedModel,
  forceRetry,
  expectRetry = null,
}) {
  // sessions_spawn carries model and thinking for a new child; sessions_send
  // has neither, so a continuation applies explicitly requested overrides to
  // the existing session first, exactly as a Gateway spawn patches its session.
  if (!isFresh) patchSessionOverrides(sessionKey, { model: requestedModel, thinking });

  const taskMessage = buildDispatchTaskMessage({
    label, message, deliverTo, deliverChannel, origin, handoff: true,
  });
  const tool = isFresh ? 'sessions_spawn' : 'sessions_send';
  const params = isFresh
    ? {
        task: taskMessage,
        label,
        agentId: agent,
        ...(model ? { model } : {}),
        ...(thinking ? { thinking } : {}),
        runTimeoutSeconds: gatewayTimeoutS,
        mode: 'run',
        cleanup: 'keep',
        // The done signal and the scheduler watcher deliver the completion to
        // --deliver-to, as they do for a Gateway spawn (deliver: false). An
        // OpenClaw completion handoff to the requester would announce the same
        // result a second time, and with delivery disabled the caller polls
        // status/result as before.
        expectsCompletionMessage: false,
      }
    : buildSessionsSendParams({ sessionKey, message: taskMessage, mode: 'followup' });

  // This run's identity until adopt records the tool's runId, and its
  // completion scope for good: every claimant (done before or after adopt,
  // adopt's replay, the claim reservation, the watcher) reuses the recorded
  // scope, so one run's completion has one claim and one outbox key.
  const preparedRunId = randomUUID();
  const completionScope = { sessionKey: isFresh ? null : sessionKey, runId: preparedRunId };

  let taskFile;
  try {
    taskFile = writeSpawnTaskFile(taskMessage);
    // Clear per-run facts a previous use of this label left behind: a stale
    // completion or delivery receipt would satisfy the new run's watcher.
    // Tool route of the in-flight guard: the refusal check and the row write
    // run in ONE ledger transaction (withLabelsLock serializes processes), so
    // two concurrent fresh enqueues cannot both prepare an awaiting-spawn row
    // for the same label. Reuse continues the row's own session (sessions_send)
    // and is left unchanged in v1.
    mutateLabels((labels) => {
      if (isFresh) {
        assertRetryExpectation(label, labels[label], expectRetry);
        const refusal = inflightGuardCheck(label, labels[label]);
        if (refusal && !forceRetry) throw new InFlightRefusal(refusal);
      }
      const data = {
        ...clearedHandoffRunState(),
        sessionKey: isFresh ? null : sessionKey,
        ...(isFresh ? { sessionId: null } : {}),
        runId:          null,
        agent,
        clientVersion:  CLIENT_VERSION,
        mode:           isFresh ? 'fresh' : 'reuse',
        model:          model || null,
        thinking,
        origin:         origin || null,
        sourceContext:  sourceContext || null,
        deliverTo:      deliverTo || null,
        deliverChannel: deliverChannel || null,
        deliveryMode:   deliverMode || null,
        deliveryDisabled,
        deliveryDisabledReason,
        verifyCmd:      verifyCmd || null,
        spawnVia:       tool,
        preparedAt:     new Date().toISOString(),
        preparedRunId,
        completionScope,
        spawnedAt:      null,
        timeoutSeconds: timeoutS,
        gatewayTimeoutSeconds: gatewayTimeoutS,
        idleThresholdSeconds,
        timeout:        timeoutS,
        monitor,
        status:         AWAITING_SPAWN,
        summary:        null,
        error:          null,
        completion:     null,
        completionDeliveredAt: null,
        lastPing:       null,
        taskPrompt:     message.slice(0, 2000),
        taskFile:       taskFile.path,
        taskSha256:     taskFile.sha256,
        // Only an explicit takeover is a forced retry: every other new run
        // clears a stamp an earlier forced run of this label left behind.
        forcedRetryAt:  isFresh && forceRetry ? new Date().toISOString() : undefined,
      };
      const updated = { ...labels[label], ...data, updatedAt: new Date().toISOString() };
      assertValidLabelSessionMetadata(label, updated);
      labels[label] = updated;
      return updated;
    });
  } catch (err) {
    // No row references the task file this enqueue wrote: remove it, or every
    // refused or failed enqueue would leave a copy of its prompt behind.
    if (taskFile) {
      try {
        removeSpawnTaskFile(taskFile.path);
      } catch (unlinkErr) {
        process.stderr.write(`[${BRAND}] could not remove unused task file ${taskFile.path}: ${unlinkErr.message}\n`);
      }
    }
    if (err instanceof InFlightRefusal) emitInFlightRefusal(err.payload);
    if (err instanceof RetryExpectationMismatch) emitRetryExpectationMismatch(err.payload);
    die(`could not record ${AWAITING_SPAWN} label: ${err.message}`);
  }

  const sq = quoteForSingleQuotedShell;
  const adoptCommand = buildDispatchCommand([
    'adopt',
    '--label', `'${sq(label)}'`,
    '--session-key', isFresh ? '<childSessionKey>' : `'${sq(sessionKey)}'`,
    '--run-id', '<runId>',
  ]);
  const instruction = isFresh
    ? 'Call sessions_spawn with spawn.params, then run adopt.command with the childSessionKey and runId it returns.'
    : `Call sessions_send with spawn.params, then run adopt.command with the runId it returns. ${SESSIONS_SEND_REPLY_NOTE}`;

  out({
    ok:        true,
    status:    AWAITING_SPAWN,
    label,
    agent,
    mode:      isFresh ? 'fresh' : 'reuse',
    spawn:     { tool, params },
    taskFile:  taskFile.path,
    taskSha256: taskFile.sha256,
    adopt:     { command: adoptCommand },
    sourceContext: sourceContext || null,
    delivery:  buildDispatchDeliverySurface({
      deliverTo,
      deliverChannel,
      deliveryMode: deliverMode,
      deliveryDisabled,
      deliveryDisabledReason,
    }),
    message:   `OpenClaw agent shell: ${agentBrand} did not start a session. ${instruction} ` +
      'Delivery and monitoring start at adopt.',
  });
  process.stderr.write(`[${agentBrand}] OpenClaw agent shell: no session started for [${label}]. ${instruction}\n`);
}

// -- Subcommands ----------------------------------------------

/**
 * enqueue -- spawn a session via gateway API.
 *
 * Flags:
 *   --label <string>         Required. Human-readable name
 *   --message <string>       Prompt sent to the agent
 *   --message-file <path>    Read prompt text from a file (`-` = stdin)
 *   --message-env <VAR>      Read prompt text from an environment variable
 *   --message-stdin          Read prompt text from stdin explicitly
 *                            (stdin is also auto-read when piped and no other message source is set)
 *   --agent <string>         Agent ID (default: main)
 *   --thinking <string>      Reasoning level: low|high|xhigh (default: not set)
 *   --timeout <seconds>      Run timeout in seconds (default: 300)
 *   --source-context <json> Authoritative inbound envelope with channel, target,
 *                            messageId, and optional threadId. Required for chat-triggered calls.
 *   --origin <origin>        Explicit dispatch origin for audit/retries (e.g. "telegram:<chat_id>", "system")
 *                            If omitted but --deliver-to is explicit, dispatch derives origin from that target.
 *                            Active-session auto-detect is preserved only as a manual/local fallback when both are absent.
 *   --deliver-to <target>    Delivery target (e.g. Telegram chat ID). Registers the scheduler watcher for durable final delivery.
 *                            Must match authoritative source target when --source-context is present.
 *                            Defaults to origin chat ID when --origin is a "telegram:<id>" string.
 *   --deliver-channel <ch>   Delivery channel for --deliver-to (default: telegram)
 *   --delivery-mode <mode>   announce|announce-always|none (default: announce)
 *   --mode <fresh|reuse>
 *       fresh  -- always spawn new session (default)
 *       reuse  -- look up prior session_key for this label, send into it
 *   --force-retry        Explicit takeover of a label that still holds a live in-flight
 *                        run. Without it, a fresh enqueue on such a label is refused
 *                        (exit 4, machine-parseable JSON on stdout). Stale rows (no
 *                        heartbeat for 3 min; a run that never pings, after its gateway
 *                        timeout plus 3 min; awaiting-spawn over 15 min) are taken over
 *                        without the flag. Reuse mode is unchanged (v1 caveat).
 *   --expect-retry <json>  Fresh spawns only: the retry state the caller claimed
 *                        ({"attempt":{...},"status","error","outcomeRevision"}, as
 *                        overload.mjs retryExpectation builds it). The fresh
 *                        reservation refuses (exit 6, JSON { refused: "retry-changed" })
 *                        when the label no longer matches it, so a 529 retry's
 *                        --force-retry fallback never overwrites a replacement run.
 *   --session-key <key>      Explicit session key override
 *   --model <string>         Model override (e.g. anthropic/claude-sonnet-4-6)
 *   --spawn-via <route>      auto|gateway|tool (default: auto). auto uses tool in an
 *                            OpenClaw agent exec shell and gateway everywhere else.
 *                            tool prepares a sessions_spawn (or, to continue, sessions_send)
 *                            call for the requesting agent and records the label as
 *                            awaiting-spawn; `adopt` then arms delivery and monitoring.
 */
async function cmdEnqueue(flags) {
  const label = flags.label;
  if (!label) die('--label is required', 2);
  const spawnVia = resolveGatewayRoute(flags['spawn-via'], '--spawn-via');

  let message = null;
  try {
    message = await resolveMessageInput({
      message: flags.message,
      messageFile: flags['message-file'],
      messageEnv: flags['message-env'],
      messageStdin: flags['message-stdin'],
    });
  } catch (err) {
    die(err.message, 2);
  }
  if (message === null || message.length === 0) {
    die('--message, --message-file, --message-env, --message-stdin, or piped stdin is required', 2);
  }

  let agent;
  try {
    agent = assertValidAgentId(flags.agent === undefined ? 'main' : flags.agent, '--agent');
  } catch (error) {
    die(error.message, 2);
  }
  const thinking    = flags.thinking         || null;
  const timeoutS    = parseInt(flags.timeout || '300', 10);
  if (!Number.isFinite(timeoutS) || timeoutS <= 0) die('--timeout must be a positive integer', 2);
  // Warn loudly when --timeout falls back to default -- silent fallback caused hard-to-debug
  // watcher kills: the flag parser silently drops flags that appear after a multiline --message
  // value in shell heredocs. Operator should always pass --timeout explicitly.
  if (!flags.timeout) {
    process.stderr.write(`[${BRAND}] WARNING: --timeout not specified, defaulting to 300s. ` +
      `Pass --timeout explicitly (≥1200 for thinking=high tasks) to avoid premature watcher kills.\n`);
  }
  const gatewayTimeoutS = getDispatchGatewayTimeoutSeconds({
    timeoutSeconds: timeoutS,
    thinking,
    lane: 'subagent',
  });
  if (gatewayTimeoutS !== timeoutS) {
    process.stderr.write(
      `[${BRAND}] elevating gateway agent timeout from ${timeoutS}s to ${gatewayTimeoutS}s ` +
      `for ${thinking || 'high'}-thinking subagent work; dispatch liveness stays at ${timeoutS}s.\n`,
    );
  }
  const explicitOrigin = flags.origin || null;
  const explicitDeliverTo = flags['deliver-to'] || null;
  const explicitDeliverChannel = flags['deliver-channel'] || null;
  const deliverMode    = flags['delivery-mode']     || 'announce';
  const mode        = flags.mode             || 'fresh';
  const inheritedSourceContext = mode === 'reuse' && flags['source-context'] == null
    ? getLabel(label)?.sourceContext || null
    : null;
  let route;
  try {
    route = resolveDispatchRoute({
      sourceContextInput: flags['source-context'] ?? null,
      inheritedSourceContext,
      explicitOrigin,
      explicitDeliverTo,
      explicitDeliverChannel,
    });
  } catch (error) {
    die(`REJECTED: ${error.message}`, 2);
  }
  const { sourceContext } = route;
  let { origin, deliverTo, deliverChannel } = route;

  // Preserve active-session inference only as a manual/local fallback when the
  // caller truly omitted source context, origin, and delivery metadata.
  if (!sourceContext && !origin && !explicitDeliverTo) {
    origin = getActiveOriginFromSessions();
    if (origin) {
      process.stderr.write(`[${BRAND}] auto-detected origin from active session: ${origin}\n`);
      process.stderr.write(`[${BRAND}] NOTE: active-session origin detection is a manual/local fallback. ` +
        `Chat-triggered callers must pass --source-context from inbound metadata.\n`);
      try {
        ({ deliverTo, deliverChannel } = resolveDispatchRoute({ explicitOrigin: origin }));
      } catch (error) {
        die(`REJECTED: invalid auto-detected origin: ${error.message}`, 2);
      }
    }
  }

  // -- Origin default delivery target -------------------------------------
  // The origin (request source) is the programmatic default delivery target
  // for both the completion and failure paths. When no explicit --deliver-to
  // was given but an origin route ("channel:target") is known, resolve the
  // delivery target from the origin so the run is announced back to the
  // requester. An explicit --deliver-to always wins (it is preserved above).
  if (!deliverTo && !sourceContext) {
    const effective = effectiveDeliveryTarget({ deliverTo: null, origin });
    if (effective) {
      deliverTo = effective.target;
      deliverChannel = effective.channel;
      process.stderr.write(
        `[${BRAND}] no --deliver-to given: defaulting delivery target to origin ${origin}\n`,
      );
    }
  }

  // -- Auto-inject ORIGIN_CHAT_ID into prompt message ---------
  // Ensures the spawned agent always knows where to send message tool calls,
  // matching the delivery target. Skip if already present (caller is explicit)
  // or if there's no delivery target.
  if (deliverTo && !message.includes('ORIGIN_CHAT_ID:')) {
    message = `ORIGIN_CHAT_ID: ${deliverTo}\n\n${message}`;
  }

  // -- Verify command flag -----------------------------------
  const verifyCmd       = flags['verify-cmd'] || null;

  // -- In-flight guard ----------------------------------------
  // A fresh enqueue would start a SECOND live session on a label that still
  // holds a live run (the 2026-10-05 double-dispatch race). --force-retry is
  // the explicit takeover the designed recovery paths (interrupted redispatch,
  // 529 retry, gateway-restart respawn) pass; it also stamps the row with
  // forcedRetryAt. Reuse mode continues the row's own session and is not
  // guarded in v1 (documented caveat).
  const forceRetry      = !!flags['force-retry'];
  let expectRetry       = null;
  if (flags['expect-retry'] !== undefined) {
    try {
      expectRetry = parseRetryExpectation(flags['expect-retry']);
    } catch (error) {
      die(error.message, 2);
    }
  }

  // -- Watchdog monitoring flags -----------------------------
  const noMonitorRaw    = flags['no-monitor'];
  const noMonitorReason = typeof noMonitorRaw === 'string' && noMonitorRaw.trim()
    ? noMonitorRaw.trim()
    : null;
  const noMonitor       = !!noMonitorRaw;
  const monitorEnabled  = !noMonitor && flags.monitor !== 'false';
  const monitorInterval = flags['monitor-interval'] || config.watchdogIntervalCron || '*/15 * * * *';
  const monitorTimeout  = parseInt(flags['monitor-timeout'] || String(config.watchdogTimeoutMin ?? 60), 10);
  if (!Number.isFinite(monitorTimeout) || monitorTimeout <= 0) die('--monitor-timeout must be a positive integer', 2);

  // -- Delivery enforcement for agentTurn jobs -----------------
  // agentTurn jobs must have a delivery target OR explicitly opt out via --no-monitor "<reason>"
  const isAgentTurn = !flags['payload-kind'] || flags['payload-kind'] === 'agentTurn';
  if (isAgentTurn && !deliverTo && !noMonitor) {
    die(
      "REJECTED: --deliver-to is required for dispatch jobs.\n" +
      "Pass --deliver-to <chat_id> (e.g. --deliver-to -100200000000 for a group, " +
      "or --deliver-to 123456789 for a DM).\n" +
      "Chat-triggered callers must pass --source-context with the inbound channel, target, and message ID.\n" +
      "Alternatively, pass --origin telegram:<chat_id> to auto-derive the delivery target.\n" +
      "Pass --no-monitor \"<reason>\" only if you explicitly want to skip delivery (audit trail required).",
      2
    );
  }

  // Dynamic branding: resolve per-agent brand name
  const agentBrand = resolveAgentBrand(agent);
  const requestedModel = flags.model || null;

  // -- Session key resolution ----------------------------------
  let sessionKey = Object.hasOwn(flags, 'session-key') ? flags['session-key'] : null;
  if (sessionKey !== null) {
    try {
      sessionKey = assertSessionKeyForAgent(sessionKey, agent, '--session-key');
    } catch (error) {
      die(error.message, 2);
    }
  }

  const existing = getLabel(label);
  if (!sessionKey && mode === 'reuse') {
    if (existing?.sessionKey) {
      sessionKey = existing.sessionKey;
      process.stderr.write(`[${agentBrand}] mode=reuse -> continuing session ${sessionKey}\n`);
    } else {
      die(`mode=reuse: no prior session found for label "${label}". Use --mode fresh.`);
    }
  }

  const isFresh = !sessionKey;
  if (expectRetry && !isFresh) die('--expect-retry applies only to a fresh spawn (--mode fresh, no --session-key)', 2);
  if (isFresh && spawnVia !== 'tool') {
    sessionKey = makeSessionKey(agent);
  }
  // A tool-route fresh spawn has no key yet: OpenClaw mints the child key.
  if (sessionKey !== null) {
    try {
      sessionKey = assertSessionKeyForAgent(sessionKey, agent, '--session-key');
    } catch (error) {
      die(error.message, 2);
    }
  }

  // Use the effective model for both the precheck and the new ledger entry.
  // Only tool-route reuse applies an explicit model override. A label's
  // previous model is relevant only when it names the session being reused.
  const model = selectProbeModel({
    isFresh,
    defaultModel: requestedModel || DEFAULT_DISPATCH_MODEL,
    explicitModel: spawnVia === 'tool' ? requestedModel : null,
    labelModel: existing?.sessionKey === sessionKey ? existing?.model : null,
  });
  if (model) {
    const modelProbe = await probeModelAvailability(model);
    if (modelProbe.status === 'not_served') {
      die(modelProbe.reason, 1);
    }
  }

  const deliveryDisabled = !deliverTo && noMonitor;
  const deliveryDisabledReason = deliveryDisabled
    ? (noMonitorReason || 'explicit opt-out via --no-monitor')
    : null;
  const monitor = { enabled: monitorEnabled, interval: monitorInterval, timeoutMin: monitorTimeout };

  if (spawnVia === 'tool') {
    prepareAttributedSpawn({
      label,
      message,
      agent,
      agentBrand,
      isFresh,
      sessionKey,
      model,
      thinking,
      origin,
      sourceContext,
      deliverTo,
      deliverChannel,
      deliverMode,
      deliveryDisabled,
      deliveryDisabledReason,
      verifyCmd,
      timeoutS,
      gatewayTimeoutS,
      idleThresholdSeconds: parseInt(flags['idle-threshold'] || '300', 10),
      monitor,
      requestedModel,
      forceRetry,
      expectRetry,
    });
    return;
  }

  const idem = randomUUID();

  // -- Patch supported session preferences if fresh -----------
  // Spawn lineage is owned by OpenClaw's sessions.create/sessions_spawn
  // runtime. Current sessions.patch intentionally rejects spawnDepth.
  if (isFresh) {
    patchSessionOverrides(sessionKey, { model, thinking });
  }

  // -- In-flight guard, gateway route: claim the label BEFORE the gateway call
  // The gateway agent call takes up to ~15s; a check-then-act ledger read
  // around it would let a second fresh enqueue slip in mid-call. The claim
  // reserves the label under the labels mutex (re-reading the row after lock
  // acquisition, exactly like every other writer) and is released again when
  // the spawn provably did not start. It runs AFTER patchSessionOverrides so
  // a rejected model (which dies before any session exists) leaves no row;
  // the tool route already returned above and enforces the same guard
  // atomically inside prepareAttributedSpawn's single ledger transaction.
  let spawnClaim = null;
  if (isFresh) {
    try {
      spawnClaim = claimFreshSpawn(label, {
        sessionKey,
        agent,
        forceRetry,
        expectRetry,
        timeoutSeconds: timeoutS,
        gatewayTimeoutSeconds: gatewayTimeoutS,
      });
    } catch (err) {
      if (err instanceof InFlightRefusal) emitInFlightRefusal(err.payload);
      if (err instanceof RetryExpectationMismatch) emitRetryExpectationMismatch(err.payload);
      throw err;
    }
  }

  const taskMessage = buildDispatchTaskMessage({ label, message, deliverTo, deliverChannel, origin });

  // -- Call gateway agent method -------------------------------
  // Final user delivery belongs to the scheduler watcher below.
  // Keep the gateway spawn fire-and-forget so raw tool output or internal
  // done payloads cannot leak directly to the chat ahead of the durable
  // post-office delivery path.
  let response;
  try {
    response = gatewayCall('agent', {
      message:        taskMessage,
      sessionKey,
      idempotencyKey: idem,
      deliver:        false,
      lane:           'subagent',
      timeout:        gatewayTimeoutS,
      label:          label,
      thinking:       thinking || undefined,
      ...(deliverTo ? {
        channel:      deliverChannel,
        replyTo:      deliverTo,
        replyChannel: deliverChannel,
      } : {}),
    }, { timeout: 15000 });
  } catch (err) {
    // An explicit --spawn-via gateway from an agent shell lands here on
    // OpenClaw 2026.9.6+. That refusal is certain: the CLI refused locally
    // before the gateway accepted anything, so the reserved claim row (which
    // names a session that will never exist) must not wedge the label --
    // release it.
    if (isAttributionRefusal(err)) {
      releaseFreshSpawnClaim(label, spawnClaim);
      failAttributedSpawnRequired({ method: 'agent', routeFlag: '--spawn-via', error: err });
    }
    // A typed INVALID_REQUEST/FORBIDDEN response is the Gateway saying no
    // turn was accepted: release the claim like the attribution refusal.
    if (isDefiniteGatewayRejection(err)) {
      releaseFreshSpawnClaim(label, spawnClaim);
      die(`gateway rejected the agent call (no run started): ${err.message}`);
    }
    // Any other gateway failure is uncertain: the spawn may have been
    // accepted before the error surfaced (network/timeout). The claim row
    // then records a possibly-live session (status running + sessionKey),
    // which is exactly the mapping status/done need. It is NOT deleted here;
    // without a heartbeat it stops being live once its gateway lifetime plus
    // 3 minutes has passed, and a new enqueue may then take the label over.
    process.stderr.write(
      `[${BRAND}] gateway spawn failed for "${label}" (claim row kept, session may still be live): ${err.message}\n`,
    );
    die(`gateway agent call failed: ${err.message}`);
  }

  try {
    const runId = response?.runId || idem;

    // Update ledger. The claim row already holds this sessionKey; the spawn
    // runId below is what turns it into a recorded run (runId != null).
    const record = {
      ...clearedHandoffRunState(),
      sessionKey,
      runId,
      agent,
      clientVersion: CLIENT_VERSION,
      mode:      isFresh ? 'fresh' : 'reuse',
      model:     model || null,
      thinking,
      origin:         origin || null,
      sourceContext:  sourceContext || null,
      deliverTo:      deliverTo || null,
      deliverChannel: deliverChannel || null,
      deliveryMode:   deliverMode || null,
      deliveryDisabled,
      deliveryDisabledReason,
      verifyCmd:      verifyCmd || null,
      spawnVia:       'gateway',
      spawnedAt:      new Date().toISOString(),
      claimedAt:      undefined,
      timeoutSeconds: timeoutS,
      gatewayTimeoutSeconds: gatewayTimeoutS,
      idleThresholdSeconds: parseInt(flags['idle-threshold'] || '300', 10),
      // Fix 4: Store timeout so cmdDone threshold logic can use it correctly.
      timeout:        timeoutS,
      status:         'running',
      summary:        null,
      error:          null,
      // Store task prompt for gate checks in done (first 2000 chars)
      taskPrompt:     message.slice(0, 2000),
      // Only an explicit fresh takeover is a forced retry: every other new
      // run clears a stamp an earlier forced run of this label left behind.
      forcedRetryAt:  isFresh && forceRetry ? new Date().toISOString() : undefined,
    };
    // A fresh spawn writes over its own claim only while it still owns it.
    const finalized = spawnClaim ? finalizeFreshSpawn(label, spawnClaim, record) : 'recorded';
    if (!spawnClaim) setLabel(label, record);
    spawnClaim = null;
    if (finalized === 'superseded') {
      die(
        `label "${label}" was taken over while this spawn was in flight (--force-retry): session ` +
        `${sessionKey} (run ${runId}) was started, but the label now tracks the newer run, so no ` +
        'watcher was armed for this one',
      );
    }
    if (finalized === 'settled') {
      out({
        ok:         true,
        label,
        sessionKey,
        runId,
        mode:       'fresh',
        agent,
        status:     'settled',
        message:    `The run reached a terminal status while the spawn call was in flight; run ${runId} ` +
          'is recorded and no watcher was armed.',
      });
      return;
    }

    await activateDispatchRun({
      label,
      sessionKey,
      runId,
      jobId: idem,
      agent,
      mode: isFresh ? 'fresh' : 'reuse',
      hookMode: mode,
      agentBrand,
      sourceContext,
      origin,
      deliverTo,
      deliverChannel,
      deliverMode,
      deliveryDisabled,
      deliveryDisabledReason,
      timeoutSeconds: timeoutS,
      idleThresholdSeconds: flags['idle-threshold'] || '300',
      monitor,
      announceStart: true,
      gatewaySecondary: true,
      verb: 'spawned',
    });
  } catch (err) {
    // The gateway call already succeeded: the run exists and the label must
    // keep its row (claim or otherwise). Activation/ledger failures are
    // reported; nothing is rolled back.
    die(`gateway agent call failed: ${err.message}`);
  }
}

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/** A sessions_spawn child key for this agent: agent:<agent>:subagent:<id>. */
function assertSpawnedChildKey(sessionKey, agent) {
  const key = assertSessionKeyForAgent(sessionKey, agent, '--session-key');
  const [scope, , kind, ...rest] = key.split(':');
  if (scope !== 'agent' || kind !== 'subagent' || rest.length === 0) {
    throw new Error(
      `--session-key must be the childSessionKey sessions_spawn returned (agent:${agent}:subagent:<id>)`,
    );
  }
  return key;
}

/**
 * adopt -- record the session a requesting agent started for a prepared label.
 *
 * Moves an awaiting-spawn label to running and arms the same delivery watcher
 * and watchdog as a Gateway spawn. Arming progress is recorded per run, so
 * repeating adopt with the same key finishes an arming that failed or was
 * interrupted part way, registering only the missing jobs; once armed it is a
 * no-op. A different key for a label that already has a session is refused.
 * If the child called `done` before adopt, done has already delivered the
 * completion: adopt binds the session key, retries that delivery under the
 * run's recorded completion scope only if it did not succeed, and registers no
 * jobs. The session need
 * not be observable yet: the post-spawn canary records a lane error if one
 * appears and otherwise leaves the watcher in charge.
 *
 * Flags:
 *   --label <string>        Required. Label printed by enqueue
 *   --session-key <key>     Required. childSessionKey from sessions_spawn
 *                           (or the label's existing key for a sessions_send continuation)
 *   --run-id <id>           Optional. runId the tool returned (default: the id
 *                           minted when enqueue prepared the label)
 */
async function cmdAdopt(flags) {
  const label = flags.label;
  if (!label || typeof label !== 'string') die('--label is required', 2);
  const requestedKey = flags['session-key'];
  if (typeof requestedKey !== 'string') {
    die('--session-key is required (the childSessionKey returned by sessions_spawn)', 2);
  }
  const runIdFlag = flags['run-id'];
  if (runIdFlag !== undefined && (typeof runIdFlag !== 'string' || !RUN_ID_PATTERN.test(runIdFlag))) {
    die('--run-id must be the runId the tool returned (letters, digits, ".", "_", ":", "-")', 2);
  }
  const runId = runIdFlag ?? null;

  let outcome = null;
  const now = new Date().toISOString();
  try {
    mutateLabels((labels) => {
      const entry = labels[label];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        outcome = { kind: 'missing' };
        return false;
      }
      const pending = entry.status === AWAITING_SPAWN;
      const finishedFirst = entry.status === 'done'
        && entry.completedBeforeAdopt === true
        && (!entry.adoptedAt || (completionDeliveryWanted(entry) && !entry.completionDeliveredAt));
      if (pending || finishedFirst) {
        let sessionKey;
        try {
          sessionKey = assertAdoptableKey(entry, requestedKey);
        } catch (error) {
          outcome = { kind: 'invalid', message: error.message };
          return false;
        }
        // Without --run-id the run keeps the id minted at prepare, as a Gateway
        // spawn falls back to its own idempotency key. Once recorded, a run id
        // is not replaced by a later --run-id.
        const runIdentity = entry.runId ?? runId ?? entry.preparedRunId ?? null;
        const updated = pending
          ? {
              ...entry,
              sessionKey,
              runId: runIdentity,
              status:    'running',
              spawnedAt: now,
              adoptedAt: now,
              summary:   null,
              error:     null,
              completedBeforeAdopt: undefined,
              arming:    { sessionKey },
              updatedAt: now,
            }
          : { ...entry, sessionKey, runId: runIdentity, adoptedAt: entry.adoptedAt ?? now, updatedAt: now };
        assertValidLabelSessionMetadata(label, updated);
        labels[label] = updated;
        outcome = { kind: pending ? 'adopted' : 'finished-first', entry: updated };
        return undefined;
      }
      if (entry.sessionKey !== requestedKey) {
        outcome = { kind: 'conflict', entry };
        return false;
      }
      // A repeat keeps the recorded run id: the claim reservation and any
      // completion already use this run's recorded scope.
      const rearm = entry.status === 'running'
        && entry.arming?.sessionKey === requestedKey
        && !entry.arming.armedAt;
      outcome = { kind: rearm ? 'rearm' : 'already', entry };
      return false;
    });
  } catch (err) {
    die(`adopt failed: ${err.message}`);
  }

  if (outcome.kind === 'missing') {
    die(`No ${AWAITING_SPAWN} dispatch for label "${label}". Run enqueue first; adopt records a session for a label enqueue prepared.`);
  }
  if (outcome.kind === 'invalid') die(outcome.message, 2);
  if (outcome.kind === 'conflict') {
    const { entry } = outcome;
    die(
      `Label "${label}" is ${entry.status || 'unknown'}` +
      `${entry.sessionKey ? ` with session ${entry.sessionKey}` : ''}; refusing to adopt ${requestedKey}. ` +
      'Enqueue the label again to prepare a new spawn.',
    );
  }
  const { entry } = outcome;
  if (runId && entry.runId && runId !== entry.runId) {
    process.stderr.write(
      `[${BRAND}] keeping recorded run id ${entry.runId} for ${label}; a later --run-id does not replace it\n`,
    );
  }
  if (outcome.kind === 'already') {
    out({
      ok:         true,
      label,
      sessionKey: entry.sessionKey,
      runId:      entry.runId ?? null,
      mode:       entry.mode ?? null,
      agent:      entry.agent ?? null,
      status:     entry.status,
      adopted:    true,
      alreadyAdopted: true,
      spawnVia:   entry.spawnVia ?? null,
      ...(entry.arming ? { arming: { complete: Boolean(entry.arming.armedAt), missing: [] } } : {}),
      sourceContext: entry.sourceContext || null,
      delivery:   buildDispatchDeliverySurface(entry),
      message:    'Label already has this session and nothing is left to arm; no jobs were registered.',
    });
    return;
  }
  if (outcome.kind === 'finished-first') {
    await reportCompletedBeforeAdopt(label, entry);
    return;
  }

  const agent = entry.agent || 'main';
  let result;
  try {
    result = await activateDispatchRun({
      label,
      sessionKey: entry.sessionKey,
      runId: entry.runId ?? null,
      jobId: entry.runId ?? null,
      agent,
      mode: entry.mode,
      hookMode: entry.mode,
      agentBrand: resolveAgentBrand(agent),
      sourceContext: entry.sourceContext || null,
      origin: entry.origin || null,
      deliverTo: entry.deliverTo || null,
      deliverChannel: entry.deliverChannel || null,
      deliverMode: entry.deliveryMode || 'announce',
      deliveryDisabled: entry.deliveryDisabled === true,
      deliveryDisabledReason: entry.deliveryDisabledReason || null,
      timeoutSeconds: Number(entry.timeoutSeconds ?? entry.timeout) || 300,
      idleThresholdSeconds: Number(entry.idleThresholdSeconds) || 300,
      monitor: {
        enabled: entry.monitor?.enabled === true,
        interval: entry.monitor?.interval || config.watchdogIntervalCron || '*/15 * * * *',
        timeoutMin: Number(entry.monitor?.timeoutMin) || Number(config.watchdogTimeoutMin ?? 60),
      },
      announceStart: false,
      gatewaySecondary: false,
      verb: 'adopted',
      extraOutput: {
        adopted: true,
        spawnVia: entry.spawnVia ?? null,
        ...(outcome.kind === 'rearm' ? { rearmed: true } : {}),
      },
      arming: entry.arming || { sessionKey: entry.sessionKey },
      deliveryScope: labelCompletionIdentity(label, entry).deliveryScope,
    });
  } catch (err) {
    die(`adopt recorded session ${entry.sessionKey} but could not arm delivery: ${err.message}. ` +
      'Run adopt again with the same session key to finish.');
  }
  if (!result.complete) process.exitCode = 1;
}

function completionDeliveryWanted(entry) {
  return Boolean(entry.deliverTo) && entry.deliveryMode !== 'none';
}

/** The key sessions_spawn returned for this label, or the continued session's own key. */
function assertAdoptableKey(entry, requestedKey) {
  if (entry.sessionKey) {
    const key = assertValidSessionKey(requestedKey, '--session-key');
    if (key !== entry.sessionKey) {
      throw new Error(`--session-key must be the label's session ${entry.sessionKey}, which sessions_send continued`);
    }
    return key;
  }
  return assertSpawnedChildKey(requestedKey, entry.agent || 'main');
}

/**
 * The child called `done` before adopt. done delivered (or tried to deliver)
 * the completion under the run's recorded completionScope; retry only a
 * delivery that did not succeed, under that same scope, so the claim keeps it
 * to one delivery. No watcher or watchdog is armed for a finished run.
 */
async function reportCompletedBeforeAdopt(label, entry) {
  let delivered = Boolean(entry.completionDeliveredAt);
  let deliveryError = null;
  if (completionDeliveryWanted(entry) && !delivered) {
    const identity = labelCompletionIdentity(label, entry);
    try {
      const retry = await enqueueCompletionNotification({
        label,
        summary: entry.summary || null,
        completion: entry.completion || null,
        deliverTo: entry.deliverTo,
        deliveryChannel: entry.deliverChannel || 'telegram',
        sessionKey: identity.sessionKey,
        runId: identity.runId,
        deliveryScope: identity.deliveryScope,
        origin: entry.origin || null,
        sourceContext: entry.sourceContext || null,
        metadata: {
          last_label_status: 'done',
          timeout_seconds: Number(entry.timeoutSeconds ?? entry.timeout) || null,
        },
      });
      delivered = Boolean(retry?.ok);
      deliveryError = delivered ? null : (retry?.reason || 'completion delivery failed');
    } catch (err) {
      deliveryError = err.message;
    }
    if (delivered) setLabel(label, { completionDeliveredAt: new Date().toISOString() });
  }
  const wanted = completionDeliveryWanted(entry);
  const pendingDelivery = wanted && !delivered;
  out({
    ok:         !pendingDelivery,
    label,
    sessionKey: entry.sessionKey,
    runId:      entry.runId ?? null,
    mode:       entry.mode ?? null,
    agent:      entry.agent ?? null,
    status:     entry.status,
    adopted:    true,
    completedBeforeAdopt: true,
    spawnVia:   entry.spawnVia ?? null,
    summary:    effectiveCompletionSummary(entry),
    sourceContext: entry.sourceContext || null,
    delivery:   { ...buildDispatchDeliverySurface(entry), delivered },
    ...(pendingDelivery ? {
      error: {
        code: 'COMPLETION_DELIVERY_PENDING',
        message: `Completion not delivered yet (${deliveryError}); run adopt again with the same session key to retry.`,
      },
    } : {}),
    message: pendingDelivery
      ? `The child finished before adopt, but its completion is not delivered yet (${deliveryError}). ` +
        'Run adopt again with the same session key to retry. No jobs were registered.'
      : 'The child finished before adopt; done already handled its completion. Session recorded; no jobs were registered.',
  });
  if (pendingDelivery) process.exitCode = 1;
}

function describeAwaitingSpawn(label, entry) {
  const preparedAtMs = toTimestampMs(entry.preparedAt);
  const ageMs = preparedAtMs === null ? null : Math.max(0, Date.now() - preparedAtMs);
  const stale = ageMs !== null && ageMs >= AWAITING_SPAWN_STALE_MS;
  const tool = entry.spawnVia === 'sessions_send' ? 'sessions_send' : 'sessions_spawn';
  return {
    ok:         true,
    label,
    sessionKey: entry.sessionKey || null,
    runId:      null,
    agent:      entry.agent,
    mode:       entry.mode,
    status:     AWAITING_SPAWN,
    spawnVia:   tool,
    preparedAt: entry.preparedAt || null,
    spawnedAt:  null,
    updatedAt:  entry.updatedAt,
    ageSeconds: ageMs === null ? null : Math.round(ageMs / 1000),
    stale,
    staleAfterSeconds: AWAITING_SPAWN_STALE_MS / 1000,
    summary:    null,
    completion: null,
    sourceContext: entry.sourceContext || null,
    gatewayTimeoutSeconds: Number(entry.gatewayTimeoutSeconds ?? entry.timeoutSeconds) || null,
    delivery:   buildDispatchDeliverySurface(entry),
    error:      null,
    liveness:   null,
    taskFile:   entry.taskFile || null,
    message:    stale
      ? `Prepared ${Math.round(ageMs / 60000)} min ago and never adopted. If ${tool} started a session, ` +
        'run adopt with its session key; otherwise enqueue again. This row is not deleted automatically.'
      : `Waiting for the requesting agent to call ${tool} and run adopt; nothing is monitored yet.`,
  };
}

/**
 * The terminal outcome a status, sync or stuck poll records for a session
 * that checkSessionDone resolved: a 529 error, done or interrupted. `verb`
 * opens the summary ("Auto-resolved", "Synced"). Returns the label update and
 * how to report it.
 */
function observedSessionOutcome(check, verb) {
  if (check.is529) {
    return {
      action: '529 error',
      data: {
        status:  'error',
        error:   check.errorMsg || `529/overload: ${check.reason}`,
        summary: `${verb} as error: ${check.reason}`,
      },
    };
  }
  if (check.completed) return { action: 'done', data: RECOVERED_DONE_OUTCOME };
  return {
    action: 'interrupted',
    data: {
      status:  'interrupted',
      summary: buildAutoResolvedIncompleteSummary({
        sessionStatus: check.sessionStatus,
        reason: check.reason,
      }),
    },
  };
}

/**
 * status -- show session status for a label.
 * Syncs from gateway state for "running" sessions before returning.
 *
 * Flags:
 *   --label <string>    Required
 */
function cmdStatus(flags) {
  const label = flags.label;
  if (!label) die('--label is required', 2);

  let entry = getLabel(label);
  if (!entry) {
    out({ ok: true, label, found: false, message: 'No session found for this label' });
    return;
  }

  // No session is tracked until adopt, so liveness and auto-resolution do not apply.
  if (entry.status === AWAITING_SPAWN) {
    out({ ...describeAwaitingSpawn(label, entry), retryExpectation: retryExpectation(entry) });
    return;
  }

  let liveness   = null;
  let syncAction = null;

  // Read the SQLite-first local store for state checks.
  const statusAgent = entry.agent || agentFromSessionKey(entry.sessionKey) || 'main';
  const sessionsStore = readSessionsStore(statusAgent, entry.sessionKey);

  const recoveredStatus = recoverFalseSpawnFailure(label, entry, sessionsStore);
  if (recoveredStatus) {
    syncAction = `recovered false spawn failure from OpenClaw SQLite state (${recoveredStatus})`;
    entry = getLabel(label);
  }
  // The row this poll inspected: an outcome it observes is written only while
  // the row is still this one (see recordObservedOutcome).
  const seen = retryExpectation(entry);

  // For "running" sessions, check sessions store and auto-resolve if done
  if (entry.status === 'running' && entry.sessionKey) {
    const spawnedAtMs = entry.spawnedAt ? new Date(entry.spawnedAt).getTime() : 0;
    const ageMs = Date.now() - spawnedAtMs;
    const STARTUP_GRACE_MS = config.startupGraceMs ?? 300_000;

    const bootstrapFailure = !entry.lastPing
      ? inspectSessionBootstrapFailure(
          entry.sessionKey,
          sessionsStore,
          spawnedAtMs,
          STARTUP_GRACE_MS,
          retryAttemptBoundMs(entry),
        )
      : { shouldResolve: false, reason: null, errorMsg: null };
    if (bootstrapFailure.shouldResolve) {
      if (recordObservedOutcome(label, seen, {
        status:  'error',
        error:   bootstrapFailure.errorMsg,
        summary: `Auto-resolved as spawn failure: ${bootstrapFailure.reason}`,
      })) {
        syncAction = `auto-resolved as spawn failure: ${bootstrapFailure.reason}`;
        disarmWatchdog(label);
      }
    } else {
      const turnAbortCheck = checkSessionTurnAborted(entry, sessionsStore);
      if (turnAbortCheck.shouldResolve) {
        if (recordObservedOutcome(label, seen, {
          status:  'interrupted',
          summary: buildAutoResolvedIncompleteSummary({
            sessionStatus: turnAbortCheck.sessionStatus,
            reason: turnAbortCheck.reason,
          }),
        })) {
          syncAction = `auto-resolved as interrupted: ${turnAbortCheck.reason}`;
          disarmWatchdog(label);
        }
      } else {
        // -- Heartbeat-based liveness guard --------------------------------
        // The watcher process writes lastPing every 60s while the session is
        // live. If the ping is fresh, the watcher is alive and working --
        // defer auto-resolve to avoid killing sessions during slow tool calls,
        // docker builds, etc.
        //
        // PING_STALE_MS:   3x the 60s ping interval -- if we haven't heard
        //                  from the watcher in 3 min, it's probably dead; fall
        //                  through to check.
        // hardCeilingMs:   timeout/reasoning-aware hard ceiling. High-thinking
        //                  work gets a larger quiet window before hard failure.
        // idleThresholdMs: timeout/reasoning-aware quiet threshold. Ambiguous
        //                  or missing liveness stays running until these thresholds.
        const livenessPolicy = getDispatchLivenessPolicy(entry, {
          startupGraceMs: STARTUP_GRACE_MS,
          defaultTimeoutSeconds: 600,
        });
        const PING_STALE_MS = livenessPolicy.pingStaleMs;
        const idleThresholdMs = livenessPolicy.idleFailureMs;
        const hardCeilingMs = livenessPolicy.hardCeilingMs;
        const sessionEntry = sessionsStore?.[entry.sessionKey];

        let check;
        if (hasTerminalSessionStoreStatus(sessionEntry, retryAttemptBoundMs(entry))) {
          // A gateway-recorded terminal status should win immediately, even if
          // the watcher heartbeat is still fresh from just before the abort
          // (unless it predates the current 529 retry attempt).
          check = checkSessionDone(entry.sessionKey, sessionsStore, idleThresholdMs, true, spawnedAtMs, retryAttemptBoundMs(entry));
        } else if (ageMs < STARTUP_GRACE_MS) {
          // Within startup grace -- never auto-resolve
          check = { shouldResolve: false };
        } else if (entry.lastPing) {
          const pingAgeMs = Date.now() - new Date(entry.lastPing).getTime();
          if (pingAgeMs < PING_STALE_MS && ageMs < hardCeilingMs) {
            // Watcher alive and within job ceiling -- defer auto-resolve
            check = { shouldResolve: false };
          } else {
            // Ping stale OR past hard ceiling: fall through to session store check
            const thresh = ageMs >= hardCeilingMs ? livenessPolicy.hardTimeoutIdleMs : idleThresholdMs;
            check = checkSessionDone(entry.sessionKey, sessionsStore, thresh, true, spawnedAtMs, retryAttemptBoundMs(entry));
          }
        } else {
          // No lastPing -- backward compat (sessions dispatched before heartbeat feature).
          // Use idleThresholdMs (job-aware) instead of the old hardcoded 10 min.
          const thresh = ageMs >= hardCeilingMs ? livenessPolicy.hardTimeoutIdleMs : idleThresholdMs;
          check = checkSessionDone(entry.sessionKey, sessionsStore, thresh, true, spawnedAtMs, retryAttemptBoundMs(entry));
        }

        if (check.shouldResolve) {
          const resolved = observedSessionOutcome(check, 'Auto-resolved');
          if (recordObservedOutcome(label, seen, resolved.data)) {
            syncAction = `auto-resolved as ${resolved.action}: ${check.reason}`;
            // Disarm watchdog when session is auto-resolved
            disarmWatchdog(label);
          }
        }
      }
    }
  }

  // Build liveness from the canonical local store.
  if (entry.sessionKey && sessionsStore) {
    const sessionEntry = sessionsStore[entry.sessionKey];
    if (sessionEntry) {
      if (sessionEntry.sessionId && entry.sessionId !== sessionEntry.sessionId) {
        setLabel(label, { sessionId: sessionEntry.sessionId });
      }
      // A 529 retry sent into this session is activity: until the continuation
      // writes the store row, age it from the retry rather than the old row.
      const activityAtMs = Math.max(toTimestampMs(sessionEntry.updatedAt) ?? 0, retryAttemptBoundMs(entry));
      liveness = {
        updatedAt: sessionEntry.updatedAt,
        ageMs:     activityAtMs > 0 ? Date.now() - activityAtMs : null,
        sessionId: sessionEntry.sessionId,
        status:    sessionEntry.status || null,
        abortedLastRun:
          typeof sessionEntry.abortedLastRun === 'boolean' ? sessionEntry.abortedLastRun : undefined,
        model:     sessionEntry.model || null,
        tokens:    sessionEntry.totalTokens || null,
        tokensEstimate:
          hasFreshStoredTotalTokens(sessionEntry)
            ? null
            : readTranscriptTokenEstimate(sessionEntry, statusAgent),
      };
    } else {
      liveness = { error: 'session not found in sessions store' };
    }
  } else if (entry.sessionKey && !sessionsStore) {
    liveness = { error: 'sessions store unavailable' };
  }

  // Re-read entry in case we just updated it
  const current = getLabel(label) || entry;

  out({
    ok:         true,
    label,
    sessionKey: current.sessionKey,
    runId:      current.runId,
    agent:      current.agent,
    mode:       current.mode,
    status:     current.status,
    spawnedAt:  current.spawnedAt,
    updatedAt:  current.updatedAt,
    summary:    effectiveCompletionSummary(current),
    completion: current.completion || null,
    sourceContext: current.sourceContext || null,
    gatewayTimeoutSeconds: Number(current.gatewayTimeoutSeconds ?? current.timeoutSeconds) || null,
    delivery:   buildDispatchDeliverySurface(current),
    error:      current.error || null,
    liveness,
    // The row this response describes (run, retry attempt, status, error,
    // outcome revision): a watcher fences the outcome it records for a reply
    // selected from this response against it, instead of re-reading the
    // ledger after the fact (a replacement run may hold the label by then).
    retryExpectation: retryExpectation(current),
    ...(syncAction ? { syncAction } : {}),
  });
}

/**
 * stuck -- find sessions running past threshold.
 * Auto-resolves sessions the gateway considers done before alerting.
 * Exits 1 only if genuinely stuck sessions remain after sync.
 *
 * Flags:
 *   --threshold-min <n>   Minutes without activity to consider stuck (default: 15)
 */
/**
 * Check if a dispatch-deliver watcher job is actively running for a label.
 * Uses scheduler DB to check for a running/recent-pending run.
 * Fails open (returns false) on any DB error.
 */
function hasActiveWatcher(label) {
  let db = null;
  try {
    const dbPath = process.env.SCHEDULER_DB || join(HOME_DIR, '.openclaw', 'scheduler', 'scheduler.db');
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    const row = db.prepare(`
      SELECT COUNT(*) AS c
      FROM jobs j
      JOIN runs r ON r.job_id = j.id
      WHERE j.name LIKE ?
        AND (
          r.status = 'running'
          OR (r.status = 'pending' AND r.started_at > datetime('now','-5 minutes'))
        )
    `).get(`%-deliver:${label}%`);
    return (row?.c || 0) > 0;
  } catch {
    return false;
  } finally {
    try { db?.close(); } catch {}
  }
}

async function cmdStuck(flags) {
  const thresholdMin = parseFloat(flags['threshold-min'] || '15');
  const thresholdMs  = thresholdMin * 60 * 1000;

  const labels = loadValidatedLabels();
  const stuckSessions  = [];
  const autoResolved   = [];
  const watcherSkipped = [];

  // Sessions stores are read per-agent (cached within this call)
  const sessionsStoreByAgent = {};
  function getSessionsStoreForEntry(e) {
    const ag = e.agent || agentFromSessionKey(e.sessionKey) || 'main';
    if (!(ag in sessionsStoreByAgent)) sessionsStoreByAgent[ag] = readSessionsStore(ag);
    return sessionsStoreByAgent[ag];
  }

  for (const [name, originalEntry] of Object.entries(labels)) {
    let entry = originalEntry;
    if (isRecoverableSpawnFailure(entry)) {
      const recoveryStore = getSessionsStoreForEntry(entry);
      const recovered = recoverFalseSpawnFailure(name, entry, recoveryStore);
      if (recovered) {
        autoResolved.push({
          label: name,
          reason: `recovered false spawn failure from OpenClaw SQLite state (${recovered})`,
        });
        entry = getLabel(name) || entry;
      }
    }
    if (entry.status !== 'running') continue;
    // The row this poll inspected (see recordObservedOutcome).
    const seen = retryExpectation(entry);

    // -- Per-job timeout: don't flag until the job's own timeout has elapsed --
    const jobTimeoutMs      = entry.timeoutSeconds ? entry.timeoutSeconds * 1000 : 0;
    const effectiveThreshMs = Math.max(jobTimeoutMs, thresholdMs);

    const spawnedAt = entry.spawnedAt ? new Date(entry.spawnedAt).getTime() : 0;
    const ageMs     = Date.now() - spawnedAt;

    if (ageMs < effectiveThreshMs) continue;

    // -- Skip if session is within startup grace period --------------------
    const STARTUP_GRACE_MS = config.startupGraceMs ?? 300_000;
    if (ageMs < STARTUP_GRACE_MS) continue;

    // -- Skip if an active watcher is already monitoring this session ------
    if (hasActiveWatcher(name)) {
      watcherSkipped.push({ label: name, reason: 'active dispatch-deliver watcher' });
      continue;
    }

    // -- Check sessions store state before alerting -----------
    const stuckSessionsStore = getSessionsStoreForEntry(entry);
    const check = checkSessionDone(entry.sessionKey, stuckSessionsStore, effectiveThreshMs, true, spawnedAt, retryAttemptBoundMs(entry));

    if (check.shouldResolve) {
      // Gateway says this session is done -- auto-mark and skip alert. A row
      // that changed since it was read is neither resolved nor reported stuck.
      const resolved = observedSessionOutcome(check, 'Auto-resolved');
      if (recordObservedOutcome(name, seen, resolved.data)) {
        autoResolved.push({ label: name, reason: check.is529 ? `529 error: ${check.reason}` : check.reason });
        // Disarm watchdog when session is auto-resolved
        disarmWatchdog(name);
      }
      continue;
    }

    // Session is still active (or gateway unavailable) -- evaluate as potentially stuck
    const lastActivity = check.lastActivity || Math.max(spawnedAt, retryAttemptBoundMs(entry));
    const silenceMs    = Date.now() - lastActivity;

    if (silenceMs >= effectiveThreshMs) {
      stuckSessions.push({
        label:        name,
        sessionKey:   entry.sessionKey,
        agent:        entry.agent,
        spawnedAt:    entry.spawnedAt,
        ageMin:       Math.round(ageMs / 60000),
        silenceMin:   Math.round(silenceMs / 60000),
        thresholdMin: Math.round(effectiveThreshMs / 60000),
      });
    }
  }

  // Log auto-resolved sessions to stderr (informational, won't trigger delivery)
  if (autoResolved.length > 0) {
    const lines = autoResolved.map(r => `  [ok] ${r.label}: ${r.reason}`).join('\n');
    process.stderr.write(`[${BRAND}] auto-resolved ${autoResolved.length} completed session(s):\n${lines}\n`);
  }

  if (!stuckSessions.length) {
    out({
      ok:                  true,
      stuck_count:         0,
      stuck_sessions:      [],
      auto_resolved_count: autoResolved.length,
      auto_resolved:       autoResolved,
      watcher_skipped:     watcherSkipped,
      threshold_min:       thresholdMin,
    });
    process.exit(0);
  }

  const lines = stuckSessions.map(s =>
    `* ${s.label} (running ${s.ageMin}min, silent ${s.silenceMin}min)`
  ).join('\n');

  process.stdout.write(
    `⚠️ ${BRAND}: ${stuckSessions.length} stuck session${stuckSessions.length > 1 ? 's' : ''}:\n${lines}\n`
  );

  await onStuck(stuckSessions.map(s => ({
    id:         s.sessionKey,
    job_name:   s.label,
    started_at: s.spawnedAt,
    age_s:      s.ageMin * 60,
  }))).catch(() => {});

  process.exit(1);
}

/**
 * sync -- reconcile labels.json with sessions store state.
 * Auto-resolves any "running" sessions that the sessions store considers done.
 *
 * Flags:
 *   --dry-run    Show what would change without modifying labels.json
 */
function cmdSync(flags) {
  const dryRun = flags['dry-run'] === true;

  const labels  = loadValidatedLabels();
  const changes = [];

  // Preload sessions stores per agent
  const syncStoreByAgent = {};
  function getSyncStore(e) {
    const ag = e.agent || agentFromSessionKey(e.sessionKey) || 'main';
    if (!(ag in syncStoreByAgent)) syncStoreByAgent[ag] = readSessionsStore(ag);
    return syncStoreByAgent[ag];
  }

  // A dry run reports what a real sync would write. A real sync writes, and
  // reports, an outcome only while the row is still the one it inspected
  // (see recordObservedOutcome).
  function resolveSynced(name, seen, change, data) {
    if (dryRun) {
      changes.push(change);
      return;
    }
    if (recordObservedOutcome(name, seen, data)) {
      changes.push(change);
      disarmWatchdog(name);
    }
  }

  for (const [name, originalEntry] of Object.entries(labels)) {
    let entry = originalEntry;
    const syncStore = getSyncStore(entry);
    // The same decision recovery makes, so --dry-run reports only what a
    // real sync would change (a live 529 retry claim and rows from before the
    // retry attempt are left alone).
    const targetStatus = falseSpawnRecoveryStatus(entry, syncStore);
    if (targetStatus) {
      const recovered = dryRun ? targetStatus : recoverFalseSpawnFailure(name, entry, syncStore);
      if (recovered) {
        changes.push({
          label: name,
          from: entry.status,
          to: recovered,
          reason: 'canonical OpenClaw SQLite session exists',
        });
      }
      if (dryRun) continue;
      entry = getLabel(name) || entry;
    }
    if (entry.status !== 'running') continue;
    const seen = retryExpectation(entry);

    const spawnedAtMs = entry.spawnedAt ? new Date(entry.spawnedAt).getTime() : 0;
    const elapsedMs   = Date.now() - spawnedAtMs;
    const STARTUP_GRACE_MS_SYNC = config.startupGraceMs ?? 300_000;

    const bootstrapFailure = !entry.lastPing
      ? inspectSessionBootstrapFailure(
          entry.sessionKey,
          syncStore,
          spawnedAtMs,
          STARTUP_GRACE_MS_SYNC,
          retryAttemptBoundMs(entry),
        )
      : { shouldResolve: false, reason: null, errorMsg: null };
    if (bootstrapFailure.shouldResolve) {
      resolveSynced(name, seen, { label: name, from: 'running', to: 'error', reason: bootstrapFailure.reason }, {
        status: 'error',
        error: bootstrapFailure.errorMsg,
        summary: `Synced as spawn failure: ${bootstrapFailure.reason}`,
      });
      continue;
    }

    const turnAbortCheck = checkSessionTurnAborted(entry, syncStore);
    if (turnAbortCheck.shouldResolve) {
      resolveSynced(name, seen, { label: name, from: 'running', to: 'interrupted', reason: turnAbortCheck.reason }, {
        status:  'interrupted',
        summary: buildAutoResolvedIncompleteSummary({
          sessionStatus: turnAbortCheck.sessionStatus,
          reason: turnAbortCheck.reason,
        }),
      });
      continue;
    }

    // -- Heartbeat-based liveness guard (mirrors cmdStatus logic) ---------
    // Skip auto-resolve when the watcher's lastPing heartbeat is fresh.
    // See cmdStatus for full commentary on PING_STALE_MS / hardCeilingMs.
    const syncPolicy = getDispatchLivenessPolicy(entry, {
      startupGraceMs: STARTUP_GRACE_MS_SYNC,
      defaultTimeoutSeconds: 600,
    });
    const PING_STALE_MS_SYNC = syncPolicy.pingStaleMs;
    const idleThresholdMsSync = syncPolicy.idleFailureMs;
    const hardCeilingMsSync = syncPolicy.hardCeilingMs;
    const sessionEntry = syncStore?.[entry.sessionKey];

    if (hasTerminalSessionStoreStatus(sessionEntry, retryAttemptBoundMs(entry))) {
      const check = checkSessionDone(entry.sessionKey, syncStore, idleThresholdMsSync, true, spawnedAtMs, retryAttemptBoundMs(entry));
      if (!check.shouldResolve) continue;
      const resolved = observedSessionOutcome(check, 'Synced');
      resolveSynced(name, seen, { label: name, from: 'running', to: resolved.data.status, reason: check.reason }, resolved.data);
      continue;
    }

    if (entry.lastPing) {
      const pingAgeMs = Date.now() - new Date(entry.lastPing).getTime();
      if (pingAgeMs < PING_STALE_MS_SYNC && elapsedMs < hardCeilingMsSync) {
        // Watcher alive and within ceiling -- skip auto-resolve for this cycle
        continue;
      }
    }

    const syncThresh = elapsedMs >= hardCeilingMsSync ? syncPolicy.hardTimeoutIdleMs : idleThresholdMsSync;
    const check = checkSessionDone(entry.sessionKey, syncStore, syncThresh, true, spawnedAtMs, retryAttemptBoundMs(entry));

    if (check.shouldResolve) {
      const resolved = observedSessionOutcome(check, 'Synced');
      resolveSynced(name, seen, { label: name, from: 'running', to: resolved.data.status, reason: check.reason }, resolved.data);
    }
  }

  out({
    ok:      true,
    dryRun,
    changes: changes.length,
    details: changes,
  });
}

/**
 * result -- get the last assistant reply from a session.
 *
 * Flags:
 *   --label <string>    Required
 */
function cmdResult(flags) {
  const label = flags.label;
  if (!label) die('--label is required', 2);

  const entry = getLabel(label);
  if (!entry) {
    out({ ok: false, label, message: 'No session found for this label' });
    return;
  }

  // Conservative transcript recovery:
  // - lastReply is ONLY populated from a terminal JSONL-scoped assistant reply
  // - diagnosticReply captures the last meaningful assistant text for timeout reporting
  let lastReply = null;
  let diagnosticReply = null;
  let recoverySource = null;
  let recoverySessionId = entry.sessionId || null;
  let artifactEvidence = null;
  const resultAgent = entry.agent || agentFromSessionKey(entry.sessionKey) || 'main';
  const resultStore = entry.sessionKey ? readSessionsStore(resultAgent, entry.sessionKey) : null;
  const resultSessionEntry = entry.sessionKey && resultStore ? resultStore[entry.sessionKey] : null;

  if (resultSessionEntry?.sessionId) {
    recoverySessionId = resultSessionEntry.sessionId;
    if (entry.sessionId !== recoverySessionId) {
      setLabel(label, { sessionId: recoverySessionId });
    }
  }

  // After a 529 retry, a reply from before the retry (by the reply's own time,
  // whatever the transcript's or store's freshness says) is the retried
  // attempt's, not this attempt's result, and so is one nothing dates: keep it
  // as a diagnostic only. The same bound applies to the gateway history below.
  const resultRetryBoundMs = retryAttemptBoundMs(entry);
  const currentAttemptOnly = { notBeforeMs: resultRetryBoundMs };

  if (recoverySessionId) {
    const jsonlEntries = readJsonlTailEntries(recoverySessionId, resultAgent, 200);
    const terminalReply = extractTerminalAssistantReplyFromEntries(jsonlEntries, currentAttemptOnly);
    const jsonlDiagnostic = extractLastMeaningfulAssistantReplyFromEntries(jsonlEntries);
    artifactEvidence = getJsonlArtifactEvidence(jsonlEntries);

    if (terminalReply) {
      lastReply = terminalReply;
      recoverySource = 'jsonl-terminal';
    }
    if (jsonlDiagnostic) {
      diagnosticReply = jsonlDiagnostic;
      if (!recoverySource) recoverySource = 'jsonl-diagnostic';
    }
    const currentDiagnostic = jsonlDiagnostic
      ? extractLastMeaningfulAssistantReplyFromEntries(jsonlEntries, currentAttemptOnly)
      : null;
    if (
      !lastReply
      && currentDiagnostic
      && typeof resultSessionEntry?.status === 'string'
      && resultSessionEntry.status.trim().toLowerCase() === 'done'
      && !isStaleTerminalSessionEntry(resultSessionEntry, resultRetryBoundMs)
    ) {
      // A canonical SQLite lifecycle status of done is terminal evidence even
      // when provider-specific transcript rows omit legacy stop_reason fields.
      lastReply = currentDiagnostic;
      recoverySource = 'sqlite-done';
    }
  }

  if (entry.sessionKey) {
    try {
      const result = gatewayCall('chat.history', {
        sessionKey: entry.sessionKey,
      }, { timeout: 10000 });

      if (result?.messages?.length && !diagnosticReply) {
        diagnosticReply = extractLastMeaningfulAssistantReplyFromEntries(result.messages);
        if (diagnosticReply && !recoverySource) recoverySource = 'history-diagnostic';
      }

      if (!lastReply && result?.messages?.length) {
        const historyTerminal = extractTerminalAssistantReplyFromEntries(result.messages, currentAttemptOnly);
        if (historyTerminal) {
          lastReply = historyTerminal;
          recoverySource = 'history-terminal';
        }
      }
    } catch {}
  }

  // -- Watchdog cleanup: disable watchdog job when result is available --
  if ((lastReply || hasCompletionSignal(entry.completion)) && entry.watchdogJobId) {
    disarmWatchdog(label);
  }

  out({
    ok:         true,
    label,
    sessionKey: entry.sessionKey,
    status:     entry.status,
    spawnedAt:  entry.spawnedAt,
    summary:    effectiveCompletionSummary(entry, lastReply),
    completion: entry.completion || null,
    sourceContext: entry.sourceContext || null,
    delivery:   buildDispatchDeliverySurface(entry),
    lastReply:  lastReply || null,
    diagnosticReply: diagnosticReply || lastReply || null,
    recovery: recoverySource || recoverySessionId ? {
      source: recoverySource || null,
      sessionId: recoverySessionId || null,
    } : null,
    artifactEvidence: artifactEvidence || null,
    error:      entry.error || null,
  });
}

/**
 * route -- return the durable source and delivery route for safe follow-up.
 */
function cmdRoute(flags) {
  const label = flags.label;
  if (!label) die('--label is required', 2);

  const entry = getLabel(label);
  if (!entry) {
    out({ ok: true, label, found: false, message: 'No session found for this label' });
    return;
  }

  out({
    ok: true,
    label,
    found: true,
    authoritative: entry.sourceContext != null,
    sourceContext: entry.sourceContext || null,
    origin: entry.origin || null,
    delivery: buildDispatchDeliverySurface(entry),
  });
}


function cmdWatcherHandoff(flags) {
  const label = flags.label;
  const reason = flags.reason || null;
  if (!label) die('--label is required', 2);

  const entry = getLabel(label);
  if (!entry) {
    out({ ok: false, scheduled: false, label, message: 'No session found for this label' });
    return;
  }

  if (entry.status && entry.status !== 'running') {
    out({ ok: true, scheduled: false, label, reason: 'label already terminal', status: entry.status });
    return;
  }

  const handoffTarget = effectiveDeliveryTarget(entry);
  if (!handoffTarget || entry.deliveryMode === 'none') {
    out({ ok: true, scheduled: false, label, reason: 'delivery disabled for this label' });
    return;
  }

  const agentBrand = config.agents?.[entry.agent || 'main']?.name
    || (entry.agent && entry.agent !== 'main' ? entry.agent : null)
    || config.name
    || BRAND;

  const watcherJob = scheduleDeliveryWatcherJob({
    label,
    deliverTo: handoffTarget.target,
    deliverChannel: handoffTarget.channel,
    sourceContext: entry.sourceContext || null,
    timeoutSeconds: Number(entry.timeoutSeconds ?? entry.timeout) || 300,
    idleThresholdSeconds: Number(entry.idleThresholdSeconds) || 300,
    origin: entry.origin || 'system',
    agentBrand,
    nameSuffix: `:handoff:${Date.now()}`,
  });

  out({
    ok: true,
    scheduled: true,
    label,
    jobId: watcherJob?.id || null,
    reason,
    sourceContext: entry.sourceContext || null,
  });

  if (watcherJob?.id) {
    setLabel(label, { deliveryWatcherJobId: watcherJob.id });
  }
}

/**
 * done -- agent-side completion signal (push-based).
 * Called by the subagent itself as its LAST action when fully complete.
 * Sets labels.json status=done so the watcher resolves immediately.
 *
 * Flags:
 *   --label      <string>  Required. Label to mark as done
 *   --summary    <string>  Optional. One-line completion summary
 *   --checklist  <json>    Required. JSON object asserting completion status.
 *                          Must include work_complete:true. Optional: tests_passed, pushed.
 *   --sha        <sha>     Optional (required when task involves git ops). Git commit SHA.
 *   --force-done           Override minimum runtime guard (requires --reason).
 *   --reason     <string>  Required with --force-done. Explains why short runtime is valid.
 */
async function cmdDone(flags) {
  const label         = flags.label;
  const rawSummary    = flags.summary || 'completed (agent signal)';
  const sha           = flags.sha || null;
  const checklistRaw  = flags.checklist || null;
  const forceDone     = !!(flags['force-done']);
  const forceReason   = flags.reason || null;
  if (!label) die('--label is required', 2);

  // Structural completion checklist -- replaces planning-phrase guard.
  // Agents must assert completion status explicitly via structured fields.
  if (!checklistRaw) {
    die(
      'REJECTED: --checklist is required. Pass --checklist with JSON object asserting completion status. ' +
      "Example: --checklist '{\"work_complete\":true}' " +
      'work_complete MUST be true -- you are asserting all assigned work is finished. ' +
      'Do NOT call done while planning, reading files, or mid-task.',
      1,
    );
  }

  let checklist;
  try {
    checklist = JSON.parse(checklistRaw);
  } catch {
    die("REJECTED: --checklist must be valid JSON. Example: '{\"work_complete\":true}'", 1);
  }

  if (!checklist.work_complete) {
    die(
      'REJECTED: checklist.work_complete must be true. ' +
      'You are asserting all assigned work is done. ' +
      'Do NOT call done until all work is complete.',
      1,
    );
  }

  // Validate optional fields if present -- reject if any are explicitly false
  const optionalValidated = ['tests_passed', 'pushed'];
  for (const field of optionalValidated) {
    if (field in checklist && checklist[field] === false) {
      die(
        `REJECTED: checklist.${field} is false. ` +
        `Do not call done until all required checks pass. ` +
        `Fix the failing ${field.replace('_', ' ')} before calling done.`,
        1,
      );
    }
  }

  // Persist a first-class completion payload with deterministic delivery text
  // so the watcher/post-office path never depends solely on transcript recovery
  // or on whatever raw blob the model chose to print at the end.
  const completion = buildTerminalCompletionPayload({
    summary: rawSummary,
    checklist,
    sha,
  });
  const summary = completion.summary || null;

  const existing = getLabel(label);
  // A child started by sessions_spawn can finish before its parent runs adopt.
  // Its label is still awaiting-spawn, with no session key or run id yet; the
  // completion is claimed under the scope recorded when the label was prepared.
  const beforeAdopt = existing?.status === AWAITING_SPAWN;

  // -- Fix 1: Minimum runtime guard ----------------------------------------
  // Prevent agents from calling done immediately after spawning before doing
  // any real work. Threshold scales with the task's configured timeout.
  if (existing) {
    // A tool-route child starts between prepare and adopt, and adopt records
    // spawnedAt when it runs; measure from preparation, the earlier bound.
    const startedAt     = [existing.spawnedAt, existing.preparedAt]
      .filter(Boolean)
      .sort((a, b) => (toTimestampMs(a) ?? Infinity) - (toTimestampMs(b) ?? Infinity))[0] || null;
    const spawnedAtMs   = startedAt ? new Date(startedAt).getTime() : null;
    if (spawnedAtMs !== null) {
      const elapsedMs   = Date.now() - spawnedAtMs;
      // Fix 4: Use stored timeout from label entry; fall back to timeoutSeconds, then 300.
      const taskTimeout = Number(existing.timeout ?? existing.timeoutSeconds) || 300;
      const thresholdMs = taskTimeout > 600 ? 120_000 : 60_000;

      if (elapsedMs < thresholdMs) {
        if (!forceDone) {
          const elapsedS = Math.round(elapsedMs / 1000);
          die(
            `REJECTED: Session ran for only ${elapsedS}s -- suspiciously short for this task scope. ` +
            `If work is genuinely complete, re-run with --force-done --reason "explanation".`,
            1,
          );
        }
        // --force-done present -- require --reason
        if (!forceReason || !forceReason.trim()) {
          die(
            'REJECTED: --force-done requires --reason explaining why short runtime is valid.',
            1,
          );
        }
        // Log warning for audit trail
        process.stderr.write(
          `[${BRAND}] warn: force-done used for label=${label} after ${Math.round(elapsedMs / 1000)}s, reason=${forceReason}\n`,
        );
      }
    }
  }

  // -- Fix 2: SHA required when task involves git operations ----------------
  // If the stored task prompt references git operations, --sha is mandatory.
  // Fix 1 (edge case): old labels enqueued before 6dfa458 have no taskPrompt stored.
  //   When taskPrompt is absent, skip the git-SHA check to avoid breaking existing labels,
  //   but log a warning so operators know the guard was bypassed.
  // Fix 2 (edge case): tightened regex uses word boundaries so prose mentions like
  //   "do NOT use git push" do NOT trigger the gate; only actual commands do.
  if (existing) {
    const taskPrompt = existing.taskPrompt;
    if (!taskPrompt) {
      // taskPrompt absent -- label enqueued before guard was added; skip check but warn.
      process.stderr.write(
        `[${BRAND}] warn: taskPrompt not stored for label=${label} (enqueued before guard), skipping git-SHA check\n`,
      );
    } else {
      if (taskRequiresGitSha(taskPrompt) && !sha) {
        die(
          'REJECTED: Task involves git commits but --sha was not provided. ' +
          'Pass --sha with the actual HEAD SHA of your pushed branch.',
          1,
        );
      }
    }
  }

  // Validate --sha if provided
  if (sha) {
    // Sanitize: must be a valid git SHA (7-40 hex chars)
    if (!/^[0-9a-f]{7,40}$/i.test(sha)) {
      die(`REJECTED: --sha "${sha}" is not a valid git SHA (must be 7-40 hex characters). Pass the actual commit SHA.`, 1);
    }
    // Verify the commit exists in the local git environment
    try {
      execFileSync('git', ['cat-file', '-e', sha + '^{commit}'], { stdio: 'pipe' });
    } catch {
      die(`REJECTED: SHA ${sha} not found in local git. Push your commits before calling done.`, 1);
    }
  }

  // -- Fix 3: Session activity check ----------------------------------------
  // A session that was spawned 2h ago but did nothing (e.g. immediately called done)
  // would pass the wall-clock guard. Check message count via the gateway sessions API
  // to catch idle sessions regardless of wall-clock age.
  // Escape hatches: --force-done (already accepted above) or --skip-activity-check.
  if (existing && existing.sessionKey && !flags['skip-activity-check'] && !forceDone) {
    try {
      const sessionInfoRes = await fetch(
        buildGatewaySessionUrl(GATEWAY_BASE_URL, existing.sessionKey),
        {
          headers: { Authorization: `Bearer ${GATEWAY_TOKEN}` },
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
        }
      );
      if (sessionInfoRes.ok) {
        const sessionInfo = await sessionInfoRes.json().catch(() => null);
        const msgCount = sessionInfo?.messageCount ?? sessionInfo?.messages?.length ?? null;
        if (msgCount !== null && msgCount <= 2) {
          die(
            `REJECTED: Session has only ${msgCount} messages -- likely did not complete the assigned work. ` +
            `Use --force-done --reason if work is genuinely complete, or --skip-activity-check to bypass this check.`,
            1,
          );
        }
      }
      // Non-2xx (session not found, etc.) -> skip check gracefully
    } catch (activityErr) {
      // Gateway API unavailable or timed out -- skip check, log warning, do NOT fail.
      process.stderr.write(
        `[${BRAND}] warn: session activity check unavailable for label=${label}: ${activityErr.message} -- skipping check\n`,
      );
    }
  }

  if (!existing) {
    // Label was never registered (e.g. direct subagent spawn, not via enqueue).
    // This is not an error -- the work completed, the label just wasn't tracked.
    process.stderr.write(`[${BRAND}] warn: no session found for label "${label}" -- registering as done\n`);
    setLabelDone(label, { summary, completion, ...(sha ? { sha } : {}) });

    // No watcher is polling for this label, so actively notify via the gateway
    // post office using delivery config from config.json as fallback target.
    const deliverTo      = config.deliverTo      ?? null;
    const deliveryChannel = config.deliveryChannel ?? null;

    if (deliverTo) {
      await onFinished({
        label,
        job_id:      null,
        run_id:      null,
        agent:       'main',
        status:      'ok',
        duration_ms: 0,
        session_key: null,
        summary,
        completion,
        deliverTo,
        deliveryChannel,
      }).catch(() => {});
    } else {
      process.stderr.write(`[${BRAND}] warn: no deliverTo in config -- completion not delivered for "${label}"\n`);
    }

    out({ ok: true, label, status: 'done', summary, completion, message: 'Label not previously registered; marked done.' });
    return;
  }

  setLabelDone(label, {
    summary,
    completion,
    ...(sha ? { sha } : {}),
    // adopt later binds the session key and retries this delivery, if it
    // fails below, under the run's recorded completion scope.
    ...(beforeAdopt ? { completedBeforeAdopt: true } : {}),
  });

  // Disarm watchdog when agent signals done
  disarmWatchdog(label);

  let completionDelivery = null;
  // The origin (request source) is the programmatic default delivery target:
  // an explicit deliverTo wins, otherwise the recorded origin is used. This
  // guarantees a recorded completion payload is announced to the requester
  // even when the label has no explicit deliverTo (no silent drop / not_required).
  const completionTarget = effectiveDeliveryTarget(existing);
  if (completionTarget && existing.deliveryMode !== 'none') {
    const identity = labelCompletionIdentity(label, existing);
    completionDelivery = await enqueueCompletionNotification({
      label,
      summary,
      completion,
      deliverTo: completionTarget.target,
      deliveryChannel: completionTarget.channel,
      sessionKey: identity.sessionKey,
      runId: identity.runId,
      deliveryScope: identity.deliveryScope,
      origin: existing.origin || null,
      sourceContext: existing.sourceContext || null,
      metadata: {
        last_label_status: 'done',
        timeout_seconds: Number(existing.timeoutSeconds ?? existing.timeout) || null,
      },
    });

    if (completionDelivery?.ok) {
      setLabel(label, { completionDeliveredAt: new Date().toISOString() });
      disarmDeliveryWatcher(label);
    }
  }

  // Fire dispatch.finished hook (best-effort)
  const spawnedAtMs = existing.spawnedAt ? new Date(existing.spawnedAt).getTime() : Date.now();
  await onFinished({
    label,
    job_id:      existing.runId || null,
    run_id:      existing.runId || null,
    agent:       existing.agent || 'main',
    status:      'ok',
    duration_ms: Date.now() - spawnedAtMs,
    session_key: existing.sessionKey || null,
    summary,
    completion,
  }).catch(() => {});

  out({
    ok: true,
    label,
    status: 'done',
    summary,
    completion,
    sourceContext: existing.sourceContext || null,
    delivery: completionDelivery ? {
      attempted: true,
      delivered: !!completionDelivery.ok,
      reason: completionDelivery.reason || null,
    } : null,
    message: 'Label marked done via agent signal.',
  });
}

/**
 * send / steer -- send a message into a running session.
 *
 * Flags:
 *   --label <string>      Required (unless --session-key)
 *   --message <string>    Message to send
 *   --message-file <path> Read message text from a file (`-` = stdin)
 *   --message-env <VAR>   Read message text from an environment variable
 *   --message-stdin       Read message text from stdin explicitly
 *                         (stdin is also auto-read when piped and no other message source is set)
 *   --session-key <key>   Optional. Direct session key (bypasses label lookup)
 *   --send-via <route>    auto|gateway|tool (default: auto). From an OpenClaw agent
 *                         exec shell, auto prints the sessions_send call for the agent
 *                         to make instead of calling Gateway `agent`.
 */
async function cmdSend(flags, subcommand = 'send') {
  const label = flags.label;
  const directKey = flags['session-key'];
  const sendVia = resolveGatewayRoute(flags['send-via'], '--send-via');
  let message = null;

  try {
    message = await resolveMessageInput({
      message: flags.message,
      messageFile: flags['message-file'],
      messageEnv: flags['message-env'],
      messageStdin: flags['message-stdin'],
    });
  } catch (err) {
    die(err.message, 2);
  }

  if (message === null || message.length === 0) die('--message, --message-file, --message-env, --message-stdin, or piped stdin is required', 2);
  if (!label && !directKey) die('--label or --session-key is required', 2);

  let sessionKey = directKey;
  if (!sessionKey) {
    const entry = getLabel(label);
    if (!entry?.sessionKey) die(`No session found for label "${label}"`, SEND_NOT_DELIVERED_EXIT_CODE);
    sessionKey = entry.sessionKey;
  }
  try {
    sessionKey = assertValidSessionKey(sessionKey, '--session-key');
  } catch (error) {
    die(error.message, 2);
  }

  if (sendVia === 'tool') {
    const mode = subcommand === 'steer' ? 'steer' : 'followup';
    const instruction = mode === 'steer'
      ? 'Call sessions_send with params to steer the active run; if the child is idle, use send (mode followup) instead.'
      : `Call sessions_send with params to start a follow-up turn. ${SESSIONS_SEND_REPLY_NOTE}`;
    out({
      ok:         true,
      label:      label || null,
      sessionKey,
      status:     'handoff',
      tool:       'sessions_send',
      params:     buildSessionsSendParams({ sessionKey, message, mode }),
      message:    `OpenClaw agent shell: ${BRAND} did not send the message. ${instruction}`,
    });
    process.stderr.write(`[${BRAND}] OpenClaw agent shell: message not sent. ${instruction}\n`);
    return;
  }

  const idem = randomUUID();

  try {
    const response = gatewayCall('agent', {
      message,
      sessionKey,
      idempotencyKey: idem,
      deliver:        false,
      lane:           'nested',
    }, { timeout: 15000 });

    out({
      ok:         true,
      label:      label || null,
      sessionKey,
      runId:      response?.runId || idem,
      status:     'sent',
      message:    'Message sent to session.',
    });
  } catch (err) {
    if (isAttributionRefusal(err)) {
      failAttributedSpawnRequired({ method: 'agent', routeFlag: '--send-via', error: err });
    }
    // A typed pre-mutation refusal proves no turn started; callers (the 529
    // retry) may then fall back to a fresh session. Anything else, including a
    // timeout, may have delivered the message and keeps the generic exit 1.
    if (isDefiniteGatewayRejection(err)) {
      die(`Failed to send message (gateway rejected it, not delivered): ${err.message}`, SEND_NOT_DELIVERED_EXIT_CODE);
    }
    die(`Failed to send message: ${err.message}`);
  }
}

/**
 * heartbeat -- check session liveness.
 *
 * Flags:
 *   --label <string>       Check session for this label
 *   --session-key <key>    Or check directly by key
 */
function cmdHeartbeat(flags) {
  const label     = flags.label;
  const directKey = flags['session-key'];

  if (!label && !directKey) die('--label or --session-key is required', 2);

  let sessionKey = directKey;
  if (!sessionKey) {
    const entry = getLabel(label);
    if (!entry?.sessionKey) die(`No session found for label "${label}"`);
    sessionKey = entry.sessionKey;
  }
  try {
    sessionKey = assertValidSessionKey(sessionKey, '--session-key');
  } catch (error) {
    die(error.message, 2);
  }

  const hbAgent = label ? (getLabel(label)?.agent || agentFromSessionKey(sessionKey)) : agentFromSessionKey(sessionKey);
  const hbStore = readSessionsStore(hbAgent || 'main');

  if (!hbStore) {
    out({ ok: false, sessionKey, alive: false, message: 'Canonical local session store unavailable' });
    return;
  }

  const sessionEntry = hbStore[sessionKey];
  if (!sessionEntry) {
    out({ ok: false, sessionKey, alive: false, message: 'Session not found in canonical local store' });
    return;
  }

  const ageMs = sessionEntry.updatedAt
    ? Date.now() - (typeof sessionEntry.updatedAt === 'number' ? sessionEntry.updatedAt : new Date(sessionEntry.updatedAt).getTime())
    : null;
  const sessionStatus = typeof sessionEntry.status === 'string'
    ? sessionEntry.status.trim().toLowerCase()
    : null;

  out({
    ok:        true,
    sessionKey,
    label:     label || null,
    alive:     !TERMINAL_SESSION_STATUSES.has(sessionStatus) && ageMs !== null && ageMs < 10 * 60 * 1000,
    ageMs,
    status:    sessionStatus,
    updatedAt: sessionEntry.updatedAt ? new Date(sessionEntry.updatedAt).toISOString() : null,
    sessionId: sessionEntry.sessionId,
    model:     sessionEntry.model || null,
  });
}

/**
 * list -- list all tracked labels and their sessions.
 *
 * Flags:
 *   --status <status>    Filter by status (running|done|error)
 *   --limit <n>          Max entries (default: 20)
 */
function cmdList(flags) {
  const filterStatus = flags.status || null;
  const limit        = parseInt(flags.limit || '20', 10);

  let labels = loadValidatedLabels();
  let recoveredAny = false;
  const storesByAgent = {};
  for (const [name, entry] of Object.entries(labels)) {
    if (!isRecoverableSpawnFailure(entry) || !entry.sessionKey) continue;
    const agent = entry.agent || agentFromSessionKey(entry.sessionKey) || 'main';
    if (!(agent in storesByAgent)) storesByAgent[agent] = readSessionsStore(agent);
    if (recoverFalseSpawnFailure(name, entry, storesByAgent[agent])) recoveredAny = true;
  }
  if (recoveredAny) labels = loadValidatedLabels();
  let entries = Object.entries(labels).map(([name, data]) => ({
    label: name,
    ...data,
    summary: effectiveCompletionSummary(data),
    delivery: buildDispatchDeliverySurface(data),
  }));

  if (filterStatus) {
    entries = entries.filter(e => e.status === filterStatus);
  }

  entries.sort((a, b) => {
    const ta = a.updatedAt ? new Date(a.updatedAt).getTime() : 0;
    const tb = b.updatedAt ? new Date(b.updatedAt).getTime() : 0;
    return tb - ta;
  });

  entries = entries.slice(0, limit);

  out({ ok: true, count: entries.length, labels: entries });
}

// -- Usage ----------------------------------------------------

function usage() {
  process.stdout.write(`
${BRAND} -- sub-agent dispatch CLI (native gateway API)

Usage: openclaw-scheduler <subcommand> [flags]

Subcommands:
  enqueue  --label <l> [--message <m>|--message-file <f>|--message-env <VAR>|--message-stdin]
           [--agent <a>] [--thinking <t>] [--timeout <s>] [--mode fresh|reuse] [--model <m>]
           [--source-context <json>]  ({"channel":"telegram","target":"<chat_id>","messageId":"<id>","threadId":"<optional>"})
           [--origin <o>]  (recommended explicit value, e.g. "telegram:<chat_id>" or "system")
           [--deliver-to <id>] [--deliver-channel <ch>] [--delivery-mode <m>]
           (chat-triggered calls must pass --source-context; conflicting explicit origin/delivery fails closed)
           (active-session auto-detect is preserved only as a manual/local fallback)
           [--no-monitor] [--monitor-interval <cron>] [--monitor-timeout <min>]
           [--verify-cmd <shell_cmd>]
           [--spawn-via auto|gateway|tool]
           [--force-retry]  (explicit takeover of a label with a live in-flight run;
            without it a fresh enqueue is refused with exit 4 and JSON { refused: "in-flight" };
            stale rows -- no heartbeat for 3 min; a run that never pings, after its gateway
            timeout plus 3 min; awaiting-spawn over 15 min -- are taken over without the flag)
           [--expect-retry <json>]  (fresh spawns: refuse with exit 6 and JSON { refused: "retry-changed" }
            unless the label is still this claimed retry state; used by the 529 retry fallback)
           (stdin is auto-read when piped and no explicit message source is set)
           (from an OpenClaw agent exec shell, auto prints a sessions_spawn call for the
            agent to make and records the label as awaiting-spawn; see adopt)

  adopt    --label <l> --session-key <childSessionKey> [--run-id <runId>]
           (record the session sessions_spawn started; registers delivery and monitoring)

  status   --label <l>

  stuck    [--threshold-min <n>]      (exits 1 if stuck sessions found)

  result   --label <l>

  route    --label <l>               (durable source route for safe follow-up)

  watcher-handoff --label <l> [--reason <text>]

  send     --label <l> [--message <m>|--message-file <f>|--message-env <VAR>|--message-stdin]
           [--session-key <k>] [--send-via auto|gateway|tool]
           (from an OpenClaw agent exec shell, auto prints a sessions_send call instead)

  steer    --label <l> [--message <m>|--message-file <f>|--message-env <VAR>|--message-stdin]
           (alias for send; the sessions_send handoff uses mode steer)

  heartbeat --label <l>  OR  --session-key <k>

  list     [--status running|done|error] [--limit <n>]

  sync     [--dry-run]                 (reconcile labels.json with sessions store)

  done     --label <l> [--summary <s>] (agent-side completion signal; marks label as done)
`);
}

// -- Main -----------------------------------------------------

const [,, subcommand, ...rest] = process.argv;
const flags = parseFlags(rest);

// Same helper cli.js uses for the version-guard env override: whitespace-only
// values count as UNSET, so both entry points hard-fail identically.
function firstNonEmpty(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : '';
}

// Version guard: the completion template and dispatch behavior are built from
// THIS copy, so a mismatched daemon/CLI deploy must fail loudly here (2026-10-18
// incident). `list` is read-only and stays available during remediation.
if (subcommand && subcommand !== 'list') {
  const versionGuard = guardVersionMismatch({ command: `dispatch ${subcommand}` });
  if (versionGuard && versionGuard.status !== 'match') {
    if (versionGuard.status === 'mismatch' && !firstNonEmpty(process.env.SCHEDULER_VERSION_GUARD)) {
      process.stderr.write(`${guardWarningLine(versionGuard)}\n`);
      process.exit(1);
    }
    process.stderr.write(`${guardWarningLine(versionGuard)}\n`);
  }
}

switch (subcommand) {
  case 'enqueue':   await cmdEnqueue(flags);   break;
  case 'adopt':     await cmdAdopt(flags);     break;
  case 'status':    cmdStatus(flags);          break;
  case 'stuck':     await cmdStuck(flags);     break;
  case 'result':    cmdResult(flags);          break;
  case 'route':     cmdRoute(flags);           break;
  case 'watcher-handoff': cmdWatcherHandoff(flags); break;
  case 'send':      await cmdSend(flags, 'send');  break;
  case 'steer':     await cmdSend(flags, 'steer'); break;
  case 'heartbeat': cmdHeartbeat(flags);       break;
  case 'list':      cmdList(flags);            break;
  case 'sync':      cmdSync(flags);            break;
  case 'done':      await cmdDone(flags);       break;
  default:          usage(); process.exit(2);
}
