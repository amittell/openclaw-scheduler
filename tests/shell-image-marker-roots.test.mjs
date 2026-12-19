import './isolate-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
// The checkout lives outside the temp directories on CI runners and dev
// machines, so a real file in it stands in for ~/.ssh or a config file.
const outsideFile = join(repoRoot, 'package.json');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'image-marker-roots-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifactsDir = join(root, 'artifacts');
  mkdirSync(join(artifactsDir, 'images'), { recursive: true });
  mkdirSync(join(artifactsDir, 'runs', 'run-1'), { recursive: true });
  const chart = join(root, 'chart.png');
  writeFileSync(chart, 'png');
  const artifactImage = join(artifactsDir, 'images', 'plot.png');
  writeFileSync(artifactImage, 'png');
  const runOutput = join(artifactsDir, 'runs', 'run-1', 'stdout.txt');
  writeFileSync(runOutput, 'another run\'s output');
  return { root, artifactsDir, chart, artifactImage, runOutput };
}

test('attachment roots accept temp and artifact files and refuse everything else', (t) => {
  const f = fixture(t);
  const roots = resolveAttachmentRoots({ artifactsDir: f.artifactsDir, env: {} });

  assert.deepEqual(checkAttachmentPath(f.chart, roots), { ok: true });
  assert.deepEqual(checkAttachmentPath(f.artifactImage, roots), { ok: true });
  // A file the job has not written yet (staging reports it later) is allowed
  // when its directory is under a root.
  assert.deepEqual(checkAttachmentPath(join(f.root, 'later.png'), roots), { ok: true });

  assert.equal(checkAttachmentPath(outsideFile, roots).ok, false);
  assert.equal(checkAttachmentPath('/etc/passwd', roots).ok, false);
  assert.equal(checkAttachmentPath(`${f.root}/../../../../../../etc/passwd`, roots).ok, false);
  assert.equal(checkAttachmentPath(f.runOutput, roots).ok, false, 'scheduler run output is not attachable');
  assert.equal(checkAttachmentPath(join(f.root, 'missing-dir', 'x.png'), roots).ok, false);
  assert.equal(checkAttachmentPath('relative/chart.png', roots).ok, false);
  assert.equal(checkAttachmentPath(tmpdir(), roots).ok, false, 'a root itself is not a file');
});

test('a symbolic link under a root cannot point outside it', (t) => {
  const f = fixture(t);
  const roots = resolveAttachmentRoots({ artifactsDir: f.artifactsDir, env: {} });
  const fileLink = join(f.root, 'innocent.png');
  symlinkSync(outsideFile, fileLink);
  const dirLink = join(f.root, 'repo');
  symlinkSync(repoRoot, dirLink);

  assert.equal(checkAttachmentPath(fileLink, roots).ok, false);
  assert.equal(checkAttachmentPath(join(dirLink, 'package.json'), roots).ok, false);
});

test('operators can add attachment roots', (t) => {
  const f = fixture(t);
  const env = { [ATTACHMENT_ROOTS_ENV]: ['relative-ignored', repoRoot, '/'].join(delimiter) };
  const roots = resolveAttachmentRoots({ artifactsDir: f.artifactsDir, env });
  assert.deepEqual(checkAttachmentPath(outsideFile, roots), { ok: true });
  // The filesystem root is never accepted as an attachment root.
  assert.equal(checkAttachmentPath('/etc/passwd', roots).ok, false);
});

test('normalizeShellResult attaches only marker paths under a root and strips every marker', (t) => {
  const f = fixture(t);
  const stdout = [
    'report line',
    `[IMAGE:${f.chart}]`,
    `[IMAGE:${outsideFile}]`,
    '[IMAGE:/etc/passwd]',
    'last line',
  ].join('\n');
  const result = normalizeShellResult({ stdout, stderr: '' }, {
    runId: 'marker-run',
    artifactsDir: f.artifactsDir,
    attachmentRoots: resolveAttachmentRoots({ artifactsDir: f.artifactsDir, env: {} }),
  });
  assert.deepEqual(result.imageAttachments, [f.chart]);
  assert.deepEqual(result.skippedAttachments.map(entry => entry.path), [outsideFile, '/etc/passwd']);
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
      return { stdout: `done\n[IMAGE:${f.chart}]\n[IMAGE:${outsideFile}]\n`, stderr: '', exitCode: 0 };
    },
    normalizeShellResult: (shellExec, opts) => normalizeShellResult(shellExec, {
      ...opts,
      artifactsDir: f.artifactsDir,
    }),
    log: (level, message, meta) => logs.push({ level, message, meta }),
  });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.imageAttachments, [f.chart]);
  const skipped = logs.filter(entry => /Skipped \[IMAGE:\] attachment/.test(entry.message));
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].level, 'warn');
  assert.equal(skipped[0].meta.path, outsideFile);
});
