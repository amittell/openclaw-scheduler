// Job CRUD operations
import { existsSync, readFileSync } from 'node:fs';
import { resolve as pathResolve } from 'node:path';
import { randomUUID } from 'crypto';
import { Cron } from 'croner';
import { RE2JS } from 're2js';
import { getDb } from './db.js';
import { enqueueDispatch } from './dispatch-queue.js';
import { cancelRunBeforeExecution, requestRunCancellation } from './run-state.js';
import { cancelApprovalsForJob } from './approval-state.js';
import { cancelDeliveriesForJob } from './delivery-outbox.js';
import { persistTerminalEvidence, quarantineRunRecovery } from './runs.js';
import { assertContainedPath, assertValidAgentId, assertValidSessionKey } from './identifiers.js';
import { resolveDispatchStateDir } from './dispatch/paths.mjs';
import { normalizeAgentSelection } from './agent-selection.js';
import { DELIVERY_FROM_MAX_LENGTH } from './delivery-from.js';
import { normalizePayloadTools } from './payload-tools.js';
import {
  assertValidHandoffArtifact,
  getHandoffArtifact,
  persistHandoffArtifact,
} from './handoff-artifact.js';
import {
  assertRouteMatchesSource,
  parseOriginRoute,
  parseSourceContext,
  sameSourceContext,
} from './dispatch/source-context.mjs';

const MAX_CHAIN_DEPTH = 10;
const VALID_TRIGGERS = new Set(['success', 'failure', 'complete']);
const VALID_OVERLAP_POLICIES = new Set(['skip', 'allow', 'queue']);
const VALID_DELIVERY_MODES = new Set(['announce', 'announce-always', 'none']);
const VALID_DELIVERY_SUMMARY = new Set(['none', 'llm']);
const VALID_PAYLOAD_SCOPES = new Set(['own', 'global']);
const VALID_DELIVERY_GUARANTEES = new Set(['at-most-once', 'at-least-once']);
const VALID_JOB_CLASSES = new Set(['standard', 'pre_compaction_flush']);
const VALID_APPROVAL_AUTO = new Set(['approve', 'reject']);
const VALID_APPROVAL_RISK_LEVELS = new Set(['low', 'medium', 'high']);
const VALID_OUTPUT_FORMATS = new Set(['json', 'ndjson', 'text']);
const VALID_VERIFY_ON_FAILURE = new Set(['warn', 'error']);
const VALID_CONTEXT_RETRIEVAL = new Set(['none', 'recent', 'hybrid']);
const VALID_JOB_TYPES = new Set(['standard', 'watchdog']);
const VALID_EXECUTION_INTENTS = new Set(['execute', 'plan', 'fire-and-forget']);
const VALID_SHELL_ENV_POLICIES = new Set(['minimal', 'inherit']);
const VALID_SCHEDULE_KINDS = new Set(['cron', 'at']);
const VALID_CHECKSUM_EVIDENCE_BINDINGS = new Set([
  'execution_id', 'command', 'contract', 'result', 'postcondition',
  'identity', 'trust', 'authorization', 'authorization_proof',
  'delegation', 'credential_handoff', 'context',
]);
const MAX_TRIGGER_CONDITION_LENGTH = 1024;
const MAX_TRIGGER_REGEX_INPUT_BYTES = 65536;
const HANDOFF_V4_BOUND_FIELDS = new Set([
  'name', 'enabled', 'schedule_kind', 'schedule_at', 'schedule_cron', 'schedule_tz',
  'parent_id', 'trigger_on', 'trigger_delay_s', 'trigger_condition', 'origin',
  'source_channel', 'source_target', 'source_message_id', 'source_thread_id',
  'session_target', 'agent_id', 'payload_kind', 'payload_message', 'payload_model',
  'payload_model_fallback', 'payload_thinking', 'payload_timeout_seconds',
  'preferred_session_key', 'auth_profile', 'auth_profile_fallback',
  'overlap_policy', 'max_retries', 'max_queued_dispatches', 'max_pending_approvals',
  'max_trigger_fanout', 'delivery_guarantee', 'resource_pool', 'job_class',
  'payload_scope', 'delivery_mode', 'delivery_channel',
  'delivery_to', 'delivery_opt_out_reason', 'context_retrieval',
  'context_retrieval_limit', 'run_timeout_ms', 'delete_after_run', 'approval_required', 'approval_timeout_s',
  'approval_auto', 'approval_risk_level', 'approval_approver_scope', 'output_format',
  'output_store_limit_bytes', 'output_excerpt_limit_bytes', 'output_summary_limit_bytes',
  'output_offload_threshold_bytes', 'verify_shell', 'verify_timeout_s', 'verify_on_failure',
  'execution_intent', 'execution_read_only', 'shell_env_policy', 'identity_principal',
  'identity_run_as', 'identity_attestation', 'identity_ref', 'identity_subject_kind',
  'identity_subject_principal', 'identity_trust_level', 'identity_delegation_mode',
  'identity', 'authorization_proof_ref', 'authorization_proof', 'authorization_ref',
  'authorization', 'evidence_ref', 'evidence', 'contract_required_trust_level',
  'contract_trust_enforcement', 'contract_sandbox', 'contract_allowed_paths',
  'contract_network', 'contract_max_cost_usd', 'contract_audit', 'child_credential_policy',
  'job_type', 'watchdog_target_label', 'watchdog_check_cmd',
  'watchdog_timeout_min', 'watchdog_alert_channel', 'watchdog_alert_target',
  'watchdog_self_destruct', 'watchdog_started_at',
]);

/**
 * Valid payload_kind values for each session_target.
 *   - main:     systemEvent only  (synchronous or fire-and-forget main session)
 *   - shell:    shellCommand only (run a shell command)
 *   - isolated: systemEvent or agentTurn (standalone agent session)
 */
const VALID_PAYLOADS_BY_TARGET = {
  main:     ['systemEvent'],
  shell:    ['shellCommand'],
  isolated: ['systemEvent', 'agentTurn'],
};

function sqliteNow(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

const PATCHABLE_COLUMNS = new Set([
  'enabled', 'name', 'schedule_cron', 'schedule_tz', 'schedule_at', 'schedule_kind',
  'next_run_at', 'last_run_at', 'last_status', 'payload_message', 'payload_model', 'payload_model_fallback',
  'payload_thinking', 'payload_timeout_seconds', 'session_target', 'run_timeout_ms',
  'shell_env_policy',
  'max_retries', 'consecutive_errors',
  'delivery_mode', 'delivery_channel', 'delivery_to', 'delivery_opt_out_reason',
  'delete_after_run', 'ttl_hours', 'auth_profile', 'auth_profile_fallback', 'origin',
  'source_channel', 'source_target', 'source_message_id', 'source_thread_id',
  'output_excerpt_limit_bytes', 'output_summary_limit_bytes',
  'watchdog_check_cmd', 'watchdog_timeout_min', 'watchdog_started_at',
  'watchdog_target_label', 'watchdog_alert_channel', 'watchdog_alert_target',
  'watchdog_self_destruct',
  // v0.2 fields
  'identity_principal', 'identity_run_as', 'identity_attestation', 'identity_ref',
  'identity_subject_kind', 'identity_subject_principal', 'identity_trust_level',
  'identity_delegation_mode', 'identity',
  'authorization_proof_ref', 'authorization_proof',
  'authorization_ref', 'authorization',
  'evidence_ref', 'evidence',
  'contract_required_trust_level', 'contract_trust_enforcement',
  'contract_sandbox', 'contract_allowed_paths', 'contract_network',
  'contract_max_cost_usd', 'contract_audit',
  'child_credential_policy',
  'approval_risk_level', 'approval_approver_scope', 'output_format',
  'verify_shell', 'verify_timeout_s', 'verify_on_failure',
  // Agentcli handoff v4 immutable execution binding
  'handoff_version', 'handoff_artifact_digest', 'effective_task_hash',
]);

function applyJobPatch(jobId, patch) {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return;
  for (const [key] of entries) {
    if (!PATCHABLE_COLUMNS.has(key)) throw new Error(`applyJobPatch: disallowed column "${key}"`);
  }
  const sets = entries.map(([key]) => `${key} = ?`).join(', ');
  getDb().prepare(`UPDATE jobs SET ${sets} WHERE id = ?`).run(...entries.map(([, value]) => value), jobId);
}

function normalizeNullableString(value) {
  if (value == null) return null;
  if (typeof value !== 'string') return value;
  return value.trim() === '' ? null : value;
}

function normalizeSqliteUtcDateTime(name, value) {
  if (value == null) return null;
  if (typeof value !== 'string') {
    throw new Error(`${name} must be a string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${name} cannot be empty`);
  }
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return trimmed;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`${name} must be a valid datetime`);
  }
  return parsed.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

function assertParentJobExists(parentId) {
  const parent = getDb().prepare(`
    SELECT *
    FROM jobs
    WHERE id = ?
  `).get(parentId);
  if (!parent) {
    throw new Error(`parent job does not exist: ${parentId}`);
  }
  return parent;
}

function assertV4ParentLineage(parentId) {
  const parent = assertParentJobExists(parentId);
  if (Number(parent.handoff_version) !== 4 || !parent.handoff_artifact_digest) {
    throw Object.assign(
      new Error(`Handoff v4 child requires a handoff v4 parent: ${parentId}`),
      { code: 'HANDOFF_V4_PARENT_REQUIRED' },
    );
  }
  try {
    const artifact = getHandoffArtifact(parent.handoff_artifact_digest);
    if (!artifact) throw new Error('persisted artifact is missing');
    assertValidHandoffArtifact(artifact.payload, {
      expectedDigest: parent.handoff_artifact_digest,
      job: parent,
      allowDisabledStateMismatch: true,
    });
  } catch (cause) {
    throw Object.assign(
      new Error(`Handoff v4 parent cannot provide valid lineage: ${parentId}`),
      { code: 'HANDOFF_V4_PARENT_REQUIRED', cause },
    );
  }
}

function assertSafeString(name, value, opts = {}) {
  if (value == null) return;
  if (typeof value !== 'string') {
    throw new Error(`${name} must be a string`);
  }
  if (!opts.allowEmpty && value.trim().length === 0) {
    throw new Error(`${name} cannot be empty`);
  }
  const hasControlChars = [...value].some((char) => {
    const code = char.charCodeAt(0);
    return (code >= 0 && code <= 8) || (code >= 11 && code <= 12) || (code >= 14 && code <= 31) || code === 127;
  });
  if (hasControlChars) {
    throw new Error(`${name} contains unsupported control characters`);
  }
  if (opts.maxLength && value.length > opts.maxLength) {
    throw new Error(`${name} exceeds max length of ${opts.maxLength}`);
  }
}

// delivery_from is matched against single lines of the delivered text, so it
// must itself be one printable line. null clears it.
function assertDeliveryFrom(value) {
  if (value == null) return;
  if (typeof value !== 'string') {
    throw new Error('delivery_from must be a string, or null to clear it');
  }
  if (/[\r\n\u2028\u2029]/.test(value)) {
    throw new Error('delivery_from must be a single line (no line breaks)');
  }
  const hasControlChars = [...value].some((char) => {
    const code = char.codePointAt(0);
    return code <= 31 || (code >= 127 && code <= 159);
  });
  if (hasControlChars) {
    throw new Error('delivery_from contains control characters');
  }
  if (value.trim().length === 0) {
    throw new Error('delivery_from cannot be empty or only whitespace; use null to clear it');
  }
  if ([...value].length > DELIVERY_FROM_MAX_LENGTH) {
    throw new Error(`delivery_from exceeds max length of ${DELIVERY_FROM_MAX_LENGTH} characters`);
  }
}

