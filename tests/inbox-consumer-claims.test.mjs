import './isolate-environment.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after, before, beforeEach } from 'node:test';

import { initDb, closeDb, getDb, setDbPath } from '../db.js';
import { createJob, listJobs } from '../jobs.js';
import { upsertAgent } from '../agents.js';
import { enqueueDelivery, getDelivery } from '../delivery-outbox.js';
import {
  claimLegacyDelivery,
  completeLegacyDelivery,
  getMessage,
  releaseLegacyDelivery,
  sendMessage,
} from '../messages.js';
import { hasGatewayAuth } from '../gateway.js';
import { ensureAgentInboxJobs } from '../dispatcher-maintenance.js';
import { buildInboxConsumerJobArgs } from '../setup-service-utils.mjs';
import {
  drainLegacyMessages,
  drainOnce,
  preflightConsumer,
} from '../scripts/inbox-consumer.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const consumerScript = join(repoRoot, 'scripts', 'inbox-consumer.mjs');
const tempRoot = mkdtempSync(join(tmpdir(), 'scheduler-inbox-consumer-claims-'));
const dbPath = join(tempRoot, 'scheduler.db');

function legacyRow(body = 'legacy body', extra = {}) {
  return sendMessage({
    from_agent: 'monitor',
    to_agent: 'main',
    body,
    channel: 'telegram',
    delivery_to: 'legacy-target',
    ...extra,
  });
}

function expireDeliveryClaim(id) {
  getDb().prepare(`
    UPDATE messages
    SET metadata = json_set(metadata, '$._scheduler_delivery_claim.expires_at', '2000-01-01 00:00:00')
    WHERE id = ?
  `).run(id);
}

before(async () => {
  setDbPath(dbPath);
  await initDb();
});

beforeEach(() => {
  getDb().exec('DELETE FROM message_receipts; DELETE FROM messages; DELETE FROM delivery_outbox; DELETE FROM jobs; DELETE FROM agents;');
});

after(() => {
  closeDb();
  rmSync(tempRoot, { recursive: true, force: true });
});

test('two legacy consumers running at once send each routed message only once', async () => {
  const message = legacyRow();
  const sends = [];
  let releaseFirstSend;
  const firstSendGate = new Promise(resolve => { releaseFirstSend = resolve; });
  const deliverText = async (channel, target, text) => {
    sends.push({ channel, target, text });
    if (sends.length === 1) await firstSendGate;
  };
  const opts = {
    to: 'fallback',
    channel: 'telegram',
    agentId: 'main',
    limit: 10,
    brand: 'Scheduler',
    interDeliveryDelayMs: 0,
    deliverText,
  };

  const first = drainLegacyMessages(getDb(), { ...opts, owner: 'consumer-a' });
  const second = drainLegacyMessages(getDb(), { ...opts, owner: 'consumer-b' });
  const secondOutcome = await second;
  releaseFirstSend();
  const firstOutcome = await first;

  assert.equal(sends.length, 1, 'the second consumer must not send a row the first one holds');
  assert.equal(firstOutcome.delivered, 1);
  assert.equal(secondOutcome.delivered, 0);
  assert.equal(secondOutcome.attempted, 0);
  const row = getMessage(message.id);
  assert.equal(row.status, 'read');
  assert.equal(row.delivery_attempts, 1);
  assert.equal(row.metadata, null, 'completion removes the delivery lease from metadata');
});

test('a failed legacy send releases its lease so a later run retries it', async () => {
  const message = legacyRow();
  const failing = await drainLegacyMessages(getDb(), {
    to: 'fallback',
    channel: 'telegram',
    agentId: 'main',
    limit: 10,
    interDeliveryDelayMs: 0,
    async deliverText() { throw new Error('gateway down'); },
  });
  assert.equal(failing.delivered, 0);
  assert.equal(failing.errors.length, 1);
  let row = getMessage(message.id);
  assert.equal(row.status, 'pending');
  assert.equal(row.delivery_attempts, 1);
  assert.equal(row.last_error, 'gateway down');
  assert.equal(row.metadata, null);

  const sends = [];
  const retry = await drainLegacyMessages(getDb(), {
    to: 'fallback',
    channel: 'telegram',
    agentId: 'main',
    limit: 10,
    interDeliveryDelayMs: 0,
    async deliverText(channel, target) { sends.push(target); },
  });
  assert.equal(retry.delivered, 1);
  assert.deepEqual(sends, ['legacy-target']);
  row = getMessage(message.id);
  assert.equal(row.status, 'read');
  assert.equal(row.delivery_attempts, 2);
  assert.equal(row.last_error, null);
});

