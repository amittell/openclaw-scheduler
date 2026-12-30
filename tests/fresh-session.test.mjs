import './isolate-environment.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

import { approvalBindingHashForDb } from '../approval-binding.js';
import { closeDb, getDb, initDb, setDbPath } from '../db.js';
import { enqueueDispatch } from '../dispatch-queue.js';
import { resolveJobSessionKey } from '../dispatcher-utils.js';
import { createJob, getJob, updateJob, validateJobSpec } from '../jobs.js';
import migrateConsolidate from '../migrate-consolidate.js';
import { createRun, finishRun, getRun, pruneRuns, updateRunSession } from '../runs.js';

// A job that runs more often than OpenClaw's idle reset never gets a new chat
// session, so its stable per-job session grows until it overflows.
// fresh_session gives each run its own session instead.

const root = resolve(import.meta.dirname, '..');
const tmpRoot = mkdtempSync(join(tmpdir(), 'scheduler-fresh-session-'));
const v4FixturePath = join(root, 'tests', 'fixtures', 'handoff-v4-approval-proof-job.json');

after(() => {
  closeDb();
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function openDb(path) {
  closeDb();
  setDbPath(path);
  await initDb();
  return getDb();
}

const openFile = name => openDb(join(tmpRoot, `${name}.db`));

const spec = {
  name: 'Fresh session probe',
  schedule_cron: '0 0 1 1 *',
  session_target: 'isolated',
  payload_kind: 'agentTurn',
  payload_message: 'Re-read the state files, then act.',
  delivery_mode: 'none',
  delivery_opt_out_reason: 'fresh session test',
  run_timeout_ms: 30_000,
  origin: 'system',
};

const agentJob = (overrides = {}) => createJob({ ...spec, ...overrides });

const runKey = (jobId, runId, agentId = 'main') => `agent:${agentId}:scheduler:${jobId}:run:${runId}`;

/** Failed runs that each retry the one before, all in the first run's session. */
function retryChain(jobId, length, sessionKey = null) {
  const runs = [];
  for (let index = 0; index < length; index += 1) {
    const run = createRun(jobId, { retry_of: runs.at(-1)?.id, retry_count: index });
    getDb().prepare('UPDATE runs SET started_at = ? WHERE id = ?').run(`2020-01-01 00:00:0${index}`, run.id);
    updateRunSession(run.id, sessionKey ?? runKey(jobId, runs[0]?.id ?? run.id), null);
    finishRun(run.id, 'error');
    runs.push(run);
  }
  return { first: runs[0], last: runs.at(-1) };
}

const enqueueRetry = (jobId, runId) => enqueueDispatch(jobId, {
  kind: 'retry', scheduled_for: '2099-01-01 00:00:00', source_run_id: runId, retry_of_run_id: runId,
});

// -- Through the real dispatcher ----------------------------------------------

async function waitFor(check, label, detail = () => '') {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await new Promise(done => setTimeout(done, 50));
  }
  throw new Error(`timed out waiting for ${label}\n${detail()}`);
}

test('dispatcher: each run gets a new session, and its retry and crash replay keep it', {
  skip: process.platform === 'win32' ? 'the openclaw stub is a POSIX shell script' : false,
}, async () => {
  const turns = [];
  const server = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      if (request.url !== '/v1/chat/completions') {
        response.writeHead(request.url === '/health' ? 200 : 404);
        response.end();
        return;
      }
      const sessionKey = request.headers['x-openclaw-session-key'];
      turns.push(sessionKey);
      response.writeHead(200, { 'Content-Type': 'application/json', 'x-openclaw-session-key': sessionKey });
      // Only the first turn (the crash replay) fails, so it is retried.
      const content = turns.length === 1 ? 'TASK_FAILED' : 'done';
      response.end(JSON.stringify({ choices: [{ message: { content } }], usage: { total_tokens: 1 } }));
    });
  });
  await new Promise(ready => server.listen(0, '127.0.0.1', ready));

  const binDir = join(tmpRoot, 'bin');
  const abortLog = join(tmpRoot, 'openclaw-calls.log');
  mkdirSync(binDir);
  writeFileSync(join(binDir, 'openclaw'),
    `#!/bin/sh\necho "$*" >> "${abortLog}"\necho '{"ok":true,"aborted":true}'\n`);
  chmodSync(join(binDir, 'openclaw'), 0o755);

  const db = await openFile('dispatcher');
  const fresh = agentJob({ fresh_session: true, max_retries: 1, delivery_guarantee: 'at-least-once' });
  const stable = agentJob({ name: 'Stable session probe' });
  // A run that was in flight when the previous dispatcher died.
  const crashed = createRun(fresh.id, { run_timeout_ms: 30_000 });
  const crashedKey = `agent:main:scheduler:${fresh.id}:run:${crashed.id}`;
  db.prepare('UPDATE runs SET session_key = ? WHERE id = ?').run(crashedKey, crashed.id);

  let log = '';
  const child = spawn(process.execPath, [join(root, 'dispatcher.js')], {
    cwd: root,
    env: {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH}`,
      SCHEDULER_DB: join(tmpRoot, 'dispatcher.db'),
      SCHEDULER_TICK_MS: '1000',
      OPENCLAW_GATEWAY_URL: `http://127.0.0.1:${server.address().port}`,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  const exited = new Promise(done => child.once('exit', done));

  const finishedRuns = (jobId, count) => {
    const rows = db.prepare('SELECT * FROM runs WHERE job_id = ? ORDER BY rowid').all(jobId);
    return rows.length === count && rows.every(row => row.finished_at) ? rows : null;
  };
  const runNow = async (jobId, expectedRuns) => {
    enqueueDispatch(jobId, { kind: 'manual' });
    return (await waitFor(() => finishedRuns(jobId, expectedRuns), `run ${expectedRuns} of ${jobId}`, () => log)).at(-1);
  };

  try {
    // Skip the 30 s retry backoff once the replay has failed.
    await waitFor(() => db.prepare(`
      UPDATE job_dispatch_queue SET scheduled_for = datetime('now', '-1 second')
      WHERE job_id = ? AND status = 'pending' AND retry_of_run_id <> ?
    `).run(fresh.id, crashed.id).changes, 'the retry dispatch', () => log);
    const [, replay, retry] = await waitFor(() => finishedRuns(fresh.id, 3), 'crash, replay, retry', () => log);

    assert.match(readFileSync(abortLog, 'utf8'), new RegExp(`chat\\.abort .*${crashedKey}`),
      'crash recovery aborts the session the crashed run recorded');
    assert.deepEqual([replay.status, retry.status], ['error', 'ok']);
    assert.deepEqual([replay.retry_of, retry.retry_of], [crashed.id, replay.id]);
    assert.deepEqual([replay.session_key, retry.session_key], [crashedKey, crashedKey]);

    const second = await runNow(fresh.id, 4);
    const third = await runNow(fresh.id, 5);
    assert.equal(second.session_key, `agent:main:scheduler:${fresh.id}:run:${second.id}`);
    assert.equal(third.session_key, `agent:main:scheduler:${fresh.id}:run:${third.id}`);

    // A job without the option keeps one session.
    const stableKey = `agent:main:scheduler:${stable.id}`;
    assert.equal((await runNow(stable.id, 1)).session_key, stableKey);
    assert.equal((await runNow(stable.id, 2)).session_key, stableKey);

    // Late in a retry chain: its oldest runs are pruned and the option is
    // turned off while the next retry waits.
    const { first, last } = retryChain(fresh.id, 4);
    const waiting = enqueueRetry(fresh.id, last.id);
    pruneRuns(1);
    updateJob(fresh.id, { fresh_session: false });
    db.prepare("UPDATE job_dispatch_queue SET scheduled_for = datetime('now', '-1 second') WHERE id = ?").run(waiting.id);
    const late = await waitFor(() => db.prepare(
      'SELECT * FROM runs WHERE dispatch_queue_id = ? AND finished_at IS NOT NULL',
    ).get(waiting.id), 'the late retry', () => log);
    assert.equal(late.session_key, runKey(fresh.id, first.id), 'the late retry continues its conversation');
    // The next occurrence follows the current setting.
    const nextDispatch = enqueueDispatch(fresh.id, { kind: 'manual' });
    const next = await waitFor(() => db.prepare(
      'SELECT * FROM runs WHERE dispatch_queue_id = ? AND finished_at IS NOT NULL',
    ).get(nextDispatch.id), 'the run after the late retry', () => log);
    assert.equal(next.session_key, `agent:main:scheduler:${fresh.id}`);

    assert.deepEqual(turns,
      [crashedKey, crashedKey, second.session_key, third.session_key, stableKey, stableKey,
        late.session_key, next.session_key],
      'the Gateway was sent the recorded session for every turn');
  } finally {
    if (child.exitCode == null && child.signalCode == null) child.kill('SIGTERM');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(killTimer);
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
});

// -- Key derivation edges -----------------------------------------------------

test('a retry keeps its session when older runs of the chain were pruned', () => {
  const job = { id: 'job-1', fresh_session: 1 };
  const rows = { third: { id: 'third', retry_of: 'second' }, second: { id: 'second', retry_of: 'first' } };
  assert.equal(resolveJobSessionKey(job, rows.third, id => rows[id]), 'scheduler:job-1:run:first');
  // A corrupt cycle must end, not hang the dispatcher.
  const cycle = { a: { id: 'a', retry_of: 'b' }, b: { id: 'b', retry_of: 'a' } };
  assert.equal(resolveJobSessionKey(job, cycle.a, id => cycle[id]), 'scheduler:job-1:run:b');
});

// The key a retry of `runId` would use, with the agent prefix the dispatcher adds.
function retryKey(jobId, runId) {
  const job = getJob(jobId);
  const key = resolveJobSessionKey(job, createRun(jobId, { retry_of: runId }), getRun);
  return key.startsWith('agent:') ? key : `agent:${job.agent_id ?? 'main'}:${key}`;
}

test('pruning keeps the run a queued retry repeats until that retry is done', async () => {
  const db = await openDb(':memory:');
  const job = agentJob({ fresh_session: true });
  const { first, last } = retryChain(job.id, 4);
  const dispatch = enqueueRetry(job.id, last.id);
  for (const status of ['pending', 'claimed', 'awaiting_approval']) {
    db.prepare('UPDATE job_dispatch_queue SET status = ? WHERE id = ?').run(status, dispatch.id);
    pruneRuns(0);
    assert.deepEqual(db.prepare('SELECT id FROM runs').all(), [{ id: last.id }], status);
    assert.equal(db.prepare('SELECT retry_of_run_id AS id FROM job_dispatch_queue').get().id, last.id);
  }
  assert.equal(resolveJobSessionKey(job, { id: 'retry', retry_of: last.id }, getRun), runKey(job.id, first.id));
  db.prepare("UPDATE job_dispatch_queue SET status = 'done' WHERE id = ?").run(dispatch.id);
  pruneRuns(0);
  assert.equal(getRun(last.id), undefined);
});

test('settings changed while a retry waits apply from the next run', async () => {
  await openDb(':memory:');
  const job = agentJob({ fresh_session: true });
  const { first, last } = retryChain(job.id, 2);
  updateJob(job.id, { fresh_session: false });
  assert.equal(retryKey(job.id, last.id), runKey(job.id, first.id), 'turned off');
  updateJob(job.id, { preferred_session_key: 'my-key' });
  assert.equal(retryKey(job.id, last.id), runKey(job.id, first.id), 'pinned to another session');
  assert.equal(retryKey(job.id, null), 'agent:main:my-key', 'a new occurrence uses the pin');

  const turnedOn = agentJob({ name: 'Turned on' });
  const stableKey = `agent:main:scheduler:${turnedOn.id}`;
  const stableRun = retryChain(turnedOn.id, 1, stableKey).last;
  updateJob(turnedOn.id, { fresh_session: true });
  assert.equal(retryKey(turnedOn.id, stableRun.id), stableKey, 'turned on');

  // Another agent cannot use the recorded session.
  updateJob(turnedOn.id, { agent_id: 'ops' });
  assert.equal(retryKey(turnedOn.id, stableRun.id), runKey(turnedOn.id, stableRun.id, 'ops'));
});

test('a retry of a job that never used fresh_session follows the current settings', async () => {
  await openDb(':memory:');
  const job = agentJob();
  const { last } = retryChain(job.id, 1, `agent:main:scheduler:${job.id}`);
  updateJob(job.id, { preferred_session_key: 'my-key' });
  assert.equal(retryKey(job.id, last.id), 'agent:main:my-key');
});

// -- Contradictory settings ---------------------------------------------------

test('fresh_session is refused on main, shell and watchdog jobs and with a pinned session', async () => {
  await openDb(':memory:');
  const notIsolated = /only supported for isolated agent jobs/;
  const pinned = /cannot be combined with preferred_session_key/;
  const on = { ...spec, fresh_session: true };
  const main = { session_target: 'main', payload_kind: 'systemEvent' };
  const shell = { session_target: 'shell', payload_kind: 'shellCommand' };
  assert.throws(() => validateJobSpec({ ...on, ...main }), notIsolated);
  assert.throws(() => validateJobSpec({ ...on, ...shell }), notIsolated);
  assert.throws(() => validateJobSpec({ ...on, preferred_session_key: 'my-key' }), pinned);
  assert.throws(() => validateJobSpec({ ...on, fresh_session: 'false' }), /must be true, false, or null/);

  // One field at a time must not reach the same combination.
  const job = agentJob({ fresh_session: true });
  assert.throws(() => updateJob(job.id, main), notIsolated);
  assert.throws(() => updateJob(job.id, shell), notIsolated);
  assert.throws(() => updateJob(job.id, { job_type: 'watchdog' }), notIsolated);
  assert.throws(() => updateJob(job.id, { preferred_session_key: 'my-key' }), pinned);
  const pinnedJob = agentJob({ preferred_session_key: 'my-key' });
  assert.throws(() => updateJob(pinnedJob.id, { fresh_session: true }), pinned);
  assert.equal(updateJob(pinnedJob.id, { fresh_session: true, preferred_session_key: null }).fresh_session, 1);
});

test('a contradictory row left by an older release still accepts dispatcher bookkeeping', async () => {
  const db = await openDb(':memory:');
  const job = agentJob({ fresh_session: true });
  db.prepare("UPDATE jobs SET preferred_session_key = 'my-key' WHERE id = ?").run(job.id);
  assert.equal(updateJob(job.id, { next_run_at: '2030-01-01 00:00:00' }).next_run_at, '2030-01-01 00:00:00');
  const run = createRun(job.id);
  assert.equal(resolveJobSessionKey(getJob(job.id), run, getRun), 'my-key', 'the explicit pin wins');
});

test('handoff v4 jobs cannot use fresh_session', async () => {
  await openDb(':memory:');
  const refused = error => error.code === 'HANDOFF_V4_FRESH_SESSION_UNSUPPORTED';
  const fixture = JSON.parse(readFileSync(v4FixturePath, 'utf8'));
  assert.throws(() => validateJobSpec({ ...fixture, fresh_session: true }), refused);
  const job = createJob(fixture);
  assert.throws(() => updateJob(job.id, { fresh_session: true }), refused);
  assert.equal(updateJob(job.id, { fresh_session: null }).fresh_session, null, 'clearing is allowed');
});

// -- Storage ------------------------------------------------------------------

test('an existing v31 database gains the column, and only turning it on rebinds approvals', async () => {
  let db = await openFile('existing-v31');
  const job = agentJob({ approval_required: true });
  db.exec('ALTER TABLE jobs DROP COLUMN fresh_session');
  const legacyHash = approvalBindingHashForDb(db, getJob(job.id));

  db = await openFile('existing-v31');
  assert.equal(getJob(job.id).fresh_session, null, 'existing jobs keep their stable session');
  assert.equal(db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version, 31);
  assert.equal(migrateConsolidate(), false, 'the upgraded database needs no further migration');
  assert.equal(approvalBindingHashForDb(db, getJob(job.id)), legacyHash);

  updateJob(job.id, { fresh_session: true });
  assert.notEqual(approvalBindingHashForDb(db, getJob(job.id)), legacyHash);
  assert.equal(updateJob(job.id, { fresh_session: false }).fresh_session, null);
  assert.equal(approvalBindingHashForDb(db, getJob(job.id)), legacyHash);
});

test('CLI: jobs add and jobs update turn fresh_session on and off', () => {
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [join(root, 'cli.js'), ...args, '--json'], {
      cwd: root,
      env: { ...process.env, SCHEDULER_DB: join(tmpRoot, 'cli.db') },
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(cli('schema', 'jobs').fields.fresh_session.type, 'boolean');
  const { job } = cli('jobs', 'add', JSON.stringify({ ...spec, fresh_session: true }));
  assert.equal(job.fresh_session, 1);
  assert.equal(cli('jobs', 'update', job.id, '{"fresh_session":false}').job.fresh_session, null);
});
