// Per-job declarative tool grants (payload_tools).
//
// Operators change a job's tool requirements today only by deleting and
// re-adding the job because the field did not exist. payload_tools makes the
// declaration first-class: an optional array of tool names the job's agent
// turn requires, stored on the job row, updatable in place via `jobs update`,
// and surfaced to the agent in its prompt as a system note.
//
// The Gateway's chat-completions dispatch contract has no per-request tool
// grant parameter, so this field is declarative: the scheduler persists,
// validates, and declares the requirement to the agent (which must report
// missing tools explicitly) -- it does not enforce the grant at the Gateway.

export const PAYLOAD_TOOLS_MAX_ITEMS = 32;
export const PAYLOAD_TOOL_NAME_MAX_LENGTH = 128;

// Tool names follow the shapes the Gateway advertises: bare names
// (exec, web_search), namespaced MCP-style names (server:tool), and
// package-style names (convmem__search_conversations).
const TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

/**
 * Validate and canonicalize a payload_tools spec value.
 *
 * Accepts null/undefined (unset -> NULL column) or a non-empty array of
 * tool names. Duplicate entries collapse preserving first-seen order.
 * Returns the canonical JSON string for storage, or null when cleared.
 * Throws on any malformed value.
 */
export function normalizePayloadTools(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) {
    throw new Error('payload_tools must be an array of tool names, or null to clear it');
  }
  if (value.length === 0) {
    throw new Error('payload_tools must not be empty; use null to clear it');
  }
  if (value.length > PAYLOAD_TOOLS_MAX_ITEMS) {
    throw new Error(`payload_tools exceeds max item count of ${PAYLOAD_TOOLS_MAX_ITEMS}`);
  }
  const names = [];
  for (const entry of value) {
    if (typeof entry !== 'string') {
      throw new Error('payload_tools entries must be strings');
    }
    if (entry.trim().length === 0) {
      throw new Error('payload_tools entries must not be empty or only whitespace');
    }
    if ([...entry].length > PAYLOAD_TOOL_NAME_MAX_LENGTH) {
      throw new Error(`payload_tools entry exceeds max length of ${PAYLOAD_TOOL_NAME_MAX_LENGTH} characters`);
    }
    if (!TOOL_NAME_PATTERN.test(entry)) {
      throw new Error(
        'payload_tools entries must be tool names: letters, digits, ".", "_", ":", and "-" only, starting with a letter or digit',
      );
    }
    if (!names.includes(entry)) names.push(entry);
  }
  return JSON.stringify(names);
}

/**
 * Parse a stored payload_tools value into a list of tool names.
 *
 * Tolerant by design: a missing, unparseable, or non-conforming value is
 * treated as "no declaration" so dispatch never fails on metadata. Handoff
 * v4 jobs never declare tools (the field is outside the v4 artifact binding
 * contract), so their stored value is always ignored here.
 */
export function parsePayloadTools(raw, { handoffVersion = null } = {}) {
  if (Number(handoffVersion) === 4) return [];
  if (raw === null || raw === undefined) return [];
  let parsed = raw;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return [];
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((entry) => typeof entry === 'string' && entry.trim().length > 0);
}

/**
 * Build the system note that declares the job's required tools to the agent.
 * Returns '' when the job carries no (effective) declaration.
 */
export function buildPayloadToolsNote(job) {
  const tools = parsePayloadTools(job?.payload_tools, {
    handoffVersion: job?.handoff_version ?? null,
  });
  if (tools.length === 0) return '';
  return [
    '[SYSTEM NOTE -- required tools]',
    `This job requires these tools: ${tools.join(', ')}.`,
    'If any required tool is unavailable in this session, state that explicitly in your reply before completing the task with what is available.',
    '[END SYSTEM NOTE]',
  ].join('\n');
}
