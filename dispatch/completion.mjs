import { postdatesRetryAttempt } from './overload.mjs';

const MAX_DELIVERY_SENTENCES = 5;
const MAX_DELIVERY_CHARS = 700;
const MAX_LIST_ITEMS = 3;

const GENERIC_COMPLETION_TEXT_RE = /^(?:completed(?:\s*\([^\n)]*\))?|done|ok|okay|success|successful|complete|all set|none|n\/?a)[.!?]*$/i;
const TRIVIAL_CHATTER_RE = /^(?:hi|hello|hey|yo|sup|thanks|thank you|cool|nice|sure|yep|yeah|k|kk|roger|copy that)[.!?]*$/i;
const INTERNAL_DONE_PAYLOAD_RE = /"message"\s*:\s*"Label marked done via agent signal\."|"status"\s*:\s*"done"/i;
const INTERNAL_DONE_MESSAGE_RE = /^label marked done via agent signal\.[!?]*$/i;
const INTERNAL_TRANSPORT_PREFIX_RE = /^auto-resolved(?:\s+as\s+[a-z-]+)?\s*:/i;
const INTERNAL_TRANSPORT_PATTERNS = [
  /^session not found in gateway store[.!?]*$/i,
  /^session not found in sessions store[.!?]*$/i,
  /^session never found(?:\s+--\s+spawn likely failed)?[.!?]*$/i,
  /^the delivery watcher stopped before the task reached a terminal state[.!?]*$/i,
  /^session went idle without calling done(?:\.\s*work may be incomplete\.)?(?:\s*\([^)]*\))?[.!?]*$/i,
];
const RAW_PAYLOAD_MARKERS_RE = /"(?:ok|status|label|sessionKey|idempotencyKey|deliveryText|summary|message|checklist|stdout|stderr|tool|args|result|content)"\s*:/i;
const STACK_TRACE_LINE_RE = /^\s*at\s+\S+/;
const TECHNICAL_COMMIT_PREFIX_RE = /^(?:fix|feat|feature|chore|refactor|perf|docs|test|tests|build|ci|style|revert|hotfix)(?:\([^)]+\))?!?:\s*/i;
const FILE_CONTEXT_PREFIX_RE = /^(?:(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|json|md|py|sh|sql|ya?ml|toml)):\s*/i;
const CODEISH_MARKER_RE = /(?:`[^`]+`|--[a-z0-9-]+|\b[A-Z_]{3,}\b|\b[a-z0-9_]+\(\)|\b[a-z]+[A-Z][A-Za-z0-9_]+\b|\b(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\b|\b[A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|json|md|py|sh|sql|ya?ml|toml)\b)/;
// A clause that reports a check or a status on the change instead of stating
// it ("verified in Safari", "not pushed yet", "still needs review"). The
// humanizer never leads with one; the checks line carries tests and pushes.
const LEAD_CAVEAT_RE = /^(?:not|never|still|pending|untested|unverified|verified|tested|checked|confirmed|validated|pushed|committed)\b/i;
const HUMAN_CUE_RE = /\b(?:now|so that|so\b|because|this\b|future runs?|expect|easier|readable|reliable|cleaner|people|users?|operators?|chat|helps?|lets?|allows?|prevents?|stops?|keeps?|avoids?)\b/i;
const TECHNICAL_KEYWORDS = [
  'api', 'artifact', 'assert', 'build', 'checklist', 'cli', 'commit', 'completion', 'config', 'context',
  'cron', 'db', 'delivery', 'dispatch', 'gateway', 'guard', 'hook', 'json', 'job', 'label', 'lint',
  'message', 'metadata', 'notify', 'output', 'path', 'payload', 'pipeline', 'post-office', 'queue', 'raw',
  'regex', 'report', 'retry', 'scheduler', 'session', 'sha', 'shell', 'spec', 'sql', 'stderr', 'stdout',
  'structured', 'summary', 'sync', 'test', 'tests', 'tool', 'transcript', 'transport', 'typecheck', 'watcher',
  'webhook', 'workflow'
];
const TECHNICAL_KEYWORD_RE = new RegExp(`\\b(?:${TECHNICAL_KEYWORDS.join('|')})\\b`, 'gi');
const TEST_FRAGMENT_RE = /\b(?:test|tests|spec|coverage|lint|typecheck|tsc|eslint|oxlint|assert(?:ion)?s?)\b/i;
const TEST_APPLICABILITY_RE = /\b(?:test|tests|pytest|jest|vitest|mocha|cypress|playwright|npm\s+test|pnpm\s+test|yarn\s+test|cargo\s+test|go\s+test|rspec)\b/i;
const TEST_NEGATION_RE = /\b(?:do\s+not|don't|dont|never|skip|without|no)\s+(?:run\s+)?(?:the\s+)?tests?\b/i;
const PUSH_FORBIDDEN_RE = /\b(?:do\s+not|don't|dont|never|must\s+not|should\s+not)\s+(?:git\s+push|push)\b|\bno\s+push\b|\bwithout\s+pushing\b/i;
const EXPLICIT_TECHNICAL_MARKER_RE = /\b(?:Technically|Technical details)\s*:\s*/i;
const HUMAN_SUMMARY_SECTION_RE = /(?:^|\n)\s*(?:Human-readable summary|Human summary)\s*:\s*/i;
const TECHNICAL_DETAILS_SECTION_RE = /(?:^|\n)\s*(?:Technical details?|Details(?:_technical)?)\s*:\s*/i;
const HUMAN_SUMMARY_LABEL_RE = /^(?:human-readable summary|human summary)\s*:\s*/i;
const TECHNICAL_DETAILS_LABEL_RE = /^(?:technical details?|details(?:_technical)?)\s*:\s*/i;
const FINAL_REPORT_HEADING_RE = /^(?:#{1,6}\s*)?(?:root cause|files? changed|changes|validation|tests?(?: run| passed)?|sacrificial(?: delivery)?(?: result)?|deployment(?:\/live-runtime)?(?: step)?|live-runtime(?: step)?|result|results|summary|highlights?|notes?|follow[- ]ups?|next steps?|blockers?|implementation|what changed|verification)\s*:?$/i;
const FINAL_REPORT_CUE_RE = /\b(?:root cause|files? changed|tests? run|validation|sacrificial(?: delivery)?(?: result)?|deployment(?:\/live-runtime)?(?: step)?|live-runtime(?: step)?|final report|human-readable report|files changed|tests passed)\b/i;
// Upper bound, in UTF-8 bytes, for text delivered verbatim instead of
// humanized. delivery-outbox.js splits Telegram bodies at 3,600 bytes; this
// leaves 200 for the "✅ [label] done" header. Longer text is a dump, not a
// chat report.
const MAX_VERBATIM_REPORT_BYTES = 3400;
// The shortest detail line worth sending once it is cut to the bytes left in
// a delivery: about ten English words or twenty CJK characters. Below it the
// line is dropped rather than sent as a stub.
const MIN_DETAIL_LINE_BYTES = 60;
// Any one of these marks machine output: a JSON or Python dict key, a JS stack
// frame, a Python traceback header or a Go goroutine dump.
const MACHINE_OUTPUT_MARKER_RE = /[{,]\s*["'][^"'\n]{1,80}["']\s*:|^\s*at\s+\S.*:\d+(?::\d+)?\)?\s*$|^Traceback \(most recent call last\):|^goroutine \d+ \[/m;
// Lines of logs (ISO, syslog or time-only stamps), test runners (check marks,
// TAP), KEY=value env dumps and indented YAML keys. Three or more mark machine
// output.
const MACHINE_OUTPUT_LINE_RE = /^(?:\s*(?:\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|\[?\d{1,2}:\d{2}:\d{2}\b|[A-Z][a-z]{2} [ \d]\d \d{2}:\d{2}:\d{2}|[✔✓✗✖] |(?:not )?ok \d+ |[A-Z][A-Z0-9_]+=\S)|\s{2,}[\w-]+:(?: |$))/gm;
// Closing sentences the humanizer appended to every technical rewrite up to
// v0.6.6. It no longer writes them, and a payload it builds now records the
// rewrite in debug.leadSource instead; this list only recognizes a rewrite in
// a payload v0.6.6 stored (isLossyHumanizedLead).
const TECHNICAL_REWRITE_FOLLOW_UPS = {
  testOnly: 'That makes the behavior easier to trust. Future regressions should get caught quickly.',
  reliability: 'That should make the workflow more reliable. Future runs should be less likely to hit the same problem.',
  addedBehavior: 'That makes the new behavior available without extra follow-up. Future runs should use it automatically.',
  other: 'That should make the result easier to work with. Future runs should reflect the change automatically.',
};
const THEMED_LEAD_FOLLOW_UP = 'Future runs should show the clean summary first, with technical details underneath when needed.';
const SYNTHETIC_FOLLOW_UPS = [...Object.values(TECHNICAL_REWRITE_FOLLOW_UPS), THEMED_LEAD_FOLLOW_UP];
// debug.leadSource value: summary_human is a lead the technical humanizer
// built from clauses of the summary, not the agent's own words.
const TECHNICAL_REWRITE_LEAD_SOURCE = 'technical-rewrite';
const SENTENCE_BREAK_RE = /[.!?]\s+[A-Z]/g;

export function normalizeCompletionText(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

const ESC = String.fromCharCode(27);
const ANSI_ESCAPE_RE = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

function stripAnsi(text) {
  return text.replace(ANSI_ESCAPE_RE, '');
}

export function isInternalTransportNoiseText(value) {
  const text = normalizeCompletionText(value);
  if (!text) return false;

  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return false;
  if (INTERNAL_TRANSPORT_PREFIX_RE.test(normalized)) return true;
  if (INTERNAL_DONE_PAYLOAD_RE.test(normalized)) return true;
  if (INTERNAL_DONE_MESSAGE_RE.test(normalized)) return true;

  return INTERNAL_TRANSPORT_PATTERNS.some((pattern) => pattern.test(normalized));
}

function cleanMarkdown(text) {
  return stripAnsi(text)
    .replace(/\r\n?/g, '\n')
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '');
}

function normalizeReportLineEndings(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;
  return stripAnsi(normalized)
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isLikelyHumanFinalReport(text, { requireCue = false } = {}) {
  const normalized = normalizeReportLineEndings(text);
  if (!normalized) return false;
  if (isGenericOrTrivial(normalized)) return false;
  if (isInternalTransportNoiseText(normalized)) return false;
  if (looksLikeRawPayloadText(normalized)) return false;
  if (looksLikeGunbrokerReport(normalized)) return false;
  if (isMachineOutput(normalized)) return false;

  const rawLines = normalized
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
    .filter(line => !/^```/.test(line));
  if (rawLines.length < 3) return false;

  const cleanedLines = rawLines.map(line => cleanMarkdown(line).replace(/\s+/g, ' ').trim());
  const headingCount = cleanedLines.filter(line => FINAL_REPORT_HEADING_RE.test(line)).length;
  const boldLabelCount = rawLines.filter(line => /^\*\*[^*]{2,60}\*\*:?/.test(line)).length;
  const itemCount = rawLines.filter(isItemLine).length;
  const hasCue = FINAL_REPORT_CUE_RE.test(normalized);
  const hasSectionLabel = /^#{1,6}\s+\S|^[A-Za-z][A-Za-z0-9 /_-]{2,60}:$/m.test(normalized);

  // This is the key path for real completion reports from agents: multiple
  // human-readable sections plus bullets. Those reports are already the final
  // answer and must not be collapsed into "Files changed: Validation: ...".
  // Bold-label sections ("**Root cause:** ...") count the same as headings:
  // agents frequently use bold labels instead of markdown headings, and the
  // text after the colon prevents FINAL_REPORT_HEADING_RE from matching.
  if (hasCue && (headingCount >= 2 || boldLabelCount >= 2) && (itemCount >= 1 || rawLines.length >= 5)) return true;

  // Allow slightly shorter reports with an explicit root cause / validation shape.
  if (hasCue && headingCount >= 1 && itemCount >= 2 && hasSectionLabel) return true;

  if (requireCue) return false;

  // A multi-section report with several bold-label/heading sections is a real
  // final report even without a specific cue word. Domain reports (dubbing
  // alignment fixes, etc.) use labels like "**Item 1**", "**Re-verify**",
  // "**Staged**" that carry no FINAL_REPORT_CUE_RE keyword. Labels alone also
  // match dumps and stack traces, which the machine-output check above rejects.
  // The delivery boundary applies the same byte budget with or without cues.
  return (headingCount >= 3 || boldLabelCount >= 3) && rawLines.length >= 5;
}

