import './isolate-environment.mjs';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { closeDb, getDb, initDb, setDbPath } from '../db.js';
import { approvalBindingHashForDb } from '../approval-binding.js';
import migrateConsolidate from '../migrate-consolidate.js';
import { createJob, getJob, updateJob, validateJobSpec } from '../jobs.js';
import {
  PAYLOAD_TOOLS_MAX_ITEMS,
  PAYLOAD_TOOL_NAME_MAX_LENGTH,
  buildPayloadToolsNote,
  normalizePayloadTools,
  parsePayloadTools,
} from '../payload-tools.js';

// Operator pain (2026-12-19): when a scheduled job's tool availability needs
// changing (e.g. memory_recall missing in isolated cron lanes), the only path
// was delete + re-add. payload_tools makes the declaration first-class and
// updatable in place.

const root = resolve(import.meta.dirname, '..');
const cliPath = join(root, 'cli.js');
const tmpRoot = mkdtempSync(join(tmpdir(), 'scheduler-payload-tools-'));
const v4FixturePath = join(root, 'tests', 'fixtures', 'handoff-v4-approval-proof-job.json');

after(() => {
  closeDb();
  rmSync(tmpRoot, { recursive: true, force: true });
});

async function memoryDb() {
  setDbPath(':memory:');
  await initDb();
  return getDb();
}

async function openFile(name) {
  closeDb();
  setDbPath(join(tmpRoot, `${name}.db`));
  await initDb();
  return getDb();
}

function agentJob(overrides = {}) {
  return createJob({
    name: 'Tool grant probe',
    schedule_cron: '0 8 * * *',
    session_target: 'isolated',
    payload_kind: 'agentTurn',
    payload_message: 'Use the declared tools.',
    delivery_mode: 'announce-always',
    delivery_channel: 'telegram',
    delivery_to: '123456789',
    delivery_summary: 'none',
    run_timeout_ms: 300_000,
    origin: 'system',
    ...overrides,
  });
}

// -- normalization -----------------------------------------------------------

test('normalizePayloadTools canonicalizes an array and collapses duplicates in order', () => {
  assert.equal(normalizePayloadTools(['exec', 'web_search']), '["exec","web_search"]');
  assert.equal(normalizePayloadTools(['exec', 'web_search', 'exec']), '["exec","web_search"]');
  assert.equal(normalizePayloadTools(['server:tool', 'convmem__search_conversations', 'a.b-c_v2']),
    '["server:tool","convmem__search_conversations","a.b-c_v2"]');
  assert.equal(normalizePayloadTools(null), null);
  assert.equal(normalizePayloadTools(undefined), null);
});

test('normalizePayloadTools rejects malformed declarations', () => {
  for (const [value, message] of [
    ['exec', /must be an array/],
    [42, /must be an array/],
    [{ tool: 'exec' }, /must be an array/],
    [[], /must not be empty/],
    [[123], /must be strings/],
    [[{ name: 'exec' }], /must be strings/],
    [[''], /must not be empty or only whitespace/],
    [['   '], /must not be empty or only whitespace/],
    [['exec;rm -rf /'], /must be tool names/],
    [['-leading'], /must be tool names/],
    [['tool name with spaces'], /must be tool names/],
    [['x'.repeat(PAYLOAD_TOOL_NAME_MAX_LENGTH + 1)], /exceeds max length of 128/],
    [Array.from({ length: PAYLOAD_TOOLS_MAX_ITEMS + 1 }, (_x, i) => `tool_${i}`), /exceeds max item count of 32/],
  ]) {
    assert.throws(() => normalizePayloadTools(value), message, JSON.stringify(value));
  }
  // Boundary values are accepted.
  assert.equal(normalizePayloadTools(['x'.repeat(PAYLOAD_TOOL_NAME_MAX_LENGTH)]).length > 0, true);
  assert.equal(
    JSON.parse(normalizePayloadTools(Array.from({ length: PAYLOAD_TOOLS_MAX_ITEMS }, (_x, i) => `tool_${i}`))).length,
    PAYLOAD_TOOLS_MAX_ITEMS,
  );
});

// -- stored-value parsing and the prompt note ----------------------------------

