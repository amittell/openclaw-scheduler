import './isolate-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import Database from 'better-sqlite3';

// `dispatch done` completion signal: post-office delivery path. Moved here
// from the former dispatch/test-done-postoffice.mjs, which no test runner
// executed.
//
//   1. Unregistered label -> marked done, no delivery (no deliverTo in config)
//   2. Unregistered label + config.deliverTo -> completion queued to messages
//   3. Registered label -> normal done path (no direct gateway invoke)
//   4. Missing --label -> non-zero exit

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_DIR = resolve(__dirname, '..');
const DISPATCH_INDEX = join(REPO_DIR, 'dispatch', 'index.mjs');
const SCHEMA_PATH = join(REPO_DIR, 'schema.sql');

/**
 * Run `dispatch done` and return { stdout, stderr, exitCode }. The child runs
 * asynchronously so an in-process mock gateway can still answer its requests.
 */
function runDone(flags, envOverrides = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [DISPATCH_INDEX, 'done', ...flags], {
      env: { ...process.env, ...envOverrides },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.on('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', code => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, exitCode: code ?? 1 });
    });
  });
}

function parseJsonOutput(stdout, stderr) {
  try {
    return JSON.parse(stdout.trim());
  } catch (error) {
    assert.fail(`dispatch done did not print JSON (${error.message}). stdout=${stdout} stderr=${stderr}`);
  }
}

function makeTempDir() {
  return mkdtempSync(join(tmpdir(), 'dispatch-done-postoffice-'));
}

function writeLabels(dir, data = {}) {
  writeFileSync(join(dir, 'labels.json'), JSON.stringify(data, null, 2));
}

function readLabels(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'labels.json'), 'utf-8'));
  } catch {
    return {};
  }
}

function writeConfig(dir, data = {}) {
  writeFileSync(join(dir, 'config.json'), JSON.stringify(data, null, 2));
}

function initSchedulerDb(dir) {
  const dbPath = join(dir, 'scheduler.db');
  const db = new Database(dbPath);
  try {
    db.exec(readFileSync(SCHEMA_PATH, 'utf-8'));
  } finally {
    db.close();
  }
  return dbPath;
}

function readDbRows(dbPath, sql, ...params) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.prepare(sql).all(...params);
  } finally {
    db.close();
  }
}

/** A mock gateway that records every request it receives. */
function startMockGateway() {
  const calls = [];
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        let parsed = body;
        try { parsed = JSON.parse(body); } catch { /* keep the raw body */ }
        calls.push({ url: req.url, body: parsed, headers: req.headers });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, result: { content: [{ type: 'text', text: '{"ok":true}' }] } }));
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolvePromise({
        url: `http://127.0.0.1:${port}`,
        calls,
        close: () => new Promise(r => server.close(r)),
      });
    });
  });
}

