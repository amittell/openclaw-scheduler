import './isolate-environment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { executeAgent } from '../dispatcher-strategies.js';
import { detectTransientError, detectTransientReply, matchesSentinel } from '../dispatcher-utils.js';
import { drainDeliveryOutbox, formatMessageForDelivery } from '../scripts/inbox-consumer.mjs';
import { closeDb, getDb, initDb, setDbPath } from '../db.js';
import { enqueueMultipartDelivery } from '../delivery-outbox.js';

// Review M5 / dispatcher-core finding 4: a completed agent turn whose report
// mentions "API error" or "rate limit" was classified as a transient failure,
// marked `error` and re-run. Only a reply that is itself a gateway/provider
// error notice may be classified that way.

test('report prose that mentions transient-error words is not a transient reply', () => {
  const reports = [
    'API error rate is 0.1%',
    'API error rate is 0.1% across all services; no incidents overnight.',
    'No rate limits hit today.',
    'Zero API errors overnight, all checks green.',
    'The rate limit is 100 requests per minute, usage peaked at 40.',
    'API timeout was raised to 30s as planned.',
    'Upstream provider error rate fell to 0.1%; all services are healthy',
    "the retry after this morning's interrupted attempt",
    'Daily status\n\nRate limited once at 03:00, recovered by itself. Everything else is green.',
    `${'Detailed findings for the morning brief. '.repeat(8)}Rate limited`,
    // The gateway envelope only counts when it opens the reply.
    'Incident resolved.\n\nPrevious log: Chat completions stream error: upstream provider timeout\n\nAll checks green.',
    'Previous log: Chat completions stream error: upstream provider timeout',
    'Rate limits have been fine all week.',
    // "now" before a value or setting is still a report.
    'The rate limit is now 200 requests per minute.',
    'API timeout is now set to 45s.',
  ];
  for (const report of reports) {
    assert.equal(detectTransientReply(report), false, `not transient: ${report.slice(0, 60)}`);
  }
});

test('a reply that is itself a provider error notice is still a transient reply', () => {
  const notices = [
    'The AI service is temporarily overloaded. Please try again later.',
    '⚠️ API rate limit reached. Please try again later.',
    'Rate limit has been exceeded. Please try again.',
    'Rate limit is exceeded. Please try again later.',
    // "now" is only a modifier; it does not turn a notice into a report.
    'Rate limit is now exceeded. Please try again later.',
    'API error has occurred. Please try again.',
    'Service unavailable',
    'Rate limited',
    'rate limit exceeded',
    '502 Bad Gateway',
    'The model is overloaded',
    'API error occurred',
    'Please retry after 30 seconds',
    'context length exceeded',
    'Gateway is draining for restart; new tasks are not accepted',
    'Chat completions stream error: upstream provider timeout',
    'Chat completions failed (504): {"error":{"message":"upstream provider timeout","type":"api_error"}}',
  ];
  for (const notice of notices) {
    assert.equal(detectTransientReply(notice), true, `transient: ${notice}`);
  }
  for (const empty of ['', '   ', null, undefined]) {
    assert.equal(detectTransientReply(empty), false);
  }
});

test('thrown transport error strings keep the existing transient classification', () => {
  // detectTransientError still classifies error messages (thrown errors and
  // errorMessage strings) the way it did before; only completed replies moved
  // to detectTransientReply.
  assert.equal(detectTransientError('API error occurred'), true);
  assert.equal(detectTransientError('Error: rate limit exceeded. ' + 'Stack trace details: '.padEnd(600, 'x')), true);
  assert.equal(detectTransientError('Chat completions stream error: upstream provider overloaded'), true);
  assert.equal(detectTransientError('Here is the weather report for today'), false);
});

function agentDeps(content) {
  return {
    waitForGateway: async () => true,
    updateRunSession: () => {},
    setAgentStatus: () => {},
    buildJobPrompt: () => ({ prompt: 'write the daily status', contextMeta: {} }),
    updateContextSummary: () => {},
    matchesSentinel,
    // Older injected classifier: the strategy must not use it on reply text.
    detectTransientError,
    sqliteNow: () => '2026-12-19 00:00:00',
    log: () => {},
    runIsolatedAgentTurn: async () => ({ content, usage: { total_tokens: 1 } }),
  };
}

const agentJob = {
  id: 'transient-reply-job',
  name: 'transient reply job',
  agent_id: 'main',
  payload_timeout_seconds: 120,
  run_timeout_ms: 5_000,
  delivery_mode: 'announce-always',
};

test('a successful agent report mentioning API errors stays ok', async () => {
  const report = 'API error rate is 0.1% across all services. No rate limits hit. Backups fresh.';
  const result = await executeAgent(agentJob, { run: { id: 'transient-reply-ok' }, v02Outcomes: {} }, agentDeps(report));
  assert.equal(result.status, 'ok');
  assert.equal(result.errorMessage, null);
  assert.equal(result.content, report);
});

test('an agent reply that is a provider error notice is still an error', async () => {
  const notice = 'The AI service is temporarily overloaded. Please try again later.';
  const result = await executeAgent(agentJob, { run: { id: 'transient-reply-error' }, v02Outcomes: {} }, agentDeps(notice));
  assert.equal(result.status, 'error');
  assert.equal(result.errorMessage, 'Transient error in agent reply');
});

// Review L4: outbox formatting removed every blank line and every timestamped
// INFO/DEBUG/WARN line from every delivery body, agent reports included.