// Whether text may be delivered verbatim instead of humanized: it fits one
// chat message and is not machine output, whatever labels or prose lead it
// carries.
function isVerbatimDeliverable(text) {
  return Buffer.byteLength(text, 'utf8') <= MAX_VERBATIM_REPORT_BYTES && !isMachineOutput(text);
}

// A payload, JSON, tracebacks, logs, test output, env or config dumps.
function isMachineOutput(text) {
  // Color codes are stripped before this check; any other escape is terminal output.
  if (text.includes(ESC)) return true;
  if (looksLikeRawPayloadText(text) || MACHINE_OUTPUT_MARKER_RE.test(text)) return true;
  return (text.match(MACHINE_OUTPUT_LINE_RE) || []).length >= 3;
}

function getPassThroughHumanFinalReport(text) {
  const normalized = normalizeReportLineEndings(text);
  if (!normalized) return null;
  return isLikelyHumanFinalReport(normalized) ? normalized : null;
}

function isGenericOrTrivial(text) {
  const normalized = normalizeCompletionText(text)?.toLowerCase().replace(/\s+/g, ' ').trim();
  if (!normalized) return true;
  if (GENERIC_COMPLETION_TEXT_RE.test(normalized)) return true;
  if (TRIVIAL_CHATTER_RE.test(normalized)) return true;
  return false;
}

function parseJsonCandidate(value) {
  const trimmed = normalizeCompletionText(value);
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function extractEmbeddedCompletionObject(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;

  const candidates = [normalized];
  const newlineJsonIdx = normalized.lastIndexOf('\n{');
  if (newlineJsonIdx >= 0) candidates.push(normalized.slice(newlineJsonIdx + 1));
  const firstBraceIdx = normalized.indexOf('{');
  if (firstBraceIdx > 0) candidates.push(normalized.slice(firstBraceIdx));

  const seen = new Set();
  for (const candidate of candidates) {
    const trimmed = candidate.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    const parsed = parseJsonCandidate(trimmed);
    if (parsed !== null) return parsed;
  }
  return null;
}

function gatherObjectTextCandidates(value, depth = 0, out = [], seen = new Set()) {
  if (depth > 4 || value == null) return out;

  if (typeof value === 'string') {
    const text = normalizeCompletionText(value);
    if (text && !seen.has(text)) {
      seen.add(text);
      out.push(text);
    }
    return out;
  }

  if (Array.isArray(value)) {
    for (const item of value.slice(0, 6)) {
      gatherObjectTextCandidates(item, depth + 1, out, seen);
    }
    return out;
  }

  if (typeof value !== 'object') return out;

  const preferredKeys = ['deliveryText', 'summary', 'body', 'text', 'content', 'message', 'stdout', 'stderr'];
  const nestedKeys = ['completion', 'result', 'response', 'data', 'payload'];

  for (const key of preferredKeys) {
    if (Object.hasOwn(value, key)) {
      gatherObjectTextCandidates(value[key], depth + 1, out, seen);
    }
  }

  for (const key of nestedKeys) {
    if (Object.hasOwn(value, key)) {
      gatherObjectTextCandidates(value[key], depth + 1, out, seen);
    }
  }

  for (const [key, nestedValue] of Object.entries(value)) {
    if (preferredKeys.includes(key) || nestedKeys.includes(key)) continue;
    gatherObjectTextCandidates(nestedValue, depth + 1, out, seen);
  }

  return out;
}

function prepareLines(text) {
  return cleanMarkdown(text)
    .split('\n')
    .map(line => line.replace(/\t/g, ' ').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .filter(line => !/^```/.test(line))
    .filter(line => !/^[`~=_-]{3,}$/.test(line))
    .filter(line => ![...line].every(char => '{}[],'.includes(char)))
    .filter(line => !STACK_TRACE_LINE_RE.test(line));
}

function truncateText(text, maxChars = MAX_DELIVERY_CHARS) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;
  if (normalized.length <= maxChars) return normalized;
  // Never end on the first half of a surrogate pair.
  const cut = normalized.slice(0, Math.max(0, maxChars - 1)).replace(/[\uD800-\uDBFF]$/, '');
  return cut.trimEnd() + '…';
}

// text cut to at most maxBytes UTF-8 bytes, "…" included, at a code point
// boundary (for...of never splits a surrogate pair); null when what is left
// is under MIN_DETAIL_LINE_BYTES.
function truncateTextToBytes(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const room = maxBytes - Buffer.byteLength('…', 'utf8');
  let kept = '';
  let used = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (used + size > room) break;
    kept += char;
    used += size;
  }
  kept = kept.trimEnd();
  return Buffer.byteLength(kept, 'utf8') >= MIN_DETAIL_LINE_BYTES ? `${kept}…` : null;
}