test('legacy delivery leases are exclusive, expire, and restore non-object metadata', () => {
  const message = legacyRow('with metadata', { metadata: [1, 'two'] });
  const first = claimLegacyDelivery(message.id, { owner: 'consumer-a', leaseSeconds: 300 });
  assert.ok(first);
  assert.equal(claimLegacyDelivery(message.id, { owner: 'consumer-b' }), null, 'an unexpired lease blocks other consumers');

  // A consumer that crashed mid-send leaves an expired lease behind.
  expireDeliveryClaim(message.id);
  const second = claimLegacyDelivery(message.id, { owner: 'consumer-b', leaseSeconds: 300 });
  assert.ok(second);
  assert.notEqual(second.claimToken, first.claimToken);
  assert.equal(completeLegacyDelivery(message.id, first.claimToken), null, 'a stale token cannot complete the row');
  assert.equal(releaseLegacyDelivery(message.id, first.claimToken, { error: 'stale' }), null);

  const released = releaseLegacyDelivery(message.id, second.claimToken, { error: 'retry later' });
  assert.ok(released);
  assert.deepEqual(getMessage(message.id).metadata, [1, 'two']);
  assert.equal(getMessage(message.id).status, 'pending');

  const third = claimLegacyDelivery(message.id, { owner: 'consumer-c' });
  const done = completeLegacyDelivery(message.id, third.claimToken, { detail: 'sent' });
  assert.equal(done.status, 'read');
  assert.deepEqual(getMessage(message.id).metadata, [1, 'two']);
});

test('internal agent messages cannot be leased for external delivery', () => {
  const internal = sendMessage({ from_agent: 'a', to_agent: 'main', body: 'agent-only' });
  assert.equal(claimLegacyDelivery(internal.id), null);
  assert.equal(getMessage(internal.id).status, 'pending');
});

test('legacy-only drains leave the durable outbox to the dispatcher', async () => {
  const delivery = enqueueDelivery({ channel: 'telegram', target: 'outbox-target', body: 'outbox body' });
  legacyRow();
  const sends = [];
  const delivered = await drainOnce(getDb(), {
    to: 'fallback',
    channel: 'telegram',
    agentId: 'main',
    limit: 10,
    interDeliveryDelayMs: 0,
    legacyOnly: true,
    async deliverText(channel, target) { sends.push(target); },
  });
  assert.equal(delivered, 1);
  assert.deepEqual(sends, ['legacy-target']);
  const untouched = getDelivery(delivery.id);
  assert.equal(untouched.status, 'pending');
  assert.equal(untouched.attempt_count, 0);
  assert.equal(untouched.claim_token ?? null, null);
});

test('consumer preflight refuses without a database or Gateway token instead of spending attempts', () => {
  const missing = preflightConsumer({ dbPath: '/nonexistent/scheduler.db', dbExists: () => false, hasAuth: () => true });
  assert.equal(missing.ok, false);
  assert.equal(missing.exitCode, 2);
  assert.match(missing.message, /not found.*SCHEDULER_DB or pass --db/);

  const authed = preflightConsumer({ dbPath, dbExists: () => true, hasAuth: () => true });
  assert.deepEqual(authed, { ok: true, legacyOnly: false });

  const waiting = preflightConsumer({
    dbPath, dbExists: () => true, hasAuth: () => false, pendingLegacyCount: () => 3,
  });
  assert.equal(waiting.ok, false);
  assert.equal(waiting.exitCode, 2);
  assert.match(waiting.message, /3 legacy message\(s\) are waiting but no Gateway token/);

  const idle = preflightConsumer({
    dbPath, dbExists: () => true, hasAuth: () => false, pendingLegacyCount: () => 0,
  });
  assert.deepEqual(idle, { ok: true, legacyOnly: true, idle: true }, 'without a token the outbox is never claimed');

  const watching = preflightConsumer({ dbPath, dbExists: () => true, hasAuth: () => false, watch: true });
  assert.equal(watching.ok, false);

  const optedIn = preflightConsumer({
    dbPath, dbExists: () => true, hasAuth: () => false, allowUnauthenticated: true, legacyOnly: true,
  });
  assert.deepEqual(optedIn, { ok: true, legacyOnly: true });
});

