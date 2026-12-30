import './isolate-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { applyBundledSchema, closeDb, setDbPath } from '../db.js';
import {
  extractLastMeaningfulAssistantReplyFromEntries,
  extractTerminalAssistantReplyFromEntries,
} from '../dispatch/completion.mjs';
import {
  callGatewayRpc,
  GatewayRpcError,
  killSessionViaGateway,
  steerSessionViaGateway,
} from '../dispatch/gateway-rpc.mjs';
import {
  activeRetryInFlight,
  claimRetryInFlight,
  classifySendFailure,
  clearRetryInFlight,
  isOverloadError,
  isRateLimitError,
  isSameRetryAttempt,
  noteTerminalOutcome,
  postdatesRetryAttempt,
  recordsTerminalOutcome,
  RETRY_EXPECTATION_MISMATCH_EXIT_CODE,
  RETRY_IN_FLIGHT_TTL_MS,
  retryAttemptBoundMs,
  retryAttemptIdentity,
  retryContinuationSendArgs,
  retryExhaustionDecision,
  retryExpectation,
  SEND_NOT_DELIVERED_EXIT_CODE,
  terminalOutcomeRevision,
} from '../dispatch/overload.mjs';
import {
  projectOpenClawTranscriptEntries,
  readOpenClawTranscriptTail,
} from '../dispatch/session-store.mjs';
import { withLabelsLock } from '../dispatch/label-lock.mjs';
import { getJsonlTurnAbortReason } from '../dispatch/turn-abort.mjs';
import {
  resolveOpenClawGatewayErrLogPath,
  resolveOpenClawGatewayToken,
} from '../dispatch/openclaw-env.mjs';

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_PATH = join(REPO_DIR, 'dispatch', 'index.mjs');
const WATCHER_PATH = join(REPO_DIR, 'dispatch', 'watcher.mjs');
const RECOVERY_PATH = join(REPO_DIR, 'dispatch', '529-recovery.mjs');
const SESSION_KEY = 'agent:main:subagent:11111111-2222-4333-8444-555555555555';
const SESSION_ID = '9a8b7c6d-1111-4222-8333-444455556666';