function splitSentences(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return [];
  // A sentence ends at . ! or ?, and any closing quotes or brackets after it,
  // where whitespace follows. A dot inside a token ("0.00s", "v0.6.6",
  // "dub_eng_v9.aac", "example.com/a.html") has no whitespace after it, so it
  // never splits. The closers stay with their sentence, so rejoining kept
  // sentences with one space reproduces the text. The whitespace lookahead
  // comes first so the lookbehind runs only where a split can happen; ungated,
  // it rescans a run of closers at every position and a 100k run takes seconds.
  return normalized.split(/(?=\s)(?<=[.!?]["'”’)\]}]*)\s+/);
}

function asSentence(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;
  return /[.!?]$/.test(normalized) ? normalized : `${normalized}.`;
}

function shortenFragment(text, maxChars = 110) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;
  const cleaned = cleanMarkdown(normalized)
    .replace(/\bhttps?:\/\/\S+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return truncateText(cleaned, maxChars);
}

function lowerFirst(text) {
  if (!text) return text;
  return text.charAt(0).toLowerCase() + text.slice(1);
}

function upperFirst(text) {
  if (!text) return text;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function extractExplicitTechnicalTail(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;

  const match = EXPLICIT_TECHNICAL_MARKER_RE.exec(normalized);
  if (!match || typeof match.index !== 'number' || match.index <= 0) return null;

  const lead = normalizeCompletionText(normalized.slice(0, match.index));
  const technicalTail = normalizeCompletionText(normalized.slice(match.index + match[0].length));
  if (!lead || !technicalTail) return null;

  return { lead, technicalTail };
}

function extractStructuredSummarySections(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;

  const cleaned = cleanMarkdown(normalized).replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return null;

  const humanMatch = HUMAN_SUMMARY_SECTION_RE.exec(cleaned);
  const technicalMatch = TECHNICAL_DETAILS_SECTION_RE.exec(cleaned);
  if (!humanMatch && !technicalMatch) return null;

  let summary = null;
  let technical = null;

  if (humanMatch) {
    const summaryStart = humanMatch.index + humanMatch[0].length;
    const summaryEnd = technicalMatch && technicalMatch.index > humanMatch.index
      ? technicalMatch.index
      : cleaned.length;
    summary = normalizeCompletionText(cleaned.slice(summaryStart, summaryEnd));
  }

  if (technicalMatch) {
    const technicalStart = technicalMatch.index + technicalMatch[0].length;
    technical = normalizeCompletionText(cleaned.slice(technicalStart));
  }

  if (!summary && !technical) return null;
  return { summary, technical };
}

function stripHumanSummaryLabel(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;

  const sections = extractStructuredSummarySections(normalized);
  if (sections?.summary) return normalizeCompletionText(sections.summary);
  return normalizeCompletionText(normalized.replace(HUMAN_SUMMARY_LABEL_RE, ''));
}

function normalizeTechnicalDetailLine(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;

  const sections = extractStructuredSummarySections(normalized);
  const source = normalizeCompletionText(sections?.technical || normalized);
  if (!source) return null;

  const lines = prepareLines(source)
    .map(line => line
      .replace(HUMAN_SUMMARY_LABEL_RE, '')
      .replace(TECHNICAL_DETAILS_LABEL_RE, '')
      .replace(/^[-*•]\s+/, '')
      .trim())
    .filter(Boolean);

  const compact = normalizeCompletionText(lines.join(' '));
  return compact || null;
}

function looksLikeRawPayloadText(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return false;
  if (INTERNAL_DONE_PAYLOAD_RE.test(normalized)) return true;
  if (isInternalTransportNoiseText(normalized)) return true;
  return (/^[[{]/.test(normalized) && RAW_PAYLOAD_MARKERS_RE.test(normalized));
}

function looksLikeGunbrokerReport(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return false;
  return /deal scanner/i.test(normalized) || (/^Baseline:/mi.test(normalized) && /^#\d+/m.test(normalized));
}

function parseGunbrokerItem(line) {
  const normalized = normalizeCompletionText(line);
  if (!normalized) return null;
  const match = normalized.match(/^#(\d+)(?:\s+\S+)?\s*\|\s*([+-]\d+%)\s*[—-]\s*\$?([\d,]+)\s*\(([^)]*)\)/);
  if (!match) return shortenFragment(normalized, 100);
  const [, rank, edge, price, context] = match;
  return `#${rank} ${edge} at $${price} (${context.trim()})`;
}

function summarizeGunbrokerReport(text) {
  const lines = prepareLines(text);
  if (!lines.length) return null;

  const titleLine = lines.find(line => /deal scanner/i.test(line)) || null;
  const baselineLine = lines.find(line => /^Baseline:/i.test(line)) || null;
  const noDealsLine = lines.find(line => /no deals/i.test(line)) || null;
  const items = lines
    .filter(line => /^#\d+/.test(line))
    .map(parseGunbrokerItem)
    .filter(Boolean)
    .slice(0, MAX_LIST_ITEMS);

  const parts = [];
  if (titleLine) parts.push(asSentence(titleLine.replace(/^[^\p{L}\p{N}#]+/gu, '')));
  if (baselineLine) parts.push(asSentence(baselineLine));
  if (noDealsLine && items.length === 0) parts.push(asSentence(noDealsLine));
  if (items.length) parts.push(`Top deals: ${items.join('; ')}.`);

  return truncateText(parts.filter(Boolean).join(' '), MAX_DELIVERY_CHARS);
}

function isItemLine(line) {
  return /^(?:[-*•]\s+|\d+[.)]\s+|#\d+\b)/.test(line);
}

// A summary of structured text, and whether it is a cut of that text (cut):
// the first lines, at most 260 chars. A digest of a heading, context and
// highlights is not a cut.
function condenseStructuredText(text) {
  if (looksLikeGunbrokerReport(text)) {
    const digest = summarizeGunbrokerReport(text);
    return digest ? { text: digest, cut: false } : null;
  }

  const lines = prepareLines(text);
  if (!lines.length) return null;

  const itemLines = lines.filter(isItemLine);
  const nonItemLines = lines.filter(line => !isItemLine(line));

  if (itemLines.length > 0) {
    const heading = nonItemLines[0] || null;
    const context = nonItemLines.slice(1, 3).join(' ');
    const highlights = itemLines
      .slice(0, MAX_LIST_ITEMS)
      .map(line => shortenFragment(line.replace(/^[-*•]\s+/, ''), 110))
      .filter(Boolean);

    const parts = [];
    if (heading) parts.push(asSentence(heading));
    if (context) parts.push(asSentence(truncateText(context, 180)));
    if (highlights.length) parts.push(`Highlights: ${highlights.join('; ')}.`);
    const digest = truncateText(parts.filter(Boolean).join(' '), MAX_DELIVERY_CHARS);
    return digest ? { text: digest, cut: false } : null;
  }

  const joined = lines.slice(0, 4).join(' ');
  const compact = truncateText(joined, 260);
  return compact ? { text: asSentence(compact), cut: lines.length > 4 || joined.length > 260 } : null;
}

function summarizeProse(text) {
  return condenseProse(text)?.text ?? null;
}

// summarizeProse, and whether it cut the text (cut): its first sentences, or
// its first 700 chars.
function condenseProse(text) {
  const normalized = prepareLines(text).join(' ').replace(/\s+/g, ' ').trim();
  if (!normalized || isGenericOrTrivial(normalized)) return null;

  const sentences = splitSentences(normalized);
  if (!sentences.length) {
    return { text: truncateText(normalized, MAX_DELIVERY_CHARS), cut: normalized.length > MAX_DELIVERY_CHARS };
  }
  if (normalized.length <= MAX_DELIVERY_CHARS && sentences.length <= MAX_DELIVERY_SENTENCES) {
    return { text: normalized, cut: false };
  }

  const kept = [];
  let chars = 0;
  for (const sentence of sentences) {
    const next = kept.length ? chars + 1 + sentence.length : chars + sentence.length;
    if (kept.length >= MAX_DELIVERY_SENTENCES || next > MAX_DELIVERY_CHARS) break;
    kept.push(sentence);
    chars = next;
  }

  return { text: kept.length ? kept.join(' ') : truncateText(normalized, MAX_DELIVERY_CHARS), cut: true };
}

function countTechnicalKeywordHits(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return 0;
  const matches = cleanMarkdown(normalized).match(TECHNICAL_KEYWORD_RE) || [];
  return new Set(matches.map(match => match.toLowerCase())).size;
}

function looksTechnicalCompletionSummary(rawText, summarizedText = null) {
  const raw = normalizeCompletionText(rawText);
  if (!raw) return false;

  const cleaned = cleanMarkdown(raw).replace(/\s+/g, ' ').trim();
  if (!cleaned) return false;

  const hasDelimiter = /[;|]/.test(cleaned) || /\n[-*#]/.test(raw);
  const hardTechnical = TECHNICAL_COMMIT_PREFIX_RE.test(cleaned)
    || FILE_CONTEXT_PREFIX_RE.test(cleaned)
    || CODEISH_MARKER_RE.test(cleaned)
    || hasDelimiter;

  let technicalScore = 0;
  if (TECHNICAL_COMMIT_PREFIX_RE.test(cleaned)) technicalScore += 3;
  if (FILE_CONTEXT_PREFIX_RE.test(cleaned)) technicalScore += 3;
  if (CODEISH_MARKER_RE.test(cleaned)) technicalScore += 2;
  if (hasDelimiter) technicalScore += 1;
  technicalScore += Math.min(2, countTechnicalKeywordHits(cleaned));
  if (/\b(?:summary_human|deliveryText|details_technical|sessionKey|idempotencyKey)\b/.test(cleaned)) {
    technicalScore += 2;
  }

  let humanScore = 0;
  if (HUMAN_CUE_RE.test(cleaned)) humanScore += 2;
  if (/\b(?:people|users?|operators?)\b/i.test(cleaned)) humanScore += 1;
  if (/\b(?:now|because|so that|helps?|prevents?|avoids?|keeps?|lets?|allows?)\b/i.test(cleaned)) humanScore += 1;
  if (summarizedText && summarizeProse(summarizedText) && !TECHNICAL_COMMIT_PREFIX_RE.test(cleaned) && !FILE_CONTEXT_PREFIX_RE.test(cleaned)) {
    humanScore += 1;
  }

  if (!hardTechnical) {
    return technicalScore >= 5 && technicalScore > humanScore + 2;
  }

  return technicalScore >= 3 && technicalScore > humanScore + 1;
}

function replaceTechnicalPhrases(text) {
  if (!text) return text;
  return text
    .replace(/\bsummary_human\b/gi, 'human summary')
    .replace(/\bsummaryHuman\b/g, 'human summary')
    .replace(/\bdeliveryText\b/g, 'delivery text')
    .replace(/\bdetails_technical\b/gi, 'technical details')
    .replace(/\bresolveCompletionDelivery\b/g, 'completion delivery logic')
    .replace(/\bbuildTerminalCompletionPayload\b/g, 'completion payload builder')
    .replace(/\bstructured completion summary\b/gi, 'the structured summary')
    .replace(/\bstructured completion\b(?!\s+summary)\b/gi, 'structured completion data')
    .replace(/\bcompletion delivery\b/gi, 'how the final completion message is delivered')
    .replace(/\bdelivery path\b/gi, 'delivery flow')
    .replace(/\bwatcher path\b/gi, 'completion watcher flow')
    .replace(/\bwatcher\b/gi, 'completion watcher')
    .replace(/\bstdout\b/gi, 'command output')
    .replace(/\bstderr\b/gi, 'error output')
    .replace(/\bpayload\b/gi, 'result payload')
    .replace(/\braw transcript\b/gi, 'raw completion text')
    .replace(/\bdouble[- ]delivery\b/gi, 'duplicate completion messages')
    .replace(/\bsingle final user-facing completion\b/gi, 'one final completion message')
    .replace(/\bsummary fallback\b/gi, 'fallback summary');
}

function humanizeCamelToken(token) {
  if (!/[a-z][A-Z]/.test(token) && !token.includes('_')) return token;
  return token
    .replace(/_/g, ' ')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();
}

function cleanTechnicalFragment(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;

  let cleaned = cleanMarkdown(normalized)
    .replace(TECHNICAL_COMMIT_PREFIX_RE, '')
    .replace(FILE_CONTEXT_PREFIX_RE, '')
    .replace(/\b(?:[A-Za-z0-9_.-]+\/)+([A-Za-z0-9_.-]+\.(?:[cm]?[jt]sx?|json|md|py|sh|sql|ya?ml|toml))\b/g, '$1')
    .replace(/\b([a-z][A-Za-z0-9_]*[A-Z][A-Za-z0-9_]*)\b/g, (_, token) => humanizeCamelToken(token))
    .replace(/\(\)/g, '')
    .replace(/^[:\-–—]+\s*/, '')
    .replace(/^and\s+/i, '')
    .replace(/^then\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  cleaned = replaceTechnicalPhrases(cleaned)
    .replace(/\s+,/g, ',')
    .replace(/\s+\./g, '.')
    .replace(/[;,:]+$/g, '')
    .trim();

  return cleaned || null;
}

function cleanLeadForHumanSummary(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return null;

  const cleaned = replaceTechnicalPhrases(
    cleanMarkdown(normalized)
      .replace(/\bsaved\s+[a-z0-9_]+(?:\/[a-z0-9_]+)+\b/gi, 'your saved progress')
      .replace(/\b([a-z][A-Za-z0-9_]*[A-Z][A-Za-z0-9_]*)\b/g, (_, token) => humanizeCamelToken(token))
      .replace(/\b([a-z0-9]+_[a-z0-9_]+)\b/g, token => token.replace(/_/g, ' ')),
  )
    .replace(/\brepeating the completed one\b/gi, 'repeating the one you already finished')
    .replace(/\s+,/g, ',')
    .replace(/\s+\./g, '.')
    .replace(/\s+/g, ' ')
    .trim();

  return cleaned || null;
}

function formatMixedTechnicalSubject(subject) {
  let cleaned = normalizeCompletionText(subject);
  if (!cleaned) return 'the missing data';

  cleaned = replaceTechnicalPhrases(
    cleanMarkdown(cleaned)
      .replace(/\bhealth auto export\b/gi, 'source export')
      .replace(/\bworkouts?\.json\b/gi, 'the export')
      .replace(/\b([a-z][A-Za-z0-9_]*[A-Z][A-Za-z0-9_]*)\b/g, (_, token) => humanizeCamelToken(token))
      .replace(/\b([a-z0-9]+_[a-z0-9_]+)\b/g, token => token.replace(/_/g, ' ')),
  )
    .replace(/^the\s+(?!missing\b)/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return 'the missing data';
  if (/^the\s+missing\b/i.test(cleaned)) return cleaned;
  if (/^missing\b/i.test(cleaned)) return `the ${cleaned}`;
  if (/^(?:the|your|this|that)\b/i.test(cleaned)) return cleaned;
  return `the ${cleaned}`;
}

function buildSourceSideHumanSentence(technicalTail) {
  const normalized = cleanMarkdown(normalizeCompletionText(technicalTail) || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return null;

  const hasSourceSide = /\bsource[- ]side\b/i.test(normalized);
  const hasEmptySource = /\b(?:contains zero|count 0|empty|zero [a-z ]+ objects?|no [a-z ]+ to import)\b/i.test(normalized);
  if (!hasSourceSide && !hasEmptySource) return null;

  const subjectMatch = normalized.match(/\b(?:confirmed|found|verified|checked)\s+(the\s+missing\s+.+?)\s+is\s+source[- ]side\b/i)
    || normalized.match(/\b(the\s+missing\s+.+?)\s+is\s+source[- ]side\b/i)
    || normalized.match(/\b(?:confirmed|found|verified|checked)\s+(.+?)\s+is\s+source[- ]side\b/i)
    || normalized.match(/\b(.+?)\s+is\s+source[- ]side\b/i);
  const subject = formatMixedTechnicalSubject(subjectMatch?.[1] || 'missing data');

  if (hasEmptySource) {
    return `I also checked ${subject}, and the source export is empty right now, so there isn't anything new to import yet.`;
  }

  return `I also checked ${subject}, and this turned out to be a source-data issue rather than a new scheduler bug.`;
}

function buildMixedLeadExpectation(text) {
  const normalized = cleanMarkdown(normalizeCompletionText(text) || '').toLowerCase();
  if (!normalized) return null;
  if (/\b(?:next|should|will)\b/.test(normalized)) return null;

  if (/\b(?:planner|plan|scheduled session|session|progression|workout)\b/.test(normalized)) {
    return 'The next plan should reflect that automatically.';
  }
  if (/\b(?:completion|summary|delivery|message|report)\b/.test(normalized)) {
    return 'The next finished job should show that automatically.';
  }
  if (/\b(?:import|sync)\b/.test(normalized)) {
    return 'The next sync should reflect that automatically.';
  }
  return 'The next run should reflect that automatically.';
}

function buildHumanSummaryFromMixedTechnicalText(rawText) {
  const split = extractExplicitTechnicalTail(rawText);
  if (!split) return null;

  const cleanedLead = cleanLeadForHumanSummary(split.lead);
  const leadSummary = cleanedLead
    ? summarizeCompletionText(cleanedLead, { skipEmbeddedObject: true }) || summarizeProse(cleanedLead) || asSentence(cleanedLead)
    : null;
  if (!leadSummary) return null;

  const sentences = [leadSummary];
  const sourceSideSentence = buildSourceSideHumanSentence(split.technicalTail);
  if (sourceSideSentence) sentences.push(sourceSideSentence);

  const expectation = buildMixedLeadExpectation(sentences.join(' '));
  if (expectation) sentences.push(expectation);

  return truncateText(sentences.join(' '), MAX_DELIVERY_CHARS);
}

function isTestOrValidationFragment(fragment) {
  const cleaned = normalizeCompletionText(fragment);
  if (!cleaned) return false;
  return TEST_FRAGMENT_RE.test(cleaned)
    && !/\b(?:human(?:-|\s)?readable|summary|summaries|message|report|chat|duplicate|user-facing)\b/i.test(cleaned);
}

function toPastTenseFragment(fragment) {
  let text = cleanTechnicalFragment(fragment);
  if (!text) return null;

  const rewrites = [
    [/^clean up\b/i, 'cleaned up'],
    [/^normalize\b/i, 'cleaned up'],
    [/^humani[sz]e\b/i, 'made more readable'],
    [/^rewrite\b/i, 'reworked'],
    [/^refactor\b/i, 'refined'],
    [/^fix\b/i, 'fixed'],
    [/^update\b/i, 'updated'],
    [/^adjust\b/i, 'adjusted'],
    [/^change\b/i, 'updated'],
    [/^improve\b/i, 'improved'],
    [/^add\b/i, 'added'],
    [/^introduce\b/i, 'introduced'],
    [/^enable\b/i, 'enabled'],
    [/^support\b/i, 'supported'],
    [/^preserve\b/i, 'kept'],
    [/^keep\b/i, 'kept'],
    [/^retain\b/i, 'retained'],
    [/^prevent\b/i, 'prevented'],
    [/^avoid\b/i, 'avoided'],
    [/^stop\b/i, 'stopped'],
    [/^pass through\b/i, 'passed through'],
    [/^leave\b/i, 'left'],
    [/^prefer\b/i, 'preferred'],
    [/^wire\b/i, 'wired up'],
    [/^route\b/i, 'routed'],
    [/^surface\b/i, 'surfaced'],
    [/^append\b/i, 'appended'],
    [/^format\b/i, 'formatted'],
    [/^teach\b/i, 'taught'],
    [/^ensure\b/i, 'ensured'],
    [/^dedupe\b/i, 'deduplicated'],
  ];

  for (const [pattern, replacement] of rewrites) {
    if (pattern.test(text)) {
      text = text.replace(pattern, replacement);
      break;
    }
  }

  text = text.replace(/\s+/g, ' ').trim();
  return text ? upperFirst(text) : null;
}

// The clauses of a technical summary, each as written (clause) and cleaned
// for a lead (text).
function extractTechnicalFragments(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return [];

  return prepareLines(normalized)
    .flatMap(line => line.split(/\s*;\s*|\s+\|\s+|\s+&&\s+|\s+->\s+|\s+=>\s+/))
    .map(clause => ({ clause: clause.trim(), text: cleanTechnicalFragment(clause) }))
    .filter(fragment => fragment.text);
}

function isPlainEnglishLeadText(text) {
  const normalized = normalizeCompletionText(text);
  if (!normalized) return false;
  if (FILE_CONTEXT_PREFIX_RE.test(normalized)) return false;
  if (CODEISH_MARKER_RE.test(normalized)) return false;
  if (/\b(?:summary(?:_human|Human)?|deliveryText|details_technical|sessionKey|idempotencyKey|payload-precedence|raw summary|watcher path|completion delivery)\b/i.test(normalized)) {
    return false;
  }
  return !looksTechnicalCompletionSummary(normalized, normalized);
}

function getCompletionRawSummary(completion) {
  const details = getCompletionTechnicalDetails(completion);
  if (!details || typeof details !== 'object') return null;
  return normalizeCompletionText(details.raw_summary ?? details.rawSummary);
}

function getCompletionSummaryStyle(completion) {
  const style = normalizeCompletionText(completion?.debug?.summaryStyle);
  if (!style) return null;
  if (['verbatim', 'humanized', 'technical-synthesis', 'none'].includes(style)) return style;
  return null;
}

function completionUsesHumanizedLead(completion) {
  return getCompletionSummaryStyle(completion) === 'humanized';
}

// The humanized lead for a technical summary is its own content, never
// generic filler: the first one or two plain-English clauses; else the
// summary condensed as written, when that reads as plain English; else the
// first later clause the agent wrote in plain words that states the change
// rather than a check or a status on it (LEAD_CAVEAT_RE); else the first
// sentence of the first clause, past its commit or file prefix. A single
// statement with no such prefix stays as written. humanizeCompletion cuts it
// to one chat message, like every other lead.
// The first two rules make the leads #72 (0a135cf) stored without a rewrite
// record, which isLossyHumanizedLead recognizes by rebuilding them exactly, so
// they keep their output, including cleaning each clause twice (the cleaned
// text goes through toPastTenseFragment, which cleans it again and turns
// "watcher" into "completion completion watcher"). The later rules clean the
// clause as written once.
function buildHumanizedTechnicalSummary(rawText, fallbackSummary) {
  const cleanedRaw = normalizeCompletionText(rawText);
  const fallback = normalizeCompletionText(fallbackSummary);
  if (!cleanedRaw) return { lead: fallback, fromFallback: true };

  const fragments = extractTechnicalFragments(cleanedRaw);
  const primaryFragments = fragments.filter(fragment => !isTestOrValidationFragment(fragment.text));
  const sourceFragments = primaryFragments.length > 0 ? primaryFragments : fragments;
  const plainLead = (text) => {
    const rewritten = toPastTenseFragment(text);
    return rewritten && isPlainEnglishLeadText(rewritten) ? rewritten : null;
  };

  const chosen = sourceFragments.slice(0, 2).map(fragment => plainLead(fragment.text)).filter(Boolean);
  let lead = null;
  if (chosen.length === 1) lead = asSentence(chosen[0]);
  else if (chosen.length >= 2) lead = `${chosen[0]} and ${lowerFirst(chosen[1])}.`;
  else if (fallback && isPlainEnglishLeadText(fallback)) return { lead: asSentence(fallback), fromFallback: true };
  else {
    const later = sourceFragments.slice(2)
      .filter(fragment => !CODEISH_MARKER_RE.test(fragment.clause) && !LEAD_CAVEAT_RE.test(fragment.text))
      .map(fragment => plainLead(fragment.clause))
      .find(Boolean);
    if (later) lead = asSentence(later);
  }
  if (!lead && sourceFragments.length > 0
    && (sourceFragments.length > 1 || TECHNICAL_COMMIT_PREFIX_RE.test(cleanedRaw) || FILE_CONTEXT_PREFIX_RE.test(cleanedRaw))) {
    lead = asSentence(splitSentences(toPastTenseFragment(sourceFragments[0].clause))[0]);
  }
  return lead ? { lead, fromFallback: false } : { lead: fallback, fromFallback: true };
}

// humanizeCompletionText, plus whether its text is a technical rewrite: a
// lead the humanizer built from clauses or sentences of the agent's summary,
// rather than the agent's own words (a final report, a "Technically:" lead, a
// "Human summary:" section, the summary as written) or a plain condensation
// of them.
function humanizeCompletion(value) {
  const raw = normalizeCompletionText(value);
  if (!raw) return null;

  const passThroughReport = getPassThroughHumanFinalReport(raw);
  if (passThroughReport) return { text: passThroughReport, technicalRewrite: false };

  const structuredSections = extractStructuredSummarySections(raw);
  const summarySource = normalizeCompletionText(structuredSections?.summary || raw);
  if (!summarySource) return null;

  const mixedSummary = buildHumanSummaryFromMixedTechnicalText(summarySource);
  if (mixedSummary) return { text: mixedSummary, technicalRewrite: false };

  const condensed = summarizeCompletion(summarySource);
  const summarized = condensed?.text;
  if (!summarized) return null;
  // leadCut: the lead is a cut of the summary, its first sentences or chars,
  // so the summary may go out whole in its place (composeDeliveryText).
  if (!looksTechnicalCompletionSummary(summarySource, summarized)) {
    return { text: stripHumanSummaryLabel(summarized) || summarized, technicalRewrite: false, leadCut: condensed.cut };
  }

  const built = buildHumanizedTechnicalSummary(summarySource, summarized);
  const lead = built.lead || summarized;
  const text = truncateText(lead, MAX_DELIVERY_CHARS);
  return {
    text,
    technicalRewrite: !structuredSections?.summary && text !== raw,
    leadCut: normalizeCompletionText(lead).length > MAX_DELIVERY_CHARS || (built.fromFallback && condensed.cut),
  };
}

export function humanizeCompletionText(value) {
  return humanizeCompletion(value)?.text ?? null;
}

function summarizeChecklistTechnicalDetails(checklist, sha) {
  const normalizedChecklist = cloneChecklist(checklist);
  if (!normalizedChecklist) return null;

  const parts = [];
  if (normalizedChecklist.tests_passed === true) parts.push('tests passed');
  if (normalizedChecklist.pushed === true) {
    const short = shortSha(sha);
    parts.push(short ? `pushed ${short}` : 'changes pushed');
  } else if (sha) {
    parts.push(`commit ${shortSha(sha)}`);
  }

  const extraTrueFlags = Object.entries(normalizedChecklist)
    .filter(([key, flagValue]) => flagValue === true && !['work_complete', 'tests_passed', 'pushed'].includes(key))
    .map(([key]) => key.replace(/_/g, ' '));

  if (extraTrueFlags.length > 0) {
    parts.push(`checks: ${extraTrueFlags.slice(0, 3).join(', ')}`);
  }

  return parts.length > 0 ? `Checks: ${parts.join('; ')}.` : null;
}

function buildTechnicalDetailsText({
  rawText,
  summaryText,
  completion,
  includeRawSummaryDetails = true,
  fromLastReply = false,
  leadCut = false,
} = {}) {
  const raw = normalizeCompletionText(rawText);
  const summary = normalizeCompletionText(summaryText);
  const details = getCompletionTechnicalDetails(completion);
  const parts = [];

  const rawSections = extractStructuredSummarySections(raw);
  const splitRaw = extractExplicitTechnicalTail(raw);
  const rawDetail = rawSections?.technical || splitRaw?.technicalTail || raw;
  const rawTechnicalSource = normalizeTechnicalDetailLine(rawDetail);
  const rawHasExplicitTechnical = Boolean(rawSections?.technical || splitRaw?.technicalTail);
  // When the summary is the same report as the raw text (pass-through final
  // report), the "technical detail" derived from raw is the report itself
  // compacted: including it just duplicates the body under "Technical details:".
  const rawIsSameReportAsSummary = Boolean(rawTechnicalSource && rawTechnicalSource === normalizeTechnicalDetailLine(summary));

  const rawTechnical = Boolean(
    rawTechnicalSource
      && !rawIsSameReportAsSummary
      && ((rawHasExplicitTechnical && rawTechnicalSource !== summary)
        || (looksTechnicalCompletionSummary(rawTechnicalSource, summary) && rawTechnicalSource !== summary)),
  );
  if (rawTechnical) {
    parts.push([rawTechnicalSource, 260, rawDetail]);
  }

  let completionDetailsAreTechnical = false;
  if (typeof details === 'string') {
    const detailSections = extractStructuredSummarySections(details);
    const splitDetails = extractExplicitTechnicalTail(details);
    const detail = detailSections?.technical || splitDetails?.technicalTail || details;
    const normalized = normalizeTechnicalDetailLine(detail);
    completionDetailsAreTechnical = Boolean(
      normalized && (detailSections?.technical || splitDetails?.technicalTail || looksTechnicalCompletionSummary(normalized, summary)),
    );
    if (normalized
      && !isInternalTransportNoiseText(normalized)
      && (completionDetailsAreTechnical || rawTechnical)
      && (!rawTechnical || normalized !== rawTechnicalSource)) {
      parts.push([normalized, 220, detail]);
    }
  } else if (includeRawSummaryDetails && details && typeof details === 'object') {
    const rawSummary = normalizeCompletionText(details.raw_summary);
    const detailSummarySections = extractStructuredSummarySections(rawSummary);
    const splitDetailSummary = extractExplicitTechnicalTail(rawSummary);
    const detail = detailSummarySections?.technical || splitDetailSummary?.technicalTail || rawSummary;
    const technicalSummary = normalizeTechnicalDetailLine(detail);
    completionDetailsAreTechnical = Boolean(
      technicalSummary && (detailSummarySections?.technical || splitDetailSummary?.technicalTail || looksTechnicalCompletionSummary(technicalSummary, summary)),
    );
    if (technicalSummary
      && !isInternalTransportNoiseText(technicalSummary)
      && (completionDetailsAreTechnical || rawTechnical)
      && (!rawTechnical || technicalSummary !== rawTechnicalSource)) {
      parts.push([technicalSummary, 220, detail]);
    }
  }

  const checklistDetails = summarizeChecklistTechnicalDetails(completion?.checklist, completion?.sha);
  // The checks line (tests passed, pushed sha) is distinct content, not a
  // duplicate of the summary, so a technical summary carries it even with no
  // raw detail line (rawIsSameReportAsSummary). A report delivered as written
  // from lastReply carries it only for a sha the report does not already name.
  const checksSha = shortSha(completion?.sha);
  const checksAddToSummary = fromLastReply && rawIsSameReportAsSummary
    ? Boolean(checksSha) && !summary.toLowerCase().includes(checksSha.toLowerCase())
    : looksTechnicalCompletionSummary(summary, summary);
  if (checklistDetails && (rawTechnical || completionDetailsAreTechnical || checksAddToSummary)) {
    parts.push([checklistDetails]);
  }

  // Each detail line, whole or cut at 260/220 chars, and whether it may be
  // cut further: every line but the checks line, which carries the sha.
  const detailLines = (cut) => {
    const unique = [];
    const seen = new Set();
    for (const [part, maxChars, source] of parts) {
      const text = maxChars && (cut || isMachineOutput(source)) ? truncateText(part, maxChars) : part;
      const normalized = normalizeTechnicalDetailLine(text) || normalizeCompletionText(text);
      if (!normalized) continue;
      const key = normalized.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push({ line: normalized, cuttable: Boolean(maxChars) });
    }
    return unique;
  };
  const composedBytes = (entries) => Buffer.byteLength(
    composeDeliveryText(summaryText, entries.map(entry => entry.line), { leadCut }) ?? '',
    'utf8',
  );

  // The bound is the one a promoted report has, on the composed body; the
  // outbox's "✅ [label] done" header is outside it. Whole detail lines while
  // the body fits, except machine output, which stays cut as it is never
  // promoted.
  const whole = detailLines(false);
  if (composedBytes(whole) <= MAX_VERBATIM_REPORT_BYTES) return whole.map(entry => entry.line);
  // Past it, the 260/220-char cuts. A lead over the bound on its own, such as
  // a report sent as written, stays as it is with them: no cut of the details
  // brings it within the bound.
  const lines = detailLines(true);
  if (composedBytes([]) > MAX_VERBATIM_REPORT_BYTES) return lines.map(entry => entry.line);
  // Otherwise each cuttable line, last first, is cut to the bytes still over
  // and the body measured again (composeDeliveryText cleans a line again, so
  // one cut can miss), until the body fits; a line left under
  // MIN_DETAIL_LINE_BYTES is dropped. When the lead and the checks line fill
  // the bound on their own, every detail line goes and the checks line stays.
  // Each pass drops a line or makes line i shorter in bytes, so this ends.
  let i = lines.length - 1;
  while (i >= 0) {
    const over = composedBytes(lines) - MAX_VERBATIM_REPORT_BYTES;
    if (over <= 0) break;
    if (!lines[i].cuttable) {
      i -= 1;
      continue;
    }
    const line = truncateTextToBytes(lines[i].line, Buffer.byteLength(lines[i].line, 'utf8') - over);
    if (line) {
      lines[i] = { ...lines[i], line };
    } else {
      lines.splice(i, 1);
      i -= 1;
    }
  }
  return lines.map(entry => entry.line);
}

function composeDeliveryText(summaryText, technicalDetailsText = null, { leadCut = false } = {}) {
  const summarySections = extractStructuredSummarySections(summaryText);
  let summary = stripHumanSummaryLabel(summarySections?.summary || summaryText);
  if (!summary) return null;

  const technicalCandidates = [];
  if (summarySections?.technical) technicalCandidates.push(summarySections.technical);
  if (Array.isArray(technicalDetailsText)) technicalCandidates.push(...technicalDetailsText);
  else if (technicalDetailsText != null) technicalCandidates.push(technicalDetailsText);

  const technicalLines = [];
  const seen = new Set();
  for (const candidate of technicalCandidates) {
    const normalized = normalizeTechnicalDetailLine(candidate);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    technicalLines.push(normalized);
  }

  // A lead the humanizer cut from a detail line kept whole (leadCut, recorded
  // by the code that built it) is that line: it goes out once, as written, in
  // place of the lead. An agent's report or summary_human carries no such
  // record and is never replaced. The lead's own text is compared, never a
  // section of it, less the "…" a cut ends with.
  const cutLead = leadCut ? summary.replace(/…$/, '').replace(/\s+/g, ' ').trim().toLowerCase() : null;
  const cutFrom = cutLead
    ? technicalLines.findIndex(line => line.replace(TECHNICAL_COMMIT_PREFIX_RE, '').replace(FILE_CONTEXT_PREFIX_RE, '').toLowerCase().startsWith(cutLead))
    : -1;
  if (cutFrom >= 0) summary = technicalLines.splice(cutFrom, 1)[0];

  if (technicalLines.length > 0) {
    return `${summary}\n\nTechnical details:\n- ${technicalLines.join('\n- ')}`;
  }
  return summary;
}

export function summarizeCompletionText(value, { skipEmbeddedObject = false } = {}) {
  return summarizeCompletion(value, { skipEmbeddedObject })?.text ?? null;
}

// summarizeCompletionText, and whether its text is a cut of the text it
// summarizes (cut), which composeDeliveryText may send whole instead.
function summarizeCompletion(value, { skipEmbeddedObject = false } = {}) {
  const raw = normalizeCompletionText(value);
  if (!raw) return null;

  const passThroughReport = getPassThroughHumanFinalReport(raw);
  if (passThroughReport) return { text: passThroughReport, cut: false };

  if (!skipEmbeddedObject) {
    const parsed = extractEmbeddedCompletionObject(raw);
    if (parsed !== null) {
      const candidates = gatherObjectTextCandidates(parsed);
      for (const candidate of candidates) {
        const summarized = summarizeCompletion(candidate, { skipEmbeddedObject: true });
        if (summarized?.text) return summarized;
      }
      if (looksLikeRawPayloadText(raw)) return null;
    }
  }

  if (looksLikeRawPayloadText(raw)) return null;
  if (looksLikeGunbrokerReport(raw)) {
    const digest = summarizeGunbrokerReport(raw);
    return digest ? { text: digest, cut: false } : null;
  }

  const prepared = prepareLines(raw);
  const structured = prepared.length >= 4 || prepared.some(line => line.includes('|')) || prepared.filter(isItemLine).length >= 2;
  if (structured) {
    const summary = condenseStructuredText(raw);
    if (summary?.text && !isGenericOrTrivial(summary.text)) return summary;
  }

  return condenseProse(raw);
}

export function isMeaningfulCompletionText(value) {
  return Boolean(summarizeCompletionText(value));
}

function getCompletionSummaryHuman(completion) {
  return normalizeCompletionText(completion?.summary_human ?? completion?.summaryHuman ?? completion?.prose);
}

function getCompletionTechnicalDetails(completion) {
  const details = completion?.details_technical ?? completion?.technicalDetails ?? null;
  if (!details) return null;
  if (typeof details === 'string') return normalizeCompletionText(details);
  if (typeof details !== 'object' || Array.isArray(details)) return null;
  return Object.keys(details).length > 0 ? details : null;
}

export function hasCompletionSignal(completion) {
  if (!completion || typeof completion !== 'object' || Array.isArray(completion)) return false;
  if (getCompletionSummaryHuman(completion)) return true;
  if (normalizeCompletionText(completion?.summary)) return true;
  if (normalizeCompletionText(completion?.deliveryText)) return true;
  if (normalizeCompletionText(completion?.sha)) return true;
  if (getCompletionTechnicalDetails(completion)) return true;
  return !!cloneChecklist(completion?.checklist);
}

function buildInternalNoiseFallback(noisyTexts) {
  const joined = noisyTexts.join(' ').toLowerCase();
  if (joined.includes('session went idle without calling done')) {
    return 'The session ended without a final completion signal, so no reliable final report is available.';
  }
  if (joined.includes('session not found') || joined.includes('session never found')) {
    return 'The session ended before a final report could be retrieved, so there is no user-facing completion message to deliver.';
  }
  return 'The session completed with internal transport status only and no user-facing completion report.';
}

function shortSha(sha) {
  const text = normalizeCompletionText(sha);
  if (!text) return null;
  return /^[0-9a-f]{7,40}$/i.test(text) ? text.slice(0, 7) : text;
}

function cloneChecklist(checklist) {
  if (!checklist || typeof checklist !== 'object' || Array.isArray(checklist)) return null;
  try {
    return JSON.parse(JSON.stringify(checklist));
  } catch {
    return { ...checklist };
  }
}

function hasNegatedCommandContext(text, matchIndex) {
  const before = text.slice(Math.max(0, matchIndex - 40), matchIndex);
  return /\b(?:do\s+not|don't|dont|never)\s+(?:use|run|call|invoke)?\s*$/i.test(before)
    || /\bavoid\s+(?:using\s+)?$/i.test(before)
    || /\bwithout\s+(?:using\s+)?$/i.test(before);
}

export function taskRequiresGitSha(taskPrompt) {
  if (!taskPrompt || typeof taskPrompt !== 'string') return false;

  const commandPattern = /\bgit\s+(push|rebase|cherry-pick)\b|(?:^|\s)--force-with-lease\b|(?:^|\s)--force-push\b/ig;
  let match;
  while ((match = commandPattern.exec(taskPrompt)) !== null) {
    if (!hasNegatedCommandContext(taskPrompt, match.index)) return true;
  }
  return false;
}

export function inferTaskCompletionRequirements(taskPrompt) {
  const text = typeof taskPrompt === 'string' ? taskPrompt : '';
  const pushForbidden = PUSH_FORBIDDEN_RE.test(text);
  const pushRequired = !pushForbidden && taskRequiresGitSha(text);
  const testsApplicable = TEST_APPLICABILITY_RE.test(text) && !TEST_NEGATION_RE.test(text);

  return {
    pushRequired,
    pushForbidden,
    testsApplicable,
  };
}

export function buildCompletionChecklistExample(taskPromptOrRequirements) {
  const requirements = typeof taskPromptOrRequirements === 'string' || taskPromptOrRequirements == null
    ? inferTaskCompletionRequirements(taskPromptOrRequirements)
    : taskPromptOrRequirements;

  const example = { work_complete: true };
  if (requirements?.testsApplicable) example.tests_passed = true;
  if (requirements?.pushRequired) example.pushed = true;
  return JSON.stringify(example);
}

export function buildCompletionSignalInstructions({ label, taskPrompt, doneScriptPath } = {}) {
  const escapedLabel = String(label || '').replace(/'/g, "'\\''");
  const requirements = inferTaskCompletionRequirements(taskPrompt);
  const checklistExample = buildCompletionChecklistExample(requirements);

  const readinessChecks = [
    'All file edits are saved',
    requirements.testsApplicable
      ? 'Any required tests / validation for this task have passed'
      : 'Any required validation for this task is complete',
    'All required API calls / external follow-up actions are done',
  ];

  if (requirements.pushRequired) {
    readinessChecks.push('Any required git push / history-editing step for this task is complete');
  }

  readinessChecks.push('You have verified the work is complete');

  const lines = [];
  lines.push('COMPLETION SIGNAL -- READ CAREFULLY:');
  lines.push('');
  lines.push('Only call this command after ALL of the following are true:');
  readinessChecks.forEach((line, idx) => lines.push(`  ${idx + 1}. ${line}`));
  lines.push('');
  lines.push('Call this as your ABSOLUTE FINAL action -- nothing else runs after this:');
  lines.push('  IMPORTANT: run this command in the dispatch session shell on this host. Do not run it inside ssh, docker, tmux, or any remote shell; remote label stores cannot mark this dispatch complete.');
  lines.push(`  node '${doneScriptPath}' done --label '${escapedLabel}' \\`);
  lines.push('    --summary "<human-readable summary of what you actually did>" \\');
  lines.push(`    --checklist '${checklistExample}' \\`);
  lines.push('    [--sha "<git commit SHA if applicable>"]');
  lines.push('');
  lines.push('Summary format (required):');
  lines.push('  - LEAD with 2-4 plain-English sentences a non-technical reader can follow: what changed, why it matters, and what was verified. Avoid jargon, file paths, and commit SHAs in the lead.');
  lines.push('  - Then, on a new line, add the technical detail (files touched, commits, test counts, hosts, etc.).');
  lines.push('  - Keep the whole summary under ~3,000 UTF-8 bytes so it fits one Telegram message (the delivery budget is 3,400 bytes); count bytes, not characters -- CJK text is 2-3 bytes per character.');
  lines.push('');
  lines.push('Checklist rules:');
  lines.push('  - work_complete MUST be true -- you are asserting you have finished ALL assigned work');
  lines.push('  - Only include tests_passed if validation/testing was actually required for this task');
  lines.push('  - Only include pushed:true if this task required a pushed git change');

  if (requirements.pushForbidden) {
    lines.push('  - This task explicitly says not to push -- do not wait on a push or set pushed:true before calling done');
  }

  lines.push('If this task required a pushed git change, --sha is required and must be the actual pushed commit SHA. The done script will reject invented or placeholder SHAs.');
  lines.push('Do NOT call done while planning, reading files, or mid-task.');

  if (requirements.pushRequired) {
    lines.push('If the required push for this task has not happened yet, you are not done.');
  }

  return lines.join('\n');
}

function extractTextSegments(content) {
  if (typeof content === 'string') return [content];
  if (!content || typeof content !== 'object') return [];

  if (Array.isArray(content)) {
    return content.flatMap(part => {
      if (typeof part === 'string') return [part];
      if (part && typeof part.text === 'string') return [part.text];
      return [];
    });
  }

  if (typeof content.text === 'string') return [content.text];
  return [];
}

function entryHasToolUse(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type === 'tool_use') return true;
  if (!Array.isArray(entry.content)) return false;
  return entry.content.some(part => part?.type === 'tool_use');
}

function entryHasToolResult(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.type === 'tool_result') return true;
  if (!Array.isArray(entry.content)) return false;
  return entry.content.some(part => part?.type === 'tool_result');
}

function extractEntryText(entry) {
  if (!entry || typeof entry !== 'object') return null;
  return normalizeCompletionText(extractTextSegments(entry.content).join('').trim());
}

// With `notBeforeMs` (the current 529 retry attempt, see retryAttemptBoundMs
// in overload.mjs) the reply found must itself be dated at or after it: one
// from before (or that nothing dates) belongs to the attempt being retried,
// so these return null for it. Leave it out for a diagnostic.
export function extractLastMeaningfulAssistantReplyFromEntries(entries, { notBeforeMs = 0 } = {}) {
  if (!Array.isArray(entries)) return null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry?.role !== 'assistant') continue;
    if (entryHasToolUse(entry)) continue;

    const text = extractEntryText(entry);
    if (isMeaningfulCompletionText(text)) {
      return postdatesRetryAttempt(entry, notBeforeMs) ? text : null;
    }
  }

  return null;
}

export function extractTerminalAssistantReplyFromEntries(entries, { notBeforeMs = 0 } = {}) {
  if (!Array.isArray(entries) || entries.length === 0) return null;

  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry || typeof entry !== 'object') continue;

    if (entry.role === 'assistant') {
      if (entryHasToolUse(entry)) return null;

      const text = extractEntryText(entry);
      if (!text) continue;
      if (!isMeaningfulCompletionText(text)) return null;

      const stopReason = entry.stop_reason ?? entry.stopReason ?? null;
      return stopReason === 'end_turn' && postdatesRetryAttempt(entry, notBeforeMs) ? text : null;
    }

    if (entry.role === 'user') {
      if (entryHasToolResult(entry)) return null;
      return null;
    }
  }

  return null;
}

function buildTechnicalDetails({ checklist, sha, rawSummary, summaryHuman } = {}) {
  const details = {};
  const normalizedChecklist = cloneChecklist(checklist);
  const normalizedSha = normalizeCompletionText(sha);
  const normalizedRawSummary = normalizeCompletionText(rawSummary);
  const normalizedSummaryHuman = normalizeCompletionText(summaryHuman);

  if (normalizedChecklist) details.checklist = normalizedChecklist;
  if (normalizedSha) {
    details.sha = normalizedSha;
    details.sha_short = shortSha(normalizedSha);
  }
  if (normalizedRawSummary && normalizedRawSummary !== normalizedSummaryHuman) {
    details.raw_summary = normalizedRawSummary;
  }

  return Object.keys(details).length > 0 ? details : null;
}

export function synthesizeCompletionReply({ checklist, sha } = {}) {
  const normalizedChecklist = cloneChecklist(checklist);
  const short = shortSha(sha);
  const sentences = [];

  if (normalizedChecklist?.tests_passed === true) {
    sentences.push('Tests passed.');
  }

  if (normalizedChecklist?.pushed === true && short) {
    sentences.push(`Pushed ${short}.`);
  } else if (normalizedChecklist?.pushed === true) {
    sentences.push('Changes pushed.');
  } else if (short) {
    sentences.push(`Commit ${short}.`);
  }

  const extraTrueFlags = normalizedChecklist
    ? Object.entries(normalizedChecklist)
      .filter(([key, flagValue]) => flagValue === true && !['work_complete', 'tests_passed', 'pushed'].includes(key))
      .map(([key]) => key.replace(/_/g, ' '))
    : [];

  if (extraTrueFlags.length > 0) {
    sentences.push(`Checks: ${extraTrueFlags.slice(0, 3).join(', ')}.`);
  }

  if (sentences.length === 0) return null;
  return `Work complete. ${sentences.join(' ')}`.trim();
}

export function buildTerminalCompletionPayload({ summary, checklist, sha } = {}) {
  const rawSummary = normalizeCompletionText(summary);
  const normalizedChecklist = cloneChecklist(checklist);
  const normalizedSha = normalizeCompletionText(sha);
  const humanized = humanizeCompletion(rawSummary);
  const normalizedSummary = humanized?.text ?? null;
  const synthesizedReply = normalizedSummary
    ? null
    : synthesizeCompletionReply({ checklist: normalizedChecklist, sha: normalizedSha });
  const summaryHuman = normalizedSummary || synthesizedReply || null;
  const summaryStyle = normalizedSummary
    ? (rawSummary && normalizedSummary === rawSummary ? 'verbatim' : 'humanized')
    : synthesizedReply ? 'technical-synthesis' : 'none';
  const effectiveSummary = summaryStyle === 'technical-synthesis'
    ? summaryHuman || rawSummary || null
    : rawSummary || summaryHuman || null;
  const deliveryText = summaryHuman || null;
  const detailsTechnical = buildTechnicalDetails({
    checklist: normalizedChecklist,
    sha: normalizedSha,
    rawSummary,
    summaryHuman,
  });

  return {
    version: 2,
    recordedAt: new Date().toISOString(),
    summary_human: summaryHuman,
    summary: effectiveSummary,
    details_technical: detailsTechnical,
    deliveryText,
    prose: normalizedSummary,
    checklist: normalizedChecklist,
    sha: normalizedSha,
    debug: {
      rawSummary,
      normalizedSummary,
      synthesizedReply,
      summaryStyle,
      // How summary_human (normalizedSummary) was made, when the humanizer
      // built it from the summary's clauses; resolveCompletionDelivery then
      // prefers the full prose report (isLossyHumanizedLead).
      ...(humanized?.technicalRewrite ? { leadSource: TECHNICAL_REWRITE_LEAD_SOURCE } : {}),
      // The humanizer cut summary_human from a longer text, which
      // composeDeliveryText may send whole in its place.
      ...(summaryStyle === 'humanized' && humanized.leadCut ? { leadCut: true } : {}),
      deliverySource: normalizedSummary ? 'summary_human' : synthesizedReply ? 'technical-synthesis' : 'none',
    },
  };
}

export function getCompletionAuthoritativeSummary(completion) {
  if (!completion || typeof completion !== 'object' || Array.isArray(completion)) return null;

  const rawSummary = getCompletionRawSummary(completion);
  const storedSummary = normalizeCompletionText(completion?.summary);
  const summaryHuman = getCompletionSummaryHuman(completion);
  const summaryStyle = getCompletionSummaryStyle(completion);

  if (summaryStyle === 'humanized') {
    return rawSummary || storedSummary || summaryHuman || null;
  }

  return storedSummary || summaryHuman || rawSummary || null;
}

// True when summaryHuman is a machine derivative that dropped most of a
// substantial summary: either a truncation (a prefix once punctuation and
// spaces are stripped, which also covers the "0.00s" -> "0. 00s" mangling)
// or a technical rewrite of a prose report, a lead the humanizer built from
// some of its clauses ("Fixed the stale flag reset." for a 418-char report)
// or from its first sentences. A truncation that keeps most of the report is
// delivered as it is; a technical rewrite is not, whatever its length, since
// its details block repeats the head of the report and drops the rest.
function isLossyHumanizedLead(summary, summaryHuman, technicalRewrite) {
  if (!summary || !summaryHuman || summary.length <= 200) return false;
  if (isProseReport(summary) && isTechnicalRewriteLead(summary, summaryHuman, technicalRewrite)) return true;
  if (summaryHuman.length >= summary.length * 0.6) return false;
  const strip = (t) => t.replace(/[^a-z0-9]/gi, '').toLowerCase();
  return strip(summary).startsWith(strip(summaryHuman));
}

// A rewrite is known by how it was made, never by its words. A payload built
// now carries the producer's record (technicalRewrite true or false). One
// stored before the record existed (undefined) is a rewrite when it ends with
// a follow-up sentence v0.6.6 appended, or when the humanizer rebuilds that
// exact lead from the report as a rewrite (#72 wrote neither). An explicit
// summary_human is neither.
function isTechnicalRewriteLead(summary, summaryHuman, technicalRewrite) {
  if (technicalRewrite !== undefined) return technicalRewrite;
  if (SYNTHETIC_FOLLOW_UPS.some(followUp => summaryHuman.endsWith(followUp))) return true;
  const rebuilt = humanizeCompletion(summary);
  return Boolean(rebuilt?.technicalRewrite) && rebuilt.text === summaryHuman;
}

// A report written as sentences. A commit-style summary ("fix(sync): a; b; c"
// or "path/file.mjs: a; b") is a clause list instead, and its rewritten lead
// plus technical-details block is the intended rendering.
function isProseReport(text) {
  if (TECHNICAL_COMMIT_PREFIX_RE.test(text) || FILE_CONTEXT_PREFIX_RE.test(text)) return false;
  return (text.match(SENTENCE_BREAK_RE) || []).length > (text.match(/;/g) || []).length;
}

function selectCompletionDelivery({ lastReply, completion, fallbackSummary } = {}) {
  const rawReply = normalizeCompletionText(lastReply);
  const rawCompletionSummaryHuman = getCompletionSummaryHuman(completion);
  const rawCompletionSummary = normalizeCompletionText(completion?.summary);
  const rawCompletionDelivery = normalizeCompletionText(completion?.deliveryText);
  const rawCompletionRawSummary = getCompletionRawSummary(completion);
  const rawFallback = normalizeCompletionText(fallbackSummary);

  const humanizedReply = humanizeCompletion(lastReply);
  const reply = humanizedReply?.text ?? null;
  const replyLeadCut = Boolean(humanizedReply?.leadCut);
  const completionSummaryHuman = humanizeCompletionText(rawCompletionSummaryHuman);
  const completionSummary = humanizeCompletionText(completion?.summary);
  const completionDelivery = humanizeCompletionText(completion?.deliveryText);
  const completionRawSummary = humanizeCompletionText(rawCompletionRawSummary);
  const fallback = humanizeCompletionText(fallbackSummary);
  const synthesizedFromTechnical = synthesizeCompletionReply({
    checklist: completion?.checklist,
    sha: completion?.sha,
  });
  const summaryUsesHumanizedLead = completionUsesHumanizedLead(completion);
  const completionDeliverySource = normalizeCompletionText(completion?.debug?.deliverySource);
  const preferredSummary = completionSummaryHuman || completionSummary || fallback || synthesizedFromTechnical || null;
  const authoritativeStructuredSummary = completionDeliverySource && completionDeliverySource !== 'technical-synthesis'
    ? preferredSummary
    : null;
  const noisyTexts = [
    rawReply,
    rawCompletionSummaryHuman,
    rawCompletionDelivery,
    rawCompletionSummary,
    rawCompletionRawSummary,
    rawFallback,
  ].filter(isInternalTransportNoiseText);
  const isDeliverableText = (rawText, summarizedText) => Boolean(summarizedText)
    && !isInternalTransportNoiseText(summarizedText)
    && (!rawText || !isInternalTransportNoiseText(rawText) || looksLikeRawPayloadText(rawText));
  // The producer's rewrite record counts only for the very text it produced,
  // so a summary_human set or changed afterwards keeps its precedence.
  const technicalRewriteLead = completion?.debug?.leadSource === undefined
    ? undefined
    : completion.debug.leadSource === TECHNICAL_REWRITE_LEAD_SOURCE
      && normalizeCompletionText(completion.debug.normalizedSummary) === rawCompletionSummaryHuman;
  const structuredCandidates = [
    {
      rawText: rawCompletionSummaryHuman,
      text: completionSummaryHuman,
      summary: completionSummaryHuman,
      source: completionDeliverySource === 'technical-synthesis' ? 'technical-synthesis' : 'summary_human',
      // The producer cut this very text from a longer one.
      leadCut: completion?.debug?.leadCut === true
        && normalizeCompletionText(completion.debug.normalizedSummary) === rawCompletionSummaryHuman,
    },
    {
      rawText: rawCompletionSummary,
      text: completionSummary,
      summary: completionSummary,
      source: completionDeliverySource === 'technical-synthesis' && completionSummary === synthesizedFromTechnical
        ? 'technical-synthesis'
        : 'completion-summary',
      leadCut: false,
    },
    {
      rawText: rawCompletionDelivery,
      text: completionDelivery,
      summary: completionSummaryHuman || completionSummary || completionDelivery,
      source: completionDeliverySource || 'completion-legacy',
      leadCut: false,
    },
  ];

  // The worker's final reply is the authoritative completion report. The
  // auto-generated summary_human is a lossy derivative and must only be a
  // fallback: when lastReply is a real human final report (multi-section,
  // heading or bold-label), deliver it (humanized, which pass-through
  // preserves). A thin lastReply fragment does NOT beat the structured
  // summary - that would invert the legacy contract (raw transcript text
  // should not beat structured completion). Neither does a reply with section
  // labels but no final-report cue: a status update ("**Status:**",
  // "**Next:**", "**ETA:**") has that shape too. It is delivered below only
  // when there is no structured completion.
  if (isLikelyHumanFinalReport(rawReply, { requireCue: true }) && isDeliverableText(rawReply, reply)) {
    const technicalDetailsText = buildTechnicalDetailsText({
      rawText: rawReply,
      summaryText: reply,
      completion,
      includeRawSummaryDetails: false,
      fromLastReply: true,
      leadCut: replyLeadCut,
    });
    return {
      deliveryText: composeDeliveryText(reply, technicalDetailsText, { leadCut: replyLeadCut }),
      summary: authoritativeStructuredSummary || reply,
      source: 'lastReply',
    };
  }

  // completion.summary is the full report the agent submitted with --summary.
  // On the done path lastReply is not recovered, so when summary_human is a
  // lossy machine derivative of that report, deliver the report itself: a
  // truncation (summarizeProse cut a 1,909-char report to ~200 chars and split
  // "0.00s" into "0. 00s") or a technical rewrite of a prose report (a lead
  // built from some of its clauses or sentences). summary_human still wins when the
  // agent supplied it, for a commit-style summary, when the agent wrote its
  // own lead ("Technically:" / "Technical details:" tail, which the humanizer
  // splits into lead and details block), or when the report is not
  // verbatim-deliverable (over one message, or machine output).
  // The report gets the humanizer's text cleanup: no color codes or CRs.
  const report = normalizeReportLineEndings(rawCompletionSummary);
  if (
    report
    && !EXPLICIT_TECHNICAL_MARKER_RE.test(report)
    && isLossyHumanizedLead(report, rawCompletionSummaryHuman, technicalRewriteLead)
  ) {
    // The checks line (tests passed, pushed sha) that the technical-details
    // block would have carried stays with the report.
    const checks = summarizeChecklistTechnicalDetails(completion?.checklist, completion?.sha);
    const deliveryText = checks ? `${report}\n\n${checks}` : report;
    if (isVerbatimDeliverable(deliveryText)) {
      return { deliveryText, summary: report, source: 'completion-summary-full' };
    }
  }

  for (const candidate of structuredCandidates.filter(candidate => candidate.source !== 'technical-synthesis')) {
    if (!isDeliverableText(candidate.rawText, candidate.text)) continue;
    const technicalDetailsText = buildTechnicalDetailsText({
      rawText: candidate.rawText,
      summaryText: candidate.text,
      completion,
      includeRawSummaryDetails: summaryUsesHumanizedLead && candidate.source === 'summary_human',
      leadCut: candidate.leadCut,
    });
    return {
      deliveryText: composeDeliveryText(candidate.text, technicalDetailsText, { leadCut: candidate.leadCut }),
      summary: candidate.summary || candidate.text,
      source: candidate.source,
    };
  }

  // Deliverable lastReply that is NOT a human final report (e.g. overlong prose
  // or a thin fragment). It lost the top gate (isLikelyHumanFinalReport) and the
  // structured candidates above, so it is only delivered when no structured
  // completion exists - preserving the legacy contract that a raw transcript
  // fragment does not beat a structured summary.
  if (isDeliverableText(rawReply, reply)) {
    const technicalDetailsText = buildTechnicalDetailsText({
      rawText: rawReply,
      summaryText: reply,
      completion,
      includeRawSummaryDetails: false,
      fromLastReply: true,
      leadCut: replyLeadCut,
    });
    return {
      deliveryText: composeDeliveryText(reply, technicalDetailsText, { leadCut: replyLeadCut }),
      summary: authoritativeStructuredSummary || reply,
      source: 'lastReply',
    };
  }

  if (isDeliverableText(rawCompletionRawSummary, completionRawSummary)) {
    const technicalDetailsText = buildTechnicalDetailsText({
      rawText: rawCompletionRawSummary,
      summaryText: completionRawSummary,
      completion,
    });
    return {
      deliveryText: composeDeliveryText(completionRawSummary, technicalDetailsText),
      summary: completionRawSummary,
      source: 'raw-summary',
    };
  }

  if (isDeliverableText(synthesizedFromTechnical, synthesizedFromTechnical)) {
    return {
      deliveryText: synthesizedFromTechnical,
      summary: synthesizedFromTechnical,
      source: 'technical-synthesis',
    };
  }

  for (const candidate of structuredCandidates.filter(candidate => candidate.source === 'technical-synthesis')) {
    if (!isDeliverableText(candidate.rawText, candidate.text)) continue;
    const technicalDetailsText = buildTechnicalDetailsText({
      rawText: candidate.rawText,
      summaryText: candidate.text,
      completion,
    });
    return {
      deliveryText: composeDeliveryText(candidate.text, technicalDetailsText),
      summary: candidate.summary || candidate.text,
      source: candidate.source,
    };
  }

  if (isDeliverableText(rawFallback, fallback)) {
    return {
      deliveryText: fallback,
      summary: fallback,
      source: 'summary',
    };
  }

  if (noisyTexts.length > 0) {
    const fallbackDelivery = buildInternalNoiseFallback(noisyTexts);
    return {
      deliveryText: fallbackDelivery,
      summary: fallbackDelivery,
      source: 'internal-noise',
    };
  }

  return {
    deliveryText: null,
    summary: authoritativeStructuredSummary || preferredSummary || completionDelivery || reply || null,
    source: 'none',
  };
}

// Give every report section a share before using spare bytes on longer ones.
// A long Results section must not hide Validation, Notes or Blockers below it.
function shortenReportSections(text, maxBytes) {
  const sections = [];
  let lines = [];
  for (const line of text.split('\n')) {
    const heading = FINAL_REPORT_HEADING_RE.test(cleanMarkdown(line.trim()))
      || /^\*\*[^*]{2,60}\*\*/.test(line.trim());
    if (heading && lines.some(part => part.trim())) {
      sections.push(lines.join('\n').trim());
      lines = [];
    }
    lines.push(line);
  }
  if (lines.some(part => part.trim())) sections.push(lines.join('\n').trim());
  const budget = maxBytes - 2 * (sections.length - 1);
  if (sections.length < 2 || budget < sections.length * MIN_DETAIL_LINE_BYTES) {
    return truncateTextToBytes(text, maxBytes);
  }
  const lengths = sections.map(section => Buffer.byteLength(section, 'utf8'));
  const shares = lengths.map(length => Math.min(length, Math.floor(budget / sections.length)));
  let spare = budget - shares.reduce((sum, share) => sum + share, 0);
  for (let i = 0; i < shares.length; i += 1) {
    const extra = Math.min(spare, lengths[i] - shares[i]);
    shares[i] += extra;
    spare -= extra;
  }
  return sections.map((section, i) => truncateTextToBytes(section, shares[i])).join('\n\n');
}

// Shared final body formatter for durable enqueue and watcher spill notices.
// A caller-supplied note gets a short fallback when its path or error is too
// long, so metadata cannot consume the entire report budget.
export function boundCompletionDeliveryText(text, {
  runId, completion, maxBytes = MAX_VERBATIM_REPORT_BYTES, additionalNote = null,
} = {}) {
  const limit = Math.min(MAX_VERBATIM_REPORT_BYTES, maxBytes);
  const safeRunId = typeof runId === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(runId)
    ? runId
    : null;
  const continuation = safeRunId
    ? `Report shortened for delivery. Full text remains in run ${safeRunId}.`
    : 'Report shortened for delivery. Full text remains in the run record.';
  const extra = additionalNote && Buffer.byteLength(additionalNote.text, 'utf8') > Math.floor(limit / 3)
    ? additionalNote.fallback
    : additionalNote?.text;
  const note = truncateTextToBytes([continuation, extra].filter(Boolean).join('\n\n'),
    Math.max(0, limit - MIN_DETAIL_LINE_BYTES - 4)) || '';
  const checks = summarizeChecklistTechnicalDetails(completion?.checklist, completion?.sha);
  const checksLine = checks ? `\n- ${checks}` : null;
  const preserveChecks = checksLine && text.endsWith(checksLine);
  // Reserve checks and both notices before sharing the remaining section
  // budget. Unknown checklist keys can themselves be long legacy input.
  const boundedChecks = preserveChecks ? truncateTextToBytes(checks,
    limit - Buffer.byteLength(note, 'utf8') - MIN_DETAIL_LINE_BYTES - 4) : null;
  const tail = [boundedChecks, note].filter(Boolean).join('\n\n');
  const body = preserveChecks ? text.slice(0, -checksLine.length).replace(/\n\nTechnical details:$/, '') : text;
  const room = Math.max(0, limit - Buffer.byteLength(`\n\n${tail}`, 'utf8'));
  const excerpt = shortenReportSections(body, room);
  return [excerpt, tail].filter(Boolean).join('\n\n');
}

// Only the selected delivery is bounded; an unselected long transcript cannot
// add a continuation notice to an explicit short lead.
export function resolveCompletionDelivery({ runId, ...input } = {}) {
  const result = selectCompletionDelivery(input);
  const text = result.deliveryText;
  if (!text || Buffer.byteLength(text, 'utf8') <= MAX_VERBATIM_REPORT_BYTES) return result;
  return {
    ...result,
    fullDeliveryText: text,
    deliveryText: boundCompletionDeliveryText(text, { runId, completion: input.completion }),
  };
}