test('hasGatewayAuth reports whether a token is available without returning it', () => {
  const saved = process.env.OPENCLAW_GATEWAY_TOKEN;
  try {
    delete process.env.OPENCLAW_GATEWAY_TOKEN;
    assert.equal(hasGatewayAuth(), false, 'isolated test HOME has no token file');
    process.env.OPENCLAW_GATEWAY_TOKEN = 'fixture-token';
    assert.equal(hasGatewayAuth(), true);
  } finally {
    if (saved === undefined) delete process.env.OPENCLAW_GATEWAY_TOKEN;
    else process.env.OPENCLAW_GATEWAY_TOKEN = saved;
  }
});

test('the consumer CLI refuses a missing database without creating one', () => {
  const missingDb = join(tempRoot, 'missing', 'scheduler.db');
  const run = spawnSync(process.execPath, [consumerScript, '--db', missingDb, '--legacy-only'], {
    encoding: 'utf8',
    env: process.env,
    timeout: 60_000,
  });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /scheduler database not found/);
  assert.equal(existsSync(missingDb), false);
  assert.equal(existsSync(dirname(missingDb)), false);
});

test('the consumer CLI without a Gateway token leaves waiting legacy rows untouched', () => {
  const message = legacyRow();
  const delivery = enqueueDelivery({ channel: 'telegram', target: 'outbox-target', body: 'outbox body' });
  const env = { ...process.env };
  delete env.OPENCLAW_GATEWAY_TOKEN;
  const run = spawnSync(process.execPath, [consumerScript, '--db', dbPath, '--to', 'fallback'], {
    encoding: 'utf8',
    env,
    timeout: 60_000,
  });
  assert.equal(run.status, 2, run.stderr);
  assert.match(run.stderr, /no Gateway token/);
  const row = getMessage(message.id);
  assert.equal(row.status, 'pending');
  assert.equal(row.delivery_attempts, 0);
  const outbox = getDelivery(delivery.id);
  assert.equal(outbox.status, 'pending');
  assert.equal(outbox.attempt_count, 0);
});

test('setup and dispatcher-created consumer jobs run legacy-only against the pinned database', () => {
  assert.deepEqual(
    buildInboxConsumerJobArgs({ scriptPath: '/opt/scheduler/scripts/inbox-consumer.mjs', deliverTo: '12345', dbPath: '/data/scheduler.db' }),
    ['/opt/scheduler/scripts/inbox-consumer.mjs', '--to', '12345', '--db', '/data/scheduler.db', '--legacy-only'],
  );
  assert.deepEqual(
    buildInboxConsumerJobArgs({ scriptPath: '/s.mjs', deliverTo: '1', dbPath: ':memory:' }),
    ['/s.mjs', '--to', '1', '--legacy-only'],
  );

  upsertAgent('ops');
  getDb().prepare("UPDATE agents SET delivery_channel = 'telegram', delivery_to = '777' WHERE id = 'ops'").run();
  const logs = [];
  ensureAgentInboxJobs({ log: (level, msg) => logs.push({ level, msg }), getDb, createJob });
  const job = listJobs().find(entry => entry.name === 'inbox-consumer:ops');
  assert.ok(job, JSON.stringify(logs));
  assert.equal(
    job.payload_message,
    `openclaw-inbox-consumer --agent 'ops' --to '777' --channel 'telegram' --db '${dbPath}' --legacy-only`,
  );
});
