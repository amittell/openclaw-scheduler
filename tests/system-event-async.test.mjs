import './isolate-environment.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

import { sendSystemEvent } from '../gateway.js';

// Review High #4 / L5: sendSystemEvent ran `openclaw system event` through
// execFileSync on the dispatcher thread, so a slow CLI stalled lease renewal,
// run heartbeats and cancellation polling. These tests run a stub `openclaw`
// (ahead of the isolation guard on PATH) and check that the event loop keeps
// ticking while the CLI runs, and that results and errors keep their shape.

const root = mkdtempSync(join(tmpdir(), 'system-event-async-'));
const originalPath = process.env.PATH;

after(() => {
  process.env.PATH = originalPath;
  rmSync(root, { recursive: true, force: true });
});

let stubCount = 0;
function useStubCli(body) {
  stubCount += 1;
  const binDir = join(root, `bin-${stubCount}`);
  mkdirSync(binDir, { recursive: true });
  writeFileSync(join(binDir, 'openclaw'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  process.env.PATH = `${binDir}${delimiter}${originalPath}`;
  return binDir;
}

test('sendSystemEvent does not block the event loop while the CLI runs', async () => {
  const argsFile = join(root, 'args-async.txt');
  useStubCli([
    `printf '%s\\n' "$@" > '${argsFile}'`,
    'sleep 1',
    'echo "doctor: config looks fine"',
    'echo \'{"ok":true,"eventId":"evt-1"}\'',
  ].join('\n'));

  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 25);
  try {
    const pending = sendSystemEvent('hello main session', 'now');
    let settled = false;
    pending.then(() => { settled = true; }, () => { settled = true; });
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.equal(settled, false, 'the call is still in flight while the CLI sleeps');
    const ticksWhileRunning = ticks;
    assert.ok(ticksWhileRunning >= 3, `timers fired while the CLI ran (got ${ticksWhileRunning})`);

    const result = await pending;
    assert.deepEqual(result, { ok: true, eventId: 'evt-1' }, 'non-JSON prefix is still stripped');
    assert.ok(ticks >= 20, `the loop kept ticking for the whole CLI call (got ${ticks})`);
  } finally {
    clearInterval(timer);
  }

  assert.deepEqual(
    readFileSync(argsFile, 'utf8').trim().split('\n'),
    ['system', 'event', '--text', 'hello main session', '--mode', 'now', '--json'],
  );
});

test('sendSystemEvent passes queue mode through and rejects an invalid mode', async () => {
  const argsFile = join(root, 'args-queue.txt');
  useStubCli([
    `printf '%s\\n' "$@" > '${argsFile}'`,
    'echo \'{"ok":true}\'',
  ].join('\n'));

  assert.deepEqual(await sendSystemEvent('queued text', 'queue'), { ok: true });
  assert.deepEqual(
    readFileSync(argsFile, 'utf8').trim().split('\n'),
    ['system', 'event', '--text', 'queued text', '--mode', 'queue', '--json'],
  );

  await assert.rejects(sendSystemEvent('x', 'later'), /Invalid mode 'later': must be one of now, queue/);
});

test('a failing CLI rejects with "system event failed" and keeps the cause', async () => {
  useStubCli('echo "gateway unreachable" >&2\nexit 3');

  await assert.rejects(sendSystemEvent('will fail'), (err) => {
    assert.match(err.message, /^system event failed: /);
    assert.match(err.message, /gateway unreachable/);
    assert.ok(err.cause, 'the original error is kept as cause');
    assert.equal(err.cause.code, 3);
    return true;
  });
});

test('unparseable CLI output rejects with "system event failed"', async () => {
  useStubCli('echo "not json at all"');

  await assert.rejects(sendSystemEvent('bad output'), (err) => {
    assert.match(err.message, /^system event failed: /);
    assert.ok(err.cause instanceof SyntaxError);
    return true;
  });
});

test('a hung CLI is killed at the timeout and rejects', async () => {
  useStubCli('exec sleep 30');

  const started = Date.now();
  await assert.rejects(sendSystemEvent('hangs', 'now', { timeoutMs: 300 }), (err) => {
    assert.match(err.message, /^system event failed: /);
    assert.equal(err.cause?.killed, true, 'the CLI process was killed');
    return true;
  });
  assert.ok(Date.now() - started < 10_000, 'the timeout bounds the call');
});