test('delivery formatting leaves agent reports untouched', () => {
  const body = [
    'Morning brief',
    '',
    'Paragraph one.',
    '',
    '[2026-12-19 07:00:00] WARN disk is 91% full on host-a',
  ].join('\n');
  const formatted = formatMessageForDelivery({ body, subject: 'brief', created_at: null });
  assert.ok(formatted.endsWith(`\n\n${body}`), formatted);
});

test('delivery formatting cleans shell output but keeps paragraphs and WARN lines', () => {
  const body = [
    'stdout:',
    '[2026-12-19 07:00:00] INFO === Auto-Settle starting ===',
    'Settled 3 bets',
    '',
    '',
    '',
    'Balance: 42',
    '[2026-12-19 07:00:01] DEBUG raw response elided',
    '[2026-12-19 07:00:02] WARN one market was skipped',
  ].join('\n');
  const formatted = formatMessageForDelivery({ body, subject: 'settle', created_at: null });
  const cleaned = formatted.slice(formatted.indexOf('\n\n') + 2);
  assert.equal(cleaned, [
    'Settled 3 bets',
    '',
    'Balance: 42',
    '[2026-12-19 07:00:02] WARN one market was skipped',
  ].join('\n'));
});

test('delivery formatting keeps the failed-shell header and cleans the output under it', () => {
  const body = [
    '\u26a0\ufe0f Shell job failed: nightly settle',
    '',
    'stdout:',
    '[2026-12-19 07:00:00] INFO === Auto-Settle starting ===',
    'Settlement aborted',
    '[2026-12-19 07:00:02] WARN exchange API returned 503',
  ].join('\n');
  const formatted = formatMessageForDelivery({ body, subject: 'settle', created_at: null });
  const cleaned = formatted.slice(formatted.indexOf('\n\n') + 2);
  assert.equal(cleaned, [
    '\u26a0\ufe0f Shell job failed: nightly settle',
    '',
    'Settlement aborted',
    '[2026-12-19 07:00:02] WARN exchange API returned 503',
  ].join('\n'));
});

const formattedBody = (body, opts) => {
  const formatted = formatMessageForDelivery({ body, subject: 'settle', created_at: null }, opts);
  return formatted.slice(formatted.indexOf('\n\n') + 2);
};

test('delivery formatting cleans a multipart shell body behind its part prefix', () => {
  assert.equal(formattedBody([
    '[1/2] stdout:',
    '[2026-12-19 07:00:00] INFO === Auto-Settle starting ===',
    'Settled 3 bets',
  ].join('\n')), '[1/2] Settled 3 bets');
  assert.equal(formattedBody([
    '[1/2] \u26a0\ufe0f Shell job failed: nightly settle',
    '',
    'stdout:',
    '[2026-12-19 07:00:00] INFO === Auto-Settle starting ===',
    'Settlement aborted',
  ].join('\n')), '[1/2] \u26a0\ufe0f Shell job failed: nightly settle\n\nSettlement aborted');

  const laterPart = [
    '[2/2] [2026-12-19 07:00:01] INFO still settling',
    'Balance: 42',
    '[2026-12-19 07:00:02] DEBUG raw response elided',
  ].join('\n');
  assert.equal(formattedBody(laterPart), laterPart, 'a later part alone is not known to be shell output');
  assert.equal(formattedBody(laterPart, { shellOutput: true }), '[2/2] Balance: 42');
});

test('the inbox consumer cleans every part of a multipart shell delivery and no part of an agent report', async (t) => {
  const tempDir = mkdtempSync(join(tmpdir(), 'scheduler-multipart-clean-'));
  t.after(() => {
    closeDb();
    rmSync(tempDir, { recursive: true, force: true });
  });
  setDbPath(join(tempDir, 'scheduler.db'));
  await initDb();

  const lines = [];
  for (let i = 0; i < 120; i += 1) {
    lines.push(`[2026-12-19 07:00:00] INFO settling market ${i}`);
    lines.push(`result line ${i}`);
  }
  const shell = enqueueMultipartDelivery({
    channel: 'telegram',
    target: 'chat-shell-multipart',
    body: `stdout:\n${lines.join('\n')}`,
    idempotencyKey: 'multipart-shell-clean',
  });
  const report = enqueueMultipartDelivery({
    channel: 'telegram',
    target: 'chat-agent-multipart',
    body: lines.join('\n'),
    idempotencyKey: 'multipart-agent-report',
  });
  assert.ok(shell.partCount > 1);
  assert.ok(report.partCount > 1);

  const calls = [];
  const outcome = await drainDeliveryOutbox(getDb(), {
    limit: 20,
    brand: 'Scheduler',
    interDeliveryDelayMs: 0,
    async deliverText(channel, target, text) { calls.push({ target, text }); },
  });
  assert.equal(outcome.delivered, shell.partCount + report.partCount);

  const shellTexts = calls.filter(call => call.target === 'chat-shell-multipart').map(call => call.text);
  assert.equal(shellTexts.length, shell.partCount);
  for (const text of shellTexts) {
    assert.doesNotMatch(text, /\] INFO /, 'no part keeps timestamped INFO noise');
  }
  assert.match(shellTexts.join('\n'), /result line 119/);

  const reportTexts = calls.filter(call => call.target === 'chat-agent-multipart').map(call => call.text);
  assert.equal(reportTexts.length, report.partCount);
  assert.ok(reportTexts.every(text => /\] INFO /.test(text)), 'an unlabelled report is left as written');
});