function assertInt(name, value, min = 0) {
  if (value == null) return;
  if (!Number.isInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
}

function assertEnum(name, value, allowed, { nullable = false } = {}) {
  if (value == null && nullable) return;
  if (!allowed.has(value)) {
    throw new Error(`${name} must be one of: ${[...allowed].join(', ')}`);
  }
}

function assertJsonBlob(name, value, maxBytes = 32768) {
  if (value == null) return;
  if (typeof value !== 'string') throw new Error(`${name} must be a JSON string`);
  if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new Error(`${name} exceeds ${maxBytes} byte limit`);
  try {
    JSON.parse(value);
  } catch (e) {
    throw new Error(`${name} is not valid JSON: ${e.message}`, { cause: e });
  }
}

function assertKnownObjectKeys(name, value, allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${name} must be a JSON object`);
  }
  const unknown = Object.keys(value).filter(key => !allowed.has(key));
  if (unknown.length > 0) {
    throw new Error(`${name} contains unknown field(s): ${unknown.join(', ')}`);
  }
}

function assertOptionalObject(name, value, allowed) {
  if (value == null) return;
  assertKnownObjectKeys(name, value, allowed);
}

function assertOptionalBoolean(name, value) {
  if (value != null && typeof value !== 'boolean') {
    throw new Error(`${name} must be a boolean`);
  }
}

function assertOptionalStringArray(name, value) {
  if (value == null) return;
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error(`${name} must be an array of non-empty strings`);
  }
}

const IDENTITY_SUBJECT_KEYS = new Set([
  'kind', 'principal', 'display_name', 'run_as', 'issuer', 'delegation_mode',
  'attributes', 'attributes_hash',
]);
const IDENTITY_AUTH_KEYS = new Set([
  'mode', 'scopes', 'audience', 'resource', 'cache', 'refresh', 'required',
  'delegation_policy', 'provider_config', 'inputs', 'provider',
]);
const IDENTITY_TRUST_KEYS = new Set(['level', 'effective_level', 'constraints']);
const IDENTITY_TRUST_CONSTRAINT_KEYS = new Set([
  'escalation', 'max_autonomy', 'escalation_timeout', 'require_justification',
]);
const PRESENTATION_KEYS = new Set([
  'bindings', 'handoff', 'cleanup', 'default_redaction',
  'mode', 'cleanup_required',
]);
const PRESENTATION_BINDING_KEYS = new Set([
  'source', 'target', 'required', 'redact', 'format',
  'env', 'path', 'cleanup',
]);
const PRESENTATION_TARGET_KEYS = new Set(['kind', 'name', 'prefix', 'expose_as']);
const DELEGATION_HOP_KEYS = new Set([
  'principal', 'grant', 'validated', 'delegator', 'delegatee',
  'from_principal', 'to_principal', 'from', 'to',
]);
const VALUE_FROM_KEYS = new Set(['env', 'file', 'literal', 'command']);

function validatePresentation(name, presentation) {
  if (presentation == null) return;
  assertKnownObjectKeys(name, presentation, PRESENTATION_KEYS);
  assertOptionalBoolean(`${name}.default_redaction`, presentation.default_redaction);
  assertOptionalBoolean(`${name}.cleanup_required`, presentation.cleanup_required);
  if (presentation.bindings != null) {
    if (!Array.isArray(presentation.bindings)) throw new Error(`${name}.bindings must be an array`);
    for (const [index, binding] of presentation.bindings.entries()) {
      const bindingName = `${name}.bindings[${index}]`;
      assertKnownObjectKeys(bindingName, binding, PRESENTATION_BINDING_KEYS);
      assertOptionalBoolean(`${bindingName}.required`, binding.required);
      assertOptionalBoolean(`${bindingName}.redact`, binding.redact);
      assertOptionalBoolean(`${bindingName}.cleanup`, binding.cleanup);
      assertOptionalObject(`${bindingName}.target`, binding.target, PRESENTATION_TARGET_KEYS);
    }
  }
}

function validateDelegationChain(name, chain) {
  if (chain == null) return;
  if (!Array.isArray(chain)) throw new Error(`${name} must be an array`);
  for (const [index, hop] of chain.entries()) {
    assertKnownObjectKeys(`${name}[${index}]`, hop, DELEGATION_HOP_KEYS);
    assertOptionalBoolean(`${name}[${index}].validated`, hop.validated);
  }
}

function validateTriggerConditionSyntax(condition) {
  if (condition == null) return;
  assertSafeString('trigger_condition', condition, { maxLength: MAX_TRIGGER_CONDITION_LENGTH });
  if (condition.startsWith('contains:')) {
    if (!condition.slice('contains:'.length)) {
      throw new Error('trigger_condition contains: pattern cannot be empty');
    }
    return;
  }
  if (condition.startsWith('regex:')) {
    const pattern = condition.slice('regex:'.length);
    if (!pattern) {
      throw new Error('trigger_condition regex pattern cannot be empty');
    }
    try {
      RE2JS.compile(pattern);
    } catch (err) {
      throw new Error(`Invalid trigger_condition regex: ${err.message}`, { cause: err });
    }
    return;
  }
  // Unknown prefix -- reject early rather than silently falling back to substring match
  throw new Error('trigger_condition must start with "contains:" or "regex:"');
}

function validateAgentJobSelections(job) {
  if ((job.session_target || 'isolated') !== 'isolated' || job.job_type === 'watchdog') return;
  const primary = { modelRef: job.payload_model || undefined, authProfile: job.auth_profile || undefined };
  const selections = [['primary', primary]];
  if (job.payload_model_fallback != null || job.auth_profile_fallback != null) {
    selections.push(['fallback', {
      modelRef: job.payload_model_fallback || primary.modelRef,
      authProfile: job.auth_profile_fallback != null ? job.auth_profile_fallback || undefined : primary.authProfile,
    }]);
  }
  for (const [name, selection] of selections) {
    try {
      if (selection.authProfile === 'inherit') {
        // The actual profile is resolved at dispatch. Check its required model
        // shape now, preserving any explicit suffix and never looking up state.
        const effective = normalizeAgentSelection({ modelRef: selection.modelRef }, job.agent_id ?? 'main');
        normalizeAgentSelection({ modelRef: effective.model, authProfile: effective.authProfile || 'inherited-profile' }, job.agent_id ?? 'main');
      } else {
        normalizeAgentSelection(selection, job.agent_id ?? 'main');
      }
    } catch (error) {
      throw new Error(`${name} model/profile selection is invalid: ${error.message}`, { cause: error });
    }
  }
}

export function validateJobSpec(opts, currentJob = null, mode = 'create') {
  if (!opts || typeof opts !== 'object' || Array.isArray(opts)) {
    throw new Error('Job spec must be an object');
  }

  const normalized = { ...opts };
  for (const key of [
    'enabled',
    'execution_read_only',
    'delete_after_run',
    'approval_required',
    'watchdog_self_destruct'
  ]) {
    if (typeof normalized[key] === 'boolean') {
      normalized[key] = normalized[key] ? 1 : 0;
    }
  }
  // payload_tools is accepted as an array of tool names and persisted as the
  // canonical JSON string (null clears it), like the v0.2 TEXT JSON fields.
  if ('payload_tools' in normalized) {
    normalized.payload_tools = normalizePayloadTools(normalized.payload_tools);
  }
  // Off has one stored form (NULL), so a job that never set fresh_session and
  // a job that turned it off again have the same execution contract.
  if ('fresh_session' in normalized) {
    if (![true, false, 1, 0, null, undefined].includes(normalized.fresh_session)) {
      throw new Error('fresh_session must be true, false, or null');
    }
    normalized.fresh_session = normalized.fresh_session ? 1 : null;
  }
  for (const key of [
    'delivery_channel',
    'delivery_to',
    'resource_pool',
    'preferred_session_key',
    'payload_model',
    'payload_model_fallback',
    'payload_thinking',
    'auth_profile',
    'auth_profile_fallback',
    'delivery_opt_out_reason',
    'origin',
    'source_channel',
    'source_target',
    'source_message_id',
    'source_thread_id',
    // v0.2 nullable strings
    'identity_principal',
    'identity_run_as',
    'identity_attestation',
    'identity_ref',
    'identity_subject_kind',
    'identity_subject_principal',
    'identity_trust_level',
    'identity_delegation_mode',
    'identity',
    'authorization_proof_ref',
    'authorization_proof',
    'authorization_ref',
    'authorization',
    'evidence_ref',
    'evidence',
    'contract_required_trust_level',
    'contract_trust_enforcement',
    'contract_sandbox',
    'contract_allowed_paths',
    'contract_network',
    'contract_audit',
    'child_credential_policy',
    'approval_risk_level',
    'approval_approver_scope',
    'output_format',
    'verify_shell',
    'verify_on_failure',
  ]) {
    if (key in normalized) normalized[key] = normalizeNullableString(normalized[key]);
  }

  const merged = { ...(currentJob || {}), ...normalized };
  if ('handoff_version' in normalized && normalized.handoff_version != null) {
    const parsed = Number(normalized.handoff_version);
    if (!Number.isInteger(parsed)) throw new Error('handoff_version must be an integer');
    normalized.handoff_version = parsed;
    merged.handoff_version = parsed;
  }
  const handoffVersion = Number(merged.handoff_version || 0);
  if (Number(currentJob?.handoff_version || 0) === 4 && handoffVersion !== 4) {
    throw Object.assign(
      new Error('Handoff v4 jobs cannot be downgraded or cleared'),
      { code: 'HANDOFF_ARTIFACT_DOWNGRADE_REFUSED' },
    );
  }
  if (handoffVersion !== 0 && handoffVersion !== 4) {
    throw new Error('Persisted handoff_version must be 4 when supplied');
  }
  if (handoffVersion === 4) {
    for (const [name, value] of [
      ['handoff_artifact_digest', merged.handoff_artifact_digest],
      ['effective_task_hash', merged.effective_task_hash],
    ]) {
      if (typeof value !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(value)) {
        throw new Error(`${name} must be a lowercase sha256 digest for handoff v4`);
      }
    }
    const requiresPayload = mode === 'create'
      || Number(currentJob?.handoff_version || 0) !== 4
      || 'handoff_artifact_digest' in normalized
      || 'effective_task_hash' in normalized;
    if (requiresPayload && normalized.handoff_artifact_payload == null) {
      throw new Error('handoff_artifact_payload is required when creating or replacing a v4 artifact');
    }
    if (normalized.handoff_artifact_payload != null) {
      const validated = assertValidHandoffArtifact(normalized.handoff_artifact_payload, {
        expectedDigest: merged.handoff_artifact_digest,
      });
      normalized.handoff_artifact_payload = validated.payload;
      merged.handoff_artifact_payload = validated.payload;
      if (validated.payload.compiled.effective_task_hash !== merged.effective_task_hash) {
        throw new Error('effective_task_hash does not match handoff_artifact_payload');
      }
    }
    // v31: delivery_summary is intentionally NOT part of the handoff v4 bound
    // field set (HANDOFF_V4_BOUND_FIELDS / schedulerJobExecutionProjection), so
    // a plain update could enable model processing and change the delivered
    // output without replacing the immutable artifact while artifact validation
    // still passes. Rather than bind the field (which would invalidate every
    // existing v4 artifact), reject opting v4 jobs into LLM summarization until
    // the v4 contract carries it. The field stays at its current value for v4
    // jobs and 'llm' is refused with a descriptive error.
    //
    // Since 0.6.11 (no schema bump) the gate fires ONLY when the caller
    // explicitly set 'llm' (raw input presence), never on the code default.
    // Since 0.6.11 the default for non-v4 jobs is 'llm' (unset means
    // summarize), so basing the gate on the defaulted/merged value would
    // reject every v4 create or update that does not mention the field. A v4 job that never sets the field keeps its
    // stored 'none' (no summarization, no error); a v4 create or update that
    // explicitly passes 'llm' is still refused.
    //
    // PR #91 finding: an explicit null is also refused for v4 jobs. A
    // null update is accepted and persisted as NULL, and the delivery-time
    // fallback treats a missing delivery_summary as 'llm'; without this gate
    // a v4 job could be flipped into summarization through that fallback,
    // violating the artifact contract. v4 jobs keep their stored value
    // ('none') and any caller attempt to change the field (to 'llm' or null)
    // is refused with the contract error code.
    const callerTouchedSummary = 'delivery_summary' in normalized
      && (normalized.delivery_summary === 'llm' || normalized.delivery_summary == null);
    if (callerTouchedSummary && handoffVersion === 4) {
      throw Object.assign(
        new Error('delivery_summary cannot be changed on handoff v4 jobs: the field is outside the v4 artifact binding contract (v4 jobs always store "none"); replace the artifact contract first to enable summarization'),
        { code: 'HANDOFF_V4_DELIVERY_SUMMARY_UNSUPPORTED' },
      );
    }
    // delivery_from changes the delivered body and is outside the v4 bound
    // field set, the same gap as delivery_summary above, so a v4 job cannot
    // carry a marker. Clearing it (null) is allowed; the dispatcher also
    // ignores the field for v4 jobs.
    const settingDeliveryFrom = 'delivery_from' in normalized
      || Number(currentJob?.handoff_version || 0) !== 4;
    if (settingDeliveryFrom && merged.delivery_from != null) {
      throw Object.assign(
        new Error('delivery_from is not supported for handoff v4 jobs: the field is outside the v4 artifact binding contract'),
        { code: 'HANDOFF_V4_DELIVERY_FROM_UNSUPPORTED' },
      );
    }
    // payload_tools is outside the v4 bound field set for the same reason as
    // delivery_from above: a plain update must not change the execution
    // contract behind the immutable artifact. Clearing it (null) is allowed;
    // the note builder also ignores the field for v4 jobs.
    const settingPayloadTools = 'payload_tools' in normalized
      || Number(currentJob?.handoff_version || 0) !== 4;
    if (settingPayloadTools && merged.payload_tools != null) {
      throw Object.assign(
        new Error('payload_tools is not supported for handoff v4 jobs: the field is outside the v4 artifact binding contract'),
        { code: 'HANDOFF_V4_PAYLOAD_TOOLS_UNSUPPORTED' },
      );
    }
    // The v4 artifact binds preferred_session_key but has no field for
    // fresh_session, so a v4 job cannot change its session behind the artifact.
    // Clearing it (null) is allowed; the dispatcher also ignores it for v4 jobs.
    const settingFreshSession = 'fresh_session' in normalized
      || Number(currentJob?.handoff_version || 0) !== 4;
    if (settingFreshSession && merged.fresh_session) {
      throw Object.assign(
        new Error('fresh_session is not supported for handoff v4 jobs: the field is outside the v4 artifact binding contract'),
        { code: 'HANDOFF_V4_FRESH_SESSION_UNSUPPORTED' },
      );
    }
  } else if (
    normalized.handoff_artifact_digest != null
    || normalized.handoff_artifact_payload != null
    || normalized.effective_task_hash != null
  ) {
    throw new Error('Handoff artifact fields require handoff_version 4');
  }
  const isChild = !!merged.parent_id;
  if (mode === 'create' || 'schedule_kind' in normalized) {
    assertEnum('schedule_kind', merged.schedule_kind || 'cron', VALID_SCHEDULE_KINDS);
  }

  if (mode === 'create' || 'name' in normalized) {
    assertSafeString('name', merged.name, { maxLength: 200 });
  }
  if (mode === 'create' || 'payload_message' in normalized) {
    assertSafeString('payload_message', merged.payload_message, { maxLength: 100000 });
  }
  if (mode === 'create' || 'agent_id' in normalized) {
    assertValidAgentId(merged.agent_id ?? 'main');
  }
  if (mode === 'create' || 'session_target' in normalized || 'payload_kind' in normalized) {
    const finalTarget = merged.session_target || 'isolated';
    const finalKind = merged.payload_kind || (finalTarget === 'main' ? 'systemEvent' : finalTarget === 'shell' ? 'shellCommand' : 'agentTurn');
    validateJobPayload(finalTarget, finalKind);
  }
  const isAtJob = merged.schedule_kind === 'at';
  if (isChild && isAtJob) {
    throw new Error('child jobs cannot use schedule_kind "at" -- use trigger_delay_s for delayed chain execution');
  }
  const triggerFieldsTouched = mode === 'create'
    || 'parent_id' in normalized
    || 'trigger_on' in normalized
    || 'trigger_delay_s' in normalized
    || 'trigger_condition' in normalized;
  if (isChild && !merged.trigger_on) {
    throw new Error('child jobs require trigger_on ("success", "failure", or "complete")');
  }
  if (!isChild && triggerFieldsTouched) {
    if (merged.trigger_on != null) {
      throw new Error('trigger_on is a child-only field');
    }
    if ((merged.trigger_delay_s || 0) > 0) {
      throw new Error('trigger_delay_s is a child-only field');
    }
    if (merged.trigger_condition != null) {
      throw new Error('trigger_condition is a child-only field');
    }
  }
  if (!isChild && !isAtJob && !merged.schedule_cron) {
    throw new Error('schedule_cron is required for root cron jobs');
  }
  if (isAtJob && !merged.schedule_at) {
    throw new Error('schedule_at is required for at-jobs (use --at or --in)');
  }
  if (merged.schedule_cron) {
    assertSafeString('schedule_cron', merged.schedule_cron, { maxLength: 128 });
    const sentinelUsedAsRealCron = merged.schedule_cron === AT_JOB_CRON_SENTINEL && !isAtJob && !isChild;
    if (sentinelUsedAsRealCron && (
      mode === 'create'
      || 'schedule_cron' in normalized
      || 'schedule_kind' in normalized
      || 'parent_id' in normalized
    )) {
      throw new Error('schedule_cron cannot use the reserved at-job sentinel for root cron jobs');
    }
    // Skip cron validation for the sentinel (never-fires placeholder for at-jobs/children)
    if (merged.schedule_cron !== AT_JOB_CRON_SENTINEL) {
      nextRunFromCron(merged.schedule_cron, merged.schedule_tz || 'UTC');
    }
  }
  if (merged.schedule_at != null) {
    assertSafeString('schedule_at', merged.schedule_at, { maxLength: 64 });
    normalized.schedule_at = normalizeSqliteUtcDateTime('schedule_at', merged.schedule_at);
    merged.schedule_at = normalized.schedule_at;
  }
  // next_run_at and last_run_at are compared as text against datetime('now'),
  // so an ISO value ('2026-12-19T09:00:00Z') would sort after every
  // 'YYYY-MM-DD HH:MM:SS' value of the same day. Store them in SQLite form.
  for (const key of ['next_run_at', 'last_run_at']) {
    if (normalized[key] == null || normalized[key] === '') continue;
    normalized[key] = normalizeSqliteUtcDateTime(key, normalized[key]);
    merged[key] = normalized[key];
  }
  if (mode === 'create' || 'schedule_tz' in normalized) {
    assertSafeString('schedule_tz', merged.schedule_tz || 'UTC', { maxLength: 128 });
    if (merged.schedule_tz && merged.schedule_tz !== 'UTC') {
      try { Intl.DateTimeFormat(undefined, { timeZone: merged.schedule_tz }); }
      catch { throw new Error(`schedule_tz "${merged.schedule_tz}" is not a valid IANA timezone`); }
    }
  }

  assertEnum('overlap_policy', merged.overlap_policy || 'skip', VALID_OVERLAP_POLICIES);
  assertEnum('delivery_mode', merged.delivery_mode || 'announce', VALID_DELIVERY_MODES);
  assertEnum('delivery_summary', merged.delivery_summary || 'none', VALID_DELIVERY_SUMMARY);
  if (mode === 'create' || 'delivery_from' in normalized) {
    assertDeliveryFrom(merged.delivery_from);
  }
  // Tool grants are an agent-turn declaration; a shell job has no tool surface
  // to declare them for. This also fires when an update flips an agent job
  // with a stored declaration to session_target 'shell'.
  if (merged.payload_tools != null && (merged.session_target || 'isolated') === 'shell') {
    throw new Error("payload_tools is only supported for agent jobs (session_target 'main' or 'isolated')");
  }

  // Checked against the merged row, so an update cannot reach a contradictory
  // combination one field at a time. Only when a field involved is touched: an
  // older release after a rollback can store the combination, and the
  // dispatcher's own bookkeeping updates of that row must still succeed.
  const freshSessionFieldsTouched = mode === 'create' || [
    'fresh_session', 'preferred_session_key', 'session_target', 'job_type',
  ].some(key => key in normalized);
  if (freshSessionFieldsTouched && merged.fresh_session) {
    if ((merged.session_target || 'isolated') !== 'isolated' || (merged.job_type || 'standard') === 'watchdog') {
      throw new Error("fresh_session is only supported for isolated agent jobs (session_target 'isolated', not watchdog)");
    }
    if (merged.preferred_session_key != null) {
      throw new Error('fresh_session cannot be combined with preferred_session_key: one asks for a new session per run, the other pins a session');
    }
  }

  // INSERT-only: enforce delivery_to for all non-exempt jobs.
  // Exempt from this requirement:
  //   - job_type='watchdog' (internal health monitor jobs)
  //   - name starts with 'watchdog:' (watchdog jobs by naming convention)
  //   - session_target='main' (the main session is the default delivery surface)
  //   - delivery_mode='none' (explicitly opted out of delivery)
  if (mode === 'create') {
    const _target = merged.session_target || 'isolated';
    const _dmode = merged.delivery_mode || 'announce';
    const _type = merged.job_type || 'standard';
    const _name = String(merged.name || '');
    const _isExempt =
      _type === 'watchdog' ||
      _name.startsWith('watchdog:') ||
      _target === 'main' ||
      _dmode === 'none';
    if (!_isExempt && (!merged.delivery_to || String(merged.delivery_to).trim() === '')) {
      throw new Error(
        'delivery_to is required on job insert. Set it to the origin chat_id ' +
        '(e.g. -1001234567890 for a group chat, or 987654321 for a personal DM).'
      );
    }
  }

  // Enforce: delivery_to is required when delivery_mode is explicitly set to
  // 'announce' or 'announce-always'. Validates on create (when delivery_mode is
  // explicitly provided) and on update (when delivery_mode is being changed or
  // the merged record would end up in announce mode without a delivery_to).
  // Exempt: watchdog jobs, session_target='main' (the main session is the default delivery surface).
  {
    const modeExplicitlySet = 'delivery_mode' in normalized;
    const deliveryToExplicitlySet = 'delivery_to' in normalized;
    const effectiveMode = merged.delivery_mode || 'announce';
    const isAnnounceMode = ['announce', 'announce-always'].includes(effectiveMode);
    const _announceExempt =
      (merged.job_type || 'standard') === 'watchdog' ||
      String(merged.name || '').startsWith('watchdog:') ||
      (merged.session_target || 'isolated') === 'main';

    if (isAnnounceMode && !_announceExempt && (mode === 'create' || modeExplicitlySet || deliveryToExplicitlySet)) {
      // Re-evaluate: if mode is being set to announce OR delivery_to is being
      // cleared on an announce-mode job, check the merged delivery_to is present.
      if (!merged.delivery_to || (typeof merged.delivery_to === 'string' && merged.delivery_to.trim() === '')) {
        throw new Error(
          'delivery_to is required when delivery_mode is "announce" or "announce-always"'
        );
      }
    }
  }

  {
    const isAgentTurn =
      !isChild &&
      (merged.payload_kind === 'agentTurn' ||
       ((!merged.payload_kind) && (merged.session_target || 'isolated') === 'isolated'));
    const effectiveDeliveryMode = merged.delivery_mode || 'announce';
    if (isAgentTurn && effectiveDeliveryMode === 'none' && !merged.delivery_opt_out_reason) {
      throw new Error(
        'agentTurn jobs with delivery_mode "none" require delivery_opt_out_reason. ' +
        'Set delivery_to + delivery_channel, or pass delivery_opt_out_reason to explicitly skip delivery.'
      );
    }
  }

  assertEnum('payload_scope', merged.payload_scope || 'own', VALID_PAYLOAD_SCOPES);
  assertEnum('delivery_guarantee', merged.delivery_guarantee || 'at-most-once', VALID_DELIVERY_GUARANTEES);
  assertEnum('job_class', merged.job_class || 'standard', VALID_JOB_CLASSES);
  assertEnum('approval_auto', merged.approval_auto || 'reject', VALID_APPROVAL_AUTO);
  if (merged.approval_risk_level != null) {
    assertEnum('approval_risk_level', merged.approval_risk_level, VALID_APPROVAL_RISK_LEVELS);
  }
  if (merged.output_format != null) {
    assertEnum('output_format', merged.output_format, VALID_OUTPUT_FORMATS);
  }
  if (merged.verify_shell != null) {
    assertSafeString('verify_shell', merged.verify_shell, { maxLength: 100000 });
  }
  if (merged.verify_on_failure != null) {
    assertEnum('verify_on_failure', merged.verify_on_failure, VALID_VERIFY_ON_FAILURE);
  }
  assertEnum('context_retrieval', merged.context_retrieval || 'none', VALID_CONTEXT_RETRIEVAL);
  assertEnum('job_type', merged.job_type || 'standard', VALID_JOB_TYPES);
  assertEnum('execution_intent', merged.execution_intent || 'execute', VALID_EXECUTION_INTENTS);
  assertEnum('shell_env_policy', merged.shell_env_policy || 'minimal', VALID_SHELL_ENV_POLICIES);
  if (merged.approval_approver_scope != null) {
    assertSafeString('approval_approver_scope', merged.approval_approver_scope, { maxLength: 256 });
    const localName = '[A-Za-z0-9@._/-]+';
    const localPrincipal = `(?:${localName}|local-user:[0-9]+)`;
    const allowedScope = new RegExp(
      `^(?:${localPrincipal}|user:${localName}|uid:[0-9]+|exact:${localPrincipal}|principal:${localPrincipal})$`,
    );
    if (!allowedScope.test(merged.approval_approver_scope)) {
      throw new Error(
        'approval_approver_scope must identify an authenticatable local OS account using exact, user:, uid:, or principal:',
      );
    }
    if (!merged.approval_required) {
      throw new Error('approval_approver_scope requires approval_required');
    }
    if ((merged.approval_auto || 'reject') === 'approve') {
      throw new Error('approval_auto "approve" cannot be used with approval_approver_scope');
    }
  }
  if (merged.execution_intent === 'fire-and-forget' && (merged.session_target || 'isolated') !== 'main') {
    throw new Error('execution_intent "fire-and-forget" is only supported for session_target "main"');
  }
  if (handoffVersion === 4 && merged.execution_intent === 'fire-and-forget') {
    throw new Error(
      'Handoff v4 does not support execution_intent "fire-and-forget" because the main-session system-event transport cannot enforce artifact-bound Gateway requests',
    );
  }
  if (merged.execution_intent === 'fire-and-forget' && merged.output_format != null) {
    throw new Error('output_format is not supported for execution_intent "fire-and-forget" because no synchronous task output exists');
  }
  if (merged.execution_intent === 'fire-and-forget' && merged.verify_shell != null) {
    throw new Error('verify_shell is not supported for execution_intent "fire-and-forget" because no synchronous task completion exists');
  }
  if (
    merged.execution_intent === 'fire-and-forget'
    && (merged.evidence != null || merged.evidence_ref != null)
  ) {
    throw new Error('evidence is not supported for execution_intent "fire-and-forget" because no synchronous execution result exists');
  }
  if (
    (merged.job_type || 'standard') === 'watchdog'
    && (merged.evidence != null || merged.evidence_ref != null)
  ) {
    throw new Error('evidence is not supported for watchdog jobs because watchdog_check_cmd is a separate execution contract');
  }
  if ((merged.job_type || 'standard') === 'watchdog' && merged.output_format != null) {
    throw new Error('output_format is not supported for watchdog jobs because watchdog delivery occurs inside its health-check contract');
  }
  if ((merged.job_type || 'standard') === 'watchdog' && merged.verify_shell != null) {
    throw new Error('verify_shell is not supported for watchdog jobs because watchdog delivery occurs inside its health-check contract');
  }

  if (merged.trigger_on != null) {
    assertEnum('trigger_on', merged.trigger_on, VALID_TRIGGERS);
  }
  validateTriggerConditionSyntax(merged.trigger_condition);

  if (mode === 'create' || 'delivery_channel' in normalized) {
    assertSafeString('delivery_channel', merged.delivery_channel, { allowEmpty: false, maxLength: 64 });
  }
  if (mode === 'create' || 'delivery_to' in normalized) {
    assertSafeString('delivery_to', merged.delivery_to, { allowEmpty: false, maxLength: 256 });
  }
  if (mode === 'create' || 'resource_pool' in normalized) {
    assertSafeString('resource_pool', merged.resource_pool, { allowEmpty: false, maxLength: 128 });
  }
  if (mode === 'create' || 'preferred_session_key' in normalized) {
    if (merged.preferred_session_key != null) {
      assertValidSessionKey(merged.preferred_session_key, 'preferred_session_key');
    }
  }
  if (mode === 'create' || 'payload_model' in normalized) {
    assertSafeString('payload_model', merged.payload_model, { allowEmpty: false, maxLength: 256 });
  }
  if (mode === 'create' || 'payload_model_fallback' in normalized) {
    assertSafeString('payload_model_fallback', merged.payload_model_fallback, { allowEmpty: false, maxLength: 256 });
  }
  if (mode === 'create' || 'payload_thinking' in normalized) {
    assertSafeString('payload_thinking', merged.payload_thinking, { allowEmpty: false, maxLength: 64 });
  }
  if (mode === 'create' || 'auth_profile' in normalized) {
    if (merged.auth_profile != null) {
      if (typeof merged.auth_profile !== 'string') {
        throw new Error('auth_profile must be a string or null');
      }
      assertSafeString('auth_profile', merged.auth_profile, { allowEmpty: false, maxLength: 256 });
    }
  }
  if (mode === 'create' || 'auth_profile_fallback' in normalized) {
    if (merged.auth_profile_fallback != null) {
      if (typeof merged.auth_profile_fallback !== 'string') {
        throw new Error('auth_profile_fallback must be a string or null');
      }
      assertSafeString('auth_profile_fallback', merged.auth_profile_fallback, { allowEmpty: false, maxLength: 256 });
    }
  }

  if (mode === 'create' || normalized.enabled || [
    'session_target', 'job_type', 'agent_id', 'payload_model', 'payload_model_fallback', 'auth_profile', 'auth_profile_fallback',
  ].some(key => key in normalized)) {
    validateAgentJobSelections(merged);
  }

  // Origin tracking (v20): required on creation for root (non-child) jobs.
  // Format convention: "<channel>:<id>" e.g. "telegram:<your-user-id>", "telegram:<your-group-id>", or "system" for automated jobs.
  // Child jobs inherit origin context from parent and are exempt from this requirement.
  const promotedToRoot = mode === 'update'
    && !!currentJob?.parent_id
    && 'parent_id' in normalized
    && !isChild;
  if ((mode === 'create' || promotedToRoot) && !isChild && !merged.origin) {
    throw new Error(
      'origin is required on job creation -- pass the chat_id or channel identifier where the job was requested from ' +
      '(e.g. "telegram:<your-user-id>", "telegram:<your-group-id>", "system" for automated/cron jobs).'
    );
  }
  if (mode === 'create' || 'origin' in normalized) {
    assertSafeString('origin', merged.origin, { allowEmpty: false, maxLength: 256 });
  }
  const sourceFields = ['source_channel', 'source_target', 'source_message_id', 'source_thread_id'];
  const hasSourceEnvelope = sourceFields.some(field => merged[field] != null);
  if (hasSourceEnvelope) {
    for (const field of ['source_channel', 'source_target', 'source_message_id']) {
      if (merged[field] == null) {
        throw new Error(`${field} is required when any authoritative source field is set`);
      }
    }
    assertSafeString('source_channel', merged.source_channel, { allowEmpty: false, maxLength: 64 });
    assertSafeString('source_target', merged.source_target, { allowEmpty: false, maxLength: 256 });
    assertSafeString('source_message_id', merged.source_message_id, { allowEmpty: false, maxLength: 256 });
    assertSafeString('source_thread_id', merged.source_thread_id, { allowEmpty: false, maxLength: 256 });
    const sourceContext = parseSourceContext({
      channel: merged.source_channel,
      target: merged.source_target,
      messageId: merged.source_message_id,
      threadId: merged.source_thread_id,
    }, 'authoritative job source');
    const deliveryChannel = merged.job_type === 'watchdog'
      ? merged.watchdog_alert_channel
      : merged.delivery_channel;
    const deliveryTarget = merged.job_type === 'watchdog'
      ? merged.watchdog_alert_target
      : merged.delivery_to;
    assertRouteMatchesSource(sourceContext, deliveryChannel, deliveryTarget, 'job delivery route');
    const originRoute = parseOriginRoute(merged.origin, 'job origin');
    if (!originRoute) throw new Error('job origin must match the authoritative source envelope');
    assertRouteMatchesSource(sourceContext, originRoute.channel, originRoute.target, 'job origin');
    normalized.source_channel = sourceContext.channel;
    normalized.source_target = sourceContext.target;
    normalized.source_message_id = sourceContext.messageId;
    normalized.source_thread_id = sourceContext.threadId;
  }
  if (mode === 'update' && currentJob && sourceFields.some(field => currentJob[field] != null)) {
    const sourceWasPatched = sourceFields.some(field => Object.hasOwn(opts, field));
    if (sourceWasPatched) {
      const previousSource = parseSourceContext({
        channel: currentJob.source_channel,
        target: currentJob.source_target,
        messageId: currentJob.source_message_id,
        threadId: currentJob.source_thread_id,
      }, 'stored authoritative job source');
      if (!hasSourceEnvelope || !sameSourceContext(previousSource, {
        channel: merged.source_channel,
        target: merged.source_target,
        messageId: merged.source_message_id,
        threadId: merged.source_thread_id,
      })) {
        throw new Error('authoritative job source fields are immutable once persisted');
      }
    }
  }

  // --- v0.2 Identity ---
  assertSafeString('identity_principal', merged.identity_principal, { maxLength: 512 });
  assertSafeString('identity_run_as', merged.identity_run_as, { maxLength: 256 });
  assertSafeString('identity_attestation', merged.identity_attestation, { maxLength: 256 });
  assertSafeString('identity_ref', merged.identity_ref, { maxLength: 256 });
  assertEnum('identity_subject_kind', merged.identity_subject_kind,
    new Set(['agent', 'service', 'workload', 'user', 'composite', 'delegated-agent', 'unknown']),
    { nullable: true });
  assertSafeString('identity_subject_principal', merged.identity_subject_principal, { maxLength: 512 });
  assertEnum('identity_trust_level', merged.identity_trust_level,
    new Set(['untrusted', 'restricted', 'supervised', 'autonomous']),
    { nullable: true });
  assertEnum('identity_delegation_mode', merged.identity_delegation_mode,
    new Set(['none', 'on-behalf-of', 'impersonation']),
    { nullable: true });
  assertJsonBlob('identity', merged.identity);
  if (merged.identity) {
    const identityBlob = JSON.parse(merged.identity);
    assertKnownObjectKeys('identity', identityBlob, new Set([
      'id', 'ref', 'provider', 'provider_config', 'scope', 'subject', 'auth', 'trust',
      'presentation', 'credential_handoff', 'subject_kind', 'identity_subject_kind',
      'principal', 'identity_principal', 'trust_level', 'identity_trust_level',
      'delegation_mode', 'identity_delegation_mode', 'delegation_chain',
      'delegation_policy',
    ]));
    assertOptionalObject('identity.subject', identityBlob.subject, IDENTITY_SUBJECT_KEYS);
    assertOptionalObject('identity.auth', identityBlob.auth, IDENTITY_AUTH_KEYS);
    if (identityBlob.auth) {
      assertOptionalBoolean('identity.auth.required', identityBlob.auth.required);
      assertOptionalStringArray('identity.auth.scopes', identityBlob.auth.scopes);
      if (identityBlob.auth.inputs != null) {
        assertKnownObjectKeys(
          'identity.auth.inputs',
          identityBlob.auth.inputs,
          new Set(Object.keys(identityBlob.auth.inputs)),
        );
        for (const [inputName, valueFrom] of Object.entries(identityBlob.auth.inputs)) {
          assertKnownObjectKeys(`identity.auth.inputs.${inputName}`, valueFrom, VALUE_FROM_KEYS);
        }
      }
    }
    assertOptionalObject('identity.trust', identityBlob.trust, IDENTITY_TRUST_KEYS);
    if (identityBlob.trust) {
      assertOptionalObject(
        'identity.trust.constraints',
        identityBlob.trust.constraints,
        IDENTITY_TRUST_CONSTRAINT_KEYS,
      );
      assertOptionalBoolean(
        'identity.trust.constraints.require_justification',
        identityBlob.trust.constraints?.require_justification,
      );
    }
    validatePresentation('identity.presentation', identityBlob.presentation);
    validatePresentation('identity.credential_handoff', identityBlob.credential_handoff);
    validateDelegationChain('identity.delegation_chain', identityBlob.delegation_chain);
    const delegationPolicy = identityBlob.auth?.delegation_policy || identityBlob.delegation_policy;
    if (delegationPolicy != null) {
      assertKnownObjectKeys('identity delegation policy', delegationPolicy, new Set([
        'max_depth', 'allowed_delegators', 'require_grant_per_hop',
      ]));
      if (delegationPolicy.max_depth != null) assertInt('identity delegation policy max_depth', delegationPolicy.max_depth, 1);
      if (delegationPolicy.allowed_delegators != null && (
        !Array.isArray(delegationPolicy.allowed_delegators)
        || delegationPolicy.allowed_delegators.some(value => typeof value !== 'string' || !value)
      )) {
        throw new Error('identity delegation policy allowed_delegators must be an array of non-empty strings');
      }
      if (delegationPolicy.require_grant_per_hop != null && typeof delegationPolicy.require_grant_per_hop !== 'boolean') {
        throw new Error('identity delegation policy require_grant_per_hop must be a boolean');
      }
    }
    const presentation = identityBlob && typeof identityBlob === 'object' && !Array.isArray(identityBlob)
      ? (identityBlob.presentation || identityBlob.credential_handoff || null)
      : null;
    if (presentation && typeof presentation === 'object' && !Array.isArray(presentation)) {
      const finalTarget = merged.session_target || 'isolated';
      if (finalTarget === 'main') {
        throw new Error('identity presentation / credential_handoff is not supported for session_target "main"');
      }
      if (finalTarget !== 'shell' && finalTarget !== 'isolated') {
        throw new Error(`identity presentation / credential_handoff is not supported for session_target ${JSON.stringify(finalTarget)}`);
      }
    }
  }

  // --- v0.2 Authorization Proof ---
  assertSafeString('authorization_proof_ref', merged.authorization_proof_ref, { maxLength: 256 });
  assertJsonBlob('authorization_proof', merged.authorization_proof);
  if (merged.authorization_proof) {
    const proofBlob = JSON.parse(merged.authorization_proof);
    assertKnownObjectKeys('authorization_proof', proofBlob, new Set([
      'id', 'ref', 'method', 'issuer', 'audience', 'jwks_uri', 'public_key',
      'allowed_signers', 'principal', 'namespace', 'ca_certificate',
      'ca_certificate_from', 'proof', 'claims', 'verify', 'verifier', 'provider',
    ]));
    if (proofBlob.method != null && !['none', 'jwt', 'detached-signature', 'certificate'].includes(proofBlob.method)) {
      throw new Error('authorization_proof.method must be "none", "jwt", "detached-signature", or "certificate"');
    }
    assertOptionalObject('authorization_proof.verify', proofBlob.verify, new Set(['required']));
    assertOptionalBoolean('authorization_proof.verify.required', proofBlob.verify?.required);
    assertOptionalObject('authorization_proof.proof', proofBlob.proof, new Set(['value_from']));
    assertOptionalObject('authorization_proof.proof.value_from', proofBlob.proof?.value_from, VALUE_FROM_KEYS);
    if (handoffVersion === 4 && proofBlob.method && proofBlob.method !== 'none') {
      const valueFrom = proofBlob.proof?.value_from;
      const sources = valueFrom && typeof valueFrom === 'object'
        ? Object.keys(valueFrom).filter(key => valueFrom[key] != null)
        : [];
      if (sources.length !== 1 || !['env', 'file'].includes(sources[0])) {
        throw new Error('handoff v4 authorization proof requires exactly one env or file source');
      }
    }
  }

  // --- v0.2 Authorization ---
  assertSafeString('authorization_ref', merged.authorization_ref, { maxLength: 256 });
  assertJsonBlob('authorization', merged.authorization);
  if (merged.authorization) {
    const authorizationBlob = JSON.parse(merged.authorization);
    assertKnownObjectKeys('authorization', authorizationBlob, new Set([
      'id', 'ref', 'provider', 'authorization_provider', 'provider_config',
      'on_error', 'request', 'decision', 'reason', 'depends_on_trust',
      'requires_identity',
    ]));
    assertOptionalObject('authorization.request', authorizationBlob.request, new Set(['include']));
    assertOptionalStringArray('authorization.request.include', authorizationBlob.request?.include);
    if (authorizationBlob.decision && typeof authorizationBlob.decision === 'object') {
      if (!authorizationBlob.provider && !authorizationBlob.authorization_provider) {
        throw new Error('authorization.decision mapping objects require an authorization provider');
      }
      assertKnownObjectKeys('authorization.decision', authorizationBlob.decision, new Set([
        'allow_values', 'deny_values', 'escalate_values',
      ]));
      assertOptionalStringArray('authorization.decision.allow_values', authorizationBlob.decision.allow_values);
      assertOptionalStringArray('authorization.decision.deny_values', authorizationBlob.decision.deny_values);
      assertOptionalStringArray('authorization.decision.escalate_values', authorizationBlob.decision.escalate_values);
    } else if (authorizationBlob.decision != null && typeof authorizationBlob.decision !== 'string') {
      throw new Error('authorization.decision must be a string or decision mapping object');
    }
    assertOptionalBoolean('authorization.depends_on_trust', authorizationBlob.depends_on_trust);
    assertOptionalBoolean('authorization.requires_identity', authorizationBlob.requires_identity);
    if (
      typeof authorizationBlob.decision === 'string'
      && !['permit', 'deny', 'escalate'].includes(authorizationBlob.decision)
    ) {
      throw new Error('authorization.decision must be "permit", "deny", or "escalate"');
    }
  }

  // --- v0.2 Evidence ---
  assertSafeString('evidence_ref', merged.evidence_ref, { maxLength: 256 });
  assertJsonBlob('evidence', merged.evidence);
  if (merged.evidence) {
    const evidenceBlob = JSON.parse(merged.evidence);
    assertKnownObjectKeys('evidence', evidenceBlob, new Set([
      'id', 'ref', 'provider', 'methods', 'provider_config', 'payload', 'verify',
      'collect', 'retention', 'format', 'payload_hash', 'provider_config_hash',
    ]));
    if (evidenceBlob.id != null) {
      assertSafeString('evidence.id', evidenceBlob.id, { allowEmpty: false, maxLength: 256 });
    }
    if (evidenceBlob.ref != null) {
      assertSafeString('evidence.ref', evidenceBlob.ref, { allowEmpty: false, maxLength: 256 });
    }
    if (evidenceBlob.ref && merged.evidence_ref && evidenceBlob.ref !== merged.evidence_ref) {
      throw new Error('evidence.ref must match evidence_ref when both are provided');
    }
    const provider = evidenceBlob.provider || null;
    const methods = evidenceBlob.methods == null
      ? []
      : Array.isArray(evidenceBlob.methods)
        ? evidenceBlob.methods
        : null;
    if (methods === null || methods.some(method => typeof method !== 'string' || !method)) {
      throw new Error('evidence.methods must be an array of non-empty strings');
    }
    if (handoffVersion === 4) {
      if (!provider) throw new Error('handoff v4 evidence requires a provider');
      if (methods.length === 0) throw new Error('handoff v4 evidence requires at least one provider method');
      for (const field of ['payload_hash', 'provider_config_hash']) {
        if (!Object.hasOwn(evidenceBlob, field)) {
          throw new Error(`handoff v4 evidence requires ${field}`);
        }
        if (evidenceBlob[field] != null
          && !/^sha256:[0-9a-f]{64}$/.test(evidenceBlob[field])) {
          throw new Error(`evidence.${field} must be a lowercase sha256 digest or null`);
        }
      }
      if (evidenceBlob.payload && evidenceBlob.payload_hash == null) {
        throw new Error('handoff v4 evidence payload requires payload_hash');
      }
    } else {
      if (Object.hasOwn(evidenceBlob, 'payload_hash')
        || Object.hasOwn(evidenceBlob, 'provider_config_hash')) {
        throw new Error('evidence hash bindings require handoff v4');
      }
      if (evidenceBlob.methods != null && (methods.length !== 1 || methods[0] !== 'sha256')) {
        throw new Error('evidence.methods must contain exactly one sha256 method');
      }
      if (evidenceBlob.verify?.required === true) {
        throw new Error('evidence.verify.required is not supported by the scheduler checksum evidence backend');
      }
    }
    assertOptionalObject('evidence.verify', evidenceBlob.verify, new Set(['required']));
    assertOptionalBoolean('evidence.verify.required', evidenceBlob.verify?.required);
    assertOptionalObject('evidence.payload', evidenceBlob.payload, new Set(['bind', 'context', 'format']));
    assertOptionalStringArray('evidence.payload.bind', evidenceBlob.payload?.bind);
    if (evidenceBlob.payload?.bind && new Set(evidenceBlob.payload.bind).size !== evidenceBlob.payload.bind.length) {
      throw new Error('evidence.payload.bind must not contain duplicates');
    }
    if (evidenceBlob.payload?.context != null) {
      if (
        typeof evidenceBlob.payload.context !== 'object'
        || Array.isArray(evidenceBlob.payload.context)
        || evidenceBlob.payload.context === null
      ) {
        throw new Error('evidence.payload.context must be an object');
      }
      if (Buffer.byteLength(JSON.stringify(evidenceBlob.payload.context), 'utf8') > 16 * 1024) {
        throw new Error('evidence.payload.context must not exceed 16384 bytes');
      }
    }
    if (evidenceBlob.payload?.bind?.some(binding => !VALID_CHECKSUM_EVIDENCE_BINDINGS.has(binding))) {
      throw new Error(
        `evidence.payload.bind contains unsupported checksum binding; supported values are: ${[...VALID_CHECKSUM_EVIDENCE_BINDINGS].join(', ')}`,
      );
    }
    const requestedBindings = new Set(evidenceBlob.payload?.bind || []);
    const collectedEvidence = new Set(evidenceBlob.collect || [
      'result', 'identity', 'authorization', 'governance', 'stdout', 'stderr', 'exit_code',
    ]);
    const hasIdentityDeclaration = Boolean(
      merged.identity
      || merged.identity_ref
      || merged.identity_principal
      || merged.identity_run_as
      || merged.identity_attestation
      || merged.identity_subject_kind
      || merged.identity_subject_principal
      || merged.identity_trust_level
      || merged.identity_delegation_mode
    );
    const identityBlob = merged.identity ? JSON.parse(merged.identity) : null;
    const hasCredentialHandoff = Boolean(
      identityBlob?.presentation || identityBlob?.credential_handoff,
    );
    const bindingPrerequisites = [
      ['identity', collectedEvidence.has('identity') && hasIdentityDeclaration],
      ['trust', collectedEvidence.has('identity') && Boolean(hasIdentityDeclaration || merged.contract_required_trust_level)],
      ['authorization', collectedEvidence.has('authorization') && Boolean(merged.authorization || merged.authorization_ref)],
      ['authorization_proof', collectedEvidence.has('authorization') && Boolean(merged.authorization_proof || merged.authorization_proof_ref)],
      ['delegation', collectedEvidence.has('identity') && hasIdentityDeclaration],
      ['credential_handoff', collectedEvidence.has('identity') && hasCredentialHandoff],
      ['context', Object.keys(evidenceBlob.payload?.context || {}).length > 0],
    ];
    for (const [binding, available] of bindingPrerequisites) {
      if (requestedBindings.has(binding) && !available) {
        throw new Error(`evidence.payload.bind ${binding} requires its declared runtime input and matching evidence.collect category`);
      }
    }
    if (evidenceBlob.retention != null) {
      if (
        typeof evidenceBlob.retention !== 'string'
        || !/^(?:forever|indefinite|[1-9]\d*(?:m|h|d|w|y))$/i.test(evidenceBlob.retention.trim())
      ) {
        throw new Error('evidence.retention must be forever or a positive duration such as 30d');
      }
      const retentionMatch = /^(\d+)([mhdwy])$/i.exec(evidenceBlob.retention.trim());
      if (retentionMatch) {
        const unitYears = { m: 1 / 525600, h: 1 / 8760, d: 1 / 365, w: 7 / 365, y: 1 };
        if (Number(retentionMatch[1]) * unitYears[retentionMatch[2].toLowerCase()] > 100) {
          throw new Error('evidence.retention must not exceed 100 years');
        }
      }
    }
    if (handoffVersion !== 4 && provider && !['sha256', 'checksum'].includes(provider)) {
      throw new Error(`evidence provider ${JSON.stringify(provider)} is not supported; the scheduler currently supports only sha256 checksum evidence`);
    }
    if (handoffVersion !== 4 && methods.some(method => method !== 'sha256')) {
      throw new Error('evidence.methods contains an unsupported method; the scheduler currently supports only sha256');
    }
    if (evidenceBlob.provider_config != null
      && (typeof evidenceBlob.provider_config !== 'object' || Array.isArray(evidenceBlob.provider_config))) {
      throw new Error('evidence.provider_config must be an object or null');
    }
    if (handoffVersion !== 4
      && evidenceBlob.provider_config != null
      && Object.keys(evidenceBlob.provider_config).length > 0) {
      throw new Error('evidence.provider_config is not supported by the scheduler checksum evidence backend');
    }
    const evidenceFormat = evidenceBlob.payload?.format || evidenceBlob.format || null;
    if (evidenceFormat && !['canonical-json', 'json'].includes(evidenceFormat)) {
      throw new Error('evidence format must be "canonical-json" or "json"');
    }
    if (evidenceBlob.collect != null) {
      const supportedCollect = new Set([
        'result', 'identity', 'authorization', 'governance', 'stdout', 'stderr', 'exit_code',
      ]);
      if (
        !Array.isArray(evidenceBlob.collect)
        || evidenceBlob.collect.length === 0
        || evidenceBlob.collect.some(item => typeof item !== 'string' || !supportedCollect.has(item))
      ) {
        throw new Error(`evidence.collect must be a non-empty array containing: ${[...supportedCollect].join(', ')}`);
      }
      if (new Set(evidenceBlob.collect).size !== evidenceBlob.collect.length) {
        throw new Error('evidence.collect must not contain duplicates');
      }
    }
    if (evidenceBlob.payload?.format && !['canonical-json', 'json'].includes(evidenceBlob.payload.format)) {
      throw new Error('evidence.payload.format must be "canonical-json" or "json"');
    }
  }

  // --- v0.2 Contract ---
  assertEnum('contract_required_trust_level', merged.contract_required_trust_level,
    new Set(['untrusted', 'restricted', 'supervised', 'autonomous']),
    { nullable: true });
  assertEnum('contract_trust_enforcement', merged.contract_trust_enforcement,
    new Set(['none', 'warn', 'block', 'advisory', 'strict']),
    { nullable: true });
  assertSafeString('contract_sandbox', merged.contract_sandbox, { maxLength: 128 });
  assertJsonBlob('contract_allowed_paths', merged.contract_allowed_paths);
  assertSafeString('contract_network', merged.contract_network, { maxLength: 128 });
  if (merged.contract_max_cost_usd != null) {
    if (typeof merged.contract_max_cost_usd !== 'number' || !isFinite(merged.contract_max_cost_usd) || merged.contract_max_cost_usd < 0) {
      throw new Error('contract_max_cost_usd must be a non-negative finite number');
    }
  }
  assertSafeString('contract_audit', merged.contract_audit, { maxLength: 128 });

  // --- v0.2 Child Credential Policy ---
  assertEnum('child_credential_policy', merged.child_credential_policy,
    new Set(['none', 'inherit', 'downscope', 'independent']),
    { nullable: true });

  // Watchdog-specific validations
  if (merged.job_type === 'watchdog') {
    if (!merged.watchdog_check_cmd) {
      throw new Error('watchdog_check_cmd is required for watchdog jobs');
    }
    assertSafeString('watchdog_target_label', merged.watchdog_target_label, { allowEmpty: false, maxLength: 256 });
    assertSafeString('watchdog_check_cmd', merged.watchdog_check_cmd, { allowEmpty: false, maxLength: 4096 });
    assertSafeString('watchdog_alert_channel', merged.watchdog_alert_channel, { allowEmpty: false, maxLength: 64 });
    assertSafeString('watchdog_alert_target', merged.watchdog_alert_target, { allowEmpty: false, maxLength: 256 });
    if (merged.watchdog_timeout_min != null) {
      assertInt('watchdog_timeout_min', merged.watchdog_timeout_min, 1);
    }
  }

  for (const [name, min] of [
    ['payload_timeout_seconds', 1],
    ['run_timeout_ms', 1],
    ['trigger_delay_s', 0],
    ['max_retries', 0],
    ['approval_timeout_s', 1],
    ['verify_timeout_s', 1],
    ['context_retrieval_limit', 1],
    ['consecutive_errors', 0],
    ['max_queued_dispatches', 1],
    ['max_pending_approvals', 1],
    ['max_trigger_fanout', 1],
    ['output_store_limit_bytes', 128],
    ['output_excerpt_limit_bytes', 64],
    ['output_summary_limit_bytes', 64],
    ['output_offload_threshold_bytes', 128],
    ['ttl_hours', 1],
  ]) {
    if (name in normalized || (mode === 'create' && merged[name] != null)) {
      assertInt(name, merged[name], min);
    }
  }

  if (merged.output_excerpt_limit_bytes != null && merged.output_store_limit_bytes != null
      && merged.output_excerpt_limit_bytes > merged.output_store_limit_bytes) {
    throw new Error('output_excerpt_limit_bytes cannot exceed output_store_limit_bytes');
  }
  if (merged.output_summary_limit_bytes != null && merged.output_excerpt_limit_bytes != null
      && merged.output_summary_limit_bytes < merged.output_excerpt_limit_bytes) {
    throw new Error('output_summary_limit_bytes cannot be smaller than output_excerpt_limit_bytes');
  }

  if (mode === 'create' && (merged.run_timeout_ms == null || merged.run_timeout_ms === 0)) {
    throw new Error(
      'run_timeout_ms is required and must be > 0 -- this prevents jobs from running indefinitely.'
    );
  }

  return normalized;
}

/**
 * Validate that a session_target + payload_kind combination is allowed.
 * Throws a descriptive Error on invalid combos.
 * @param {string} sessionTarget
 * @param {string} payloadKind
 */
export function validateJobPayload(sessionTarget, payloadKind) {
  const allowed = VALID_PAYLOADS_BY_TARGET[sessionTarget];
  if (!allowed) {
    throw new Error(
      `Unknown session_target "${sessionTarget}". Valid targets: ${Object.keys(VALID_PAYLOADS_BY_TARGET).join(', ')}`
    );
  }
  if (!allowed.includes(payloadKind)) {
    throw new Error(
      `Invalid payload_kind "${payloadKind}" for session_target "${sessionTarget}". ` +
      `Allowed: ${allowed.join(', ')}`
    );
  }
}

/**
 * Parse an --in duration string (e.g. '15m', '2h', '30s', '1d') and return
 * an ISO datetime string (SQLite UTC format: 'YYYY-MM-DD HH:MM:SS') for now + duration.
 * Supported units: s (seconds), m (minutes), h (hours), d (days).
 * @param {string} duration - e.g. '15m', '2h', '30s', '1d'
 * @returns {string} schedule_at in SQLite UTC format
 */
export function parseInDuration(duration) {
  const match = /^(\d+(?:\.\d+)?)(s|m|h|d)$/i.exec(String(duration).trim());
  if (!match) {
    throw new Error(`Invalid --in duration: "${duration}". Use e.g. 15m, 2h, 30s, 1d`);
  }
  const [, amount, unit] = match;
  const multipliers = { s: 1000, m: 60000, h: 3600000, d: 86400000 };
  const ms = parseFloat(amount) * multipliers[unit.toLowerCase()];
  return new Date(Date.now() + ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

/**
 * Sentinel cron expression used for at-jobs on existing DBs where
 * schedule_cron is NOT NULL. Feb 31 never exists, so this never fires.
 */
export const AT_JOB_CRON_SENTINEL = '0 0 31 2 *';

/**
 * Calculate next run time from a cron expression.
 */
export function nextRunFromCron(cronExpr, tz) {
  const cron = new Cron(cronExpr, { timezone: tz });
  const next = cron.nextRun();
  if (!next) return null;
  // Use SQLite-compatible format: 'YYYY-MM-DD HH:MM:SS' (UTC)
  return next.toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, '');
}

function deriveNextRunAt(job, { preserveRunNow = false } = {}) {
  if (!job || job.parent_id) return null;
  if (preserveRunNow && job.run_now) {
    return sqliteNow(-1000);
  }
  if (job.schedule_kind === 'at') {
    return job.schedule_at || null;
  }
  if (!job.schedule_cron) return null;
  return nextRunFromCron(job.schedule_cron, job.schedule_tz || 'UTC');
}

/**
 * Create a new job.
 */
export function createJob(opts) {
  const normalized = validateJobSpec(opts, null, 'create');
  const db = getDb();
  const id = normalized.id || randomUUID();
  const isChild = !!normalized.parent_id;
  const isAtJob = normalized.schedule_kind === 'at';
  // For at-jobs: use provided cron or sentinel; for children: use sentinel; for cron: require cron
  const cronExpr = normalized.schedule_cron || (isAtJob || isChild ? AT_JOB_CRON_SENTINEL : null);

  // Cycle detection + depth check for child jobs
  if (isChild) {
    assertParentJobExists(normalized.parent_id);
    if (Number(normalized.handoff_version) === 4) {
      assertV4ParentLineage(normalized.parent_id);
    }
    detectCycle(id, normalized.parent_id);
    const depth = getChainDepth(normalized.parent_id) + 1; // +1 for the new child
    if (depth > MAX_CHAIN_DEPTH) {
      throw new Error(`Max chain depth (${MAX_CHAIN_DEPTH}) exceeded. Chain would be ${depth} deep.`);
    }
  }

  // Resolve final payload_kind (after defaults) and validate combo
  const finalTarget = normalized.session_target || 'isolated';
  const finalKind = normalized.payload_kind || (finalTarget === 'main' ? 'systemEvent' : finalTarget === 'shell' ? 'shellCommand' : 'agentTurn');
  validateJobPayload(finalTarget, finalKind);

  if (Number(normalized.handoff_version) === 4) {
    const artifactJob = {
      ...normalized,
      id,
      session_target: finalTarget,
      agent_id: normalized.agent_id || 'main',
      payload_kind: finalKind,
      payload_message: normalized.payload_message,
      run_timeout_ms: normalized.run_timeout_ms ?? 300000,
      enabled: normalized.enabled == null ? 1 : Number(Boolean(normalized.enabled)),
      delete_after_run: Number(Boolean(normalized.delete_after_run)),
      effective_task_hash: normalized.effective_task_hash,
    };
    assertValidHandoffArtifact(normalized.handoff_artifact_payload, {
      expectedDigest: normalized.handoff_artifact_digest,
      job: artifactJob,
    });
    persistHandoffArtifact(
      normalized.handoff_artifact_payload,
      normalized.handoff_artifact_digest,
      { db },
    );
  }

  const nextRun = normalized.next_run_at || deriveNextRunAt({
    ...normalized,
    parent_id: normalized.parent_id || null,
    schedule_kind: normalized.schedule_kind || 'cron',
    schedule_at: normalized.schedule_at || null,
    schedule_cron: cronExpr,
    schedule_tz: normalized.schedule_tz || 'UTC',
  }, { preserveRunNow: true });

  const stmt = db.prepare(`
    INSERT INTO jobs (
      id, name, enabled, schedule_kind, schedule_at, schedule_cron, schedule_tz,
      session_target, agent_id, payload_kind, payload_message,
      payload_model, payload_model_fallback, payload_thinking, payload_timeout_seconds,
      payload_tools,
      execution_intent, execution_read_only, shell_env_policy,
      overlap_policy, run_timeout_ms, max_queued_dispatches, max_pending_approvals, max_trigger_fanout,
      delivery_mode, delivery_channel, delivery_to, delivery_summary, delivery_from,
      delete_after_run, next_run_at,
      parent_id, trigger_on, trigger_delay_s,
      max_retries, payload_scope, resource_pool,
      trigger_condition,
      delivery_guarantee, job_class,
      approval_required, approval_timeout_s, approval_auto, approval_risk_level, approval_approver_scope,
      context_retrieval, context_retrieval_limit,
      output_store_limit_bytes, output_excerpt_limit_bytes, output_summary_limit_bytes, output_offload_threshold_bytes, output_format,
      verify_shell, verify_timeout_s, verify_on_failure,
      preferred_session_key,
      job_type, watchdog_target_label, watchdog_check_cmd,
      watchdog_timeout_min, watchdog_alert_channel, watchdog_alert_target,
      watchdog_self_destruct, watchdog_started_at,
      ttl_hours,
      auth_profile, auth_profile_fallback,
      delivery_opt_out_reason,
      origin,
      source_channel, source_target, source_message_id, source_thread_id,
      identity_principal, identity_run_as, identity_attestation, identity_ref,
      identity_subject_kind, identity_subject_principal, identity_trust_level,
      identity_delegation_mode, identity,
      authorization_proof_ref, authorization_proof,
      authorization_ref, authorization,
      evidence_ref, evidence,
      contract_required_trust_level, contract_trust_enforcement,
      contract_sandbox, contract_allowed_paths, contract_network,
      contract_max_cost_usd, contract_audit,
      child_credential_policy,
      handoff_version, handoff_artifact_digest, effective_task_hash,
      fresh_session
) VALUES (
      ?, ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, ?, ?,
      ?,
      ?, ?, ?,
      ?, ?, ?,
      ?, ?,
      ?, ?,
      ?,
      ?,
      ?,
      ?, ?, ?, ?,
      ?, ?, ?, ?,
      ?, ?, ?,
      ?, ?,
      ?, ?,
      ?, ?,
      ?, ?,
      ?, ?,
      ?, ?, ?,
      ?, ?,
      ?,
      ?, ?, ?,
      ?, ?
    )
  `);

  stmt.run(
    id,
    normalized.name,
    normalized.enabled == null ? 1 : (normalized.enabled ? 1 : 0),
    normalized.schedule_kind || 'cron',
    normalized.schedule_at || null,
    cronExpr,
    normalized.schedule_tz || 'UTC',
    normalized.session_target || 'isolated',
    normalized.agent_id || 'main',
    finalKind,
    normalized.payload_message,
    normalized.payload_model || null,
    normalized.payload_model_fallback || null,
    normalized.payload_thinking || null,
    normalized.payload_timeout_seconds ?? 120,
    normalized.payload_tools ?? null,
    normalized.execution_intent || 'execute',
    normalized.execution_read_only ? 1 : 0,
    normalized.shell_env_policy || 'minimal',
    normalized.overlap_policy || 'skip',
    normalized.run_timeout_ms ?? 300000,
    normalized.max_queued_dispatches || 25,
    normalized.max_pending_approvals || 10,
    normalized.max_trigger_fanout || 25,
    normalized.delivery_mode || 'announce',
    normalized.delivery_channel || null,
    normalized.delivery_to || null,
    // Since 0.6.11 (no schema bump): summarize long delivery bodies by default. The default lives at
    // write time (this INSERT), not as a DB migration: a non-v4 job that never
    // sets delivery_summary stores 'llm', while pre-existing rows that stored
    // 'none' under the old default keep it — a stored 'none' is always the
    // explicit opt-out and is never re-enabled. v4 jobs always store 'none':
    // summarization is outside the v4 artifact binding contract (see the
    // HANDOFF_V4_DELIVERY_SUMMARY_UNSUPPORTED gate above), so the default
    // never applies to them.
    Number(normalized.handoff_version) === 4
      ? 'none'
      : (normalized.delivery_summary || 'llm'),
    normalized.delivery_from ?? null,
    normalized.delete_after_run ? 1 : 0,
    nextRun,
    normalized.parent_id || null,
    normalized.trigger_on || null,
    normalized.trigger_delay_s || 0,
    normalized.max_retries || 0,
    normalized.payload_scope || 'own',
    normalized.resource_pool || null,
    normalized.trigger_condition || null,
    normalized.delivery_guarantee || 'at-most-once',
    normalized.job_class || 'standard',
    normalized.approval_required ? 1 : 0,
    normalized.approval_timeout_s || 3600,
    normalized.approval_auto || 'reject',
    normalized.approval_risk_level || null,
    normalized.approval_approver_scope || null,
    normalized.context_retrieval || 'none',
    normalized.context_retrieval_limit || 5,
    normalized.output_store_limit_bytes || 65536,
    normalized.output_excerpt_limit_bytes || 65536,
    normalized.output_summary_limit_bytes || 65536,
    normalized.output_offload_threshold_bytes || 65536,
    normalized.output_format || null,
    normalized.verify_shell || null,
    normalized.verify_timeout_s ?? null,
    normalized.verify_on_failure || null,
    normalized.preferred_session_key || null,
    normalized.job_type || 'standard',
    normalized.watchdog_target_label || null,
    normalized.watchdog_check_cmd || null,
    normalized.watchdog_timeout_min ?? null,
    normalized.watchdog_alert_channel || null,
    normalized.watchdog_alert_target || null,
    normalized.watchdog_self_destruct != null ? (normalized.watchdog_self_destruct ? 1 : 0) : 1,
    normalized.watchdog_started_at || null,
    normalized.ttl_hours || null,
    normalized.auth_profile || null,
    normalized.auth_profile_fallback || null,
    normalized.delivery_opt_out_reason || null,
    normalized.origin || null,
    normalized.source_channel || null,
    normalized.source_target || null,
    normalized.source_message_id || null,
    normalized.source_thread_id || null,
    normalized.identity_principal || null,
    normalized.identity_run_as || null,
    normalized.identity_attestation || null,
    normalized.identity_ref || null,
    normalized.identity_subject_kind || null,
    normalized.identity_subject_principal || null,
    normalized.identity_trust_level || null,
    normalized.identity_delegation_mode || null,
    normalized.identity || null,
    normalized.authorization_proof_ref || null,
    normalized.authorization_proof || null,
    normalized.authorization_ref || null,
    normalized.authorization || null,
    normalized.evidence_ref || null,
    normalized.evidence || null,
    normalized.contract_required_trust_level || null,
    normalized.contract_trust_enforcement || null,
    normalized.contract_sandbox || null,
    normalized.contract_allowed_paths || null,
    normalized.contract_network || null,
    normalized.contract_max_cost_usd ?? null,
    normalized.contract_audit || null,
    normalized.child_credential_policy || null,
    Number(normalized.handoff_version) === 4 ? 4 : null,
    normalized.handoff_artifact_digest || null,
    normalized.effective_task_hash || null,
    normalized.fresh_session ?? null
  );

  return getJob(id);
}

/**
 * Get a job by ID.
 */
export function getJob(id) {
  return getDb().prepare('SELECT * FROM jobs WHERE id = ?').get(id);
}

/**
 * List all jobs, optionally filtered.
 */
export function listJobs(opts = {}) {
  const db = getDb();
  const rows = opts.enabledOnly
    ? db.prepare('SELECT * FROM jobs WHERE enabled = 1 ORDER BY next_run_at').all()
    : db.prepare('SELECT * FROM jobs ORDER BY name').all();
  if (opts.includeHandoffArtifacts !== true) return rows;

  return rows.map(job => {
    if (Number(job.handoff_version) !== 4) return job;
    if (!job.handoff_artifact_digest) {
      throw Object.assign(
        new Error(`Handoff v4 job ${job.id} is missing artifact digest`),
        { code: 'HANDOFF_ARTIFACT_REQUIRED' },
      );
    }

    let artifact;
    try {
      artifact = getHandoffArtifact(job.handoff_artifact_digest, { db });
    } catch (error) {
      throw Object.assign(
        new Error(`Persisted handoff v4 artifact for job ${job.id} is not valid JSON`),
        { code: 'HANDOFF_ARTIFACT_INVALID', cause: error },
      );
    }
    if (!artifact) {
      throw Object.assign(
        new Error(`Handoff v4 artifact for job ${job.id} is not persisted`),
        { code: 'HANDOFF_ARTIFACT_REQUIRED' },
      );
    }

    const validation = assertValidHandoffArtifact(artifact.payload, {
      expectedDigest: job.handoff_artifact_digest,
      job,
      allowDisabledStateMismatch: true,
    });
    return { ...job, handoff_artifact_payload: validation.payload };
  });
}

/**
 * Update a job (partial patch).
 */
export function updateJob(id, patch) {
  const db = getDb();
  const current = getJob(id);
  if (!current) return null;
  const normalized = validateJobSpec(patch, current, 'update');
  const allowed = [
    'name', 'enabled', 'schedule_kind', 'schedule_at', 'schedule_cron', 'schedule_tz',
    'session_target', 'agent_id', 'payload_kind', 'payload_message',
    'payload_model', 'payload_model_fallback', 'payload_thinking', 'payload_timeout_seconds',
    'payload_tools',
    'execution_intent', 'execution_read_only', 'shell_env_policy',
    'overlap_policy', 'run_timeout_ms', 'max_queued_dispatches', 'max_pending_approvals', 'max_trigger_fanout',
    'delivery_mode', 'delivery_channel', 'delivery_to',
    'delivery_summary', 'delivery_from',
    'delete_after_run', 'next_run_at', 'last_run_at', 'last_status',
    'consecutive_errors', 'parent_id', 'trigger_on', 'trigger_delay_s',
    'max_retries', 'payload_scope', 'resource_pool', 'trigger_condition',
    'delivery_guarantee', 'job_class',
    'approval_required', 'approval_timeout_s', 'approval_auto', 'approval_risk_level', 'approval_approver_scope',
    'context_retrieval', 'context_retrieval_limit',
    'output_store_limit_bytes', 'output_excerpt_limit_bytes', 'output_summary_limit_bytes', 'output_offload_threshold_bytes', 'output_format',
    'verify_shell', 'verify_timeout_s', 'verify_on_failure',
    'preferred_session_key', 'fresh_session',
    'job_type', 'watchdog_target_label', 'watchdog_check_cmd',
    'watchdog_timeout_min', 'watchdog_alert_channel', 'watchdog_alert_target',
    'watchdog_self_destruct', 'watchdog_started_at',
    'ttl_hours',
    'auth_profile', 'auth_profile_fallback',
    'delivery_opt_out_reason',
    'origin',
    'source_channel', 'source_target', 'source_message_id', 'source_thread_id',
    // v0.2 fields
    'identity_principal', 'identity_run_as', 'identity_attestation', 'identity_ref',
    'identity_subject_kind', 'identity_subject_principal', 'identity_trust_level',
    'identity_delegation_mode', 'identity',
    'authorization_proof_ref', 'authorization_proof',
    'authorization_ref', 'authorization',
    'evidence_ref', 'evidence',
    'contract_required_trust_level', 'contract_trust_enforcement',
    'contract_sandbox', 'contract_allowed_paths', 'contract_network',
    'contract_max_cost_usd', 'contract_audit',
    'child_credential_policy',
    // Agentcli handoff v4 immutable execution binding
    'handoff_version', 'handoff_artifact_digest', 'effective_task_hash',
  ];

  const nextJob = { ...current, ...normalized, id };
  if (Number(nextJob.handoff_version) === 4 && nextJob.parent_id) {
    assertV4ParentLineage(nextJob.parent_id);
  }
  let artifactReplacing = false;
  if (Number(nextJob.handoff_version) === 4) {
    const payloadProvided = normalized.handoff_artifact_payload != null;
    const changedBoundFields = [...HANDOFF_V4_BOUND_FIELDS].filter(key => (
      key in normalized && normalized[key] !== current[key]
    ));
    const disableOnly = changedBoundFields.length === 1
      && changedBoundFields[0] === 'enabled'
      && !normalized.enabled;
    let restoredOriginalBinding = false;
    if (Number(current.handoff_version) === 4
      && changedBoundFields.length > 0
      && !disableOnly
      && !payloadProvided) {
      const persistedArtifact = getHandoffArtifact(current.handoff_artifact_digest, { db });
      if (persistedArtifact) {
        try {
          assertValidHandoffArtifact(persistedArtifact.payload, {
            expectedDigest: current.handoff_artifact_digest,
            job: nextJob,
          });
          restoredOriginalBinding = true;
        } catch {
          restoredOriginalBinding = false;
        }
      }
    }
    if (Number(current.handoff_version) === 4
      && changedBoundFields.length > 0
      && !disableOnly
      && !restoredOriginalBinding
      && !payloadProvided) {
      throw Object.assign(
        new Error(`Handoff v4 bound fields require a replacement artifact: ${changedBoundFields.join(', ')}`),
        { code: 'HANDOFF_ARTIFACT_REQUIRED' },
      );
    }
    if (payloadProvided) {
      assertValidHandoffArtifact(normalized.handoff_artifact_payload, {
        expectedDigest: nextJob.handoff_artifact_digest,
        job: nextJob,
      });
      artifactReplacing = Number(current.handoff_version) === 4
        && nextJob.handoff_artifact_digest !== current.handoff_artifact_digest;
    }
  }

  // Cycle detection if parent_id is being changed
  if (normalized.parent_id) {
    assertParentJobExists(normalized.parent_id);
    detectCycle(id, normalized.parent_id);
    const depth = getChainDepth(normalized.parent_id) + 1;
    if (depth > MAX_CHAIN_DEPTH) {
      throw new Error(`Max chain depth (${MAX_CHAIN_DEPTH}) exceeded.`);
    }
  }

  const sets = [];
  const values = [];

  for (const key of allowed) {
    if (key in normalized) {
      sets.push(`${key} = ?`);
      values.push(normalized[key]);
    }
  }

  if (sets.length === 0) return getJob(id);

  sets.push("updated_at = datetime('now')");
  values.push(id);

  const applyUpdate = () => {
    if (normalized.handoff_artifact_payload != null) {
      persistHandoffArtifact(
        normalized.handoff_artifact_payload,
        nextJob.handoff_artifact_digest,
        { db },
      );
    }

    if (artifactReplacing) {
      const reason = 'Job handoff artifact was replaced before dispatch';
      cancelApprovalsForJob(id, reason, {
        db,
        resolvedBy: 'scheduler',
      });
      db.prepare(`
        UPDATE job_dispatch_queue
        SET status = 'cancelled',
            processed_at = COALESCE(processed_at, datetime('now')),
            claim_owner = NULL,
            claim_token = NULL,
            claim_expires_at = NULL,
            last_error = COALESCE(last_error, ?)
        WHERE job_id = ?
          AND handoff_artifact_digest = ?
          AND status IN ('pending', 'claimed', 'awaiting_approval')
      `).run(reason, id, current.handoff_artifact_digest);
    }

    db.prepare(`UPDATE jobs SET ${sets.join(', ')} WHERE id = ?`).run(...values);

    if ('enabled' in normalized && !normalized.enabled && current.enabled) {
      cancelApprovalsForJob(id, 'Job disabled before approval completed', {
        db,
        resolvedBy: 'scheduler',
      });
    }

    const schedulingFieldsChanged = ['schedule_kind', 'schedule_at', 'schedule_cron', 'schedule_tz', 'parent_id']
      .some((key) => key in normalized);
    const reenabledRootJob = 'enabled' in normalized
      && !!normalized.enabled
      && !current.enabled;
    if ((schedulingFieldsChanged || reenabledRootJob) && !('next_run_at' in normalized)) {
      const refreshed = getJob(id);
      if (refreshed) {
        const nextRun = deriveNextRunAt(refreshed);
        db.prepare('UPDATE jobs SET next_run_at = ? WHERE id = ?').run(nextRun, id);
      }
    }

    return getJob(id);
  };
  return db.inTransaction ? applyUpdate() : db.transaction(applyUpdate).immediate();
}

/**
 * Delete a job and its runs.
 */
export function deleteJob(id) {
  const db = getDb();
  const remove = () => {
    const activeRuns = db.prepare(`
      WITH RECURSIVE job_tree(id) AS (
        SELECT id FROM jobs WHERE id = ?
        UNION ALL
        SELECT child.id
        FROM jobs child
        JOIN job_tree parent ON child.parent_id = parent.id
      )
      SELECT runs.id, runs.job_id, runs.status
      FROM runs
      JOIN job_tree ON job_tree.id = runs.job_id
      WHERE runs.status NOT IN ('ok', 'error', 'timeout', 'skipped', 'cancelled', 'crashed', 'recovery_blocked')
      ORDER BY runs.started_at ASC
    `).all(id);
    if (activeRuns.length > 0) {
      const error = new Error(
        `Cannot delete job ${id} while ${activeRuns.length} active run(s) remain; cancel the job and poll run status before deleting`,
      );
      error.code = 'JOB_ACTIVE_RUNS';
      error.activeRuns = activeRuns.map(run => ({ id: run.id, job_id: run.job_id, status: run.status }));
      throw error;
    }
    cancelApprovalsForJob(id, 'Job deleted before approval completed', {
      db,
      resolvedBy: 'scheduler',
    });
    return db.prepare('DELETE FROM jobs WHERE id = ?').run(id).changes > 0;
  };
  return db.inTransaction ? remove() : db.transaction(remove).immediate();
}

/**
 * Schedule an enabled job for immediate execution via a durable manual dispatch.
 */
export function runJobNow(id) {
  const job = getJob(id);
  if (!job) return null;
  if (job.enabled !== 1) {
    const error = new Error(`Cannot run disabled job ${job.name}`);
    error.code = 'JOB_DISABLED';
    throw error;
  }
  if (!canEnqueueDispatch(job.id, job.max_queued_dispatches || 25)) {
    throw new Error(`Dispatch backlog limit reached for ${job.name}`);
  }
  const dispatch = enqueueDispatch(id, {
    kind: 'manual',
    scheduled_for: sqliteNow(-1000),
  });
  return { ...job, dispatch_id: dispatch.id, dispatch_kind: dispatch.dispatch_kind };
}

/**
 * Get cron jobs that are due to run (next_run_at <= now, enabled).
 * At-jobs are excluded -- use getDueAtJobs() for one-shot scheduling.
 */
export function getDueJobs() {
  return getDb().prepare(`
    SELECT * FROM jobs
    WHERE enabled = 1
      AND parent_id IS NULL
      AND next_run_at IS NOT NULL
      AND next_run_at <= datetime('now')
      AND (schedule_kind IS NULL OR schedule_kind = 'cron')
    ORDER BY next_run_at ASC
  `).all();
}

/**
 * Get at-jobs (one-shot) that are due to fire.
 * Fires when schedule_at <= now and the job hasn't already run since schedule_at.
 */
export function getDueAtJobs() {
  return getDb().prepare(`
    SELECT * FROM jobs
    WHERE schedule_kind = 'at'
      AND enabled = 1
      AND parent_id IS NULL
      AND schedule_at IS NOT NULL
      AND datetime(schedule_at) IS NOT NULL
      AND datetime(schedule_at) <= datetime('now')
      AND (last_run_at IS NULL OR datetime(last_run_at) < datetime(schedule_at))
    ORDER BY datetime(schedule_at) ASC, schedule_at ASC
  `).all();
}

/**
 * Prune expired disabled jobs.
 * This intentionally avoids guessing whether a disabled cron job is "expired":
 * paused recurring jobs may legitimately have a next_run_at far in the future.
 */
export function pruneExpiredJobs() {
  const db = getDb();
  // Delete disabled one-shot jobs that have actually run and have been sitting
  // for >24h. Never-run disabled jobs may be intentionally staged for later.
  const aged = db.prepare(`
    DELETE FROM jobs
    WHERE enabled = 0
      AND delete_after_run = 1
      AND last_run_at IS NOT NULL
      AND last_run_at < datetime('now', '-24 hours')
      AND COALESCE(last_status, '') != 'recovery_blocked'
      AND NOT EXISTS (
        SELECT 1 FROM runs
        WHERE runs.job_id = jobs.id
          AND runs.status NOT IN ('ok', 'error', 'timeout', 'skipped', 'cancelled', 'crashed', 'recovery_blocked')
      )
      AND NOT EXISTS (SELECT 1 FROM jobs child WHERE child.parent_id = jobs.id)
      AND NOT EXISTS (
        SELECT 1 FROM runs
        WHERE runs.job_id = jobs.id AND runs.status = 'recovery_blocked'
      )
      AND NOT EXISTS (
        SELECT 1 FROM job_dispatch_queue queue
        WHERE queue.job_id = jobs.id
          AND queue.status IN ('pending', 'claimed', 'awaiting_approval')
      )
  `).run();
  // Delete orphaned children whose parent no longer exists
  const orphans = db.prepare(`
    DELETE FROM jobs
    WHERE parent_id IS NOT NULL
      AND parent_id NOT IN (SELECT id FROM jobs)
      AND NOT EXISTS (
        SELECT 1 FROM runs
        WHERE runs.job_id = jobs.id AND runs.status = 'recovery_blocked'
      )
      AND NOT EXISTS (
        SELECT 1 FROM runs
        WHERE runs.job_id = jobs.id
          AND runs.status NOT IN ('ok', 'error', 'timeout', 'skipped', 'cancelled', 'crashed', 'recovery_blocked')
      )
      AND NOT EXISTS (
        SELECT 1 FROM job_dispatch_queue queue
        WHERE queue.job_id = jobs.id
          AND queue.status IN ('pending', 'claimed', 'awaiting_approval')
      )
  `).run();
  // TTL pruning: delete disabled jobs that have completed and are past their ttl_hours window
  const ttlExpired = db.prepare(`
    DELETE FROM jobs
    WHERE ttl_hours IS NOT NULL
      AND enabled = 0
      AND last_status IN ('ok', 'error', 'timeout')
      AND last_run_at IS NOT NULL
      AND last_run_at < datetime('now', '-' || ttl_hours || ' hours')
      AND COALESCE(last_status, '') != 'recovery_blocked'
      AND NOT EXISTS (
        SELECT 1 FROM runs
        WHERE runs.job_id = jobs.id
          AND runs.status NOT IN ('ok', 'error', 'timeout', 'skipped', 'cancelled', 'crashed', 'recovery_blocked')
      )
      AND NOT EXISTS (SELECT 1 FROM jobs child WHERE child.parent_id = jobs.id)
      AND NOT EXISTS (
        SELECT 1 FROM runs
        WHERE runs.job_id = jobs.id AND runs.status = 'recovery_blocked'
      )
      AND NOT EXISTS (
        SELECT 1 FROM job_dispatch_queue queue
        WHERE queue.job_id = jobs.id
          AND queue.status IN ('pending', 'claimed', 'awaiting_approval')
      )
  `).run();
  return aged.changes + orphans.changes + ttlExpired.changes;
}

// Dispatch job family orphan reaper.
//
// The dispatch job family is the set of per-label cron jobs that watch a
// dispatch label until its parent work finishes:
//   - "<brand>-deliver:<label>" (brand is "dispatch" in practice): delivery
//     watchers, created with ttl_hours (default 48) and delete_after_run=1,
//     but delete_after_run only fires on a terminal 'ok' run and the TTL
//     pruning above only deletes disabled jobs -- a watcher that keeps ticking
//     (skipped/ok every minute) stays enabled forever and never expires.
//     Evidence: dispatch-deliver:830-acceptance-run(-v4) created 2026-09-13
//     with ttl_hours=48 were still enabled and ticking 14 days later.
//   - "dispatch-checkin:<label>" and "watchdog:<label>": check-in and watchdog
//     jobs, typically */5 or */15 cron WITHOUT ttl_hours. When they reach a
//     terminal label they try to delete themselves, but their own run is still
//     active, so deleteJob throws JOB_ACTIVE_RUNS and the script falls back to
//     disabling -- the disabled row then persists forever (the TTL pruner only
//     touches jobs with ttl_hours set, and this reaper previously only matched
//     the "-deliver:" name).
// This reaper deletes a job from the family once its watched dispatch label is
// terminal (or no longer present in the labels ledger) AND it has aged past
// the family-specific window: the ttl_hours window for "-deliver:" jobs, and
// a fixed creation grace for the checkin/watchdog jobs (so a brand-new job is
// never reaped while racing its own self-delete).
const TERMINAL_DISPATCH_LABEL_STATUSES = new Set(['done', 'error', 'interrupted']);

function resolveLabelsFileForPrune() {
  // Reuse the dispatch path resolver's state-dir logic and containment checks
  // (dispatch/paths.mjs): a relative DISPATCH_LABELS_PATH override resolves
  // beneath DISPATCH_STATE_DIR, and an override escaping the state dir throws
  // (caught by readDispatchLabelsForPrune -> null -> fail closed, no reaping).
  const stateDir = resolveDispatchStateDir();
  const candidate = pathResolve(stateDir, process.env.DISPATCH_LABELS_PATH || 'labels.json');
  if (candidate === stateDir) {
    throw new Error('DISPATCH_LABELS_PATH must name a file beneath DISPATCH_STATE_DIR');
  }
  return assertContainedPath(stateDir, candidate, 'DISPATCH_LABELS_PATH');
}

function readDispatchLabelsForPrune() {
  try {
    const labelsPath = resolveLabelsFileForPrune();
    if (!existsSync(labelsPath)) return null;
    const parsed = JSON.parse(readFileSync(labelsPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// Dispatch job family name prefixes. Delivery/checkin labels use the suffix;
// watchdogs use their configured watchdog_target_label.
// "-deliver:" is matched as a suffix (the brand prefix is variable); the other
// two are anchored at the start of the name. The standing job
// "delivery-failure-alert" contains no colon-label and must never be reaped.
const DELIVER_LABEL_MARKER = '-deliver:';
const CHECKIN_JOB_PREFIX = 'dispatch-checkin:';
const WATCHDOG_JOB_PREFIX = 'watchdog:';
// Creation grace for the checkin/watchdog families, which lack ttl_hours: a
// job younger than one check-in interval is never reaped, so a brand-new job
// racing its own self-delete (JOB_ACTIVE_RUNS -> disabled) survives until the
// next pass.
const DISPATCH_FAMILY_CREATION_GRACE_MINUTES = 5;

/**
 * Parse the watched dispatch label from a dispatch job family name. Returns
 * the label suffix, or null when the name is not a dispatch job family member
 * (e.g. the standing "delivery-failure-alert" job).
 */
function dispatchJobLabelForPrune(job) {
  const jobName = job.name;
  // A watchdog record keeps its explicit target contract even when its name
  // also belongs to the checkin or delivery family.
  if (job.job_type === 'watchdog') {
    return typeof job.watchdog_target_label === 'string' && job.watchdog_target_label.length > 0
      ? job.watchdog_target_label
      : null;
  }
  if (jobName.startsWith(CHECKIN_JOB_PREFIX)) {
    return jobName.slice(CHECKIN_JOB_PREFIX.length);
  }
  if (jobName.startsWith(WATCHDOG_JOB_PREFIX)) return null;
  const markerIndex = jobName.indexOf(DELIVER_LABEL_MARKER);
  if (markerIndex < 0) return null;
  return jobName.slice(markerIndex + DELIVER_LABEL_MARKER.length);
}

/**
 * True when the dispatch label watched by a dispatch job family member is
 * terminal (or the ledger/label is missing, i.e. the watched work is gone).
 * Null -- not terminal -- when the label still has a non-terminal status or
 * when the job name is not a dispatch job family member.
 */
function dispatchLabelTerminalForPrune(job) {
  const fullLabel = dispatchJobLabelForPrune(job);
  if (fullLabel === null) return null;
  const labels = readDispatchLabelsForPrune();
  if (!labels) return null;
  // Labels are arbitrary strings and may themselves end in ":handoff:<digits>"
  // (e.g. a user label foo:handoff:123). Prefer the full suffix when it exists
  // as a ledger key; only fall back to the stripped base label for
  // handoff-created watchers, whose ledger key is the base label.
  const fullEntry = labels[fullLabel];
  if (fullEntry && typeof fullEntry === 'object') {
    return TERMINAL_DISPATCH_LABEL_STATUSES.has(fullEntry.status) ? true : null;
  }
  // An explicit watchdog target is a literal ledger key, not a generated
  // delivery-watcher name with a handoff suffix.
  if (job.job_type === 'watchdog') return true;
  const baseLabel = fullLabel.replace(/:handoff:\d+$/, '');
  if (baseLabel === fullLabel) return true; // no handoff suffix, key absent
  const baseEntry = labels[baseLabel];
  if (!baseEntry || typeof baseEntry !== 'object') return true;
  return TERMINAL_DISPATCH_LABEL_STATUSES.has(baseEntry.status) ? true : null;
}

// Safety guards re-checked inside the delete transaction. A concurrent
// dispatcher that commits a pending/claimed queue row or a child before this
// transaction starts is visible to the re-check, and one that commits after is
// blocked by the write lock (its insert then fails the FK against the deleted
// job), so the guards and the delete are atomic.
const REAPER_GUARD_SQL = [
  `SELECT 1 FROM runs
   WHERE job_id = ?
     AND status NOT IN ('ok', 'error', 'timeout', 'skipped', 'cancelled', 'crashed', 'recovery_blocked')
   LIMIT 1`,
  `SELECT 1 FROM runs WHERE job_id = ? AND status = 'recovery_blocked' LIMIT 1`,
  `SELECT 1 FROM job_dispatch_queue
   WHERE job_id = ? AND status IN ('pending', 'claimed', 'awaiting_approval')
   LIMIT 1`,
  `SELECT 1 FROM jobs WHERE parent_id = ? LIMIT 1`,
];

/**
 * Delete dispatch job family members ("<brand>-deliver:<label>",
 * "dispatch-checkin:<label>", "watchdog:<label>") whose watched label is
 * terminal or absent from the labels ledger, once the job has aged past its
 * family-specific window. Aging is
 * based on the immutable created_at, not last_run_at: updateJobAfterRun()
 * (dispatcher-maintenance.js) refreshes last_run_at after every run that
 * reaches bookkeeping, so a job that keeps ticking every minute would never
 * age out on last_run_at. The "-deliver:" family keeps its existing
 * enabled-only + ttl_hours requirement (no regression); the checkin/watchdog
 * family (no ttl_hours) uses a fixed creation grace instead and is reaped
 * whether enabled or disabled. Watchdogs must be actual watchdog records
 * with watchdog_self_destruct enabled, and their configured target label
 * determines terminal state. The disabled rows are the residue this
 * reaper exists to clear: a checkin/watchdog that reaches a terminal label
 * tries to delete itself, hits JOB_ACTIVE_RUNS (its own run is still active),
 * and falls back to disabling -- that disabled row would otherwise persist
 * forever (the TTL pruner only touches jobs with ttl_hours set). Same safety
 * guards as the TTL pruning above: no in-flight run, no recovery_blocked run,
 * no pending/claimed queue row, no live children; the guards and the delete
 * run in one immediate transaction. Returns the number of deleted jobs.
 */
export function pruneOrphanedDispatchJobs() {
  const db = getDb();
  // The deliver branch keeps its existing `enabled = 1` requirement (no
  // regression: the deliver reaper only ever cleaned enabled watchers). The
  // checkin/watchdog branches have NO enabled filter: the residue this reaper
  // exists to clear is precisely the DISABLED row a checkin/watchdog leaves
  // behind when its own self-delete hits JOB_ACTIVE_RUNS and falls back to
  // disabling. A disabled job is safe to reap once its label is terminal and
  // it has aged past the grace window, and the REAPER_GUARD_SQL re-checks
  // (no in-flight run, no pending queue, no live children) still gate every
  // delete.
  const candidates = db.prepare(`
    SELECT id, name, ttl_hours, job_type, watchdog_target_label
    FROM jobs
    WHERE (
        (name LIKE '%-deliver:%'
          AND name NOT LIKE 'dispatch-checkin:%'
          AND name NOT LIKE 'watchdog:%'
          AND enabled = 1
          AND ttl_hours IS NOT NULL
          AND ttl_hours > 0
          AND created_at < datetime('now', '-' || ttl_hours || ' hours'))
        OR (name LIKE 'dispatch-checkin:%'
          AND created_at < datetime('now', '-' || ? || ' minutes'))
        OR (name LIKE 'watchdog:%'
          AND job_type = 'watchdog'
          AND created_at < datetime('now', '-' || ? || ' minutes'))
      )
      AND (job_type IS NOT 'watchdog' OR watchdog_self_destruct = 1)
  `).all(DISPATCH_FAMILY_CREATION_GRACE_MINUTES, DISPATCH_FAMILY_CREATION_GRACE_MINUTES);
  let deleted = 0;
  for (const candidate of candidates) {
    if (dispatchLabelTerminalForPrune(candidate) !== true) continue;
    const reap = () => {
      for (const sql of REAPER_GUARD_SQL) {
        if (db.prepare(sql).get(candidate.id)) {
          const defer = new Error('watcher safety guard changed; deferring to next prune pass');
          defer.code = 'REAPER_GUARD_DEFER';
          throw defer;
        }
      }
      // deleteJob sees db.inTransaction === true here and runs in this same
      // transaction, so its JOB_ACTIVE_RUNS guard and the DELETE are atomic
      // with the checks above.
      if (deleteJob(candidate.id)) deleted += 1;
    };
    try {
      db.transaction(reap).immediate();
    } catch (error) {
      if (error?.code !== 'REAPER_GUARD_DEFER' && error?.code !== 'JOB_ACTIVE_RUNS') throw error;
      // A run raced into flight (or a guard row appeared): skip and retry on
      // the next prune pass.
    }
  }
  return deleted;
}

/**
 * @deprecated Use pruneOrphanedDispatchJobs for dispatch-family cleanup.
 * Retained as a forwarding API for existing package consumers.
 */
export function pruneOrphanedDeliveryWatchers() {
  return pruneOrphanedDispatchJobs();
}

/**
 * Get child jobs triggered by a parent completing with a given status.
 */
export function getTriggeredChildren(parentId, status) {
  return getDb().prepare(`
    SELECT * FROM jobs
    WHERE parent_id = ? AND enabled = 1
      AND (trigger_on = 'complete' OR trigger_on = ?)
  `).all(parentId, status === 'ok' ? 'success' : 'failure');
}

/**
 * Get all child jobs of a parent.
 */
export function getChildJobs(parentId) {
  return getDb().prepare(`SELECT * FROM jobs WHERE parent_id = ?`).all(parentId);
}

/**
 * Evaluate a trigger_condition pattern against parent run output content.
 * Supports:
 *   - null / undefined -> always matches (no condition)
 *   - "contains:<substr>" -> substring match (case-sensitive)
 *   - "regex:<pattern>" -> regex match
 * Returns true if the condition matches (or is absent).
 */
export function evalTriggerCondition(condition, content) {
  if (condition == null) return true;
  if (typeof condition !== 'string') return false;
  try {
    validateTriggerConditionSyntax(condition);
  } catch {
    return false;
  }

  let str;
  try {
    str = String(content ?? '');
  } catch {
    return false;
  }
  if (condition.startsWith('contains:')) {
    const substr = condition.slice('contains:'.length);
    return str.includes(substr);
  }
  if (condition.startsWith('regex:')) {
    const pattern = condition.slice('regex:'.length);
    try {
      const boundedInput = boundedUtf8Input(str, MAX_TRIGGER_REGEX_INPUT_BYTES);
      if (boundedInput == null) return false;
      return RE2JS.compile(pattern).test(boundedInput);
    } catch {
      return false;
    }
  }
  // Unknown prefix -- unreachable: validateTriggerConditionSyntax rejects these at write time
  return false;
}

function boundedUtf8Input(value, maxBytes) {
  return Buffer.byteLength(value, 'utf8') <= maxBytes ? value : null;
}

/**
 * Fire triggered children by setting their next_run_at.
 * @param {string} parentId - parent job id
 * @param {string} status - 'ok' | 'error'
 * @param {string} [content] - parent run output (used to evaluate trigger_condition)
 * Returns array of triggered children.
 */
export function fireTriggeredChildren(parentId, status, content, parentRunId = null) {
  const parentJob = getJob(parentId);
  const candidates = getTriggeredChildren(parentId, status);
  const triggered = [];
  for (const child of candidates.slice(0, parentJob?.max_trigger_fanout || 25)) {
    // Check output-based trigger condition if set
    if (!evalTriggerCondition(child.trigger_condition, content)) continue;
    const delay = child.trigger_delay_s || 0;
    if (!canEnqueueDispatch(child.id, child.max_queued_dispatches || 25)) continue;
    const dispatch = enqueueDispatch(child.id, {
      kind: 'chain',
      scheduled_for: sqliteNow(delay > 0 ? delay * 1000 : -1000),
      source_run_id: parentRunId || null,
    });
    triggered.push({ ...child, dispatch_id: dispatch.id, scheduled_for: dispatch.scheduled_for });
  }
  return triggered;
}

/**
 * Increment the queued dispatch counter for a job (overlap_policy=queue).
 */
export function enqueueJob(jobId) {
  const job = getJob(jobId);
  if (!job) return { queued: false, queued_count: 0, limited: true };
  if ((job.queued_count || 0) >= (job.max_queued_dispatches || 25)) {
    return { queued: false, queued_count: job.queued_count || 0, limited: true };
  }
  getDb().prepare('UPDATE jobs SET queued_count = queued_count + 1 WHERE id = ?').run(jobId);
  return { queued: true, queued_count: (job.queued_count || 0) + 1, limited: false };
}

/**
 * Consume one queued dispatch. Returns true if there was something queued.
 */
export function dequeueJob(jobId) {
  const job = getJob(jobId);
  if (!job || job.queued_count <= 0) return false;
  const db = getDb();
  db.prepare('UPDATE jobs SET queued_count = queued_count - 1 WHERE id = ?').run(jobId);
  // Schedule it to fire on the next tick -- but not for at-jobs, which are one-shot
  // and will be disabled by updateJobAfterRun. Setting next_run_at here would cause
  // getDueAtJobs to re-fire an already-completed at-job.
  if (job.schedule_kind !== 'at') {
    db.prepare(`UPDATE jobs SET next_run_at = datetime('now', '-1 second') WHERE id = ?`).run(jobId);
  }
  return true;
}

/**
 * Detect cycles in the parent chain. Throws if adding childId -> parentId would create a loop.
 */
export function detectCycle(childId, parentId) {
  const db = getDb();
  const visited = new Set([childId]);
  let current = parentId;
  while (current) {
    if (visited.has(current)) {
      throw new Error(`Cycle detected: job ${childId} -> ${parentId} would create a loop`);
    }
    visited.add(current);
    const job = db.prepare('SELECT parent_id FROM jobs WHERE id = ?').get(current);
    current = job?.parent_id || null;
  }
}

/**
 * Get the depth of a job's parent chain (0 = root).
 */
export function getChainDepth(jobId) {
  const db = getDb();
  let depth = 0;
  let current = jobId;
  while (current) {
    const job = db.prepare('SELECT parent_id FROM jobs WHERE id = ?').get(current);
    if (!job || !job.parent_id) break;
    depth++;
    current = job.parent_id;
    if (depth > MAX_CHAIN_DEPTH) break; // safety valve
  }
  return depth;
}

/**
 * Check if a failed run should be retried. Returns true if retry was scheduled.
 */
export function shouldRetry(job, runId) {
  if (!job.enabled) return false;
  if (!job.max_retries || job.max_retries <= 0) return false;
  const db = getDb();
  // Count retries for this job's most recent failure chain
  const run = db.prepare('SELECT retry_count FROM runs WHERE id = ?').get(runId);
  const retryCount = run?.retry_count || 0;
  if (retryCount >= job.max_retries) return false;
  return true;
}

/**
 * Schedule a retry for a failed run. Returns the new retry run's next_run_at or null.
 */
export function scheduleRetry(job, failedRunId, opts = {}) {
  const db = getDb();
  const failedRun = db.prepare('SELECT retry_count FROM runs WHERE id = ?').get(failedRunId);
  const retryCount = (failedRun?.retry_count || 0) + 1;
  // Exponential backoff: 30s, 60s, 120s, etc.
  const delaySec = opts.delaySec ?? 30 * Math.pow(2, retryCount - 1);
  if (!Number.isFinite(delaySec) || delaySec <= 0) {
    throw new Error('Retry delay must be a positive finite number of seconds');
  }
  const retryPatch = {
    last_run_at: sqliteNow(),
    last_status: opts.lastStatus || 'error',
  };
  if (!job.parent_id && job.schedule_kind !== 'at' && job.schedule_cron) {
    retryPatch.next_run_at = nextRunFromCron(job.schedule_cron, job.schedule_tz);
  }
  if (!canEnqueueDispatch(job.id, job.max_queued_dispatches || 25)) {
    return { retryCount, delaySec, retryOf: failedRunId, dispatch: null, skipped: true };
  }
  const dispatch = enqueueDispatch(job.id, {
    kind: 'retry',
    scheduled_for: sqliteNow(delaySec * 1000),
    source_run_id: failedRunId,
    retry_of_run_id: failedRunId,
  });
  applyJobPatch(job.id, retryPatch);
  // Store retry metadata for the next run
  return { retryCount, delaySec, retryOf: failedRunId, dispatch };
}

export function getDispatchBacklogCount(jobId) {
  const row = getDb().prepare(`
    SELECT COUNT(*) AS cnt
    FROM job_dispatch_queue
    WHERE job_id = ?
      AND status IN ('pending', 'claimed', 'awaiting_approval')
  `).get(jobId);
  return row?.cnt || 0;
}

export function canEnqueueDispatch(jobId, maxQueuedDispatches = 25) {
  return getDispatchBacklogCount(jobId) < maxQueuedDispatches;
}

/**
 * Cancel a job and optionally cascade to children.
 *
 * Pending dispatches and approval waits are terminalized immediately. Active
 * work receives a durable cancellation request and remains non-terminal until
 * the dispatcher has actually stopped the shell process or agent turn.
 */
export function cancelJob(jobId, opts = {}) {
  const db = getDb();
  const cascade = opts.cascade !== false;
  const requestedBy = typeof opts.requestedBy === 'string' && opts.requestedBy.trim()
    ? opts.requestedBy.trim()
    : 'operator';
  const reason = typeof opts.reason === 'string' && opts.reason.trim()
    ? opts.reason.trim()
    : 'Job cancelled';

  const cancel = db.transaction(() => {
    const cancelled = [];
    const pending = [jobId];
    const seen = new Set();
    while (pending.length > 0) {
      const currentId = pending.shift();
      if (!currentId || seen.has(currentId)) continue;
      const exists = db.prepare('SELECT id FROM jobs WHERE id = ?').get(currentId);
      if (!exists) continue;
      seen.add(currentId);
      cancelled.push(currentId);
      if (cascade) {
        const children = db.prepare('SELECT id FROM jobs WHERE parent_id = ? ORDER BY id').all(currentId);
        pending.push(...children.map(child => child.id));
      }
    }

    for (const cancelledJobId of cancelled) {
      const cancelledJob = db.prepare('SELECT * FROM jobs WHERE id = ?').get(cancelledJobId);
      db.prepare('UPDATE jobs SET enabled = 0 WHERE id = ?').run(cancelledJobId);

      db.prepare(`
        UPDATE job_dispatch_queue
        SET status = 'cancelled',
            processed_at = COALESCE(processed_at, datetime('now')),
            claim_expires_at = NULL,
            last_error = COALESCE(last_error, ?)
        WHERE job_id = ? AND status IN ('pending', 'claimed', 'awaiting_approval')
      `).run(reason, cancelledJobId);

      cancelApprovalsForJob(cancelledJobId, reason, {
        db,
        resolvedBy: requestedBy,
      });
      cancelDeliveriesForJob(cancelledJobId, reason, { db });

      const activeRuns = db.prepare(`
        SELECT id, status, evidence_required
        FROM runs
        WHERE job_id = ?
          AND status IN ('pending', 'running', 'awaiting_approval', 'approved')
      `).all(cancelledJobId);
      for (const run of activeRuns) {
        if (run.status === 'running') {
          requestRunCancellation(run.id, { requestedBy, reason });
        } else {
          if (Number(cancelledJob?.handoff_version) === 4 && run.evidence_required === 1) {
            const quarantined = quarantineRunRecovery(
              run.id,
              `Handoff v4 cancelled terminal evidence requires asynchronous artifact-bound verification; ${reason}; run quarantined for operator recovery`,
              {
                db,
                allowPreExecution: true,
                intendedStatus: 'cancelled',
              },
            );
            if (quarantined.changed) continue;
          }
          const transition = cancelRunBeforeExecution(run.id, { requestedBy, reason });
          if (transition.changed) {
            persistTerminalEvidence(
              cancelledJob,
              run.id,
              'cancelled',
              { summary: reason, error_message: reason },
              {},
              { db },
            );
          }
        }
      }
    }
    return cancelled;
  });

  return cancel();
}

/**
 * Check if ANY job with the given resource_pool has a running run.
 * Returns true if the pool is busy (at least one running run for any job in the pool).
 */
export function hasRunningRunForPool(poolName) {
  if (!poolName) return false;
  const row = getDb().prepare(`
    SELECT COUNT(*) as cnt FROM runs r
    JOIN jobs j ON r.job_id = j.id
    WHERE r.status = 'running' AND j.resource_pool = ?
  `).get(poolName);
  return row.cnt > 0;
}

/**
 * Check if a job has a running run (for skip-overlap).
 */
export function hasRunningRun(jobId) {
  const row = getDb().prepare(`
    SELECT COUNT(*) as cnt FROM runs
    WHERE job_id = ? AND status = 'running'
  `).get(jobId);
  return row.cnt > 0;
}