test('parsePayloadTools is tolerant and never applies to handoff v4 jobs', () => {
  assert.deepEqual(parsePayloadTools('["exec","web_search"]'), ['exec', 'web_search']);
  assert.deepEqual(parsePayloadTools(['exec']), ['exec']);
  for (const raw of [null, undefined, '', '  ', 'not json', '{"a":1}', '[]', '[123]', '[null," "]']) {
    assert.deepEqual(parsePayloadTools(raw), [], JSON.stringify(raw));
  }
  assert.deepEqual(parsePayloadTools('["exec"]', { handoffVersion: 4 }), [],
    'a v4 row never declares tools even if a value were stored');
});

test('buildPayloadToolsNote declares the requirement and stays silent when unset', () => {
  assert.equal(buildPayloadToolsNote({}), '');
  assert.equal(buildPayloadToolsNote({ payload_tools: null }), '');
  assert.equal(buildPayloadToolsNote({ payload_tools: '["exec"]', handoff_version: 4 }), '');
  const note = buildPayloadToolsNote({ payload_tools: '["exec","memory_recall"]' });
  assert.match(note, /^\[SYSTEM NOTE -- required tools\]/);
  assert.match(note, /This job requires these tools: exec, memory_recall\./);
  assert.match(note, /state that explicitly/);
  assert.match(note, /\[END SYSTEM NOTE\]$/);
});

// -- persistence: add, get, update in place ------------------------------------

test('jobs add stores payload_tools, jobs get returns it, and update changes it in place', async () => {
  await memoryDb();
  const job = agentJob({ payload_tools: ['web_search', 'memory_recall'] });
  assert.equal(getJob(job.id).payload_tools, '["web_search","memory_recall"]');
  assert.equal(getJob(job.id).session_target, 'isolated', 'the job row is otherwise untouched');

  const updated = updateJob(job.id, { payload_tools: ['web_search'] });
  assert.equal(updated.payload_tools, '["web_search"]');
  assert.equal(getJob(job.id).payload_tools, '["web_search"]');

  const cleared = updateJob(job.id, { payload_tools: null });
  assert.equal(cleared.payload_tools, null);
  assert.equal(getJob(job.id).payload_tools, null);

  // An unrelated update leaves the stored declaration in place.
  updateJob(job.id, { payload_tools: ['exec'] });
  assert.equal(updateJob(job.id, { name: 'renamed probe' }).payload_tools, '["exec"]');
});

test('a rejected payload_tools update leaves the stored value unchanged', async () => {
  await memoryDb();
  const job = agentJob({ payload_tools: ['exec'] });
  assert.throws(() => updateJob(job.id, { payload_tools: [] }), /must not be empty/);
  assert.throws(() => updateJob(job.id, { payload_tools: 'exec' }), /must be an array/);
  assert.throws(() => updateJob(job.id, { payload_tools: ['bad name'] }), /must be tool names/);
  assert.equal(getJob(job.id).payload_tools, '["exec"]');
});

test('create validates payload_tools through the job spec', async () => {
  await memoryDb();
  assert.throws(
    () => agentJob({ payload_tools: ['exec', ''] }),
    /must not be empty or only whitespace/,
  );
  const stored = agentJob({ payload_tools: ['exec', 'exec', 'web_search'] });
  assert.equal(getJob(stored.id).payload_tools, '["exec","web_search"]');
  assert.equal(agentJob({}).payload_tools, null);
});

// -- applicability ------------------------------------------------------------

test('payload_tools is refused for shell jobs, including an update that flips target to shell', async () => {
  await memoryDb();
  assert.throws(
    () => createJob({
      name: 'shell tool grant',
      schedule_cron: '0 * * * *',
      session_target: 'shell',
      payload_kind: 'shellCommand',
      payload_message: 'true',
      delivery_mode: 'none',
      run_timeout_ms: 5_000,
      origin: 'system',
      payload_tools: ['exec'],
    }),
    /only supported for agent jobs/,
  );
  const job = agentJob({ payload_tools: ['exec'] });
  assert.throws(
    () => updateJob(job.id, { session_target: 'shell', payload_kind: 'shellCommand' }),
    /only supported for agent jobs/,
  );
  assert.equal(getJob(job.id).session_target, 'isolated', 'the refused update changed nothing');
  // Clearing then flipping is the sanctioned order.
  updateJob(job.id, { payload_tools: null });
  assert.ok(updateJob(job.id, { session_target: 'shell', payload_kind: 'shellCommand' }));
});