test('unregistered label without a configured deliverTo is marked done and not delivered', async () => {
  const tmpDir = makeTempDir();
  try {
    writeLabels(tmpDir, {});
    writeConfig(tmpDir, { name: 'test-dispatch' });

    const { stdout, stderr, exitCode } = await runDone(
      ['--label', 'unregistered-no-deliver', '--summary', 'test complete', '--checklist', '{"work_complete":true}'],
      {
        DISPATCH_STATE_DIR: tmpDir,
        DISPATCH_LABELS_PATH: join(tmpDir, 'labels.json'),
        DISPATCH_CONFIG_DIR: tmpDir,
        OPENCLAW_GATEWAY_TOKEN: 'fake-token',
      },
    );

    assert.equal(exitCode, 0, stderr);
    const result = parseJsonOutput(stdout, stderr);
    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.equal(readLabels(tmpDir)['unregistered-no-deliver']?.status, 'done');
    assert.ok(stderr.includes('no deliverTo'), 'warns that config has no deliverTo');
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('unregistered label with a configured deliverTo queues the completion to the post office', async () => {
  const tmpDir = makeTempDir();
  const gateway = await startMockGateway();
  try {
    const schedulerDb = initSchedulerDb(tmpDir);
    writeLabels(tmpDir, {});
    writeConfig(tmpDir, {
      name: 'test-dispatch',
      deliverTo: '1234567890',
      deliveryChannel: 'telegram',
    });

    const { stdout, stderr, exitCode } = await runDone(
      ['--label', 'unregistered-with-deliver', '--summary', 'agent finished work', '--checklist', '{"work_complete":true}'],
      {
        DISPATCH_STATE_DIR: tmpDir,
        DISPATCH_LABELS_PATH: join(tmpDir, 'labels.json'),
        DISPATCH_CONFIG_DIR: tmpDir,
        SCHEDULER_DB: schedulerDb,
        OPENCLAW_GATEWAY_TOKEN: 'test-gateway-token',
        OPENCLAW_GATEWAY_URL: gateway.url,
      },
    );

    assert.equal(exitCode, 0, stderr);
    const result = parseJsonOutput(stdout, stderr);
    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.equal(readLabels(tmpDir)['unregistered-with-deliver']?.status, 'done');
    assert.ok(!stderr.includes('no deliverTo'), 'no "no deliverTo" warning when deliverTo is set');
    assert.ok(!stderr.includes('completion not delivered'), 'no "completion not delivered" warning');

    const messages = readDbRows(
      schedulerDb,
      'SELECT subject, body, channel, delivery_to FROM messages WHERE subject = ? ORDER BY created_at DESC',
      'unregistered-with-deliver',
    );
    assert.equal(messages.length, 1, 'completion notification enqueued to the messages table');
    assert.ok(messages[0].body.includes('agent finished work'), 'queued completion keeps the authoritative summary');

    const debts = readDbRows(
      schedulerDb,
      'SELECT status, close_reason FROM completion_debts WHERE task_label = ?',
      'unregistered-with-deliver',
    );
    assert.equal(debts.length, 1);
    assert.equal(debts[0].status, 'closed', 'completion debt closed after visible delivery');
  } finally {
    await gateway.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('registered label queues the completion without a direct gateway invoke', async () => {
  const tmpDir = makeTempDir();
  const gateway = await startMockGateway();
  try {
    const schedulerDb = initSchedulerDb(tmpDir);
    // Backdate spawnedAt by 5 minutes to clear the premature-done guard.
    const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
    writeLabels(tmpDir, {
      'registered-label': {
        sessionKey: 'agent:main:subagent:test-uuid',
        runId: 'test-run-id',
        agent: 'main',
        status: 'running',
        spawnedAt: fiveMinAgo,
        updatedAt: fiveMinAgo,
        deliverTo: '1234567890',
        deliverChannel: 'telegram',
        deliveryMode: 'announce',
      },
    });
    writeConfig(tmpDir, {
      name: 'test-dispatch',
      deliverTo: '1234567890',
      deliveryChannel: 'telegram',
    });

    const { stdout, stderr, exitCode } = await runDone(
      ['--label', 'registered-label', '--summary', 'registered completed', '--checklist', '{"work_complete":true}'],
      {
        DISPATCH_STATE_DIR: tmpDir,
        DISPATCH_LABELS_PATH: join(tmpDir, 'labels.json'),
        DISPATCH_CONFIG_DIR: tmpDir,
        SCHEDULER_DB: schedulerDb,
        OPENCLAW_GATEWAY_TOKEN: 'test-gateway-token',
        OPENCLAW_GATEWAY_URL: gateway.url,
      },
    );

    assert.equal(exitCode, 0, stderr);
    const result = parseJsonOutput(stdout, stderr);
    assert.equal(result.ok, true);
    assert.equal(result.status, 'done');
    assert.equal(readLabels(tmpDir)['registered-label']?.status, 'done');

    await new Promise(r => setTimeout(r, 300));
    const invokeCalls = gateway.calls.filter(call => call.url === '/tools/invoke');
    assert.equal(invokeCalls.length, 0, 'gateway /tools/invoke is not called (post-office queue is used)');

    const messages = readDbRows(
      schedulerDb,
      'SELECT subject, body FROM messages WHERE subject = ? ORDER BY created_at DESC',
      'registered-label',
    );
    assert.equal(messages.length, 1, 'registered label enqueues the completion notification immediately');
    assert.ok(messages[0].body.includes('registered completed'), 'notification contains the summary');

    const debts = readDbRows(
      schedulerDb,
      'SELECT status, close_reason FROM completion_debts WHERE task_label = ?',
      'registered-label',
    );
    assert.equal(debts.length, 1);
    assert.equal(debts[0].status, 'closed', 'completion debt closed after enqueue');
    assert.ok(!stderr.includes('no session found for label'), 'no unregistered-label warning');
  } finally {
    await gateway.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('missing --label exits non-zero', async () => {
  const tmpDir = makeTempDir();
  try {
    writeLabels(tmpDir, {});
    writeConfig(tmpDir, {});

    const { exitCode } = await runDone(
      ['--summary', 'no label provided'],
      {
        DISPATCH_STATE_DIR: tmpDir,
        DISPATCH_LABELS_PATH: join(tmpDir, 'labels.json'),
        DISPATCH_CONFIG_DIR: tmpDir,
      },
    );

    assert.notEqual(exitCode, 0);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
