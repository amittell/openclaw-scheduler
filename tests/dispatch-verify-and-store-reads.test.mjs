import './isolate-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';

import { runVerifyCommand } from '../dispatch/verify-cmd.mjs';
import {
  readLastNonEmptyLines,
  readOpenClawSessionStore,
  readOpenClawTranscriptTail,
} from '../dispatch/session-store.mjs';

const REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const posixOnly = { skip: process.platform === 'win32' ? 'process groups are POSIX-only' : false };

function makeRoot(t, name) {
  const root = mkdtempSync(join(tmpdir(), `dispatch-verify-store-${name}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function processGone(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return true;
  }
  // A killed orphan can stay a zombie until init reaps it.
  try {
    return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return true;
  }
}

async function waitUntilGone(pid, ms = 5000) {
  const deadline = Date.now() + ms;
  while (!processGone(pid) && Date.now() < deadline) await delay(50);
  return processGone(pid);
}

async function waitForFile(path, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!existsSync(path) && Date.now() < deadline) await delay(25);
  await delay(50);
  return existsSync(path);
}

// -- review D6: verify-cmd timeout kills the whole process group -------------

test('verify-cmd reports success and failure like before', posixOnly, () => {
  assert.equal(runVerifyCommand('true').ok, true);
  const failed = runVerifyCommand('echo boom >&2; exit 3');
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 3);
  assert.equal(failed.timedOut, false);
  assert.match(failed.stderr, /boom/);
});

test('a verify-cmd timeout kills its grandchildren too', { ...posixOnly, timeout: 30_000 }, async (t) => {
  const root = makeRoot(t, 'timeout');
  const pidFile = join(root, 'grandchild.pid');
  const result = runVerifyCommand(`sleep 30 & echo $! > '${pidFile}'; wait`, { timeoutMs: 500, graceMs: 200 });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.match(result.stderr, /timed out after 500ms/);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(await waitUntilGone(pid), true, 'the backgrounded grandchild must not outlive the timeout');
});

test('a background grandchild holding stderr does not stall a passing verify-cmd', { ...posixOnly, timeout: 30_000 }, () => {
  const started = Date.now();
  const result = runVerifyCommand('(sleep 5 >&2 &); echo checked >&2; exit 0', { timeoutMs: 10_000 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.ok(Date.now() - started < 4000, 'returns when the shell exits');
});

test('background work left by a verify-cmd that exits in time is killed', { ...posixOnly, timeout: 30_000 }, async (t) => {
  const root = makeRoot(t, 'leftover');
  const pidFile = join(root, 'grandchild.pid');
  const started = Date.now();
  const result = runVerifyCommand(`sleep 30 & echo $! > '${pidFile}'; exit 0`, { timeoutMs: 500, graceMs: 200 });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.timedOut, false);
  assert.ok(Date.now() - started < 4000, 'a passing check still returns promptly');
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(await waitUntilGone(pid), true, 'the backgrounded sleep must not outlive the check');
});

test('signalling the watcher\'s process group also stops the verify-cmd group', { ...posixOnly, timeout: 30_000 }, async (t) => {
  const root = makeRoot(t, 'cancel');
  const pidFile = join(root, 'grandchild.pid');
  const moduleUrl = pathToFileURL(join(REPO_DIR, 'dispatch', 'verify-cmd.mjs')).href;
  // Stands in for the watcher: its own process group, like a scheduler shell job.
  const watcher = spawn(process.execPath, [
    '--input-type=module', '-e',
    `import { runVerifyCommand } from ${JSON.stringify(moduleUrl)}; runVerifyCommand(process.argv[1], { timeoutMs: 60000 });`,
    `sleep 30 & echo $! > '${pidFile}'; wait`,
  ], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-watcher.pid, 'SIGKILL'); } catch {} });
  assert.equal(await waitForFile(pidFile), true);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  // What the scheduler does on cancel/timeout: SIGTERM to the job's group.
  process.kill(-watcher.pid, 'SIGTERM');
  assert.equal(await waitUntilGone(pid), true, 'the verify-cmd group is killed with the watcher');
});

test('a timed-out verify-cmd gives SIGTERM handlers the grace period after the shell exits', { ...posixOnly, timeout: 30_000 }, (t) => {
  const root = makeRoot(t, 'grace');
  const ready = join(root, 'ready');
  const cleaned = join(root, 'cleaned');
  const script = join(root, 'cleanup.cjs');
  // Takes 400ms to clean up after SIGTERM; the shell itself dies on SIGTERM
  // at once, so only the grace period lets this finish.
  writeFileSync(script, [
    "const { writeFileSync } = require('node:fs');",
    'const [ready, cleaned] = process.argv.slice(2);',
    "process.on('SIGTERM', () => setTimeout(() => { writeFileSync(cleaned, 'ok'); process.exit(0); }, 400));",
    "writeFileSync(ready, 'ok');",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  const started = Date.now();
  const result = runVerifyCommand(
    `'${process.execPath}' '${script}' '${ready}' '${cleaned}' & wait`,
    { timeoutMs: 1500, graceMs: 8000 },
  );
  const elapsed = Date.now() - started;
  assert.equal(existsSync(ready), true, 'the grandchild was running before the deadline');
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(existsSync(cleaned), true, 'the grandchild finished its SIGTERM cleanup before any SIGKILL');
  // Generous: an orphan stays in the group as a zombie until init reaps it.
  assert.ok(elapsed < 1500 + 6000, `returns once the group is empty, not at the end of the grace period (${elapsed}ms)`);
});

test('a timed-out verify-cmd grandchild that ignores SIGTERM is killed when the grace period ends', { ...posixOnly, timeout: 30_000 }, async (t) => {
  const root = makeRoot(t, 'grace-kill');
  const pidFile = join(root, 'grandchild.pid');
  const started = Date.now();
  const result = runVerifyCommand(
    `(trap '' TERM; exec sleep 30) & echo $! > '${pidFile}'; wait`,
    { timeoutMs: 500, graceMs: 700 },
  );
  const elapsed = Date.now() - started;
  assert.equal(result.timedOut, true);
  assert.ok(elapsed >= 500 + 600, `SIGKILL waits for the grace period (${elapsed}ms)`);
  const pid = Number(readFileSync(pidFile, 'utf8'));
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(await waitUntilGone(pid), true, 'the SIGTERM-ignoring grandchild must not outlive the grace period');
});

// -- review D7: keyed session read and bounded transcript tail ---------------

const KEY_A = 'agent:main:subagent:11111111-2222-4333-8444-555555555555';
const KEY_B = 'agent:main:subagent:66666666-7777-4888-9999-aaaaaaaaaaaa';

function seedSqliteStore(stateDir) {
  const agentDir = join(stateDir, 'agents', 'main', 'agent');
  mkdirSync(agentDir, { recursive: true });
  const db = new Database(join(agentDir, 'openclaw-agent.sqlite'));
  try {
    db.exec(`
      CREATE TABLE session_nodes (
        session_key TEXT PRIMARY KEY,
        current_session_id TEXT,
        entry_json TEXT,
        updated_at INTEGER,
        status TEXT
      );
    `);
    const insert = db.prepare(`
      INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at, status)
      VALUES (?, ?, ?, ?, ?)
    `);
    insert.run(KEY_A, 'aaaaaaaa-0000-4000-8000-000000000001', JSON.stringify({ totalTokens: 10 }), 1000, 'running');
    insert.run(KEY_B, 'bbbbbbbb-0000-4000-8000-000000000002', JSON.stringify({ totalTokens: 20 }), 2000, 'done');
  } finally {
    db.close();
  }
}

test('a keyed session-store read returns only that session', (t) => {
  const root = makeRoot(t, 'keyed');
  const stateDir = join(root, 'state');
  seedSqliteStore(stateDir);
  const options = { env: { OPENCLAW_STATE_DIR: stateDir }, homeDir: root };

  const full = readOpenClawSessionStore('main', options);
  assert.equal(full.source, 'sqlite');
  assert.deepEqual(Object.keys(full.entries).sort(), [KEY_A, KEY_B]);

  const keyed = readOpenClawSessionStore('main', { ...options, sessionKey: KEY_B });
  assert.equal(keyed.source, 'sqlite');
  assert.deepEqual(Object.keys(keyed.entries), [KEY_B]);
  assert.deepEqual(keyed.entries[KEY_B], full.entries[KEY_B]);

  const missing = readOpenClawSessionStore('main', {
    ...options, sessionKey: 'agent:main:subagent:00000000-0000-4000-8000-000000000000',
  });
  assert.equal(missing.source, 'sqlite');
  assert.deepEqual(Object.keys(missing.entries), []);

  assert.throws(() => readOpenClawSessionStore('main', { ...options, sessionKey: '../escape' }));
});

test('the bounded tail read matches a whole-file read', (t) => {
  const root = makeRoot(t, 'tail');
  const path = join(root, 'transcript.jsonl');
  const contents = [
    '',
    '\n\n',
    'only',
    'a\nb\n\n c \n',
    'héllo wörld ✓\n'.repeat(500),
    Array.from({ length: 400 }, (_, i) => `${'x'.repeat(i % 41)}${i}`).join('\n') + '\n',
  ];
  for (const content of contents) {
    writeFileSync(path, content);
    for (const limit of [1, 2, 7, 200, 5000]) {
      for (const initialChunkBytes of [1, 5, 64, 65536]) {
        const expected = content.split('\n').filter((line) => line.trim()).slice(-limit);
        assert.deepEqual(readLastNonEmptyLines(path, limit, { initialChunkBytes }), expected,
          JSON.stringify({ head: content.slice(0, 12), limit, initialChunkBytes }));
      }
    }
  }
});

test('legacy JSONL transcript tails still return the newest events', (t) => {
  const root = makeRoot(t, 'jsonl');
  const stateDir = join(root, 'state');
  const sessionsDir = join(stateDir, 'agents', 'main', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const sessionId = 'cccccccc-0000-4000-8000-000000000003';
  const lines = Array.from({ length: 3000 }, (_, i) => JSON.stringify({ role: 'assistant', seq: i, pad: 'p'.repeat(200) }));
  writeFileSync(join(sessionsDir, `${sessionId}.jsonl`), `${lines.join('\n')}\nnot json\n`);
  const options = { env: { OPENCLAW_STATE_DIR: stateDir }, homeDir: root };

  const one = readOpenClawTranscriptTail('main', sessionId, { ...options, limit: 1 });
  assert.equal(one.source, 'legacy-jsonl');
  assert.deepEqual(one.events, [], 'the last line is not JSON and is skipped, as before');

  const tail = readOpenClawTranscriptTail('main', sessionId, { ...options, limit: 3 });
  assert.deepEqual(tail.events.map((event) => event.seq), [2998, 2999]);
  assert.equal(typeof tail.updatedAtMs, 'number');
});

// -- review D11: the unused deliver-watcher.sh is gone ----------------------

test('deliver-watcher.sh is not shipped or documented, and every shipped dispatch file exists', () => {
  const pkg = JSON.parse(readFileSync(join(REPO_DIR, 'package.json'), 'utf8'));
  assert.equal(pkg.files.includes('dispatch/deliver-watcher.sh'), false);
  assert.equal(existsSync(join(REPO_DIR, 'dispatch', 'deliver-watcher.sh')), false);
  for (const entry of pkg.files.filter((file) => file.startsWith('dispatch/'))) {
    assert.ok(existsSync(join(REPO_DIR, entry)), `package.json files lists missing ${entry}`);
  }
  assert.ok(pkg.files.includes('dispatch/verify-cmd.mjs'));
  const readme = readFileSync(join(REPO_DIR, 'dispatch', 'README.md'), 'utf8');
  assert.doesNotMatch(readme, /deliver-watcher\.sh/);
  assert.match(readme, /watcher\.mjs --label <label> --once/);
});