function makeRoot(t, name) {
  const root = mkdtempSync(join(tmpdir(), `dispatch-retry-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function failedExec({ status = 1, signal = null, code, stdout = '', stderr = '' } = {}) {
  return () => {
    const error = new Error('Command failed: openclaw gateway call');
    error.status = status;
    error.signal = signal;
    if (code) error.code = code;
    error.stdout = stdout;
    error.stderr = stderr;
    throw error;
  };
}

// -- review D12: one classifier, status-code context only -------------------

test('overload classifier matches 529 only in a status-code context', () => {
  for (const message of [
    'HTTP 529 Overloaded',
    'status: 529',
    '{"status":529,"message":"busy"}',
    'statusCode=529',
    'FailoverError (529): upstream busy',
    'FailoverError: provider failed',
    '{"type":"error","error":{"type":"overloaded_error"}}',
    'Anthropic API is temporarily overloaded',
    'synthetic 529 overload',
  ]) {
    assert.equal(isOverloadError(message), true, message);
  }
  for (const message of [
    'request id req_529abc failed',
    'listen EADDRINUSE 127.0.0.1:15290',
    'tool output truncated after 1529 bytes',
    'job 529 exited with code 2',
    'job [529] not found',
    'task (529) failed',
    '',
    null,
  ]) {
    assert.equal(isOverloadError(message), false, String(message));
  }
});

test('rate limiting is classified separately from overload', () => {
  assert.equal(isRateLimitError('429 Too Many Requests'), true);
  assert.equal(isRateLimitError('rate limit exceeded'), true);
  assert.equal(isOverloadError('rate limit exceeded'), false);
});

// -- review D3: only a definite refusal is "not delivered" -----------------

test('send failures are not-delivered only for a definite refusal exit', () => {
  assert.equal(classifySendFailure({ status: SEND_NOT_DELIVERED_EXIT_CODE, signal: null }), 'not-delivered');
  assert.equal(classifySendFailure({ status: 2, signal: null }), 'not-delivered');
  assert.equal(classifySendFailure({ status: 3, signal: null }), 'not-delivered');
  assert.equal(classifySendFailure({ status: 1, signal: null }), 'unknown');
  assert.equal(classifySendFailure({ status: null, signal: 'SIGTERM', code: 'ETIMEDOUT' }), 'unknown');
  assert.equal(classifySendFailure({ status: SEND_NOT_DELIVERED_EXIT_CODE, signal: 'SIGTERM', code: 'ETIMEDOUT' }), 'unknown');
  assert.equal(classifySendFailure(null), 'unknown');
});

function writeIndexStub(root, {
  sendExit,
  completeLabelOnSend = null,
  patchLabelOnSend = null,
  patchLabelOnStatus = null,
  blockLabelsWriteOnStatus = null,
  blockLabelsWriteOnSend = null,
  statusPayload = null,
  enqueueExit = 0,
  patchLabelOnEnqueue = null,
  blockLabelsWriteOnEnqueue = null,
  patchLabelOnResult = null,
  resultPayload = null,
}) {
  const stubPath = join(root, 'index-stub.mjs');
  const callsPath = join(root, 'calls.jsonl');
  // completeLabelOnSend: { labelsPath, label } -- the continuation finishes and
  // records done while send is still waiting, then send fails anyway.
  // patchLabelOnSend: { labelsPath, label, patch } -- another writer (e.g. a
  // status poll) updates label metadata while send is still waiting.
  const completeOnSend = completeLabelOnSend ? `
  const ledger = JSON.parse(readFileSync(${JSON.stringify(completeLabelOnSend.labelsPath)}, 'utf8'));
  ledger[${JSON.stringify(completeLabelOnSend.label)}].status = 'done';
  ledger[${JSON.stringify(completeLabelOnSend.label)}].error = null;
  ledger[${JSON.stringify(completeLabelOnSend.label)}].summary = 'finished during send';
  writeFileSync(${JSON.stringify(completeLabelOnSend.labelsPath)}, JSON.stringify(ledger));
` : patchLabelOnSend ? `
  const ledger = JSON.parse(readFileSync(${JSON.stringify(patchLabelOnSend.labelsPath)}, 'utf8'));
  Object.assign(ledger[${JSON.stringify(patchLabelOnSend.label)}], ${JSON.stringify(patchLabelOnSend.patch)});
  writeFileSync(${JSON.stringify(patchLabelOnSend.labelsPath)}, JSON.stringify(ledger));
` : '';
  // blockLabelsWriteOnSend: labelsPath -- the continuation is delivered, but
  // the sender (this stub's parent) can no longer save the ledger afterwards.
  const blockOnSend = blockLabelsWriteOnSend ? `
  mkdirSync(${JSON.stringify(blockLabelsWriteOnSend)} + '.tmp.' + process.ppid, { recursive: true });
` : '';
  // patchLabelOnStatus: { labelsPath, label, patch } -- the label changes after
  // the watcher's status read (it completed, or another run took it over).
  // blockLabelsWriteOnStatus: labelsPath -- the watcher (this stub's parent)
  // can no longer save the ledger: its temp file path is taken by a directory.
  const onStatus = [
    patchLabelOnStatus ? `
  const ledger = JSON.parse(readFileSync(${JSON.stringify(patchLabelOnStatus.labelsPath)}, 'utf8'));
  Object.assign(ledger[${JSON.stringify(patchLabelOnStatus.label)}], ${JSON.stringify(patchLabelOnStatus.patch)});
  writeFileSync(${JSON.stringify(patchLabelOnStatus.labelsPath)}, JSON.stringify(ledger));
` : '',
    blockLabelsWriteOnStatus ? `
  mkdirSync(${JSON.stringify(blockLabelsWriteOnStatus)} + '.tmp.' + process.ppid, { recursive: true });
` : '',
  ].join('');
  // patchLabelOnEnqueue: { labelsPath, label, patch } -- another run replaces
  // the label after the parent's check but before the child reserves the
  // fresh spawn (with enqueueExit, the child then refuses as a real enqueue
  // with --expect-retry does).
  // blockLabelsWriteOnEnqueue: labelsPath -- the fallback enqueue runs (and
  // fails, with enqueueExit), and the watcher can no longer save the ledger.
  const onEnqueue = [
    patchLabelOnEnqueue ? `
  const ledger = JSON.parse(readFileSync(${JSON.stringify(patchLabelOnEnqueue.labelsPath)}, 'utf8'));
  Object.assign(ledger[${JSON.stringify(patchLabelOnEnqueue.label)}], ${JSON.stringify(patchLabelOnEnqueue.patch)});
  writeFileSync(${JSON.stringify(patchLabelOnEnqueue.labelsPath)}, JSON.stringify(ledger));
` : '',
    blockLabelsWriteOnEnqueue ? `
  mkdirSync(${JSON.stringify(blockLabelsWriteOnEnqueue)} + '.tmp.' + process.ppid, { recursive: true });
` : '',
  ].join('');
  // patchLabelOnResult: { labelsPath, label, patch } -- the label changes while
  // the watcher reads the result of the reply it selected (e.g. 529-recovery
  // claims a retry of a failure recorded after the status read).
  const onResult = patchLabelOnResult ? `
  const ledger = JSON.parse(readFileSync(${JSON.stringify(patchLabelOnResult.labelsPath)}, 'utf8'));
  Object.assign(ledger[${JSON.stringify(patchLabelOnResult.label)}], ${JSON.stringify(patchLabelOnResult.patch)});
  writeFileSync(${JSON.stringify(patchLabelOnResult.labelsPath)}, JSON.stringify(ledger));
` : '';
  writeFileSync(stubPath, `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
const sub = process.argv[2];
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (sub === 'status') {${onStatus}
  process.stdout.write(JSON.stringify(${JSON.stringify(statusPayload || {
    ok: true, found: true, label: 'busy', status: 'error',
    error: 'FailoverError (529): upstream overloaded', summary: 'Auto-resolved as error',
  })}) + '\\n');
  process.exit(0);
}
if (sub === 'send') {${completeOnSend}${blockOnSend}
  process.stderr.write('send failed\\n');
  process.exit(${Number(sendExit)});
}
if (sub === 'enqueue') {${onEnqueue}
  if (${Number(enqueueExit)} !== 0) {
    process.stdout.write(JSON.stringify({ ok: false, refused: 'retry-changed' }) + '\\n');
    process.exit(${Number(enqueueExit)});
  }
  process.stdout.write(JSON.stringify({ ok: true, status: 'accepted' }) + '\\n');
  process.exit(0);
}
if (sub === 'result') {${onResult}
  process.stdout.write(JSON.stringify(${JSON.stringify(resultPayload || {})}) + '\\n');
  process.exit(0);
}
process.stdout.write('{}\\n');
process.exit(0);
`);
  return {
    stubPath,
    calls: () => (existsSync(callsPath)
      ? readFileSync(callsPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      : []),
  };
}

function runRecovery(root, stubPath, labelsPath) {
  return spawnSync(process.execPath, [RECOVERY_PATH], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      HOME: join(root, 'home'),
      OPENCLAW_SCHEDULER_HOME: join(root, 'scheduler'),
      SCHEDULER_DB: ':memory:',
      DISPATCH_STATE_DIR: root,
      DISPATCH_LABELS_PATH: labelsPath,
      DISPATCH_INDEX_PATH: stubPath,
      OPENCLAW_SCHEDULER_CLI: stubPath,
    },
  });
}

function recoveryLabel(error = 'FailoverError (529): upstream overloaded') {
  return {
    sessionKey: SESSION_KEY,
    status: 'error',
    error,
    updatedAt: new Date(Date.now() - 6 * 60_000).toISOString(),
    retryCount: 0,
  };
}

for (const [name, sendExit, expectFresh] of [
  ['an unknown send outcome does not start a fresh session', 1, false],
  ['a definite send refusal falls back to a fresh session', SEND_NOT_DELIVERED_EXIT_CODE, true],
]) {
  test(`529 recovery: ${name}`, { timeout: 60_000 }, (t) => {
    const root = makeRoot(t, 'recovery');
    const labelsPath = join(root, 'labels.json');
    writeFileSync(labelsPath, JSON.stringify({ busy: recoveryLabel() }));
    const stub = writeIndexStub(root, { sendExit });

    const result = runRecovery(root, stub.stubPath, labelsPath);
    assert.equal(result.status, 0, result.stderr);
    const verbs = stub.calls().map((args) => args[0]);
    assert.equal(verbs[0], 'send');
    const send = stub.calls()[0];
    assert.equal(send[send.indexOf('--session-key') + 1], SESSION_KEY, 'the send is bound to the claimed session');
    const enqueue = stub.calls().find((args) => args[0] === 'enqueue');
    const label = JSON.parse(readFileSync(labelsPath, 'utf8')).busy;
    if (expectFresh) {
      assert.ok(enqueue, 'refused send falls back to a fresh enqueue');
      assert.ok(enqueue.includes('--force-retry'));
      // The child re-checks the claimed state under the lock that reserves the spawn.
      const expected = JSON.parse(enqueue[enqueue.indexOf('--expect-retry') + 1]);
      assert.equal(expected.attempt.sessionKey, SESSION_KEY);
      assert.equal(expected.attempt.retryAttemptAt, label.retryAttemptAt, 'the claimed attempt');
      assert.equal(expected.status, 'error');
      assert.equal(expected.error, 'FailoverError (529): upstream overloaded');
      assert.equal(expected.outcomeRevision, 0);
      assert.equal(expected.retryCount, 1);
    } else {
      assert.equal(enqueue, undefined, `no fresh session after an unconfirmed send: ${JSON.stringify(stub.calls())}`);
      assert.match(result.stderr, /send outcome unknown/);
    }
    assert.equal(label.retryCount, 1, 'the attempt is charged either way');
    assert.equal(label.status, 'running');
    assert.ok(Number.isFinite(Date.parse(label.retryAttemptAt)), 'the attempt boundary is recorded before sending');
  });
}

test('529 recovery: an unknown send outcome still reconciles after a concurrent metadata update', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'recovery-poll');
  const labelsPath = join(root, 'labels.json');
  writeFileSync(labelsPath, JSON.stringify({ busy: recoveryLabel() }));
  // A status poll refreshes sessionId (and updatedAt) while send is waiting.
  const polledAt = new Date().toISOString();
  const stub = writeIndexStub(root, {
    sendExit: 1,
    patchLabelOnSend: { labelsPath, label: 'busy', patch: { sessionId: 'polled-session', updatedAt: polledAt } },
  });

  const result = runRecovery(root, stub.stubPath, labelsPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(stub.calls().find((args) => args[0] === 'enqueue'), undefined);
  const label = JSON.parse(readFileSync(labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'running', 'the claimed retry is not left in error for another continuation');
  assert.equal(label.error, null);
  assert.equal(label.sessionId, 'polled-session', 'the concurrent metadata update is kept');
  assert.equal(label.retryCount, 1);
});

test('529 recovery: an unknown send outcome keeps a completion recorded meanwhile', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'recovery-done');
  const labelsPath = join(root, 'labels.json');
  writeFileSync(labelsPath, JSON.stringify({ busy: recoveryLabel() }));
  const stub = writeIndexStub(root, { sendExit: 1, completeLabelOnSend: { labelsPath, label: 'busy' } });

  const result = runRecovery(root, stub.stubPath, labelsPath);
  assert.equal(result.status, 0, result.stderr);
  const label = JSON.parse(readFileSync(labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'done');
  assert.equal(label.summary, 'finished during send');
});

test('529 recovery ignores digits that only look like 529', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'digits');
  const labelsPath = join(root, 'labels.json');
  writeFileSync(labelsPath, JSON.stringify({ busy: recoveryLabel('tool output truncated after 1529 bytes') }));
  const stub = writeIndexStub(root, { sendExit: 0 });
  const result = runRecovery(root, stub.stubPath, labelsPath);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(stub.calls(), []);
  assert.equal(JSON.parse(readFileSync(labelsPath, 'utf8')).busy.retryCount, 0);
});

// -- review D10: a corrupt ledger is an error, not an empty ledger ----------

test('529 recovery exits non-zero on a corrupt labels.json', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'corrupt');
  const labelsPath = join(root, 'labels.json');
  writeFileSync(labelsPath, '{"busy": {"status": "error",');
  const stub = writeIndexStub(root, { sendExit: 0 });
  const result = runRecovery(root, stub.stubPath, labelsPath);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /invalid labels ledger/);
  assert.doesNotMatch(result.stderr, /no 529 errors found/);
  assert.deepEqual(stub.calls(), []);
  assert.equal(readFileSync(labelsPath, 'utf8'), '{"busy": {"status": "error",', 'ledger left untouched');
});

test('completion safety net exits non-zero on a corrupt labels.json', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'safety-corrupt');
  const labelsPath = join(root, 'labels.json');
  writeFileSync(labelsPath, '[not json');
  const result = spawnSync(process.execPath, [join(REPO_DIR, 'dispatch', 'completion-safety-net.mjs')], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      HOME: join(root, 'home'),
      OPENCLAW_STATE_DIR: join(root, 'openclaw-state'),
      DISPATCH_STATE_DIR: root,
      DISPATCH_LABELS_PATH: labelsPath,
      SCHEDULER_DB: join(root, 'scheduler.db'),
    },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /invalid labels ledger/);
  assert.doesNotMatch(result.stderr, /no undelivered done labels found/);
  assert.equal(readFileSync(labelsPath, 'utf8'), '[not json');
});

test('529 recovery still treats a missing labels.json as empty', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'missing');
  const stub = writeIndexStub(root, { sendExit: 0 });
  const result = runRecovery(root, stub.stubPath, join(root, 'labels.json'));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /no 529 errors found/);
});

// -- review D3: the watcher's once-mode 529 retry --------------------------

function watcherFixture(t) {
  const root = makeRoot(t, 'watcher');
  const labelsPath = join(root, 'labels.json');
  const dbPath = join(root, 'scheduler.db');
  setDbPath(dbPath);
  try { applyBundledSchema(); } finally { closeDb(); }
  writeFileSync(labelsPath, JSON.stringify({
    busy: {
      sessionKey: SESSION_KEY,
      status: 'error',
      error: 'FailoverError (529): upstream overloaded',
      agent: 'main',
      mode: 'fresh',
      spawnedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
      timeoutSeconds: 3600,
      retryCount: 1,
      watcherRetryAfter: new Date(Date.now() - 1000).toISOString(),
    },
  }, null, 2));
  return { root, labelsPath, dbPath };
}

function runWatcherOnce(fix, stubPath) {
  return spawnSync(process.execPath, [
    WATCHER_PATH, '--label', 'busy', '--timeout', '3600', '--poll-interval', '20', '--once',
  ], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      SCHEDULER_DB: fix.dbPath,
      DISPATCH_STATE_DIR: fix.root,
      DISPATCH_LABELS_PATH: fix.labelsPath,
      DISPATCH_INDEX_PATH: stubPath,
      OPENCLAW_SCHEDULER_NOTIFY_DISABLED: '1',
    },
  });
}

test('watcher 529 retry: an unknown send outcome keeps the session and starts no fresh one', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  const stub = writeIndexStub(fix.root, { sendExit: 1 });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /WATCHER_PENDING.*529 retry dispatched/);
  assert.match(result.stderr, /not starting a fresh session/);
  assert.equal(stub.calls().some((args) => args[0] === 'enqueue'), false,
    `no --force-retry fresh spawn after an unconfirmed send: ${JSON.stringify(stub.calls())}`);
  const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'running');
  assert.equal(label.sessionKey, SESSION_KEY);
  assert.ok(Date.parse(label.retryAttemptAt) > Date.parse(label.spawnedAt),
    'the attempt boundary is recorded before sending');
});

test('watcher 529 retry: an unknown send outcome keeps a completion recorded meanwhile', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  const stub = writeIndexStub(fix.root, {
    sendExit: 1,
    completeLabelOnSend: { labelsPath: fix.labelsPath, label: 'busy' },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /not starting a fresh session/);
  assert.equal(stub.calls().some((args) => args[0] === 'enqueue'), false);
  const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'done', 'the completion is not turned back into running');
  assert.equal(label.summary, 'finished during send');
});

test('watcher 529 retry: a refused send still falls back to a fresh session', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  const stub = writeIndexStub(fix.root, { sendExit: SEND_NOT_DELIVERED_EXIT_CODE });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  const enqueue = stub.calls().find((args) => args[0] === 'enqueue');
  assert.ok(enqueue, `refused send falls back: ${JSON.stringify(stub.calls())}`);
  assert.ok(enqueue.includes('--force-retry'));
  assert.equal(enqueue[enqueue.indexOf('--mode') + 1], 'fresh');
  // The child re-checks the claimed state under the lock that reserves the spawn.
  const expected = JSON.parse(enqueue[enqueue.indexOf('--expect-retry') + 1]);
  const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
  assert.equal(expected.attempt.sessionKey, SESSION_KEY);
  assert.equal(expected.attempt.retryAttemptAt, label.retryAttemptAt, 'the claimed attempt');
  assert.equal(expected.status, 'error');
  assert.equal(expected.error, 'FailoverError (529): upstream overloaded');
  assert.equal(expected.outcomeRevision, 0);
});

test('watcher 529 retry: a replacement made after the fallback check is not overwritten', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  const preparedAt = new Date().toISOString();
  const replacement = { status: 'awaiting-spawn', sessionKey: null, spawnedAt: null, runId: null, error: null, preparedAt };
  const stub = writeIndexStub(fix.root, {
    sendExit: SEND_NOT_DELIVERED_EXIT_CODE,
    enqueueExit: RETRY_EXPECTATION_MISMATCH_EXIT_CODE,
    patchLabelOnEnqueue: { labelsPath: fix.labelsPath, label: 'busy', patch: replacement },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  const enqueue = stub.calls().find((args) => args[0] === 'enqueue');
  assert.ok(enqueue && enqueue.includes('--expect-retry'), JSON.stringify(stub.calls()));
  assert.match(result.stderr, /changed before the fresh session was reserved/);
  assert.match(result.stderr, /WATCHER_PENDING.*529 retry skipped/);
  assert.doesNotMatch(result.stderr, /could not respawn/);
  assert.doesNotMatch(result.stdout, /retry failed/);
  const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'awaiting-spawn', 'the replacement keeps its state');
  assert.equal(label.preparedAt, preparedAt);
  assert.equal(label.error, null);
});

// -- the boundary is recorded only on the retry that was decided ----------

function verbsCalled(stub) {
  return stub.calls().map((args) => args[0]);
}

test('watcher 529 retry: a label that completed before the retry claim gets no continuation', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  // The status read still reports the 529; the label records done right after.
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    patchLabelOnStatus: {
      labelsPath: fix.labelsPath,
      label: 'busy',
      patch: { status: 'done', error: null, summary: 'finished during backoff', outcomeRevision: 1 },
    },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /WATCHER_PENDING.*529 retry skipped/);
  const verbs = verbsCalled(stub);
  assert.equal(verbs.includes('send'), false, `no continuation for a completed label: ${JSON.stringify(verbs)}`);
  assert.equal(verbs.includes('enqueue'), false);
  const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'done');
  assert.equal(label.summary, 'finished during backoff');
  assert.equal(label.retryAttemptAt, undefined, 'the completed label keeps its boundary, so its reply stays visible');
});

test('watcher 529 retry: a pending adoption recorded before the retry claim is not taken over', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  const preparedAt = new Date().toISOString();
  // A refused send would otherwise fall back to a --force-retry fresh spawn.
  const stub = writeIndexStub(fix.root, {
    sendExit: SEND_NOT_DELIVERED_EXIT_CODE,
    patchLabelOnStatus: {
      labelsPath: fix.labelsPath,
      label: 'busy',
      patch: { status: 'awaiting-spawn', sessionKey: null, spawnedAt: null, runId: null, error: null, preparedAt },
    },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /WATCHER_PENDING.*529 retry skipped/);
  const verbs = verbsCalled(stub);
  assert.equal(verbs.includes('send'), false, JSON.stringify(verbs));
  assert.equal(verbs.includes('enqueue'), false, JSON.stringify(verbs));
  const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'awaiting-spawn');
  assert.equal(label.preparedAt, preparedAt);
  assert.equal(label.retryAttemptAt, undefined);
});

test('watcher 529 retry: a refused send does not start a fresh session over a replacement run', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  const preparedAt = new Date().toISOString();
  const stub = writeIndexStub(fix.root, {
    sendExit: SEND_NOT_DELIVERED_EXIT_CODE,
    patchLabelOnSend: {
      labelsPath: fix.labelsPath,
      label: 'busy',
      patch: { status: 'awaiting-spawn', sessionKey: null, spawnedAt: null, runId: null, error: null, preparedAt },
    },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /changed during the refused send/);
  assert.equal(verbsCalled(stub).includes('enqueue'), false, JSON.stringify(stub.calls()));
  assert.doesNotMatch(result.stderr, /could not respawn/);
  const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'awaiting-spawn');
  assert.equal(label.preparedAt, preparedAt);
});

test('watcher 529 retry: nothing is sent when the attempt boundary cannot be saved', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  const before = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
  const stub = writeIndexStub(fix.root, { sendExit: 0, blockLabelsWriteOnStatus: fix.labelsPath });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /could not record the retry attempt for \[busy\]; not sending/);
  assert.match(result.stderr, /WATCHER_PENDING.*529 retry deferred/);
  assert.doesNotMatch(result.stderr, /could not respawn/, 'a boundary-write failure is not a failed send');
  const verbs = verbsCalled(stub);
  assert.equal(verbs.includes('send'), false, `no send without a saved boundary: ${JSON.stringify(verbs)}`);
  assert.equal(verbs.includes('enqueue'), false, 'and no fresh-session fallback either');
  const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'error', 'the label is left for the next tick');
  assert.equal(label.error, before.error);
  assert.equal(label.retryCount, before.retryCount);
  assert.equal(label.retryAttemptAt, undefined);
  assert.equal(label.watcherRetryAfter, before.watcherRetryAfter, 'the next tick retries without a new backoff');
});

test('watcher 529 retry: a run replaced during the backoff gets no continuation', { timeout: 120_000 }, async (t) => {
  const fix = watcherFixture(t);
  const original = JSON.parse(readFileSync(fix.labelsPath, 'utf8'));
  // First retry: a 30 s backoff in the polling watcher.
  original.busy.retryCount = 0;
  delete original.busy.watcherRetryAfter;
  writeFileSync(fix.labelsPath, JSON.stringify(original, null, 2));
  const stub = writeIndexStub(fix.root, { sendExit: 0 });
  const child = spawn(process.execPath, [
    WATCHER_PATH, '--label', 'busy', '--timeout', '3600', '--poll-interval', '300',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SCHEDULER_DB: fix.dbPath,
      DISPATCH_STATE_DIR: fix.root,
      DISPATCH_LABELS_PATH: fix.labelsPath,
      DISPATCH_INDEX_PATH: stub.stubPath,
      OPENCLAW_SCHEDULER_NOTIFY_DISABLED: '1',
    },
  });
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  let stderr = '';
  const waitFor = (pattern, ms) => new Promise((resolveWait, rejectWait) => {
    const timer = setTimeout(() => {
      child.stderr.off('data', onData);
      rejectWait(new Error(`timed out waiting for ${pattern}: ${stderr}`));
    }, ms);
    const onData = () => {
      if (!pattern.test(stderr)) return;
      clearTimeout(timer);
      child.stderr.off('data', onData);
      resolveWait();
    };
    child.stderr.on('data', onData);
    onData();
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });

  await waitFor(/529 detected for \[busy\]/, 30_000);
  // A replacement run takes the label over during the backoff and hits the
  // same overload text; it is not the run this retry was decided on.
  const replacedAt = new Date().toISOString();
  withLabelsLock(fix.labelsPath, () => {
    const ledger = JSON.parse(readFileSync(fix.labelsPath, 'utf8'));
    Object.assign(ledger.busy, { runId: 'replacement-run', spawnedAt: replacedAt, outcomeRevision: 7 });
    const tmp = `${fix.labelsPath}.test-tmp`;
    writeFileSync(tmp, JSON.stringify(ledger, null, 2));
    renameSync(tmp, fix.labelsPath);
  });

  await waitFor(/changed since the 529 retry was decided; not sending/, 70_000);
  child.kill('SIGKILL');
  await exited;

  const verbs = verbsCalled(stub);
  assert.equal(verbs.includes('send'), false, `no continuation to the replacement run: ${JSON.stringify(verbs)}`);
  assert.equal(verbs.includes('enqueue'), false);
  const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
  assert.equal(label.runId, 'replacement-run');
  assert.equal(label.spawnedAt, replacedAt);
  assert.equal(label.status, 'error');
  assert.equal(label.retryAttemptAt, undefined, 'the replacement run gets no retry boundary');
});

test('529 recovery: a refused send does not start a fresh session over a pending adoption', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'recovery-adopt');
  const labelsPath = join(root, 'labels.json');
  writeFileSync(labelsPath, JSON.stringify({ busy: recoveryLabel() }));
  const preparedAt = new Date().toISOString();
  const stub = writeIndexStub(root, {
    sendExit: SEND_NOT_DELIVERED_EXIT_CODE,
    patchLabelOnSend: {
      labelsPath,
      label: 'busy',
      patch: { status: 'awaiting-spawn', sessionKey: null, error: null, preparedAt },
    },
  });
  const result = runRecovery(root, stub.stubPath, labelsPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /changed during the refused send/);
  assert.equal(stub.calls().some((args) => args[0] === 'enqueue'), false, JSON.stringify(stub.calls()));
  const label = JSON.parse(readFileSync(labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'awaiting-spawn');
  assert.equal(label.preparedAt, preparedAt);
});

test('529 recovery: a replacement made after the fallback check is not overwritten', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'recovery-expect');
  const labelsPath = join(root, 'labels.json');
  writeFileSync(labelsPath, JSON.stringify({ busy: recoveryLabel() }));
  const preparedAt = new Date().toISOString();
  const stub = writeIndexStub(root, {
    sendExit: SEND_NOT_DELIVERED_EXIT_CODE,
    enqueueExit: RETRY_EXPECTATION_MISMATCH_EXIT_CODE,
    patchLabelOnEnqueue: {
      labelsPath,
      label: 'busy',
      patch: { status: 'awaiting-spawn', sessionKey: null, error: null, preparedAt },
    },
  });
  const result = runRecovery(root, stub.stubPath, labelsPath);
  assert.equal(result.status, 0, result.stderr);
  const enqueue = stub.calls().find((args) => args[0] === 'enqueue');
  assert.ok(enqueue && enqueue.includes('--expect-retry'), JSON.stringify(stub.calls()));
  assert.match(result.stderr, /changed before the fresh session was reserved/);
  assert.doesNotMatch(result.stdout, /Failed/, 'a refused takeover is a skip, not a failed retry');
  const label = JSON.parse(readFileSync(labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'awaiting-spawn', 'the replacement keeps its state');
  assert.equal(label.preparedAt, preparedAt);
});

// -- review D3: `send` reports a definite refusal with its own exit code ----

test('dispatch send exits 5 when the label has no session to send to', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'send');
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const labelsPath = join(stateDir, 'labels.json');
  writeFileSync(labelsPath, JSON.stringify({ empty: { status: 'error', error: 'HTTP 529' } }));
  const result = spawnSync(process.execPath, [
    INDEX_PATH, 'send', '--label', 'empty', '--message', 'continue', '--send-via', 'gateway',
  ], {
    encoding: 'utf8',
    timeout: 45_000,
    env: {
      ...process.env,
      HOME: root,
      DISPATCH_CONFIG_DIR: root,
      DISPATCH_STATE_DIR: stateDir,
      DISPATCH_LABELS_PATH: labelsPath,
      SCHEDULER_DB: join(root, 'scheduler.db'),
    },
  });
  assert.equal(result.status, SEND_NOT_DELIVERED_EXIT_CODE, result.stderr);
  assert.match(result.stderr, /No session found/);
});

// -- review D8: a failed CLI exit never becomes success from untyped output --

test('gateway RPC does not accept untyped JSON from a failed CLI exit', () => {
  assert.throws(
    () => callGatewayRpc('subagents.kill', { target: SESSION_KEY }, {
      execFileSync: failedExec({ stdout: '{"level":"info","msg":"plugin ready"}\n' }),
    }),
    (error) => !(error instanceof GatewayRpcError) && /gateway call subagents\.kill failed/.test(error.message),
  );
});

test('gateway RPC never reads a result from stderr', () => {
  assert.throws(
    () => callGatewayRpc('agent', {}, {
      execFileSync: failedExec({ status: null, signal: 'SIGTERM', code: 'ETIMEDOUT', stderr: '{"ok":true,"runId":"from-log"}' }),
    }),
    /gateway call agent failed/,
  );
});

test('gateway RPC still honors typed envelopes on stdout after a failed exit', () => {
  assert.throws(
    () => callGatewayRpc('agent', {}, {
      execFileSync: failedExec({
        stdout: JSON.stringify({ ok: false, error: { type: 'gateway_request_error', code: 'FORBIDDEN', message: 'no' } }),
      }),
    }),
    (error) => error instanceof GatewayRpcError && error.code === 'FORBIDDEN',
  );
  assert.deepEqual(
    callGatewayRpc('agent', {}, {
      execFileSync: failedExec({ stdout: '[plugin] noise\n{"ok":true,"runId":"run-3"}\n' }),
    }),
    { ok: true, runId: 'run-3' },
  );
});

// -- review D4: steer/kill report the real outcome --------------------------

test('steer and kill return false and log when the gateway call fails', () => {
  const logs = [];
  const log = (line) => logs.push(line);
  assert.equal(steerSessionViaGateway(SESSION_KEY, 'wrap up', {
    log,
    execFileSync: failedExec({ status: null, signal: 'SIGTERM', code: 'ETIMEDOUT' }),
  }), false);
  assert.equal(killSessionViaGateway(SESSION_KEY, {
    log,
    execFileSync: () => JSON.stringify({ ok: false, error: { code: 'NOT_FOUND', message: 'no such session' } }),
  }), false);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /steer failed/);
  assert.match(logs[1], /kill failed.*no such session/);
});

test('steer and kill return true when the gateway accepts', () => {
  const calls = [];
  const execFileSync = (_cmd, args) => {
    calls.push(args[2]);
    return JSON.stringify({ ok: true });
  };
  assert.equal(steerSessionViaGateway(SESSION_KEY, 'wrap up', { execFileSync, log: () => {} }), true);
  assert.equal(killSessionViaGateway(SESSION_KEY, { execFileSync, log: () => {} }), true);
  assert.deepEqual(calls, ['agent', 'subagents.kill']);
});

// -- review D9: one resolver honors OPENCLAW_STATE_DIR / OPENCLAW_CONFIG_PATH --

test('gateway token and error log follow a relocated OpenClaw state dir', (t) => {
  const root = makeRoot(t, 'env');
  const stateDir = join(root, 'relocated-state');
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, 'openclaw.json'), JSON.stringify({ gateway: { auth: { token: 'state-token' } } }));
  const configPath = join(root, 'custom.json');
  writeFileSync(configPath, JSON.stringify({ gateway: { auth: { token: 'config-token' } } }));
  const homeDir = join(root, 'home');

  assert.equal(resolveOpenClawGatewayToken({ env: { OPENCLAW_STATE_DIR: stateDir }, homeDir }), 'state-token');
  assert.equal(resolveOpenClawGatewayToken({
    env: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_CONFIG_PATH: configPath }, homeDir,
  }), 'config-token');
  assert.equal(resolveOpenClawGatewayToken({
    env: { OPENCLAW_STATE_DIR: stateDir, OPENCLAW_GATEWAY_TOKEN: 'env-token' }, homeDir,
  }), 'env-token');
  assert.equal(resolveOpenClawGatewayToken({ env: {}, homeDir }), null);
  assert.equal(
    resolveOpenClawGatewayErrLogPath({ env: { OPENCLAW_STATE_DIR: stateDir }, homeDir }),
    join(stateDir, 'logs', 'gateway.err.log'),
  );
  assert.equal(
    resolveOpenClawGatewayErrLogPath({ env: {}, homeDir }),
    join(homeDir, '.openclaw', 'logs', 'gateway.err.log'),
  );
});

function statusFixture(t, logLineAtMs, {
  alsoInDefaultHome = false,
  retryAttemptAtMs = null,
  storeRow = null,
  transcript = null,
  historyMessages = null,
} = {}) {
  const root = makeRoot(t, 'lane');
  const stateDir = join(root, 'openclaw-state');
  const dispatchState = join(root, 'dispatch-state');
  const binDir = join(root, 'bin');
  mkdirSync(join(stateDir, 'agents', 'main', 'sessions'), { recursive: true });
  mkdirSync(join(stateDir, 'logs'), { recursive: true });
  mkdirSync(dispatchState, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const spawnedAtMs = Date.now() - 20 * 60_000;
  // By default the session is not in the local store; the gateway does not list it either.
  writeFileSync(
    join(stateDir, 'agents', 'main', 'sessions', 'sessions.json'),
    JSON.stringify(storeRow ? { [SESSION_KEY]: storeRow(spawnedAtMs) } : {}),
  );
  if (transcript) {
    // Legacy JSONL transcript: its mtime is the transcript's last write.
    const transcriptPath = join(stateDir, 'agents', 'main', 'sessions', `${SESSION_ID}.jsonl`);
    writeFileSync(transcriptPath, transcript.entries(spawnedAtMs).map((entry) => JSON.stringify(entry)).join('\n') + '\n');
    const writtenAt = new Date(transcript.writtenAtMs(spawnedAtMs));
    utimesSync(transcriptPath, writtenAt, writtenAt);
  }
  // `gateway call chat.history` answers with historyMessages when given.
  const history = historyMessages ? historyMessages(spawnedAtMs) : null;
  writeFileSync(join(binDir, 'openclaw'), [
    '#!/usr/bin/env node',
    `const history = ${JSON.stringify(history)};`,
    "const reply = history && process.argv.includes('chat.history')",
    '  ? { ok: true, messages: history }',
    '  : { ok: true, sessions: [] };',
    'process.stdout.write(JSON.stringify(reply));',
    '',
  ].join('\n'));
  chmodSync(join(binDir, 'openclaw'), 0o755);
  writeFileSync(join(root, 'config.json'), JSON.stringify({ name: 'retry-test' }));
  writeFileSync(join(dispatchState, 'labels.json'), JSON.stringify({
    reused: {
      sessionKey: SESSION_KEY,
      status: 'running',
      agent: 'main',
      mode: 'reuse',
      spawnedAt: new Date(spawnedAtMs).toISOString(),
      timeoutSeconds: 600,
      ...(retryAttemptAtMs ? { retryAttemptAt: new Date(retryAttemptAtMs(spawnedAtMs)).toISOString() } : {}),
    },
  }));
  const logLine = `${new Date(logLineAtMs(spawnedAtMs)).toISOString()} [diagnostic] lane task error ` +
    `sessionKey=${SESSION_KEY} error="FailoverError: HTTP 529 overloaded"\n`;
  writeFileSync(join(stateDir, 'logs', 'gateway.err.log'), logLine);
  if (alsoInDefaultHome) {
    // The pre-resolver path, so the time bound is what decides this case.
    mkdirSync(join(root, 'home', '.openclaw', 'logs'), { recursive: true });
    writeFileSync(join(root, 'home', '.openclaw', 'logs', 'gateway.err.log'), logLine);
  }
  return { root, stateDir, dispatchState, binDir };
}

function statusEnv(fix) {
  return {
    ...process.env,
    HOME: join(fix.root, 'home'),
    OPENCLAW_STATE_DIR: fix.stateDir,
    PATH: `${fix.binDir}:${process.env.PATH || ''}`,
    DISPATCH_CONFIG_DIR: fix.root,
    DISPATCH_STATE_DIR: fix.dispatchState,
    DISPATCH_LABELS_PATH: join(fix.dispatchState, 'labels.json'),
    SCHEDULER_DB: join(fix.root, 'scheduler.db'),
    OPENCLAW_GATEWAY_TOKEN: '',
  };
}

function runStatus(fix, args = ['status', '--label', 'reused']) {
  const result = spawnSync(process.execPath, [INDEX_PATH, ...args], {
    encoding: 'utf8',
    timeout: 45_000,
    env: statusEnv(fix),
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test('a lane 529 for this run, in the relocated gateway log, resolves the label', { timeout: 60_000 }, (t) => {
  const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 60_000);
  const status = runStatus(fix);
  assert.equal(status.status, 'error');
  assert.match(status.error, /529/);
});

test('a lane 529 logged before this run started is ignored', { timeout: 60_000 }, (t) => {
  const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs - 10 * 60_000, { alsoInDefaultHome: true });
  const status = runStatus(fix);
  assert.equal(status.status, 'running', JSON.stringify(status));
  assert.equal(status.error, null);
});

// -- 529 continuation: the retried error is not counted again ---------------

test('a lane 529 from before the current retry attempt does not fail the continuation', { timeout: 60_000 }, (t) => {
  // The 529 that triggered the retry: after spawnedAt, before the retry was sent.
  const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000, {
    retryAttemptAtMs: (spawnedAtMs) => spawnedAtMs + 8 * 60_000,
  });
  const status = runStatus(fix);
  assert.equal(status.status, 'running', JSON.stringify(status));
  assert.equal(status.error, null);
});

test('a lane 529 after the current retry attempt still fails the continuation', { timeout: 60_000 }, (t) => {
  const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 10 * 60_000, {
    retryAttemptAtMs: (spawnedAtMs) => spawnedAtMs + 8 * 60_000,
  });
  const status = runStatus(fix);
  assert.equal(status.status, 'error');
  assert.match(status.error, /529/);
});

test('a retry attempt recorded before this run spawned does not narrow the bound', { timeout: 60_000 }, (t) => {
  const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 60_000, {
    retryAttemptAtMs: (spawnedAtMs) => spawnedAtMs - 60 * 60_000,
  });
  const status = runStatus(fix);
  assert.equal(status.status, 'error');
  assert.match(status.error, /529/);
});

// -- 529 continuation: the retried attempt's terminal store row ------------

// The retried attempt ended `failed` in the session store before the retry was
// sent; the continuation's send outcome was unknown, so the label is running.
function staleFailedRowFixture(t, rowUpdatedAtMs) {
  return statusFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000, {
    retryAttemptAtMs: () => Date.now() - 30_000,
    storeRow: (spawnedAtMs) => ({
      status: 'failed',
      abortedLastRun: true,
      updatedAt: new Date(rowUpdatedAtMs(spawnedAtMs)).toISOString(),
    }),
  });
}

test('a failed store row from before the current retry attempt keeps the continuation monitored', { timeout: 60_000 }, (t) => {
  const fix = staleFailedRowFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000);
  const status = runStatus(fix);
  assert.equal(status.status, 'running', JSON.stringify(status));
  assert.equal(status.error, null);
  // The row is 18 min old; the retry 30 s. The watcher ages the session from the retry.
  assert.ok(status.liveness.ageMs < 5 * 60_000, JSON.stringify(status.liveness));
  const sync = runStatus(fix, ['sync', '--dry-run']);
  assert.equal(sync.changes, 0, JSON.stringify(sync));
});

test('a failed store row written after the current retry attempt still interrupts the label', { timeout: 60_000 }, (t) => {
  const fix = staleFailedRowFixture(t, () => Date.now() - 5_000);
  const sync = runStatus(fix, ['sync', '--dry-run']);
  assert.equal(sync.changes, 1, JSON.stringify(sync));
  assert.equal(sync.details[0].to, 'interrupted');
  const status = runStatus(fix);
  assert.equal(status.status, 'interrupted', JSON.stringify(status));
});

// For SQLite sessions `updatedAt` also moves when an old, already-ended window
// is observed again; the projected `endedAt` is when the row became terminal.
function endedFailedRowFixture(t, endedAtMs) {
  return statusFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000, {
    retryAttemptAtMs: () => Date.now() - 30_000,
    storeRow: (spawnedAtMs) => ({
      status: 'failed',
      abortedLastRun: true,
      updatedAt: new Date(Date.now() - 5_000).toISOString(),
      endedAt: endedAtMs(spawnedAtMs),
    }),
  });
}

test('a failed store row that ended before the retry stays stale however fresh its updatedAt', { timeout: 60_000 }, (t) => {
  const fix = endedFailedRowFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000);
  const sync = runStatus(fix, ['sync', '--dry-run']);
  assert.equal(sync.changes, 0, JSON.stringify(sync));
  const status = runStatus(fix);
  assert.equal(status.status, 'running', JSON.stringify(status));
  assert.equal(status.error, null);
});

test('a failed store row that ended after the retry still interrupts the label', { timeout: 60_000 }, (t) => {
  const fix = endedFailedRowFixture(t, () => Date.now() - 5_000);
  const sync = runStatus(fix, ['sync', '--dry-run']);
  assert.equal(sync.changes, 1, JSON.stringify(sync));
  assert.equal(sync.details[0].to, 'interrupted');
  const status = runStatus(fix);
  assert.equal(status.status, 'interrupted', JSON.stringify(status));
  const label = JSON.parse(readFileSync(join(fix.dispatchState, 'labels.json'), 'utf8')).reused;
  assert.equal(terminalOutcomeRevision(label), 1, 'the terminal write records a new outcome revision');
});

// -- 529 continuation: everything else the retried attempt left behind -------

test('the retry boundary helpers date observations and identify the attempt', () => {
  const now = Date.now();
  const row = {
    sessionKey: SESSION_KEY,
    spawnedAt: new Date(now - 10 * 60_000).toISOString(),
    retryAttemptAt: new Date(now - 30_000).toISOString(),
  };
  assert.equal(retryAttemptBoundMs(row), now - 30_000);
  assert.equal(retryAttemptBoundMs({ ...row, retryAttemptAt: new Date(now - 60 * 60_000).toISOString() }), 0,
    'a retry from before this run spawned is not a boundary');

  const abortAt = (atMs) => [{ role: 'assistant', stopReason: 'aborted', content: [], timestamp: new Date(atMs).toISOString() }];
  const bound = retryAttemptBoundMs(row);
  assert.match(getJsonlTurnAbortReason(abortAt(now - 60_000)), /turn_aborted/, 'no boundary: unchanged');
  assert.equal(getJsonlTurnAbortReason(abortAt(now - 60_000), { notBeforeMs: bound }), null);
  assert.match(getJsonlTurnAbortReason(abortAt(now - 5_000), { notBeforeMs: bound }), /turn_aborted/);
  const undated = [{ type: 'turn_aborted', reason: 'stopped' }];
  assert.equal(getJsonlTurnAbortReason(undated, { notBeforeMs: bound, transcriptUpdatedAtMs: now - 60_000 }), null);
  assert.match(getJsonlTurnAbortReason(undated, { notBeforeMs: bound, transcriptUpdatedAtMs: now }), /stopped/);
  assert.match(getJsonlTurnAbortReason(undated, { notBeforeMs: bound }), /stopped/, 'an abort nothing dates is kept');

  const attempt = retryAttemptIdentity({ ...row, status: 'error', error: '529' });
  assert.equal(isSameRetryAttempt({ ...row, status: 'running', sessionId: 'refreshed' }, attempt), true);
  assert.equal(isSameRetryAttempt({ ...row, retryAttemptAt: new Date(now).toISOString() }, attempt), false,
    'another retry is another attempt');
  assert.equal(isSameRetryAttempt({
    ...row, status: 'awaiting-spawn', sessionKey: null, spawnedAt: null, preparedAt: new Date(now).toISOString(),
  }, attempt), false, 'a prepared replacement run is another run');
});

// The retried attempt aborted, and that abort is still the transcript's tail:
// the continuation sent into the same session has not written anything yet.
function staleAbortFixture(t, { abortAtMs, writtenAtMs, dated = true }) {
  return statusFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000, {
    retryAttemptAtMs: () => Date.now() - 30_000,
    storeRow: (spawnedAtMs) => ({
      sessionId: SESSION_ID,
      status: 'running',
      updatedAt: new Date(spawnedAtMs + 2 * 60_000).toISOString(),
    }),
    transcript: {
      entries: (spawnedAtMs) => [
        { role: 'user', content: [{ type: 'text', text: 'do the task' }], timestamp: new Date(spawnedAtMs + 60_000).toISOString() },
        {
          role: 'assistant',
          stopReason: 'aborted',
          errorMessage: 'Request was aborted',
          content: [],
          ...(dated ? { timestamp: new Date(abortAtMs(spawnedAtMs)).toISOString() } : {}),
        },
      ],
      writtenAtMs,
    },
  });
}

for (const [name, dated] of [['a timestamped', true], ['an undated', false]]) {
  test(`${name} transcript abort from before the current retry attempt does not interrupt the continuation`, { timeout: 60_000 }, (t) => {
    const fix = staleAbortFixture(t, {
      abortAtMs: (spawnedAtMs) => spawnedAtMs + 2 * 60_000,
      writtenAtMs: (spawnedAtMs) => spawnedAtMs + 2 * 60_000,
      dated,
    });
    const sync = runStatus(fix, ['sync', '--dry-run']);
    assert.equal(sync.changes, 0, JSON.stringify(sync));
    const status = runStatus(fix);
    assert.equal(status.status, 'running', JSON.stringify(status));
  });
}

test('a transcript abort after the current retry attempt still interrupts the continuation', { timeout: 60_000 }, (t) => {
  const fix = staleAbortFixture(t, {
    abortAtMs: () => Date.now() - 5_000,
    writtenAtMs: () => Date.now() - 5_000,
  });
  const sync = runStatus(fix, ['sync', '--dry-run']);
  assert.equal(sync.changes, 1, JSON.stringify(sync));
  assert.equal(sync.details[0].to, 'interrupted');
  const status = runStatus(fix);
  assert.equal(status.status, 'interrupted', JSON.stringify(status));
});

test('a running store row with old activity still counts the retry as activity', { timeout: 60_000 }, (t) => {
  // The row (no status field, so not terminal) was last written 18 min ago;
  // the retry 30 s ago, with no watcher heartbeat yet.
  const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000, {
    retryAttemptAtMs: () => Date.now() - 30_000,
    storeRow: (spawnedAtMs) => ({ updatedAt: new Date(spawnedAtMs + 2 * 60_000).toISOString() }),
  });
  const sync = runStatus(fix, ['sync', '--dry-run']);
  assert.equal(sync.changes, 0, JSON.stringify(sync));
  const stuck = runStatus(fix, ['stuck']);
  assert.equal(stuck.stuck_count, 0, JSON.stringify(stuck));
  assert.equal(stuck.auto_resolved_count, 0, JSON.stringify(stuck));
  const status = runStatus(fix);
  assert.equal(status.status, 'running', JSON.stringify(status));
  assert.ok(status.liveness.ageMs < 5 * 60_000, JSON.stringify(status.liveness));
});

test('result does not report the retried attempt\'s reply as the continuation\'s', { timeout: 60_000 }, (t) => {
  // The retried attempt's store row says done and its transcript ends with a
  // reply, both from before the retry.
  const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000, {
    retryAttemptAtMs: () => Date.now() - 30_000,
    storeRow: (spawnedAtMs) => ({
      sessionId: SESSION_ID,
      status: 'done',
      updatedAt: new Date(spawnedAtMs + 2 * 60_000).toISOString(),
    }),
    transcript: {
      entries: (spawnedAtMs) => [
        { role: 'user', content: [{ type: 'text', text: 'do the task' }] },
        {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Migrated the first half of the tables and pushed the branch.' }],
          timestamp: new Date(spawnedAtMs + 2 * 60_000).toISOString(),
        },
      ],
      writtenAtMs: (spawnedAtMs) => spawnedAtMs + 2 * 60_000,
    },
  });
  const result = runStatus(fix, ['result', '--label', 'reused']);
  assert.equal(result.lastReply, null, JSON.stringify(result));
  assert.match(result.diagnosticReply, /first half/, 'the old reply stays available as a diagnostic');
  const status = runStatus(fix);
  assert.equal(status.status, 'running', JSON.stringify(status));
});

test('watcher 529 retry: a replacement run prepared during the send is not reconciled', { timeout: 60_000 }, (t) => {
  for (const sendExit of [0, 1]) {
    const fix = watcherFixture(t);
    const preparedAt = new Date().toISOString();
    const stub = writeIndexStub(fix.root, {
      sendExit,
      // A fresh `enqueue --force-retry` from an agent shell prepares the label.
      patchLabelOnSend: {
        labelsPath: fix.labelsPath,
        label: 'busy',
        patch: { status: 'awaiting-spawn', sessionKey: null, spawnedAt: null, runId: null, error: null, preparedAt },
      },
    });
    const result = runWatcherOnce(fix, stub.stubPath);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /WATCHER_PENDING.*529 retry dispatched/);
    const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
    assert.equal(label.status, 'awaiting-spawn', `send exit ${sendExit}: ${JSON.stringify(label)}`);
    assert.equal(label.sessionKey, null);
    assert.equal(label.preparedAt, preparedAt);
  }
});

// The retried attempt's clean reply is still the transcript's tail. Either
// nothing dates it and the transcript was not written since the retry, or it
// is dated before the retry while the transcript looks fresh (a later write
// such as a session window update refreshed it).
for (const [name, replyAtMs, writtenAtMs] of [
  ['an undated reply in a transcript not written since', null, (spawnedAtMs) => spawnedAtMs + 2 * 60_000],
  ['a reply dated before it in a fresh transcript', (spawnedAtMs) => spawnedAtMs + 2 * 60_000, () => Date.now()],
]) test(`watcher: a clean reply from before the current retry attempt is not delivered (${name})`, { timeout: 60_000 }, (t) => {
  const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000, {
    retryAttemptAtMs: () => Date.now() - 30_000,
    storeRow: (spawnedAtMs) => ({
      sessionId: SESSION_ID,
      status: 'running',
      updatedAt: new Date(spawnedAtMs + 2 * 60_000).toISOString(),
    }),
    transcript: {
      entries: (spawnedAtMs) => [
        { role: 'user', content: [{ type: 'text', text: 'do the task' }] },
        {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Migrated the first half of the tables and pushed the branch.' }],
          ...(replyAtMs ? { timestamp: new Date(replyAtMs(spawnedAtMs)).toISOString() } : {}),
        },
      ],
      writtenAtMs,
    },
  });
  const labelsPath = join(fix.dispatchState, 'labels.json');
  const dbPath = join(fix.root, 'scheduler.db');
  setDbPath(dbPath);
  try { applyBundledSchema(); } finally { closeDb(); }
  const stubPath = join(fix.root, 'status-stub.mjs');
  writeFileSync(stubPath, `
const sub = process.argv[2];
if (sub === 'status') {
  process.stdout.write(JSON.stringify({ ok: true, found: true, label: 'reused', status: 'running',
    sessionKey: ${JSON.stringify(SESSION_KEY)} }) + '\\n');
  process.exit(0);
}
process.stdout.write(JSON.stringify({ ok: true, label: 'reused', lastReply: null }) + '\\n');
process.exit(0);
`);
  const result = spawnSync(process.execPath, [
    WATCHER_PATH, '--label', 'reused', '--timeout', '3600', '--poll-interval', '20', '--once',
  ], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      OPENCLAW_STATE_DIR: fix.stateDir,
      SCHEDULER_DB: dbPath,
      DISPATCH_STATE_DIR: fix.dispatchState,
      DISPATCH_LABELS_PATH: labelsPath,
      DISPATCH_INDEX_PATH: stubPath,
      OPENCLAW_SCHEDULER_NOTIFY_DISABLED: '1',
    },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /WATCHER_PENDING/);
  const label = JSON.parse(readFileSync(labelsPath, 'utf8')).reused;
  assert.equal(label.status, 'running', JSON.stringify(label));
});

// -- 529 continuation: a reply is judged by its own time ---------------------

const RETRIED_REPLY = 'Migrated the first half of the tables and pushed the branch.';
const CONTINUATION_REPLY = 'Migrated the remaining tables and pushed the branch.';

function assistantReply(text, atMs, { endTurn = true } = {}) {
  return {
    role: 'assistant',
    ...(endTurn ? { stop_reason: 'end_turn' } : {}),
    content: [{ type: 'text', text }],
    ...(atMs == null ? {} : { timestamp: new Date(atMs).toISOString() }),
  };
}

test('reply extractors count only a reply dated at or after the retry bound', () => {
  const bound = Date.now() - 30_000;
  const tail = (reply) => [{ role: 'user', content: [{ type: 'text', text: 'do the task' }] }, reply];
  for (const extract of [extractTerminalAssistantReplyFromEntries, extractLastMeaningfulAssistantReplyFromEntries]) {
    assert.match(extract(tail(assistantReply(RETRIED_REPLY, bound - 60_000))), /first half/, 'no bound: unchanged');
    assert.match(extract(tail(assistantReply(RETRIED_REPLY, null))), /first half/, 'no bound: an undated reply counts');
    assert.equal(extract(tail(assistantReply(RETRIED_REPLY, bound - 60_000)), { notBeforeMs: bound }), null);
    assert.equal(extract(tail({ ...assistantReply(RETRIED_REPLY, null), timestamp: bound - 60_000 }), { notBeforeMs: bound }), null,
      'a numeric (gateway history) timestamp is read too');
    assert.equal(extract(tail(assistantReply(RETRIED_REPLY, null)), { notBeforeMs: bound }), null,
      'a reply nothing dates may be the retried attempt\'s');
    assert.match(extract(tail(assistantReply(CONTINUATION_REPLY, bound + 5_000)), { notBeforeMs: bound }), /remaining/);
  }
  assert.equal(postdatesRetryAttempt({ createdAt: bound + 1 }, bound), true);
  assert.equal(postdatesRetryAttempt({}, 0), true, 'no bound: anything counts');
});

test('an undated SQLite transcript event is dated by its row, not by the session window', (t) => {
  const root = makeRoot(t, 'sqlite');
  const stateDir = join(root, 'state');
  mkdirSync(join(stateDir, 'agents', 'main', 'agent'), { recursive: true });
  const now = Date.now();
  const bound = now - 30_000;
  const database = new Database(join(stateDir, 'agents', 'main', 'agent', 'openclaw-agent.sqlite'));
  try {
    database.exec(`
      CREATE TABLE transcript_events (
        session_id TEXT, seq INTEGER, event_json TEXT, created_at INTEGER,
        PRIMARY KEY (session_id, seq)
      );
      CREATE TABLE session_windows (session_id TEXT PRIMARY KEY, updated_at INTEGER);
    `);
    database.prepare('INSERT INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?, ?, ?, ?)').run(
      SESSION_ID, 1,
      JSON.stringify({ type: 'message', id: 'event-1', message: assistantReply(RETRIED_REPLY, null) }),
      now - 5 * 60_000,
    );
    // The session window was touched after the retry.
    database.prepare('INSERT INTO session_windows (session_id, updated_at) VALUES (?, ?)').run(SESSION_ID, now);
  } finally {
    database.close();
  }
  const transcript = readOpenClawTranscriptTail('main', SESSION_ID, {
    env: { OPENCLAW_STATE_DIR: stateDir, HOME: root },
    homeDir: root,
    limit: 10,
  });
  assert.equal(transcript.source, 'sqlite');
  assert.ok(transcript.updatedAtMs >= bound, 'the transcript looks fresh');
  const entries = projectOpenClawTranscriptEntries(transcript.events);
  assert.equal(entries.at(-1).timestamp, now - 5 * 60_000);
  assert.equal(extractTerminalAssistantReplyFromEntries(entries, { notBeforeMs: bound }), null);
  assert.match(extractTerminalAssistantReplyFromEntries(entries), /first half/);
});

// The retry was sent 30 s ago; the transcript looks fresh (written just now).
function freshTranscriptFixture(t, { reply, storeStatus = 'running', storeUpdatedAtMs = null, historyMessages = null }) {
  return statusFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000, {
    retryAttemptAtMs: () => Date.now() - 30_000,
    storeRow: (spawnedAtMs) => ({
      sessionId: SESSION_ID,
      status: storeStatus,
      updatedAt: new Date(storeUpdatedAtMs ? storeUpdatedAtMs() : spawnedAtMs + 2 * 60_000).toISOString(),
    }),
    transcript: reply ? {
      entries: (spawnedAtMs) => [
        { role: 'user', content: [{ type: 'text', text: 'do the task' }], timestamp: new Date(spawnedAtMs + 60_000).toISOString() },
        reply(spawnedAtMs),
      ],
      writtenAtMs: () => Date.now(),
    } : null,
    historyMessages,
  });
}

test('result: a reply dated before the retry is not reported, however fresh the transcript', { timeout: 60_000 }, (t) => {
  const fix = freshTranscriptFixture(t, {
    reply: (spawnedAtMs) => assistantReply(RETRIED_REPLY, spawnedAtMs + 2 * 60_000),
  });
  const result = runStatus(fix, ['result', '--label', 'reused']);
  assert.equal(result.lastReply, null, JSON.stringify(result));
  assert.match(result.diagnosticReply, /first half/, 'the old reply stays available as a diagnostic');

  const current = freshTranscriptFixture(t, {
    reply: () => assistantReply(CONTINUATION_REPLY, Date.now() - 5_000),
  });
  const currentResult = runStatus(current, ['result', '--label', 'reused']);
  assert.match(currentResult.lastReply, /remaining/, JSON.stringify(currentResult));
  assert.equal(currentResult.recovery.source, 'jsonl-terminal');
});

test('a done store row after the retry does not adopt a reply from before it', { timeout: 60_000 }, (t) => {
  // The continuation's turn ended (done, written after the retry) but the only
  // reply in the transcript is the retried attempt's.
  for (const endTurn of [true, false]) {
    const fix = freshTranscriptFixture(t, {
      reply: (spawnedAtMs) => assistantReply(RETRIED_REPLY, spawnedAtMs + 2 * 60_000, { endTurn }),
      storeStatus: 'done',
      storeUpdatedAtMs: () => Date.now() - 5_000,
    });
    const result = runStatus(fix, ['result', '--label', 'reused']);
    assert.equal(result.lastReply, null, `endTurn=${endTurn}: ${JSON.stringify(result)}`);
    if (endTurn) {
      const sync = runStatus(fix, ['sync', '--dry-run']);
      assert.equal(sync.changes, 1, JSON.stringify(sync));
      assert.equal(sync.details[0].to, 'interrupted', 'no reply from the continuation: not completed');
    }
  }
});

test('result: a gateway history reply is judged by its own time, not by the local transcript', { timeout: 60_000 }, (t) => {
  const historyTail = (reply) => () => [{ role: 'user', content: [{ type: 'text', text: 'do the task' }] }, reply()];

  // No local transcript: a history reply from before the retry, or one with
  // no time, is not this attempt's.
  for (const [name, reply] of [
    ['dated before the retry', () => ({ ...assistantReply(RETRIED_REPLY, null), timestamp: Date.now() - 5 * 60_000 })],
    ['undated', () => assistantReply(RETRIED_REPLY, null)],
  ]) {
    const fix = freshTranscriptFixture(t, { reply: null, historyMessages: historyTail(reply) });
    const result = runStatus(fix, ['result', '--label', 'reused']);
    assert.equal(result.lastReply, null, `${name}: ${JSON.stringify(result)}`);
    assert.match(result.diagnosticReply, /first half/, name);
  }

  // A stale local transcript (not written since the retry) does not hide the
  // continuation's reply in gateway history.
  const stale = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000, {
    retryAttemptAtMs: () => Date.now() - 30_000,
    storeRow: (spawnedAtMs) => ({
      sessionId: SESSION_ID,
      status: 'running',
      updatedAt: new Date(spawnedAtMs + 2 * 60_000).toISOString(),
    }),
    transcript: {
      entries: (spawnedAtMs) => [
        { role: 'user', content: [{ type: 'text', text: 'do the task' }] },
        assistantReply(RETRIED_REPLY, spawnedAtMs + 2 * 60_000),
      ],
      writtenAtMs: (spawnedAtMs) => spawnedAtMs + 2 * 60_000,
    },
    historyMessages: historyTail(() => ({ ...assistantReply(CONTINUATION_REPLY, null), timestamp: Date.now() - 5_000 })),
  });
  const result = runStatus(stale, ['result', '--label', 'reused']);
  assert.match(result.lastReply, /remaining/, JSON.stringify(result));
  assert.equal(result.recovery.source, 'history-terminal');
});

test('watcher 529 retry: a newer error or interruption recorded during the send is kept', { timeout: 120_000 }, (t) => {
  for (const sendExit of [0, 1]) {
    for (const patch of [
      { status: 'error', error: 'FailoverError (529): overloaded again', summary: 'continuation failed' },
      { status: 'interrupted', error: null, summary: 'continuation interrupted' },
    ]) {
      const fix = watcherFixture(t);
      const stub = writeIndexStub(fix.root, {
        sendExit,
        patchLabelOnSend: { labelsPath: fix.labelsPath, label: 'busy', patch },
      });
      const result = runWatcherOnce(fix, stub.stubPath);
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stderr, /WATCHER_PENDING.*529 retry dispatched/);
      const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
      const context = `send exit ${sendExit}, ${patch.status}: ${JSON.stringify(label)}`;
      assert.equal(label.status, patch.status, context);
      assert.equal(label.error, patch.error, context);
      assert.equal(label.summary, patch.summary, context);
    }
  }
});

test('terminal label writes bump the outcome revision; other writes do not', () => {
  assert.equal(terminalOutcomeRevision({}), 0);
  assert.equal(terminalOutcomeRevision({ outcomeRevision: -2 }), 0);
  const row = { status: 'error', error: 'FailoverError (529): upstream overloaded' };
  noteTerminalOutcome(row);
  assert.equal(terminalOutcomeRevision(row), 1);
  noteTerminalOutcome(row);
  assert.equal(terminalOutcomeRevision(row), 2, 'the same error written again is a new outcome');
  for (const status of ['interrupted', 'done']) {
    assert.equal(terminalOutcomeRevision(noteTerminalOutcome({ status, outcomeRevision: 4 })), 5, status);
  }
  assert.equal(terminalOutcomeRevision(noteTerminalOutcome({ status: 'running', outcomeRevision: 4 })), 4);
});

// The continuation fails again with the very text being retried while send
// waits: only the outcome revision tells the new failure from the claimed one.
const SAME_TEXT_FAILURE = {
  status: 'error',
  error: 'FailoverError (529): upstream overloaded',
  summary: 'continuation failed again',
  outcomeRevision: 1,
};

test('watcher 529 retry: a same-text failure recorded during the send is kept', { timeout: 120_000 }, (t) => {
  for (const sendExit of [0, 1]) {
    const fix = watcherFixture(t);
    const before = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
    assert.equal(before.error, SAME_TEXT_FAILURE.error, 'the fixture claims the same error text');
    const stub = writeIndexStub(fix.root, {
      sendExit,
      patchLabelOnSend: { labelsPath: fix.labelsPath, label: 'busy', patch: SAME_TEXT_FAILURE },
    });
    const result = runWatcherOnce(fix, stub.stubPath);
    assert.equal(result.status, 0, result.stderr);
    const label = JSON.parse(readFileSync(fix.labelsPath, 'utf8')).busy;
    const context = `send exit ${sendExit}: ${JSON.stringify(label)}`;
    assert.equal(label.status, 'error', context);
    assert.equal(label.error, SAME_TEXT_FAILURE.error, context);
    assert.equal(label.summary, SAME_TEXT_FAILURE.summary, context);
  }
});

test('529 recovery: a same-text failure recorded during an unknown send is kept', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'recovery-same-text');
  const labelsPath = join(root, 'labels.json');
  writeFileSync(labelsPath, JSON.stringify({ busy: recoveryLabel(SAME_TEXT_FAILURE.error) }));
  const stub = writeIndexStub(root, {
    sendExit: 1,
    patchLabelOnSend: { labelsPath, label: 'busy', patch: SAME_TEXT_FAILURE },
  });

  const result = runRecovery(root, stub.stubPath, labelsPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(stub.calls().find((args) => args[0] === 'enqueue'), undefined);
  const label = JSON.parse(readFileSync(labelsPath, 'utf8')).busy;
  assert.equal(label.status, 'error', JSON.stringify(label));
  assert.equal(label.summary, SAME_TEXT_FAILURE.summary);
  assert.equal(label.retryCount, 1);
});

// -- one continuation at a time: the in-flight retry claim ------------------

function sendCalls(stub) {
  return stub.calls().filter((args) => args[0] === 'send');
}

function readBusy(labelsPath) {
  return JSON.parse(readFileSync(labelsPath, 'utf8')).busy;
}

function patchBusy(labelsPath, patcher) {
  withLabelsLock(labelsPath, () => {
    const ledger = JSON.parse(readFileSync(labelsPath, 'utf8'));
    patcher(ledger.busy);
    const tmp = `${labelsPath}.test-tmp`;
    writeFileSync(tmp, JSON.stringify(ledger, null, 2));
    renameSync(tmp, labelsPath);
  });
}

test('the in-flight retry claim holds only for its own attempt, outcome and age', () => {
  const nowMs = Date.parse('2026-12-21T12:00:00.000Z');
  const row = () => ({
    sessionKey: SESSION_KEY,
    runId: 'run-1',
    spawnedAt: '2026-12-21T11:00:00.000Z',
    status: 'error',
    error: 'FailoverError (529): upstream overloaded',
    outcomeRevision: 2,
    retryAttemptAt: '2026-12-21T11:59:00.000Z',
  });
  const claimed = claimRetryInFlight(row(), 'watcher:1', nowMs);
  assert.equal(claimed.retryInFlight.owner, 'watcher:1');
  assert.ok(activeRetryInFlight(claimed, nowMs), 'a fresh claim for the current attempt is live');
  assert.ok(activeRetryInFlight(claimed, nowMs + RETRY_IN_FLIGHT_TTL_MS - 1), 'still live just before it expires');
  assert.equal(activeRetryInFlight(claimed, nowMs + RETRY_IN_FLIGHT_TTL_MS), null, 'stale once it expires');

  const stale = (patch) => activeRetryInFlight({ ...claimed, ...patch }, nowMs);
  assert.equal(stale({ outcomeRevision: 3 }), null, 'a new outcome, even with the same text');
  assert.equal(stale({ error: 'FailoverError (529): overloaded again' }), null, 'a new error');
  assert.equal(stale({ status: 'done', error: null }), null, 'a completion');
  assert.equal(stale({ retryAttemptAt: '2026-12-21T11:59:30.000Z' }), null, 'another retry attempt');
  assert.equal(stale({ runId: 'run-2', spawnedAt: '2026-12-21T11:59:40.000Z' }), null, 'a replacement run');
  assert.equal(activeRetryInFlight(row(), nowMs), null, 'no claim recorded');
  assert.equal(stale({ retryInFlight: { ...claimed.retryInFlight, claimedAt: 'not a time' } }), null);

  assert.equal(clearRetryInFlight(claimed).retryInFlight, undefined);
});

test('529 recovery: a once-mode watcher does not send while recovery\'s send is pending', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    // Old enough for the safety net, with the watcher's backoff run out too.
    busy.updatedAt = new Date(Date.now() - 6 * 60_000).toISOString();
    busy.retryCount = 0;
  });
  // While recovery's send waits, the stub runs a once-mode watcher tick on
  // the same row (the other retry path) and logs what it did.
  const stubPath = join(fix.root, 'race-stub.mjs');
  const callsPath = join(fix.root, 'race-calls.jsonl');
  const watcherLogPath = join(fix.root, 'race-watcher.log');
  const watcherEnv = {
    SCHEDULER_DB: fix.dbPath,
    DISPATCH_STATE_DIR: fix.root,
    DISPATCH_LABELS_PATH: fix.labelsPath,
    DISPATCH_INDEX_PATH: stubPath,
    OPENCLAW_SCHEDULER_NOTIFY_DISABLED: '1',
    RACE_NESTED: '1',
  };
  writeFileSync(stubPath, `
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const sub = process.argv[2];
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (sub === 'status') {
  process.stdout.write(JSON.stringify({ ok: true, found: true, label: 'busy', status: 'error',
    error: 'FailoverError (529): upstream overloaded', summary: 'Auto-resolved as error' }) + '\\n');
  process.exit(0);
}
if (sub === 'send' && !process.env.RACE_NESTED) {
  const tick = spawnSync(process.execPath, ${JSON.stringify([
    WATCHER_PATH, '--label', 'busy', '--timeout', '3600', '--poll-interval', '20', '--once',
  ])}, { encoding: 'utf8', timeout: 30000, env: { ...process.env, ...${JSON.stringify(watcherEnv)} } });
  appendFileSync(${JSON.stringify(watcherLogPath)}, String(tick.stderr || '') + 'exit=' + tick.status + '\\n');
}
process.stdout.write('{}\\n');
process.exit(0);
`);
  const calls = () => readFileSync(callsPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));

  const result = runRecovery(fix.root, stubPath, fix.labelsPath);
  assert.equal(result.status, 0, result.stderr);
  const watcherLog = readFileSync(watcherLogPath, 'utf8');
  assert.match(watcherLog, /WATCHER_PENDING.*529 retry in flight/, watcherLog);
  const sends = calls().filter((args) => args[0] === 'send');
  assert.equal(sends.length, 1, `one continuation for one claimed error: ${JSON.stringify(calls())}`);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'running', JSON.stringify(label));
  assert.equal(label.retryCount, 1, 'only recovery charged a retry');
  assert.equal(label.retryInFlight, undefined, 'the reconciled attempt drops its claim');
});

test('watcher 529 retry: an unsaved send blocks further continuations until its claim expires', { timeout: 120_000 }, (t) => {
  const fix = watcherFixture(t);
  // The continuation is delivered, then the watcher cannot save the ledger.
  const stub = writeIndexStub(fix.root, { sendExit: 0, blockLabelsWriteOnSend: fix.labelsPath });
  runWatcherOnce(fix, stub.stubPath);
  for (const name of readdirSync(fix.root)) {
    if (name.startsWith('labels.json.tmp.')) rmSync(join(fix.root, name), { recursive: true, force: true });
  }
  assert.equal(sendCalls(stub).length, 1);
  const afterSend = readBusy(fix.labelsPath);
  assert.equal(afterSend.status, 'error', 'the post-send save never landed');
  assert.ok(activeRetryInFlight(afterSend), `the claim survives the failed save: ${JSON.stringify(afterSend)}`);
  assert.match(afterSend.retryInFlight.owner, /^watcher:/);

  // The next once-mode tick sees the same retryable row and an overdue backoff.
  const nextTick = runWatcherOnce(fix, stub.stubPath);
  assert.equal(nextTick.status, 0, nextTick.stderr);
  assert.match(nextTick.stderr, /WATCHER_PENDING.*529 retry in flight/);
  assert.doesNotMatch(nextTick.stderr, /max_retries_exceeded|could not respawn/);
  assert.equal(sendCalls(stub).length, 1, 'the watcher sends no second continuation');

  // Five minutes on, the recovery safety net would take the row: not while
  // the claim is live.
  patchBusy(fix.labelsPath, (busy) => {
    const sixMinutesAgo = new Date(Date.now() - 6 * 60_000).toISOString();
    busy.updatedAt = sixMinutesAgo;
    busy.retryInFlight.claimedAt = sixMinutesAgo;
  });
  const recovery = runRecovery(fix.root, stub.stubPath, fix.labelsPath);
  assert.equal(recovery.status, 0, recovery.stderr);
  assert.equal(sendCalls(stub).length, 1, 'recovery sends no second continuation either');
  const blocked = readBusy(fix.labelsPath);
  assert.equal(blocked.retryCount, afterSend.retryCount, 'and charges nothing');
  assert.equal(blocked.retryAttemptAt, afterSend.retryAttemptAt);

  // A sender that crashed cannot block retries for good.
  patchBusy(fix.labelsPath, (busy) => {
    busy.retryInFlight.claimedAt = new Date(Date.now() - RETRY_IN_FLIGHT_TTL_MS - 60_000).toISOString();
  });
  const laterRoot = join(fix.root, 'later');
  mkdirSync(laterRoot);
  const laterStub = writeIndexStub(laterRoot, { sendExit: 0 });
  const expired = runWatcherOnce(fix, laterStub.stubPath);
  assert.equal(expired.status, 0, expired.stderr);
  assert.match(expired.stderr, /WATCHER_PENDING.*529 retry dispatched/);
  assert.equal(sendCalls(laterStub).length, 1, 'an expired claim no longer blocks the retry');
  const reconciled = readBusy(fix.labelsPath);
  assert.equal(reconciled.status, 'running');
  assert.equal(reconciled.retryInFlight, undefined);
});

test('watcher 529 retry (polling): a deferred boundary write spends no retry budget', { timeout: 180_000 }, async (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    busy.retryCount = 0;
    delete busy.watcherRetryAfter;
  });
  const stub = writeIndexStub(fix.root, { sendExit: 0 });
  const child = spawn(process.execPath, [
    WATCHER_PATH, '--label', 'busy', '--timeout', '3600', '--poll-interval', '1',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SCHEDULER_DB: fix.dbPath,
      DISPATCH_STATE_DIR: fix.root,
      DISPATCH_LABELS_PATH: fix.labelsPath,
      DISPATCH_INDEX_PATH: stub.stubPath,
      OPENCLAW_SCHEDULER_NOTIFY_DISABLED: '1',
    },
  });
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
  const blockPath = `${fix.labelsPath}.tmp.${child.pid}`;
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    rmSync(blockPath, { recursive: true, force: true });
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const waitFor = (pattern, ms) => new Promise((resolveWait, rejectWait) => {
    const timer = setTimeout(() => {
      child.stderr.off('data', onData);
      rejectWait(new Error(`timed out waiting for ${pattern}: ${stderr}`));
    }, ms);
    const onData = () => {
      if (!pattern.test(stderr)) return;
      clearTimeout(timer);
      child.stderr.off('data', onData);
      resolveWait();
    };
    child.stderr.on('data', onData);
    onData();
  });

  await waitFor(/529 detected for \[busy\] \(attempt 1\/3\)/, 30_000);
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 1000));
  assert.equal(readBusy(fix.labelsPath).retryCount, 0, 'nothing is charged before the boundary is written');
  // The boundary write after the backoff fails: nothing is sent.
  mkdirSync(blockPath, { recursive: true });
  await waitFor(/could not record the retry attempt for \[busy\]; not sending/, 60_000);
  rmSync(blockPath, { recursive: true, force: true });
  assert.equal(readBusy(fix.labelsPath).retryCount, 0, 'the deferred attempt cost nothing');
  assert.equal(sendCalls(stub).length, 0);

  // Storage is back: the next poll retries the same attempt number.
  await waitFor(/retry 1 dispatched/, 90_000);
  child.kill('SIGKILL');
  await exited;
  assert.doesNotMatch(stderr, /attempt 2\/3|max_retries_exceeded/, stderr);
  assert.equal(sendCalls(stub).length, 1);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.retryCount, 1, 'charged once, with the boundary that was written');
  assert.equal(label.status, 'running');
  assert.equal(label.retryInFlight, undefined);
});

// -- re-reporting a recorded outcome is not a new outcome -------------------

test('a label that already records the outcome is not rewritten', () => {
  const row = { status: 'error', error: 'boom', summary: 'Auto-resolved as error' };
  assert.equal(recordsTerminalOutcome(row, 'error', { error: 'boom' }), true);
  assert.equal(recordsTerminalOutcome(row, 'error', { error: 'boom again' }), false);
  assert.equal(recordsTerminalOutcome(row, 'interrupted', { error: 'boom' }), false);
  assert.equal(recordsTerminalOutcome({ status: 'interrupted', summary: 's' }, 'interrupted', { summary: 's', error: null }), true);
  assert.equal(recordsTerminalOutcome(null, 'error', {}), false);
});

test('watcher: re-reporting the error a label already records keeps its outcome revision', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    busy.error = 'tool crashed';
    busy.summary = 'tool crashed';
    busy.outcomeRevision = 4;
  });
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ok: true, found: true, label: 'busy', status: 'error', error: 'tool crashed', summary: 'tool crashed' },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /failed/);
  const after = readBusy(fix.labelsPath);
  assert.equal(after.outcomeRevision, 4, 'the same error is reported, not recorded again');
  assert.equal(after.error, 'tool crashed');
});

test('watcher SIGTERM during a live 529 retry claim keeps the claim', { timeout: 120_000 }, async (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    delete busy.watcherRetryAfter;
    busy.outcomeRevision = 2;
    busy.retryAttemptAt = new Date(Date.now() - 5_000).toISOString();
    claimRetryInFlight(busy, '529-recovery:1');
  });
  const claimed = readBusy(fix.labelsPath);
  assert.ok(activeRetryInFlight(claimed));
  const stub = writeIndexStub(fix.root, { sendExit: 0 });
  const child = spawn(process.execPath, [
    WATCHER_PATH, '--label', 'busy', '--timeout', '3600', '--poll-interval', '1',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SCHEDULER_DB: fix.dbPath,
      DISPATCH_STATE_DIR: fix.root,
      DISPATCH_LABELS_PATH: fix.labelsPath,
      DISPATCH_INDEX_PATH: stub.stubPath,
      OPENCLAW_SCHEDULER_NOTIFY_DISABLED: '1',
    },
  });
  const exited = new Promise((resolveExit) => child.once('exit', (code) => resolveExit(code)));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  let stderr = '';
  let stdout = '';
  child.stderr.setEncoding('utf8');
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  await new Promise((resolveWait, rejectWait) => {
    const timer = setTimeout(() => rejectWait(new Error(`watcher never waited on the claim: ${stderr}`)), 60_000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (/529 retry in flight; waiting/.test(stderr)) {
        clearTimeout(timer);
        resolveWait();
      }
    });
  });
  child.kill('SIGTERM');
  const code = await exited;
  // Another path's retry holds the label: no failure is reported over it (that
  // would finalize the completion job while the continuation is in flight).
  assert.equal(code, 0, stderr);
  assert.equal(stdout, '', 'nothing is reported for a label another retry path holds');
  assert.match(stderr, /WATCHER_PENDING.*another 529 retry holds the label/, stderr);
  assert.equal(sendCalls(stub).length, 0);
  const after = readBusy(fix.labelsPath);
  assert.equal(after.outcomeRevision, 2, `no new outcome is recorded: ${JSON.stringify(after)}`);
  assert.equal(after.error, claimed.error);
  assert.ok(activeRetryInFlight(after), 'the sender can still reconcile its continuation');
  assert.equal(after.retryInFlight.owner, '529-recovery:1');
});

// -- the continuation goes to the session the retry claimed -----------------

test('the continuation send is bound to the claimed session key', () => {
  const args = retryContinuationSendArgs('/x/index.mjs', { label: 'busy', sessionKey: SESSION_KEY, message: 'go on' });
  assert.deepEqual(args, [
    '/x/index.mjs', 'send', '--label', 'busy', '--session-key', SESSION_KEY, '--message', 'go on', '--send-via', 'gateway',
  ]);
  assert.throws(
    () => retryContinuationSendArgs('/x/index.mjs', { label: 'busy', sessionKey: null, message: 'go on' }),
    (error) => classifySendFailure(error) === 'not-delivered',
  );
});

test('watcher 529 retry: the continuation is sent to the claimed session', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  const stub = writeIndexStub(fix.root, { sendExit: 0 });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  const sends = sendCalls(stub);
  assert.equal(sends.length, 1, JSON.stringify(stub.calls()));
  assert.equal(sends[0][sends[0].indexOf('--session-key') + 1], SESSION_KEY);
});

test('529 recovery: a claimed attempt with no session goes straight to a fresh session', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'recovery-no-session');
  const labelsPath = join(root, 'labels.json');
  const noSession = recoveryLabel();
  delete noSession.sessionKey;
  writeFileSync(labelsPath, JSON.stringify({ busy: noSession }));
  // A send by label would see whatever session the label holds by then; with
  // no claimed session nothing is sent, so even an uncertain send exit is moot.
  const stub = writeIndexStub(root, { sendExit: 1 });
  const result = runRecovery(root, stub.stubPath, labelsPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(sendCalls(stub).length, 0, JSON.stringify(stub.calls()));
  const enqueue = stub.calls().find((args) => args[0] === 'enqueue');
  assert.ok(enqueue, `the no-session fallback still starts a fresh session: ${JSON.stringify(stub.calls())}`);
  assert.ok(enqueue.includes('--force-retry'));
});

test('dispatch send uses an explicit --session-key over the label\'s current session', { timeout: 60_000 }, (t) => {
  const root = makeRoot(t, 'send-bound');
  const stateDir = join(root, 'state');
  mkdirSync(stateDir, { recursive: true });
  const labelsPath = join(stateDir, 'labels.json');
  const replacementKey = 'agent:main:subagent:99999999-8888-4777-8666-555555555555';
  writeFileSync(labelsPath, JSON.stringify({ busy: { sessionKey: replacementKey, status: 'running' } }));
  const result = spawnSync(process.execPath, [
    INDEX_PATH, 'send', '--label', 'busy', '--session-key', SESSION_KEY, '--message', 'continue', '--send-via', 'tool',
  ], {
    encoding: 'utf8',
    timeout: 45_000,
    env: {
      ...process.env,
      HOME: root,
      DISPATCH_CONFIG_DIR: root,
      DISPATCH_STATE_DIR: stateDir,
      DISPATCH_LABELS_PATH: labelsPath,
      SCHEDULER_DB: join(root, 'scheduler.db'),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const handoff = JSON.parse(result.stdout);
  assert.equal(handoff.sessionKey, SESSION_KEY, 'the captured session, not the replacement');
});

// -- false spawn-failure recovery honors the retry claim and boundary -------

const SPAWN_FAILURE_529 = 'spawn-failure: FailoverError (529): upstream overloaded';

function spawnFailureFixture(t, { storeRow, claim = false }) {
  const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 2 * 60_000, { storeRow });
  const labelsPath = join(fix.dispatchState, 'labels.json');
  patchReused(labelsPath, (reused) => {
    reused.status = 'error';
    reused.error = SPAWN_FAILURE_529;
    reused.summary = SPAWN_FAILURE_529;
    reused.outcomeRevision = 1;
    reused.retryAttemptAt = new Date(Date.now() - 30_000).toISOString();
    if (claim) claimRetryInFlight(reused, '529-recovery:1');
  });
  return { ...fix, labelsPath };
}

function patchReused(labelsPath, patcher) {
  const ledger = JSON.parse(readFileSync(labelsPath, 'utf8'));
  patcher(ledger.reused);
  writeFileSync(labelsPath, JSON.stringify(ledger));
}

function readReused(fix) {
  return JSON.parse(readFileSync(fix.labelsPath, 'utf8')).reused;
}

test('false spawn-failure recovery leaves a live 529 retry claim alone', { timeout: 120_000 }, (t) => {
  // The store row is done and even ended after the retry: only the claim holds it.
  const fix = spawnFailureFixture(t, {
    claim: true,
    storeRow: () => ({ status: 'done', updatedAt: new Date(Date.now() - 5_000).toISOString(), endedAt: Date.now() - 5_000 }),
  });
  const dryRun = runStatus(fix, ['sync', '--dry-run']);
  assert.equal(dryRun.changes, 0, JSON.stringify(dryRun));
  const listed = runStatus(fix, ['list']);
  assert.equal(listed.labels.find((entry) => entry.label === 'reused').status, 'error');
  const stuck = runStatus(fix, ['stuck']);
  assert.equal(stuck.auto_resolved_count, 0, JSON.stringify(stuck));
  const status = runStatus(fix);
  assert.equal(status.status, 'error', JSON.stringify(status));
  const sync = runStatus(fix, ['sync']);
  assert.equal(sync.changes, 0, JSON.stringify(sync));
  const label = readReused(fix);
  assert.equal(label.outcomeRevision, 1);
  assert.ok(activeRetryInFlight(label), `the claim is still live: ${JSON.stringify(label)}`);
});

test('false spawn-failure recovery ignores store rows from before the retry attempt', { timeout: 120_000 }, (t) => {
  const staleDone = spawnFailureFixture(t, {
    storeRow: (spawnedAtMs) => ({
      status: 'done',
      updatedAt: new Date(Date.now() - 5_000).toISOString(),
      endedAt: spawnedAtMs + 3 * 60_000,
    }),
  });
  assert.equal(runStatus(staleDone, ['sync', '--dry-run']).changes, 0);
  assert.equal(runStatus(staleDone).status, 'error');
  assert.equal(readReused(staleDone).outcomeRevision, 1);

  const staleRunning = spawnFailureFixture(t, {
    storeRow: (spawnedAtMs) => ({ status: 'running', updatedAt: new Date(spawnedAtMs + 3 * 60_000).toISOString() }),
  });
  assert.equal(runStatus(staleRunning, ['sync', '--dry-run']).changes, 0);
  assert.equal(runStatus(staleRunning, ['list']).labels.find((entry) => entry.label === 'reused').status, 'error');

  // A done row that ended after the retry is the continuation's: recovered.
  const fresh = spawnFailureFixture(t, {
    storeRow: () => ({ status: 'done', updatedAt: new Date(Date.now() - 5_000).toISOString(), endedAt: Date.now() - 5_000 }),
  });
  const dryRun = runStatus(fresh, ['sync', '--dry-run']);
  assert.equal(dryRun.changes, 1, JSON.stringify(dryRun));
  assert.equal(dryRun.details[0].to, 'done');
  assert.equal(runStatus(fresh).status, 'done');
});

// -- a delayed status, sync or stuck poll does not land on a claimed retry ---

// True once process `pid` has the labels lock database open: it has read the
// label row and is waiting for the lock to write. Only Linux exposes this
// (/proc); elsewhere null, and the caller waits a fixed time instead.
function holdsLockOpen(pid, lockPath) {
  const fdDir = `/proc/${pid}/fd`;
  if (!existsSync('/proc/self/fd')) return null;
  try {
    return readdirSync(fdDir).some((fd) => {
      try {
        return readlinkSync(join(fdDir, fd)) === lockPath;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

// Run a status, sync or stuck poll that reads the running label row and then
// has to wait for the labels lock to write what it observed; `meanwhile`
// rewrites the row (as another poll and a retry claim would) before the poll
// gets the lock.
async function runDelayedPoll(fix, args, meanwhile) {
  const labelsPath = join(fix.dispatchState, 'labels.json');
  const lockFile = `${resolve(labelsPath)}.lock.sqlite3`;
  const lock = new Database(lockFile);
  lock.exec('BEGIN IMMEDIATE');
  const lockPath = realpathSync(lockFile);
  let held = true;
  const release = () => {
    if (!held) return;
    held = false;
    lock.exec('ROLLBACK');
    lock.close();
  };
  try {
    const child = spawn(process.execPath, [INDEX_PATH, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: statusEnv(fix),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolveExit) => child.once('exit', (code) => resolveExit(code)));
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(`the poll exited without waiting to write: ${stdout} ${stderr}`);
      }
      const waiting = holdsLockOpen(child.pid, lockPath);
      if (waiting === null) {
        // No /proc: give the poll time to read the row. Reading it later only
        // means it sees the rewritten row and writes nothing either way.
        await new Promise((resolveWait) => setTimeout(resolveWait, 5_000));
        break;
      }
      if (waiting) break;
      if (Date.now() > deadline) {
        child.kill('SIGKILL');
        throw new Error(`the poll never waited on the labels lock: ${stderr}`);
      }
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    const ledger = JSON.parse(readFileSync(labelsPath, 'utf8'));
    meanwhile(ledger.reused);
    writeFileSync(labelsPath, JSON.stringify(ledger));
    release();
    const code = await exited;
    assert.equal(code, 0, stderr);
    return JSON.parse(stdout);
  } finally {
    release();
  }
}

// Another poll recorded the error and a watcher claimed its retry.
function claimRetryMeanwhile(row) {
  row.status = 'error';
  row.error = 'FailoverError (529): upstream overloaded';
  row.summary = 'Auto-resolved as error: 529';
  row.outcomeRevision = 1;
  row.retryAttemptAt = new Date(Date.now() - 1_000).toISOString();
  claimRetryInFlight(row, 'watcher:1');
}

const DELAYED_POLLS = [
  ['status', ['status', '--label', 'reused'], (out) => assert.equal(out.syncAction, undefined, JSON.stringify(out))],
  ['sync', ['sync'], (out) => assert.equal(out.changes, 0, JSON.stringify(out))],
  ['stuck', ['stuck'], (out) => assert.equal(out.auto_resolved_count, 0, JSON.stringify(out))],
];

for (const [name, args, reportsNothing] of DELAYED_POLLS) {
  test(`a delayed ${name} poll leaves a retry claimed after it read the row intact`, { timeout: 90_000 }, async (t) => {
    const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 60_000);
    // Without the race this poll resolves the label as a 529 error.
    assert.equal(runStatus(fix, ['sync', '--dry-run']).changes, 1);
    const out = await runDelayedPoll(fix, args, claimRetryMeanwhile);
    reportsNothing(out);
    const label = JSON.parse(readFileSync(join(fix.dispatchState, 'labels.json'), 'utf8')).reused;
    assert.equal(label.outcomeRevision, 1, `no new outcome is recorded: ${JSON.stringify(label)}`);
    assert.equal(label.error, 'FailoverError (529): upstream overloaded');
    assert.ok(activeRetryInFlight(label), 'the sender can still reconcile its continuation');
  });
}

const MATCHING_POLLS = [
  ['status', ['status', '--label', 'reused'], (out) => assert.match(out.syncAction, /^auto-resolved as /, JSON.stringify(out))],
  ['sync', ['sync'], (out) => assert.equal(out.changes, 1, JSON.stringify(out))],
  ['stuck', ['stuck'], (out) => assert.equal(out.auto_resolved_count, 1, JSON.stringify(out))],
];

for (const [name, args, reportsResolution] of MATCHING_POLLS) {
  test(`a delayed ${name} poll still writes when only metadata changed meanwhile`, { timeout: 90_000 }, async (t) => {
    const fix = statusFixture(t, (spawnedAtMs) => spawnedAtMs + 60_000);
    const out = await runDelayedPoll(fix, args, (row) => { row.sessionId = SESSION_ID; });
    reportsResolution(out);
    const label = JSON.parse(readFileSync(join(fix.dispatchState, 'labels.json'), 'utf8')).reused;
    assert.equal(label.status, 'error', JSON.stringify(label));
    assert.match(label.error, /529/);
    assert.equal(label.outcomeRevision, 1);
    assert.equal(label.sessionId, SESSION_ID, 'the metadata written meanwhile is kept');
  });
}

// -- a decision made from an earlier read is written only on that row --------

const OVERLOAD_ERROR = 'FailoverError (529): upstream overloaded';
const OVERLOAD_MODULE_URL = pathToFileURL(join(REPO_DIR, 'dispatch', 'overload.mjs')).href;

test('the spent retry budget is recorded only on the row it was read from, unclaimed', () => {
  const now = Date.now();
  const read = {
    sessionKey: SESSION_KEY,
    status: 'error',
    error: OVERLOAD_ERROR,
    retryCount: 3,
    outcomeRevision: 2,
    retryAttemptAt: new Date(now - 60_000).toISOString(),
  };
  const inspected = retryExpectation(read, { withRetryCount: true });
  assert.equal(retryExhaustionDecision({ ...read }, inspected, 3, now), 'record');
  // Metadata written since the read does not matter.
  assert.equal(retryExhaustionDecision({ ...read, sessionId: SESSION_ID, lastPing: 'x' }, inspected, 3, now), 'record');

  // A retry claimed after the read (a new attempt boundary and a live claim).
  const claimed = { ...read, retryAttemptAt: new Date(now - 1_000).toISOString() };
  claimRetryInFlight(claimed, '529-recovery:2', now - 1_000);
  assert.equal(retryExhaustionDecision(claimed, inspected, 3, now), 'pending');
  // A live claim on the very row read (no new boundary) blocks it too.
  const claimedInPlace = claimRetryInFlight({ ...read }, 'watcher:2', now - 1_000);
  assert.equal(retryExhaustionDecision(claimedInPlace, inspected, 3, now), 'pending');
  // ...but not once that claim has gone stale.
  const stale = claimRetryInFlight({ ...read }, 'watcher:2', now - RETRY_IN_FLIGHT_TTL_MS - 1_000);
  assert.equal(retryExhaustionDecision(stale, inspected, 3, now), 'record');
  // A count charged, an outcome recorded or a run replaced since the read.
  assert.equal(retryExhaustionDecision({ ...read, retryCount: 4 }, inspected, 3, now), 'pending');
  assert.equal(retryExhaustionDecision({ ...read, outcomeRevision: 3 }, inspected, 3, now), 'pending');
  assert.equal(retryExhaustionDecision({ ...read, status: 'running', error: null }, inspected, 3, now), 'pending');
  assert.equal(retryExhaustionDecision({ ...read, spawnedAt: new Date(now).toISOString() }, inspected, 3, now), 'pending');
  // Budget not spent, or not a retryable error at all.
  const early = { ...read, retryCount: 2 };
  assert.equal(retryExhaustionDecision(early, retryExpectation(early, { withRetryCount: true }), 3, now), 'pending');
  const crashed = { ...read, error: 'tool crashed' };
  assert.equal(retryExhaustionDecision(crashed, retryExpectation(crashed, { withRetryCount: true }), 3, now), 'pending');
  // A snapshot without the retry count it was decided from decides nothing.
  assert.equal(retryExhaustionDecision({ ...read }, retryExpectation(read), 3, now), 'pending');
  // Already recorded: report it, do not write it again.
  const recorded = { ...read, error: `max_retries_exceeded (3x 529): ${OVERLOAD_ERROR}` };
  assert.equal(retryExhaustionDecision(recorded, retryExpectation(recorded, { withRetryCount: true }), 3, now), 'recorded');
});

// The watcher caches labels.json by mtime and size, as a stale read: a row
// rewritten to the same size and mtime is still served from that cache by its
// plain reads, while every locked write re-reads the file. This stub makes
// that rewrite on `status`, so the watcher decides from the row it read before
// and writes under the lock onto the row as it is now. Per status call (in
// order), `actions` says what to write:
// - 'expiring-claim': a live claim by another watcher that lapses LIVE_MS later
//   (the watcher waits on it, then reads the row with the claim gone stale);
// - 'claim': once any claim on file has lapsed, a new retry attempt claimed by
//   529-recovery (`patch` applied first), keeping the file's size and mtime;
// - null: nothing.
const STALE_READ_CLAIM_LIVE_MS = 5_000;

function writeStaleReadStub(fix, actions, { mtimeSec, patch = {} } = {}) {
  const stubPath = join(fix.root, 'stale-read-stub.mjs');
  const callsPath = join(fix.root, 'stale-read-calls.jsonl');
  const counterPath = join(fix.root, 'stale-read-counter');
  writeFileSync(stubPath, `
import { appendFileSync, existsSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { claimRetryInFlight, RETRY_IN_FLIGHT_TTL_MS } from ${JSON.stringify(OVERLOAD_MODULE_URL)};
const labelsPath = ${JSON.stringify(fix.labelsPath)};
const sub = process.argv[2];
appendFileSync(${JSON.stringify(callsPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
if (sub !== 'status') {
  process.stdout.write('{}\\n');
  process.exit(0);
}
const n = existsSync(${JSON.stringify(counterPath)}) ? Number(readFileSync(${JSON.stringify(counterPath)}, 'utf8')) : 0;
writeFileSync(${JSON.stringify(counterPath)}, String(n + 1));
const action = ${JSON.stringify(actions)}[n] ?? null;
if (action) {
  const size = statSync(labelsPath).size;
  const ledger = JSON.parse(readFileSync(labelsPath, 'utf8'));
  const busy = ledger.busy;
  if (action === 'expiring-claim') {
    const now = Date.now();
    busy.retryAttemptAt = new Date(now - 2_000).toISOString();
    claimRetryInFlight(busy, 'watcher:1', now - RETRY_IN_FLIGHT_TTL_MS + ${STALE_READ_CLAIM_LIVE_MS});
    // Room for the same-size rewrite of the next call.
    writeFileSync(labelsPath, JSON.stringify(ledger) + ' '.repeat(512));
  } else {
    const lapse = busy.retryInFlight ? Date.parse(busy.retryInFlight.claimedAt) + RETRY_IN_FLIGHT_TTL_MS + 300 : 0;
    const gate = new Int32Array(new SharedArrayBuffer(4));
    while (Date.now() < lapse) Atomics.wait(gate, 0, 0, 50);
    Object.assign(busy, ${JSON.stringify(patch)});
    busy.retryAttemptAt = new Date().toISOString();
    claimRetryInFlight(busy, '529-recovery:2');
    const text = JSON.stringify(ledger);
    if (text.length > size) throw new Error('rewritten ledger does not fit: ' + text.length + ' > ' + size);
    writeFileSync(labelsPath, text + ' '.repeat(size - text.length));
  }
  utimesSync(labelsPath, ${Number(mtimeSec)}, ${Number(mtimeSec)});
}
process.stdout.write(JSON.stringify({ ok: true, found: true, label: 'busy', status: 'error',
  error: ${JSON.stringify(OVERLOAD_ERROR)}, summary: 'Auto-resolved as error' }) + '\\n');
process.exit(0);
`);
  return {
    stubPath,
    calls: () => (existsSync(callsPath)
      ? readFileSync(callsPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : []),
  };
}

// The once-mode row as the watcher reads it before `status`, written with
// room for the same-size rewrite and a fixed whole-second mtime.
function writeStaleReadLedger(fix, patch) {
  const mtimeSec = Math.floor(Date.now() / 1000) - 120;
  const ledger = JSON.parse(readFileSync(fix.labelsPath, 'utf8'));
  delete ledger.busy.watcherRetryAfter;
  Object.assign(ledger.busy, { outcomeRevision: 1 }, patch);
  writeFileSync(fix.labelsPath, JSON.stringify(ledger) + ' '.repeat(512));
  utimesSync(fix.labelsPath, mtimeSec, mtimeSec);
  return mtimeSec;
}

test('once mode: a retry claimed after the watcher read the row is not overwritten with max retries', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  const mtimeSec = writeStaleReadLedger(fix, { retryCount: 3 });
  const stub = writeStaleReadStub(fix, ['claim'], { mtimeSec });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /WATCHER_PENDING.*changed since it was read; not recording max retries/, result.stderr);
  assert.doesNotMatch(result.stdout, /failed after/, 'no failure is reported for a claimed retry');
  const label = readBusy(fix.labelsPath);
  assert.equal(label.error, OVERLOAD_ERROR, JSON.stringify(label));
  assert.equal(label.outcomeRevision, 1, 'no new outcome is recorded');
  assert.ok(activeRetryInFlight(label), 'the claimed retry can still be reconciled');
  assert.equal(label.retryInFlight.owner, '529-recovery:2');
  assert.equal(stub.calls().filter((args) => args[0] === 'send').length, 0);
});

test('once mode: a retry claimed after the watcher read the row is not scheduled over', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  const mtimeSec = writeStaleReadLedger(fix, { retryCount: 1 });
  // 529-recovery charges and claims retry 2 after the watcher's read.
  const stub = writeStaleReadStub(fix, ['claim'], { mtimeSec, patch: { retryCount: 2 } });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /WATCHER_PENDING.*retry not scheduled/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.retryCount, 2, 'the count recovery charged stands');
  assert.equal(label.watcherRetryAfter, undefined, 'no backoff is opened over the claimed retry');
  assert.ok(activeRetryInFlight(label));
  assert.equal(label.retryInFlight.owner, '529-recovery:2');
});

test('once mode: a spent retry budget is still recorded on the row it was read from, once', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    delete busy.watcherRetryAfter;
    busy.retryCount = 3;
    busy.outcomeRevision = 1;
  });
  const stub = writeIndexStub(fix.root, { sendExit: 0 });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /failed after 3 retries \(529 overload\)/);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'error');
  assert.equal(label.error, `max_retries_exceeded (3x 529): ${OVERLOAD_ERROR}`);
  assert.equal(label.outcomeRevision, 2);
  assert.equal(sendCalls(stub).length, 0);

  // Seen again (the status now reports the recorded exhaustion): reported,
  // not rewritten.
  const againRoot = join(fix.root, 'again');
  mkdirSync(againRoot);
  const again = writeIndexStub(againRoot, {
    sendExit: 0,
    statusPayload: { ok: true, found: true, label: 'busy', status: 'error', error: label.error, summary: label.error },
  });
  const second = runWatcherOnce(fix, again.stubPath);
  assert.equal(second.status, 0, second.stderr);
  assert.match(second.stdout, /failed after 3 retries/);
  const after = readBusy(fix.labelsPath);
  assert.equal(after.error, label.error);
  assert.equal(after.outcomeRevision, 2, 'the recorded exhaustion is not written again');
});

function spawnPollingWatcher(t, fix, stubPath) {
  const child = spawn(process.execPath, [
    WATCHER_PATH, '--label', 'busy', '--timeout', '3600', '--poll-interval', '1',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SCHEDULER_DB: fix.dbPath,
      DISPATCH_STATE_DIR: fix.root,
      DISPATCH_LABELS_PATH: fix.labelsPath,
      DISPATCH_INDEX_PATH: stubPath,
      OPENCLAW_SCHEDULER_NOTIFY_DISABLED: '1',
    },
  });
  const exited = new Promise((resolveExit) => child.once('exit', (code) => resolveExit(code)));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const out = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => { out.stdout += chunk; });
  child.stderr.on('data', (chunk) => { out.stderr += chunk; });
  const waitFor = (pattern, ms) => new Promise((resolveWait, rejectWait) => {
    const timer = setTimeout(() => {
      child.stderr.off('data', onData);
      rejectWait(new Error(`timed out waiting for ${pattern}: ${out.stderr}`));
    }, ms);
    const onData = () => {
      if (!pattern.test(out.stderr)) return;
      clearTimeout(timer);
      child.stderr.off('data', onData);
      resolveWait();
    };
    child.stderr.on('data', onData);
    onData();
  });
  return { child, exited, out, waitFor };
}

test('polling: a retry claimed after the watcher read the row is not overwritten with max retries', { timeout: 120_000 }, async (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    delete busy.watcherRetryAfter;
    busy.retryCount = 3;
    busy.outcomeRevision = 1;
  });
  const mtimeSec = Math.floor(Date.now() / 1000) - 120;
  // First poll: another watcher's claim is live, so the watcher waits on it
  // (and caches the row). Second poll: that claim has lapsed in the cached
  // row, and 529-recovery has claimed a new attempt on disk.
  const stub = writeStaleReadStub(fix, ['expiring-claim', 'claim'], { mtimeSec });
  const watcher = spawnPollingWatcher(t, fix, stub.stubPath);
  await watcher.waitFor(/529 retry in flight; waiting/, 30_000);
  await watcher.waitFor(/changed since its 529 retry budget was read.*not recording max retries/, 60_000);
  // The next poll sees the claim and waits on it.
  await watcher.waitFor(/529 retry in flight; waiting[\s\S]*529 retry in flight; waiting/, 30_000);
  watcher.child.kill('SIGKILL');
  await watcher.exited;
  assert.doesNotMatch(watcher.out.stdout, /failed after/, watcher.out.stdout);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.error, OVERLOAD_ERROR, JSON.stringify(label));
  assert.equal(label.outcomeRevision, 1, 'no new outcome is recorded');
  assert.ok(activeRetryInFlight(label), 'the claimed retry can still be reconciled');
  assert.equal(label.retryInFlight.owner, '529-recovery:2');
  assert.equal(stub.calls().filter((args) => args[0] === 'send').length, 0);
});

test('polling: a spent retry budget is still recorded on the row it was read from', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    delete busy.watcherRetryAfter;
    busy.retryCount = 3;
    busy.outcomeRevision = 1;
  });
  const stub = writeIndexStub(fix.root, { sendExit: 0 });
  const result = spawnSync(process.execPath, [
    WATCHER_PATH, '--label', 'busy', '--timeout', '3600', '--poll-interval', '1',
  ], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      SCHEDULER_DB: fix.dbPath,
      DISPATCH_STATE_DIR: fix.root,
      DISPATCH_LABELS_PATH: fix.labelsPath,
      DISPATCH_INDEX_PATH: stub.stubPath,
      OPENCLAW_SCHEDULER_NOTIFY_DISABLED: '1',
    },
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /failed after 3 retries \(529 overload\)/);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'error');
  assert.equal(label.error, `max_retries_exceeded (3x 529): ${OVERLOAD_ERROR}`);
  assert.equal(label.outcomeRevision, 2);
  assert.equal(sendCalls(stub).length, 0);
});

test('watcher: an error it observed is neither recorded nor reported over a retry another path claimed', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    delete busy.watcherRetryAfter;
    busy.outcomeRevision = 1;
    busy.retryAttemptAt = new Date(Date.now() - 1_000).toISOString();
    claimRetryInFlight(busy, '529-recovery:2');
  });
  // The status this watcher read reports another failure; the row was claimed
  // for a 529 retry since.
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ok: true, found: true, label: 'busy', status: 'error', error: 'tool crashed', summary: 'tool crashed' },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /holds a live 529 retry claim \(529-recovery:2\); not recording an outcome over it/);
  // Once mode stays pending: a failure on stdout would finalize the
  // completion watcher job while the claimed continuation is in flight.
  assert.equal(result.stdout, '', 'no terminal failure is reported for the claimed row');
  assert.match(result.stderr, /WATCHER_PENDING.*another 529 retry holds the label/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.error, OVERLOAD_ERROR);
  assert.equal(label.outcomeRevision, 1);
  assert.ok(activeRetryInFlight(label));
});

test('once mode: a failure it observed is not reported over a retry claimed after the status read', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    delete busy.watcherRetryAfter;
    busy.outcomeRevision = 1;
  });
  // The status read reports a failed run; right after it, 529-recovery claims
  // a retry of the row (on disk, under the lock the watcher's write takes).
  const claimedRow = { ...readBusy(fix.labelsPath), retryAttemptAt: new Date().toISOString() };
  claimRetryInFlight(claimedRow, '529-recovery:3');
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ok: true, found: true, label: 'busy', status: 'error', error: 'tool crashed', summary: 'tool crashed' },
    patchLabelOnStatus: {
      labelsPath: fix.labelsPath,
      label: 'busy',
      patch: { retryAttemptAt: claimedRow.retryAttemptAt, retryInFlight: claimedRow.retryInFlight },
    },
  });
  assert.equal(activeRetryInFlight(readBusy(fix.labelsPath)), null, 'no claim before the status read');
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', 'no terminal failure is reported while the claimed retry is in flight');
  assert.match(result.stderr, /WATCHER_PENDING.*another 529 retry holds the label/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'error');
  assert.equal(label.error, OVERLOAD_ERROR);
  assert.equal(label.outcomeRevision, 1, 'no new outcome is recorded');
  assert.ok(activeRetryInFlight(label), 'the claimed retry can still be reconciled');
  assert.equal(label.retryInFlight.owner, '529-recovery:3');
});

test('watcher 529 retry: a failed send whose failure cannot be saved stays pending', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  // The send is refused and the fresh-session fallback fails too; by then the
  // watcher can no longer save the ledger.
  const stub = writeIndexStub(fix.root, {
    sendExit: SEND_NOT_DELIVERED_EXIT_CODE,
    enqueueExit: 1,
    blockLabelsWriteOnEnqueue: fix.labelsPath,
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(verbsCalled(stub).includes('enqueue'), JSON.stringify(stub.calls()));
  assert.match(result.stderr, /could not record the failed 529 retry for \[busy\]/);
  assert.equal(result.stdout, '', 'a failure that never reached disk is not reported as terminal');
  assert.match(result.stderr, /WATCHER_PENDING.*529 retry failed, but its failure was not recorded/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'error');
  assert.equal(label.error, OVERLOAD_ERROR, 'the failure was not written');
  assert.ok(activeRetryInFlight(label), 'the durable claim is still live, so a later tick recovers');
});

// -- the done write is fenced against the row the reply was selected from -----

const SELECTED_REPLY = 'Final report: the previous attempt finished its checks.';

function selectedReplyFixture(t) {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    busy.status = 'running';
    delete busy.error;
    delete busy.watcherRetryAfter;
    busy.retryCount = 1;
    busy.gwRestartRetryCount = 1;
  });
  return fix;
}

const DONE_STATUS = {
  ok: true, found: true, label: 'busy', status: 'done', summary: SELECTED_REPLY, sessionKey: SESSION_KEY,
};

test('once mode: a retry claimed after the reply was selected is not overwritten with done', { timeout: 60_000 }, (t) => {
  const fix = selectedReplyFixture(t);
  // After the status read selects the completed reply, a 529 is recorded and
  // 529-recovery claims its retry while the watcher reads the result.
  const claimedRow = {
    ...readBusy(fix.labelsPath),
    status: 'error',
    error: OVERLOAD_ERROR,
    outcomeRevision: 1,
    retryCount: 2,
    retryAttemptAt: new Date().toISOString(),
  };
  claimRetryInFlight(claimedRow, '529-recovery:4');
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: DONE_STATUS,
    resultPayload: { ok: true, label: 'busy', lastReply: SELECTED_REPLY },
    patchLabelOnResult: {
      labelsPath: fix.labelsPath,
      label: 'busy',
      patch: {
        status: claimedRow.status,
        error: claimedRow.error,
        outcomeRevision: claimedRow.outcomeRevision,
        retryCount: claimedRow.retryCount,
        retryAttemptAt: claimedRow.retryAttemptAt,
        retryInFlight: claimedRow.retryInFlight,
      },
    },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(verbsCalled(stub).includes('result'), JSON.stringify(stub.calls()));
  assert.equal(result.stdout, '', 'the previous attempt\'s reply is not delivered while the continuation runs');
  assert.match(result.stderr, /holds a live 529 retry claim \(529-recovery:4\); not recording an outcome over it/);
  assert.match(result.stderr, /WATCHER_PENDING.*another 529 retry holds the label/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'error');
  assert.equal(label.error, OVERLOAD_ERROR);
  assert.equal(label.outcomeRevision, 1, 'no done outcome is recorded over the claim');
  assert.equal(label.retryCount, 2, 'the claimed retry keeps its charged budget');
  assert.equal(label.gwRestartRetryCount, 1, 'no recovery counter is reset');
  assert.equal(label.completionDeliveredAt, undefined);
  assert.ok(activeRetryInFlight(label), 'the claimed retry can still be reconciled');
  assert.equal(label.retryInFlight.owner, '529-recovery:4');
});

test('once mode: a label that changed after the reply was selected stays pending', { timeout: 60_000 }, (t) => {
  const fix = selectedReplyFixture(t);
  // A newer failure is recorded after the selection (not yet claimed).
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: DONE_STATUS,
    resultPayload: { ok: true, label: 'busy', lastReply: SELECTED_REPLY },
    patchLabelOnResult: {
      labelsPath: fix.labelsPath,
      label: 'busy',
      patch: { status: 'error', error: OVERLOAD_ERROR, outcomeRevision: 1 },
    },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', 'nothing is delivered for a reply selected from an older row');
  assert.match(result.stderr, /changed since its reply was selected; not recording done over it/);
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since the reply was selected/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'error');
  assert.equal(label.outcomeRevision, 1);
  assert.equal(label.retryCount, 1, 'the retry budget is not reset');
  assert.equal(label.gwRestartRetryCount, 1);
});

test('once mode: the row the reply was selected from is still recorded done and delivered', { timeout: 60_000 }, (t) => {
  const fix = selectedReplyFixture(t);
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: DONE_STATUS,
    resultPayload: { ok: true, label: 'busy', lastReply: SELECTED_REPLY },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Final report: the previous attempt finished its checks\./);
  assert.doesNotMatch(result.stderr, /WATCHER_PENDING/);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'done');
  assert.equal(label.outcomeRevision, 1, 'the done outcome is recorded');
  assert.equal(label.retryCount, 0, 'the done write resets the 529 budget');
  assert.equal(label.gwRestartRetryCount, 0, 'and the gateway-restart count');
  assert.ok(label.completionDeliveredAt, 'the delivery is noted on the done row');
});

// -- the reply selection comes with the status response ------------------------

const REPLACEMENT_KEY = 'agent:main:subagent:99999999-8888-4777-8666-555555555555';

function replacementRun() {
  return {
    status: 'running',
    sessionKey: REPLACEMENT_KEY,
    runId: 'run-replacement',
    spawnedAt: new Date().toISOString(),
    error: null,
    summary: null,
  };
}

function doneSelectedFixture(t) {
  const fix = selectedReplyFixture(t);
  // cmdDone recorded the completion before the status read.
  patchBusy(fix.labelsPath, (busy) => {
    busy.status = 'done';
    busy.summary = SELECTED_REPLY;
    busy.outcomeRevision = 1;
  });
  return fix;
}

test('once mode: a run that replaced the label after status answered is not recorded done', { timeout: 60_000 }, (t) => {
  const fix = doneSelectedFixture(t);
  const inspected = retryExpectation(readBusy(fix.labelsPath));
  // status inspected the completed row, then a fresh enqueue replaced the run
  // before the watcher could read the ledger again.
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...DONE_STATUS, retryExpectation: inspected },
    resultPayload: { ok: true, label: 'busy', lastReply: SELECTED_REPLY },
    patchLabelOnStatus: { labelsPath: fix.labelsPath, label: 'busy', patch: replacementRun() },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', 'the old completion is not delivered under the replacement run');
  assert.match(result.stderr, /changed since its reply was selected; not recording done over it/);
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since the reply was selected/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'running', 'the replacement run is left running');
  assert.equal(label.sessionKey, REPLACEMENT_KEY);
  assert.equal(label.retryCount, 1, 'no recovery counter is reset on the replacement');
  assert.equal(label.completionDeliveredAt, undefined);
});

test('once mode: without a snapshot in the status response, a ledger row of another run stays pending', { timeout: 60_000 }, (t) => {
  const fix = doneSelectedFixture(t);
  // An index that predates the field: the watcher reads the ledger itself,
  // and that row is visibly another run than the one status reported.
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: DONE_STATUS,
    resultPayload: { ok: true, label: 'busy', lastReply: SELECTED_REPLY },
    patchLabelOnStatus: { labelsPath: fix.labelsPath, label: 'busy', patch: replacementRun() },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since the reply was selected/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'running');
  assert.equal(label.sessionKey, REPLACEMENT_KEY);
  assert.equal(label.completionDeliveredAt, undefined);
});

test('once mode: a done row still at the selected outcome revision is delivered', { timeout: 60_000 }, (t) => {
  const fix = doneSelectedFixture(t);
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...DONE_STATUS, retryExpectation: retryExpectation(readBusy(fix.labelsPath)) },
    resultPayload: { ok: true, label: 'busy', lastReply: SELECTED_REPLY },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Final report: the previous attempt finished its checks\./);
  assert.doesNotMatch(result.stderr, /WATCHER_PENDING/);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'done');
  assert.equal(label.outcomeRevision, 1, 'no new outcome is recorded over the existing done');
  assert.equal(label.retryCount, 0, 'the recovery counters are reset');
  assert.ok(label.completionDeliveredAt);
});

test('once mode: a newer done outcome recorded while the result is read is not claimed by the older reply', { timeout: 60_000 }, (t) => {
  const fix = doneSelectedFixture(t);
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...DONE_STATUS, retryExpectation: retryExpectation(readBusy(fix.labelsPath)) },
    resultPayload: { ok: true, label: 'busy', lastReply: SELECTED_REPLY },
    // cmdDone records a newer summary for the same attempt meanwhile.
    patchLabelOnResult: {
      labelsPath: fix.labelsPath,
      label: 'busy',
      patch: { summary: 'Newer final report.', outcomeRevision: 2 },
    },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', 'the stale reply is not delivered against the newer done outcome');
  assert.match(result.stderr, /changed since its reply was selected; not recording done over it/);
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since the reply was selected/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'done');
  assert.equal(label.summary, 'Newer final report.');
  assert.equal(label.outcomeRevision, 2);
  assert.equal(label.retryCount, 1, 'nothing is written on the newer outcome');
  assert.equal(label.completionDeliveredAt, undefined, 'the newer outcome is not marked delivered');
});

function observedFailureFixture(t) {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    delete busy.watcherRetryAfter;
    busy.error = 'tool crashed';
    busy.summary = 'tool crashed';
    busy.outcomeRevision = 1;
  });
  return fix;
}

const FAILED_STATUS = {
  ok: true, found: true, label: 'busy', status: 'error', error: 'tool crashed', summary: 'tool crashed', sessionKey: SESSION_KEY,
};

test('once mode: a failure is not written over a run that replaced the label while the result was read', { timeout: 60_000 }, (t) => {
  const fix = observedFailureFixture(t);
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...FAILED_STATUS, retryExpectation: retryExpectation(readBusy(fix.labelsPath)) },
    resultPayload: { ok: true, label: 'busy' },
    patchLabelOnResult: { labelsPath: fix.labelsPath, label: 'busy', patch: replacementRun() },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(verbsCalled(stub).includes('result'), JSON.stringify(stub.calls()));
  assert.equal(result.stdout, '', 'the old failure is not reported for the replacement run');
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since the reply was selected/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'running', 'the replacement keeps running');
  assert.equal(label.sessionKey, REPLACEMENT_KEY);
  assert.equal(label.error, null);
  assert.equal(label.outcomeRevision, 1, 'no failure is recorded on it');
});

test('once mode: a failure observed on the unchanged row is still reported', { timeout: 60_000 }, (t) => {
  const fix = observedFailureFixture(t);
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...FAILED_STATUS, retryExpectation: retryExpectation(readBusy(fix.labelsPath)) },
    resultPayload: { ok: true, label: 'busy' },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /failed\nSummary: tool crashed/);
  assert.doesNotMatch(result.stderr, /WATCHER_PENDING/);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'error');
  assert.equal(label.error, 'tool crashed');
  assert.equal(label.outcomeRevision, 1, 'the outcome already recorded is not written again');
});

test('once mode: a status response with a malformed snapshot stays pending', { timeout: 60_000 }, (t) => {
  const fix = observedFailureFixture(t);
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...FAILED_STATUS, retryExpectation: null },
    resultPayload: { ok: true, label: 'busy' },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '', 'nothing is reported against a row that cannot be identified');
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since the reply was selected/, result.stderr);
  assert.equal(readBusy(fix.labelsPath).outcomeRevision, 1);
});

// -- decisions made after a status read use that response's snapshot ----------

function interruptedSelectedFixture(t) {
  const fix = watcherFixture(t);
  // The production auto-resolve recorded the interruption before the status
  // read; no redispatch has been scheduled for it yet.
  patchBusy(fix.labelsPath, (busy) => {
    delete busy.error;
    delete busy.watcherRetryAfter;
    busy.status = 'interrupted';
    busy.summary = 'interrupted: session went idle without calling done';
    busy.outcomeRevision = 1;
  });
  return fix;
}

const INTERRUPTED_STATUS = {
  ok: true,
  found: true,
  label: 'busy',
  status: 'interrupted',
  summary: 'interrupted: session went idle without calling done',
  sessionKey: SESSION_KEY,
};

test('once mode: a replacement run that records done while the result is read gets no interrupted redispatch', { timeout: 60_000 }, (t) => {
  const fix = interruptedSelectedFixture(t);
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...INTERRUPTED_STATUS, retryExpectation: retryExpectation(readBusy(fix.labelsPath)) },
    resultPayload: { ok: true, label: 'busy' },
    // A replacement run takes the label and finishes while `result` is read.
    patchLabelOnResult: {
      labelsPath: fix.labelsPath,
      label: 'busy',
      patch: { ...replacementRun(), status: 'done', summary: 'Replacement finished.', outcomeRevision: 2 },
    },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(verbsCalled(stub).includes('result'), JSON.stringify(stub.calls()));
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since the reply was selected/, result.stderr);
  assert.doesNotMatch(result.stderr, /interrupted redispatch scheduled/);
  assert.equal(verbsCalled(stub).includes('enqueue'), false, 'no continuation is enqueued');
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'done', 'the completed replacement is not flipped back to running');
  assert.equal(label.sessionKey, REPLACEMENT_KEY);
  assert.equal(label.summary, 'Replacement finished.');
  assert.equal(label.outcomeRevision, 2);
  assert.equal(label.interruptRetryCount, undefined, 'no redispatch budget is charged');
  assert.equal(label.watcherRetryAfter, undefined, 'no backoff window is opened');
});

test('once mode: an interrupted row still as status described it gets its redispatch scheduled', { timeout: 60_000 }, (t) => {
  const fix = interruptedSelectedFixture(t);
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...INTERRUPTED_STATUS, retryExpectation: retryExpectation(readBusy(fix.labelsPath)) },
    resultPayload: { ok: true, label: 'busy' },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /WATCHER_PENDING.*interrupted redispatch scheduled/, result.stderr);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'running', 'the label is non-terminal while the redispatch is pending');
  assert.equal(label.sessionKey, SESSION_KEY);
  assert.equal(label.interruptRetryCount, 1);
  assert.ok(label.watcherRetryAfter, 'the backoff window is open');
});

test('once mode: a 529 retry is not decided on a run that replaced the label after status answered', { timeout: 60_000 }, (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    delete busy.watcherRetryAfter;
  });
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: {
      ok: true,
      found: true,
      label: 'busy',
      status: 'error',
      error: OVERLOAD_ERROR,
      summary: 'Auto-resolved as error',
      sessionKey: SESSION_KEY,
      retryExpectation: retryExpectation(readBusy(fix.labelsPath)),
    },
    // A fresh enqueue replaced the run before the watcher read the ledger.
    patchLabelOnStatus: { labelsPath: fix.labelsPath, label: 'busy', patch: replacementRun() },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since its status was read; 529 retry not decided/, result.stderr);
  assert.equal(verbsCalled(stub).includes('send'), false);
  assert.equal(verbsCalled(stub).includes('enqueue'), false);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'running');
  assert.equal(label.sessionKey, REPLACEMENT_KEY);
  assert.equal(label.retryCount, 1, 'no 529 retry is charged on the replacement run');
  assert.equal(label.watcherRetryAfter, undefined, 'no 529 backoff window is opened on it');
});

test('watcher 529 retry (polling): a run that replaced the label after status answered gets no retry decision', { timeout: 120_000 }, async (t) => {
  const fix = watcherFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    busy.retryCount = 0;
    delete busy.watcherRetryAfter;
  });
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: {
      ok: true,
      found: true,
      label: 'busy',
      status: 'error',
      error: OVERLOAD_ERROR,
      summary: 'Auto-resolved as error',
      sessionKey: SESSION_KEY,
      retryExpectation: retryExpectation(readBusy(fix.labelsPath)),
    },
    patchLabelOnStatus: { labelsPath: fix.labelsPath, label: 'busy', patch: replacementRun() },
  });
  const child = spawn(process.execPath, [
    WATCHER_PATH, '--label', 'busy', '--timeout', '3600', '--poll-interval', '300',
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      SCHEDULER_DB: fix.dbPath,
      DISPATCH_STATE_DIR: fix.root,
      DISPATCH_LABELS_PATH: fix.labelsPath,
      DISPATCH_INDEX_PATH: stub.stubPath,
      OPENCLAW_SCHEDULER_NOTIFY_DISABLED: '1',
    },
  });
  const exited = new Promise((resolveExit) => child.once('exit', resolveExit));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  await new Promise((resolveWait, rejectWait) => {
    const pattern = /changed since its status was read; 529 retry not decided/;
    const timer = setTimeout(() => {
      child.stderr.off('data', onData);
      rejectWait(new Error(`timed out waiting for ${pattern}: ${stderr}`));
    }, 30_000);
    const onData = () => {
      if (!pattern.test(stderr) && !/529 detected for \[busy\]/.test(stderr)) return;
      clearTimeout(timer);
      child.stderr.off('data', onData);
      resolveWait();
    };
    child.stderr.on('data', onData);
    onData();
  });
  child.kill('SIGKILL');
  await exited;

  assert.match(stderr, /changed since its status was read; 529 retry not decided/, stderr);
  assert.doesNotMatch(stderr, /529 detected for \[busy\]/, 'no retry is decided on the replacement run');
  const verbs = verbsCalled(stub);
  assert.equal(verbs.includes('send'), false, JSON.stringify(verbs));
  assert.equal(verbs.includes('enqueue'), false);
  const label = readBusy(fix.labelsPath);
  assert.equal(label.sessionKey, REPLACEMENT_KEY);
  assert.equal(label.status, 'running');
  assert.equal(label.retryCount, 0, 'no retry budget is charged on it');
  assert.equal(label.retryAttemptAt, undefined);
});

// -- a done the agent records while the watcher reads the result or verifies --

const AGENT_DONE_REPLY = 'Final report: the agent finished the migration and pushed the branch.';

/** The status response for the done row as the ledger holds it now. */
function currentDoneStatus(fix, summary) {
  return {
    ok: true,
    found: true,
    label: 'busy',
    status: 'done',
    summary,
    sessionKey: SESSION_KEY,
    retryExpectation: retryExpectation(readBusy(fix.labelsPath)),
  };
}

/**
 * A verify command that, on its first run only, records a newer done for the
 * same attempt (as cmdDone would while it runs) and then fails; later runs pass.
 */
function verifyLandingDone(fix, patch) {
  const scriptPath = join(fix.root, 'verify-lands-done.mjs');
  const markerPath = join(fix.root, 'verify-ran-once');
  writeFileSync(scriptPath, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
if (existsSync(${JSON.stringify(markerPath)})) process.exit(0);
writeFileSync(${JSON.stringify(markerPath)}, '1');
const ledger = JSON.parse(readFileSync(${JSON.stringify(fix.labelsPath)}, 'utf8'));
Object.assign(ledger.busy, ${JSON.stringify(patch)});
writeFileSync(${JSON.stringify(fix.labelsPath)}, JSON.stringify(ledger));
process.stderr.write('checks not finished yet\\n');
process.exit(1);
`);
  return `"${process.execPath}" "${scriptPath}"`;
}

test('once mode: a done recorded while the result is read is not reported as the failure observed before it', { timeout: 60_000 }, (t) => {
  const fix = observedFailureFixture(t);
  // The status read reports a failed run; the agent's own done lands while
  // the watcher reads the result.
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...FAILED_STATUS, retryExpectation: retryExpectation(readBusy(fix.labelsPath)) },
    resultPayload: { ok: true, label: 'busy' },
    patchLabelOnResult: {
      labelsPath: fix.labelsPath,
      label: 'busy',
      patch: { status: 'done', error: null, summary: AGENT_DONE_REPLY, outcomeRevision: 2 },
    },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(verbsCalled(stub).includes('result'), JSON.stringify(stub.calls()));
  assert.equal(result.stdout, '', 'the stale failure is not reported over the newer done');
  assert.match(result.stderr, /recorded done since it was read; not reporting a failure over it/);
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since the reply was selected/, result.stderr);
  let label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'done');
  assert.equal(label.summary, AGENT_DONE_REPLY);
  assert.equal(label.outcomeRevision, 2, 'nothing is written over the done');

  // The next tick selects the done and delivers its completion.
  const nextStub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: currentDoneStatus(fix, AGENT_DONE_REPLY),
    resultPayload: { ok: true, label: 'busy', lastReply: AGENT_DONE_REPLY },
  });
  const next = runWatcherOnce(fix, nextStub.stubPath);
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stdout, /the agent finished the migration and pushed the branch/);
  assert.doesNotMatch(next.stdout, /failed/);
  assert.doesNotMatch(next.stderr, /WATCHER_PENDING/);
  label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'done');
  assert.equal(label.outcomeRevision, 2);
  assert.ok(label.completionDeliveredAt, 'the completion is delivered');
});

