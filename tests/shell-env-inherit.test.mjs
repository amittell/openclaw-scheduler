import './isolate-environment.mjs';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';

import { buildShellEnvironment as buildShellExecEnvironment, runShellCommand } from '../dispatcher-shell.js';
import { buildShellEnvironment as buildGovernedEnvironment } from '../governance.js';

// Secrets that governance strips from an inherited environment, plus one
// ordinary variable that a legacy inherit job may still rely on.
const SERVICE_ENV = {
  OPENCLAW_GATEWAY_TOKEN: 'gateway-token-must-not-leak',
  GH_TOKEN: 'gh-token-must-not-leak',
  AWS_SECRET_ACCESS_KEY: 'aws-secret-must-not-leak',
  SCHEDULER_TEST_SECRET: 'scheduler-key-must-not-leak',
  DISPATCH_TEST_SECRET: 'dispatch-key-must-not-leak',
  COORD_TEST_SECRET: 'coord-key-must-not-leak',
  LEGACY_JOB_SETTING: 'still-inherited',
};
const saved = {};

before(() => {
  for (const [key, value] of Object.entries(SERVICE_ENV)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
});

after(() => {
  for (const key of Object.keys(SERVICE_ENV)) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function parseEnv(stdout) {
  const env = {};
  for (const line of String(stdout).split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) env[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return env;
}

function assertNoServiceSecrets(env, label) {
  for (const key of Object.keys(SERVICE_ENV)) {
    if (key === 'LEGACY_JOB_SETTING') continue;
    assert.equal(env[key], undefined, `${label}: ${key} must not reach the shell`);
  }
}

test('inherit policy strips governance secrets from the dispatcher environment', () => {
  const env = buildShellExecEnvironment(null, 'inherit');
  assertNoServiceSecrets(env, 'buildShellEnvironment(inherit)');
  assert.equal(env.LEGACY_JOB_SETTING, 'still-inherited');
  assert.ok(env.PATH, 'PATH is still inherited');
});

test('an inherit job run end to end never sees the stripped secrets', async () => {
  const job = { session_target: 'shell', shell_env_policy: 'inherit' };
  const materialized = { TASK_SCOPED_TOKEN: 'materialized-on-purpose' };
  const governed = buildGovernedEnvironment(job, materialized);
  assertNoServiceSecrets(governed, 'governance env');

  const result = await runShellCommand('env', 10_000, governed, { envPolicy: 'inherit' });
  const childEnv = parseEnv(result.stdout);
  assertNoServiceSecrets(childEnv, 'child process');
  assert.equal(childEnv.LEGACY_JOB_SETTING, 'still-inherited');
  assert.equal(childEnv.TASK_SCOPED_TOKEN, 'materialized-on-purpose');
});

test('a minimal job run end to end gets neither secrets nor other service variables', async () => {
  const job = { session_target: 'shell', shell_env_policy: 'minimal' };
  const governed = buildGovernedEnvironment(job, null);
  const result = await runShellCommand('env', 10_000, governed, { envPolicy: 'minimal' });
  const childEnv = parseEnv(result.stdout);
  assertNoServiceSecrets(childEnv, 'child process');
  assert.equal(childEnv.LEGACY_JOB_SETTING, undefined);
  assert.ok(childEnv.PATH, 'PATH is in the minimal allowlist');
});

test('runShellCommand defaults to the minimal policy', async () => {
  assert.equal(buildShellExecEnvironment(null).LEGACY_JOB_SETTING, undefined);
  const result = await runShellCommand('env', 10_000, { EXPLICIT_VAR: 'passed' });
  const childEnv = parseEnv(result.stdout);
  assertNoServiceSecrets(childEnv, 'child process');
  assert.equal(childEnv.LEGACY_JOB_SETTING, undefined);
  assert.equal(childEnv.EXPLICIT_VAR, 'passed');
});
