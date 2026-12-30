import './isolate-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// getActiveOriginFromSessions group-preference tiebreaker. Exercised through
// the CLI: write a sessions.json into a temp HOME, run `enqueue` with no
// explicit --origin/--deliver-to, and read the "auto-detected origin from
// active session: <origin>" line from stderr. Moved here from the former
// root-level test-origin-tiebreak.mjs and the matching test.js section.

const __dirname = dirname(fileURLToPath(import.meta.url));
const INDEX_PATH = join(resolve(__dirname, '..'), 'dispatch', 'index.mjs');

function runAutoDetect(sessions) {
  const tmpBase = mkdtempSync(join(tmpdir(), 'origin-tiebreak-'));
  try {
    const sessionsDir = join(tmpBase, '.openclaw', 'agents', 'main', 'sessions');
    const labelsPath = join(tmpBase, 'labels.json');
    const binDir = join(tmpBase, 'bin');
    const openclawPath = join(binDir, 'openclaw');
    const sessionKey = 'agent:main:subagent:origin-tiebreak';
    mkdirSync(sessionsDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(sessionsDir, 'sessions.json'), JSON.stringify({
      ...sessions,
      [sessionKey]: {
        sessionId: 'origin-tiebreak-session',
        startedAt: Date.now(),
        updatedAt: Date.now(),
      },
    }) + '\n');
    writeFileSync(labelsPath, JSON.stringify({}) + '\n');
    writeFileSync(openclawPath, [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2);',
      "const method = args[0] === 'gateway' && args[1] === 'call' ? args[2] : null;",
      "if (method === 'agent') {",
      "  process.stdout.write(JSON.stringify({ ok: true, runId: 'run-test' }));",
      '} else {',
      "  process.stdout.write('{}');",
      '}',
      '',
    ].join('\n'));
    chmodSync(openclawPath, 0o755);

    const run = spawnSync(
      process.execPath,
      [INDEX_PATH, 'enqueue',
        '--label', 'test-origin-tiebreak',
        '--message', 'ping',
        '--delivery-mode', 'none',
        '--timeout', '300',
        '--no-monitor',
        '--session-key', sessionKey,
      ],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          HOME: tmpBase,
          DISPATCH_STATE_DIR: dirname(labelsPath),
          DISPATCH_LABELS_PATH: labelsPath,
          PATH: `${binDir}${delimiter}${process.env.PATH || ''}`,
          OPENCLAW_GATEWAY_TOKEN: '',
        },
        timeout: 15_000,
      },
    );
    const match = /auto-detected origin from active session: ([^\n]+)/.exec(run.stderr || '');
    return match ? match[1].trim() : null;
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
}

const now = Date.now();
const recent1 = now - 30_000; // 30 s ago (more recent)
const recent2 = now - 60_000; // 60 s ago (older, but within 10 min)

const DIRECT_KEY = 'agent:main:telegram:direct:alex';
const GROUP_KEY = 'agent:main:telegram:group:-5240776892';
const DIRECT_TO = 'telegram:484946046';
const GROUP_TO = 'telegram:-5240776892';

test('only a direct session is active: returns the direct session', () => {
  const origin = runAutoDetect({
    [DIRECT_KEY]: { updatedAt: recent1, deliveryContext: { to: DIRECT_TO }, chatType: 'direct' },
  });
  assert.equal(origin, DIRECT_TO);
});

test('only a group session is active: returns the group session', () => {
  const origin = runAutoDetect({
    [GROUP_KEY]: { updatedAt: recent1, deliveryContext: { to: GROUP_TO }, chatType: 'group' },
  });
  assert.equal(origin, GROUP_TO);
});

test('group more recent than direct: returns the group', () => {
  const origin = runAutoDetect({
    [GROUP_KEY]: { updatedAt: recent1, deliveryContext: { to: GROUP_TO }, chatType: 'group' },
    [DIRECT_KEY]: { updatedAt: recent2, deliveryContext: { to: DIRECT_TO }, chatType: 'direct' },
  });
  assert.equal(origin, GROUP_TO);
});

test('direct more recent than group: still returns the group', () => {
  const origin = runAutoDetect({
    // The agent just replied in the DM; the group was the triggering context.
    [DIRECT_KEY]: { updatedAt: recent1, deliveryContext: { to: DIRECT_TO }, chatType: 'direct' },
    [GROUP_KEY]: { updatedAt: recent2, deliveryContext: { to: GROUP_TO }, chatType: 'group' },
  });
  assert.equal(origin, GROUP_TO);
});

test('no chatType field: chat type is inferred from the session key', () => {
  const origin = runAutoDetect({
    [DIRECT_KEY]: { updatedAt: recent1, deliveryContext: { to: DIRECT_TO } },
    [GROUP_KEY]: { updatedAt: recent2, deliveryContext: { to: GROUP_TO } },
  });
  assert.equal(origin, GROUP_TO);
});

test('no active main-agent sessions: nothing is auto-detected', () => {
  assert.equal(runAutoDetect({}), null);
});

test('only stale sessions (older than 10 minutes): nothing is auto-detected', () => {
  const stale = now - 11 * 60 * 1000;
  const origin = runAutoDetect({
    [GROUP_KEY]: { updatedAt: stale, deliveryContext: { to: GROUP_TO }, chatType: 'group' },
  });
  assert.equal(origin, null);
});