test('once mode: a newer done recorded while the verify command runs is not reported as a verification failure', { timeout: 60_000 }, (t) => {
  const fix = doneSelectedFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    busy.verifyCmd = verifyLandingDone(fix, { summary: AGENT_DONE_REPLY, outcomeRevision: 2 });
  });
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...DONE_STATUS, retryExpectation: retryExpectation(readBusy(fix.labelsPath)) },
    resultPayload: { ok: true, label: 'busy', lastReply: SELECTED_REPLY },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /verify-cmd failed/);
  assert.equal(result.stdout, '', 'no verification failure is reported over the newer done');
  assert.match(result.stderr, /recorded done since it was read; not reporting a failure over it/);
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since the reply was selected/, result.stderr);
  let label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'done');
  assert.equal(label.summary, AGENT_DONE_REPLY);
  assert.equal(label.outcomeRevision, 2);
  assert.equal(label.completionDeliveredAt, undefined);

  // The next tick verifies the newer done (now passing) and delivers it.
  const nextStub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: currentDoneStatus(fix, AGENT_DONE_REPLY),
    resultPayload: { ok: true, label: 'busy', lastReply: AGENT_DONE_REPLY },
  });
  const next = runWatcherOnce(fix, nextStub.stubPath);
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stderr, /verify-cmd passed/);
  assert.match(next.stdout, /the agent finished the migration and pushed the branch/);
  assert.doesNotMatch(next.stdout, /VERIFICATION FAILED/);
  label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'done');
  assert.equal(label.outcomeRevision, 2);
  assert.equal(label.retryCount, 0, 'the delivered done resets the recovery counters');
  assert.ok(label.completionDeliveredAt);
});

