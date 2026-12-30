import './isolate-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, parse } from 'node:path';

import { executeShell } from '../dispatcher-strategies.js';
import {
  ATTACHMENT_ROOTS_ENV,
  checkAttachmentPath,
  normalizeShellResult,
  resolveAttachmentRoots,
} from '../shell-result.js';

// Review M6 / reviewer B M1: any shell stdout line [IMAGE:/abs/path] attached
// that file to the delivery, wherever it was. Markers are now honoured only
// for files under an attachment root.

// Fixture-scoped roots: the policy tests below must not depend on where the
// checkout or the temp directory lives. `outside/` stands in for ~/.ssh or a
// config directory: it is a sibling of the allowed directories.
function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'image-marker-roots-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const allowedDir = join(root, 'allowed');
  const artifactsDir = join(root, 'artifacts');
  const outsideDir = join(root, 'outside');
  mkdirSync(allowedDir, { recursive: true });
  mkdirSync(join(artifactsDir, 'images'), { recursive: true });
  mkdirSync(join(artifactsDir, 'runs', 'run-1'), { recursive: true });
  mkdirSync(outsideDir, { recursive: true });
  const chart = join(allowedDir, 'chart.png');
  writeFileSync(chart, 'png');
  const artifactImage = join(artifactsDir, 'images', 'plot.png');
  writeFileSync(artifactImage, 'png');
  const runOutput = join(artifactsDir, 'runs', 'run-1', 'stdout.txt');
  writeFileSync(runOutput, 'another run\'s output');
  const outsideFile = join(outsideDir, 'id_ed25519');
  writeFileSync(outsideFile, 'secret');
  const roots = {
    allowed: [allowedDir, artifactsDir],
    denied: [join(artifactsDir, 'runs'), join(artifactsDir, 'deliveries')],
  };
  return { root, allowedDir, artifactsDir, outsideDir, chart, artifactImage, runOutput, outsideFile, roots };
}

test('resolveAttachmentRoots uses temp and artifact directories and operator additions only', (t) => {
  const f = fixture(t);
  const defaults = resolveAttachmentRoots({ artifactsDir: f.artifactsDir, env: {} });
  assert.ok(defaults.allowed.includes(realpathSync(tmpdir())));
  assert.ok(defaults.allowed.includes(f.artifactsDir));
  assert.ok(defaults.denied.includes(join(f.artifactsDir, 'runs')));
  assert.ok(!defaults.allowed.includes(f.outsideDir));

  const env = { [ATTACHMENT_ROOTS_ENV]: ['relative-ignored', f.outsideDir, '/'].join(delimiter) };
  const extended = resolveAttachmentRoots({ artifactsDir: f.artifactsDir, env });
  assert.ok(extended.allowed.includes(f.outsideDir));
  assert.ok(!extended.allowed.some(path => parse(path).root === path), 'the filesystem root is never a root');
  assert.ok(!extended.allowed.some(path => path.endsWith('relative-ignored')));
});

test('attachment roots accept files under a root and refuse everything else', (t) => {
  const f = fixture(t);
  const { roots } = f;

  assert.deepEqual(checkAttachmentPath(f.chart, roots), { ok: true });
  assert.deepEqual(checkAttachmentPath(f.artifactImage, roots), { ok: true });
  // A file the job has not written yet (staging reports it later) is allowed
  // when its directory is under a root.
  assert.deepEqual(checkAttachmentPath(join(f.allowedDir, 'later.png'), roots), { ok: true });

  assert.equal(checkAttachmentPath(f.outsideFile, roots).ok, false);
  assert.equal(checkAttachmentPath(`${f.allowedDir}/../outside/id_ed25519`, roots).ok, false, '.. cannot escape a root');
  assert.equal(checkAttachmentPath(f.runOutput, roots).ok, false, 'scheduler run output is not attachable');
  assert.equal(checkAttachmentPath(join(f.allowedDir, 'missing-dir', 'x.png'), roots).ok, false);
  assert.equal(checkAttachmentPath('relative/chart.png', roots).ok, false);
  assert.equal(checkAttachmentPath(f.allowedDir, roots).ok, false, 'a root itself is not a file');
});

test('a symbolic link under a root cannot point outside it', (t) => {
  const f = fixture(t);
  const fileLink = join(f.allowedDir, 'innocent.png');
  symlinkSync(f.outsideFile, fileLink);
  const dirLink = join(f.allowedDir, 'keys');
  symlinkSync(f.outsideDir, dirLink);

  assert.equal(checkAttachmentPath(fileLink, f.roots).ok, false);
  assert.equal(checkAttachmentPath(join(dirLink, 'id_ed25519'), f.roots).ok, false);
});

test('normalizeShellResult attaches only marker paths under a root and strips every marker', (t) => {
  const f = fixture(t);
  const stdout = [
    'report line',
    `[IMAGE:${f.chart}]`,
    `[IMAGE:${f.outsideFile}]`,
    `[IMAGE:${f.runOutput}]`,
    'last line',
  ].join('\n');
  const result = normalizeShellResult({ stdout, stderr: '' }, {
    runId: 'marker-run',
    artifactsDir: f.artifactsDir,
    attachmentRoots: f.roots,
  });
  assert.deepEqual(result.imageAttachments, [f.chart]);
  assert.deepEqual(result.skippedAttachments.map(entry => entry.path), [f.outsideFile, f.runOutput]);
  assert.ok(result.skippedAttachments.every(entry => typeof entry.reason === 'string' && entry.reason));
  assert.equal(result.stdout, 'report line\n\nlast line');
  assert.doesNotMatch(result.deliveryText, /\[IMAGE:/);
});

test('executeShell logs a skipped marker and still completes the run', async (t) => {
  const f = fixture(t);
  const logs = [];
  const result = await executeShell({
    id: 'image-marker-job',
    name: 'image marker job',
    payload_message: 'ignored by test double',
    run_timeout_ms: 5_000,
    shell_env_policy: 'minimal',
    delivery_mode: 'announce-always',
  }, {
    run: { id: 'image-marker-job-run' },
    executionEnv: {},
  }, {
    async runShellCommand() {
      return { stdout: `done\n[IMAGE:${f.chart}]\n[IMAGE:${f.outsideFile}]\n`, stderr: '', exitCode: 0 };
    },
    normalizeShellResult: (shellExec, opts) => normalizeShellResult(shellExec, {
      ...opts,
      artifactsDir: f.artifactsDir,
      attachmentRoots: f.roots,
    }),
    log: (level, message, meta) => logs.push({ level, message, meta }),
  });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.imageAttachments, [f.chart]);
  const skipped = logs.filter(entry => /Skipped \[IMAGE:\] attachment/.test(entry.message));
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].level, 'warn');
  assert.equal(skipped[0].meta.path, f.outsideFile);
});