test('main-session jobs may declare tool grants', async () => {
  await memoryDb();
  const job = agentJob({ session_target: 'main', payload_kind: 'systemEvent', payload_tools: ['exec'] });
  assert.equal(getJob(job.id).payload_tools, '["exec"]');
});

// -- handoff v4 contract ------------------------------------------------------

test('handoff v4 jobs cannot carry payload_tools', async () => {
  await memoryDb();
  const fixture = JSON.parse(readFileSync(v4FixturePath, 'utf8'));
  assert.doesNotThrow(() => validateJobSpec(fixture), 'the v4 fixture is valid without the field');
  assert.throws(
    () => validateJobSpec({ ...fixture, payload_tools: ['exec'] }),
    error => error.code === 'HANDOFF_V4_PAYLOAD_TOOLS_UNSUPPORTED',
  );
  const job = createJob(fixture);
  assert.throws(
    () => updateJob(job.id, { payload_tools: ['exec'] }),
    error => error.code === 'HANDOFF_V4_PAYLOAD_TOOLS_UNSUPPORTED',
  );
  assert.equal(updateJob(job.id, { payload_tools: null }).payload_tools, null, 'clearing is allowed');
});

// -- approval binding ----------------------------------------------------------

function schemaVersion(db) {
  return db.prepare('SELECT MAX(version) AS version FROM schema_migrations').get().version;
}

function jobColumns(db) {
  return db.prepare('PRAGMA table_info(jobs)').all();
}

test('a NULL payload_tools does not rebind legacy approvals; setting it does', async () => {
  let db = await openFile('binding');
  const job = agentJob({ approval_required: true });
  const persisted = () => getJob(job.id);
  // Legacy row: the column does not exist yet.
  db.exec('ALTER TABLE jobs DROP COLUMN payload_tools');
  const legacyHash = approvalBindingHashForDb(db, persisted());
  db = await openFile('binding');
  assert.equal(jobColumns(db).some(column => column.name === 'payload_tools'), true);
  assert.equal(approvalBindingHashForDb(db, persisted()), legacyHash,
    'the migrated NULL declaration has the legacy contract');

  updateJob(job.id, { payload_tools: ['exec'] });
  const grantedHash = approvalBindingHashForDb(db, persisted());
  assert.notEqual(grantedHash, legacyHash, 'declaring tools rebinds the approval');
  updateJob(job.id, { payload_tools: ['web_search'] });
  assert.notEqual(approvalBindingHashForDb(db, persisted()), grantedHash);
  updateJob(job.id, { payload_tools: null });
  assert.equal(approvalBindingHashForDb(db, persisted()), legacyHash, 'clearing restores it');
});

// -- migration -----------------------------------------------------------------

test('an existing v31 database gains payload_tools on the next start and stays at schema 31', async () => {
  let db = await openFile('existing-v31');
  const before = agentJob({ name: 'job created before the upgrade' });
  db.exec('ALTER TABLE jobs DROP COLUMN payload_tools');
  assert.equal(jobColumns(db).some(column => column.name === 'payload_tools'), false);
  assert.equal(schemaVersion(db), 31);

  db = await openFile('existing-v31');
  const added = jobColumns(db).filter(column => column.name === 'payload_tools');
  assert.equal(added.length, 1, 'the next start adds the column');
  assert.equal(added[0].type, 'TEXT');
  assert.equal(added[0].dflt_value, 'NULL');
  assert.equal(added[0].notnull, 0);
  assert.equal(schemaVersion(db), 31, 'no schema version is recorded for the column');
  assert.equal(getJob(before.id).payload_tools, null, 'existing rows read NULL (no declaration)');
  assert.equal(migrateConsolidate(), false, 'the upgraded database is a consolidation no-op');

  db = await openFile('existing-v31');
  assert.equal(jobColumns(db).filter(column => column.name === 'payload_tools').length, 1,
    'a second start changes nothing');
  assert.equal(migrateConsolidate(), false);

  // What an older release does with this database: its column-listed INSERT
  // ignores the extra nullable column and a rollback still opens the file.
  assert.ok(schemaVersion(db) <= 31);
  db.prepare(`
    INSERT INTO jobs (id, name, schedule_cron, session_target, payload_kind, payload_message, delivery_mode, run_timeout_ms, origin)
    VALUES ('older-release-job', 'older release job', '0 * * * *', 'shell', 'shellCommand', 'true', 'none', 5000, 'system')
  `).run();
  const olderRow = db.prepare("SELECT * FROM jobs WHERE id = 'older-release-job'").get();
  assert.equal(olderRow.payload_tools, null);
});