test('once mode: a done recorded while an exhausted interruption is verified is not reported as idle', { timeout: 60_000 }, (t) => {
  const fix = interruptedSelectedFixture(t);
  patchBusy(fix.labelsPath, (busy) => {
    busy.interruptRetryCount = 2; // the default redispatch budget is spent
    busy.verifyCmd = verifyLandingDone(fix, {
      status: 'done', error: null, summary: AGENT_DONE_REPLY, outcomeRevision: 2,
    });
  });
  const stub = writeIndexStub(fix.root, {
    sendExit: 0,
    statusPayload: { ...INTERRUPTED_STATUS, retryExpectation: retryExpectation(readBusy(fix.labelsPath)) },
    resultPayload: { ok: true, label: 'busy' },
  });
  const result = runWatcherOnce(fix, stub.stubPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /verify-cmd failed/);
  assert.equal(result.stdout, '', 'the interruption is not reported over the done');
  assert.match(result.stderr, /recorded done since it was read; not reporting a failure over it/);
  assert.match(result.stderr, /WATCHER_PENDING.*label changed since the reply was selected/, result.stderr);
  assert.equal(verbsCalled(stub).includes('enqueue'), false, 'no continuation is enqueued');
  const label = readBusy(fix.labelsPath);
  assert.equal(label.status, 'done');
  assert.equal(label.summary, AGENT_DONE_REPLY);
  assert.equal(label.outcomeRevision, 2);
});
