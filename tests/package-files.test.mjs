import './isolate-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
const literalEntries = pkg.files.filter(entry => !/[*?[\]{}]/.test(entry));

test('every literal package.json "files" entry exists', () => {
  const missing = literalEntries.filter(entry => !existsSync(resolve(ROOT, entry)));
  assert.deepEqual(missing, []);
});

test('the documented chilisaus entry point ships with its config example', () => {
  // dispatch/README.md, AGENTS.md and BEST-PRACTICES.md tell operators to run
  // dispatch/chilisaus.mjs; shipping only the config example left npm users
  // without the entry point.
  assert.ok(pkg.files.includes('dispatch/chilisaus.config.example.json'));
  assert.ok(pkg.files.includes('dispatch/chilisaus.mjs'), 'files allowlist must ship dispatch/chilisaus.mjs');
});

test('.npmignore does not list paths that "files" explicitly ships', () => {
  // npm never excludes a "files" entry because of the root .npmignore, so such
  // lines are dead and suggest the path is left out of the package.
  const npmignorePath = resolve(ROOT, '.npmignore');
  if (!existsSync(npmignorePath)) return; // npm does not pack .npmignore itself
  const ignored = readFileSync(npmignorePath, 'utf8')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
    .map(line => line.replace(/\/$/, ''));
  const conflicts = ignored.filter(line => literalEntries.includes(line));
  assert.deepEqual(conflicts, []);
});