// -- CLI -----------------------------------------------------------------------

function cli(args, env) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    windowsHide: true,
  });
}

function cliJson(result) {
  assert.notEqual(result.stdout.trim(), '', `expected JSON stdout; stderr=${result.stderr}`);
  return JSON.parse(result.stdout);
}

test('CLI: schema, jobs add/validate/get/update/list handle payload_tools', () => {
  const env = { SCHEDULER_DB: join(tmpRoot, 'cli.db') };
  const spec = {
    name: 'CLI payload_tools probe',
    schedule_cron: '0 8 * * *',
    session_target: 'isolated',
    payload_kind: 'agentTurn',
    payload_message: 'use the tools',
    delivery_mode: 'announce-always',
    delivery_channel: 'telegram',
    delivery_to: '123456789',
    delivery_summary: 'none',
    run_timeout_ms: 30_000,
    origin: 'system',
  };

  const schema = cli(['schema', 'jobs', '--json'], env);
  assert.equal(schema.status, 0, schema.stderr);
  const field = cliJson(schema).fields.payload_tools;
  assert.equal(field.type, 'array');
  assert.equal(field.nullable, true);
  assert.equal(field.maxItems, 32);

  const valid = cli(['jobs', 'validate', JSON.stringify({ ...spec, payload_tools: ['web_search', 'memory_recall'] }), '--json'], env);
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  assert.equal(cliJson(valid).normalized.payload_tools, '["web_search","memory_recall"]');
  for (const [value, message] of [
    [[], /must not be empty/],
    ['exec', /must be an array/],
    [['bad name'], /must be tool names/],
  ]) {
    const rejected = cli(['jobs', 'validate', JSON.stringify({ ...spec, payload_tools: value }), '--json'], env);
    assert.notEqual(rejected.status, 0, `jobs validate accepted ${JSON.stringify(value)}`);
    assert.match(cliJson(rejected).error, message);
  }

  const added = cli(['jobs', 'add', JSON.stringify({ ...spec, payload_tools: ['web_search', 'memory_recall'] }), '--json'], env);
  assert.equal(added.status, 0, added.stdout + added.stderr);
  const jobId = cliJson(added).job.id;
  assert.equal(cliJson(added).job.payload_tools, '["web_search","memory_recall"]');

  const got = cli(['jobs', 'get', jobId, '--json'], env);
  assert.equal(got.status, 0, got.stderr);
  assert.equal(cliJson(got).payload_tools, '["web_search","memory_recall"]');
  const listed = cli(['jobs', 'list', '--json'], env);
  assert.equal(listed.status, 0, listed.stderr);
  assert.equal(cliJson(listed).find(job => job.id === jobId).payload_tools, '["web_search","memory_recall"]');

  // The recreate case the change removes: change the grant in place.
  const replaced = cli(['jobs', 'update', jobId, JSON.stringify({ payload_tools: ['web_search'] }), '--json'], env);
  assert.equal(replaced.status, 0, replaced.stdout + replaced.stderr);
  assert.equal(cliJson(replaced).job.payload_tools, '["web_search"]');
  assert.equal(cliJson(cli(['jobs', 'get', jobId, '--json'], env)).payload_tools, '["web_search"]');

  const badUpdate = cli(['jobs', 'update', jobId, JSON.stringify({ payload_tools: ['two words'] }), '--json'], env);
  assert.notEqual(badUpdate.status, 0);
  assert.match(cliJson(badUpdate).error, /must be tool names/);
  assert.equal(cliJson(cli(['jobs', 'get', jobId, '--json'], env)).payload_tools, '["web_search"]');

  const cleared = cli(['jobs', 'update', jobId, JSON.stringify({ payload_tools: null }), '--json'], env);
  assert.equal(cleared.status, 0, cleared.stdout + cleared.stderr);
  assert.equal(cliJson(cleared).job.payload_tools, null);
  assert.equal(cliJson(cli(['jobs', 'get', jobId, '--json'], env)).payload_tools, null);
});
