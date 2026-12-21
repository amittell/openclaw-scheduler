/**
 * Run a label's verify-cmd with a hard deadline that covers its whole process
 * tree.
 *
 * execSync(cmd, { shell: true, timeout }) signals only the direct /bin/sh
 * child on timeout; grandchildren such as `npm test` or `pytest` keep running
 * after the watcher exits. Here a small runner process starts the shell in its
 * own process group and, on timeout, kills the whole group. The runner stays
 * in the watcher's process group, so a scheduler cancel/timeout that signals
 * the watcher's group also reaches the runner, which then kills the verify
 * group before exiting. Work the shell left running in the background when it
 * exited is killed too: once the runner exits nothing would bound it.
 *
 * On timeout the group gets SIGTERM and then the whole grace period to clean
 * up, even if the shell itself dies at once; SIGKILL follows only when the
 * grace period ends with something still running.
 */

import { spawnSync } from 'node:child_process';

export const VERIFY_TIMEOUT_EXIT_CODE = 124;
const DEFAULT_TIMEOUT_MS = 60_000;
const KILL_GRACE_MS = 2_000;
const STDERR_TAIL_BYTES = 64 * 1024;

// CommonJS source for `node -e`. argv: [node, timeoutMs, graceMs, command].
const RUNNER_SOURCE = String.raw`
const { spawn } = require('node:child_process');
const { writeSync } = require('node:fs');
const timeoutMs = Number(process.argv[1]);
const graceMs = Number(process.argv[2]);
const command = process.argv[3];
const stderrLimit = ${STDERR_TAIL_BYTES};
const posix = process.platform !== 'win32';
let stderr = Buffer.alloc(0);
let timedOut = false;
let finished = false;
const child = spawn(command, {
  shell: true,
  detached: posix,
  stdio: ['ignore', 'ignore', 'pipe'],
  windowsHide: true,
});
function signalTree(signal) {
  try {
    if (posix) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {}
}
function finish(code) {
  if (finished) return;
  finished = true;
  // Nothing outlives the runner: background work the shell left behind would
  // otherwise run unbounded, with no deadline and no cancel handler.
  signalTree('SIGKILL');
  if (stderr.length) {
    try { writeSync(2, stderr); } catch {}
  }
  if (timedOut) {
    try { writeSync(2, '\nverify-cmd timed out after ' + timeoutMs + 'ms; its process group was killed\n'); } catch {}
  }
  process.exit(code);
}
child.stderr.on('data', (chunk) => {
  stderr = Buffer.concat([stderr, chunk]);
  if (stderr.length > stderrLimit) stderr = stderr.subarray(stderr.length - stderrLimit);
});
child.on('error', (error) => {
  stderr = Buffer.concat([stderr, Buffer.from(String(error.message) + '\n')]);
  finish(127);
});
function groupGone() {
  if (!posix) return true;
  try {
    process.kill(-child.pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}
const timer = setTimeout(() => {
  timedOut = true;
  signalTree('SIGTERM');
  // Kept referenced: after the shell exits this is what ends the runner, so
  // grandchildren handling SIGTERM get the full grace period.
  setTimeout(() => finish(${VERIFY_TIMEOUT_EXIT_CODE}), graceMs);
}, timeoutMs);
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => {
    signalTree('SIGKILL');
    finish(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 })[signal]);
  });
}
child.on('exit', (code) => {
  if (timedOut) {
    // The SIGTERM above may have ended the shell before its grandchildren
    // finished cleaning up. Leave them the rest of the grace period (the
    // escalation timer then SIGKILLs and finishes), but return as soon as the
    // group is empty.
    const poll = setInterval(() => {
      if (groupGone()) finish(${VERIFY_TIMEOUT_EXIT_CODE});
    }, 50);
    poll.unref();
    if (groupGone()) finish(${VERIFY_TIMEOUT_EXIT_CODE});
    return;
  }
  clearTimeout(timer);
  // The shell is done before its deadline; stop anything it backgrounded
  // (SIGKILL in finish() follows for whatever ignores SIGTERM). The check's
  // result is unaffected.
  signalTree('SIGTERM');
  const status = code ?? 1;
  // A grandchild left in the background may hold the stderr pipe open: give
  // buffered output a moment, then report without waiting for it.
  child.stderr.once('close', () => finish(status));
  setTimeout(() => finish(status), 200);
});
`;

/**
 * Run `command` through the shell with a deadline for its entire process
 * group. Synchronous, like the execSync call it replaces.
 *
 * @returns {{ ok: boolean, status: number|null, timedOut: boolean, stderr: string, error: Error|null }}
 */
export function runVerifyCommand(command, { timeoutMs = DEFAULT_TIMEOUT_MS, graceMs = KILL_GRACE_MS, env, cwd } = {}) {
  const result = spawnSync(process.execPath, [
    '-e', RUNNER_SOURCE, '--', String(timeoutMs), String(graceMs), String(command),
  ], {
    encoding: 'utf8',
    stdio: ['ignore', 'ignore', 'pipe'],
    // Backstop only: the runner enforces the deadline itself.
    timeout: timeoutMs + graceMs + 10_000,
    killSignal: 'SIGKILL',
    maxBuffer: STDERR_TAIL_BYTES * 2,
    ...(env ? { env } : {}),
    ...(cwd ? { cwd } : {}),
  });
  const stderr = String(result.stderr ?? '');
  const timedOut = result.status === VERIFY_TIMEOUT_EXIT_CODE || Boolean(result.error && result.error.code === 'ETIMEDOUT');
  return {
    ok: result.status === 0 && !result.error,
    status: result.status,
    timedOut,
    stderr,
    error: result.error || null,
  };
}
