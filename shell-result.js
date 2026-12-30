import { writeFileSync } from 'fs';
import { createHash } from 'node:crypto';
import { join } from 'path';
import { getResolvedDbPath } from './db.js';
import {
  ensureArtifactsDir,
  ensurePrivateDir,
  PRIVATE_FILE_MODE,
  resolveArtifactsDir,
} from './paths.js';

export const DEFAULT_STORE_LIMIT = 64 * 1024;
export const DEFAULT_EXCERPT_LIMIT = 64 * 1024;
export const DEFAULT_SUMMARY_LIMIT = 64 * 1024;
export const DEFAULT_OFFLOAD_THRESHOLD = 64 * 1024;

function toText(value) {
  if (value == null) return '';
  return typeof value === 'string' ? value : String(value);
}

function textBytes(value) {
  return Buffer.byteLength(toText(value), 'utf8');
}

// Truncate to a byte limit (UTF-8). Slices at a character boundary that
// does not exceed the byte budget, so multi-byte characters are never split.
function truncateText(value, limitBytes) {
  const text = toText(value).trim();
  if (!text) return { text: '', truncated: false, bytes: 0 };
  const bytes = textBytes(text);
  if (bytes <= limitBytes) return { text, truncated: false, bytes };
  // Walk characters until we exceed the byte budget minus suffix room
  const suffix = '\n...[truncated]';
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const target = Math.max(0, limitBytes - suffixBytes);
  let usedBytes = 0;
  let cutIndex = 0;
  for (const char of text) {
    const charBytes = Buffer.byteLength(char, 'utf8');
    if (usedBytes + charBytes > target) break;
    usedBytes += charBytes;
    cutIndex += char.length;
  }
  return {
    text: text.slice(0, cutIndex) + suffix,
    truncated: true,
    bytes,
  };
}

function deriveErrorMessage(result, timeoutMs) {
  if (result.status === 'ok') return null;
  if (result.timedOut) return `Shell command timed out after ${timeoutMs}ms`;
  if (typeof result.exitCode === 'number') return `Shell exited with code ${result.exitCode}`;
  if (result.signal) return `Shell terminated by signal ${result.signal}`;
  return result.rawError?.message || 'Shell command failed';
}

function assertArtifactPathSegment(value, label) {
  const segment = String(value || '');
  if (segment.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment)) {
    throw new Error(`${label} must be a safe path segment`);
  }
  return segment;
}

function writeOutputArtifact(kind, runId, text, artifactsDir) {
  if (!artifactsDir || !runId || text.length === 0) return null;
  try {
    const safeKind = assertArtifactPathSegment(kind, 'artifact kind');
    const safeRunId = assertArtifactPathSegment(runId, 'run id');
    ensurePrivateDir(artifactsDir);
    const baseDir = ensureArtifactsDir(join(artifactsDir, 'runs', safeRunId));
    const filePath = join(baseDir, `${safeKind}.txt`);
    writeFileSync(filePath, text, { encoding: 'utf8', mode: PRIVATE_FILE_MODE });
    return filePath;
  } catch (err) {
    process.stderr.write(`[shell-result] writeOutputArtifact failed for ${kind} (run ${runId}): ${err.message}\n`);
    return null;
  }
}

/** Persist a bounded-runtime output artifact beneath the scheduler artifact root. */
export function storeRunArtifact(kind, runId, text, artifactsDir = resolveArtifactsDir({ dbPath: getResolvedDbPath() })) {
  if (!/^[a-z0-9-]+$/.test(String(kind || ''))) {
    throw new Error('artifact kind must contain only lowercase letters, digits, and hyphens');
  }
  const safeRunId = assertArtifactPathSegment(runId, 'run id');
  return writeOutputArtifact(kind, safeRunId, toText(text), artifactsDir);
}

function formatOutputBlock(label, excerpt, artifactPath, bytes) {
  const parts = [];
  if (excerpt.text) {
    parts.push(`${label}:`);
    parts.push(excerpt.text);
  }
  if (artifactPath) {
    parts.push(`[${label} offloaded: ${artifactPath} (${bytes} bytes)]`);
  }
  return parts.join('\n');
}

export function normalizeShellResult(
  {
    stdout = '',
    stderr = '',
    error = null,
    exitCode: structuredExitCode = null,
    signal: structuredSignal = null,
    timedOut: structuredTimedOut = false,
    aborted = false,
    maxBufferExceeded = false,
  },
  {
    runId = null,
    timeoutMs = 300000,
    storeLimit = DEFAULT_STORE_LIMIT,
    excerptLimit = DEFAULT_EXCERPT_LIMIT,
    summaryLimit = DEFAULT_SUMMARY_LIMIT,
    offloadThreshold = DEFAULT_OFFLOAD_THRESHOLD,
    artifactsDir = resolveArtifactsDir({ dbPath: getResolvedDbPath() }),
  } = {}
) {
  const rawStdout = toText(stdout);

  // Extract [IMAGE:path] markers from stdout before processing.
  // Scripts can signal image attachments by writing lines like:
  //   [IMAGE:/tmp/chart.png]
  //   [IMAGE:/tmp/report.pdf]
  // Extracted paths are passed through to the delivery layer.
  const IMAGE_MARKER_RE = /^\[IMAGE:(\/[^\]\n]+)\]$/gm;
  const imageAttachments = [];
  let match;
  while ((match = IMAGE_MARKER_RE.exec(rawStdout)) !== null) {
    imageAttachments.push(match[1]);
  }
  // Strip markers from stdout so they don't appear in delivery text
  const stdoutText = imageAttachments.length > 0
    ? rawStdout.replace(IMAGE_MARKER_RE, '').replace(/\n{3,}/g, '\n\n').trim()
    : rawStdout;

  const stderrText = toText(stderr);
  const stdoutBytes = textBytes(stdoutText);
  const stderrBytes = textBytes(stderrText);
  const stdoutOffloaded = stdoutBytes > offloadThreshold
    ? writeOutputArtifact('stdout', runId, stdoutText, artifactsDir)
    : null;
  const stderrOffloaded = stderrBytes > offloadThreshold
    ? writeOutputArtifact('stderr', runId, stderrText, artifactsDir)
    : null;

  const stdoutStored = truncateText(stdoutText, Math.min(storeLimit, stdoutOffloaded ? excerptLimit : storeLimit));
  const stderrStored = truncateText(stderrText, Math.min(storeLimit, stderrOffloaded ? excerptLimit : storeLimit));
  const stdoutExcerpt = truncateText(stdoutText, excerptLimit);
  const stderrExcerpt = truncateText(stderrText, excerptLimit);
  const stdoutSha256 = `sha256:${createHash('sha256').update(stdoutText, 'utf8').digest('hex')}`;
  const stderrSha256 = `sha256:${createHash('sha256').update(stderrText, 'utf8').digest('hex')}`;

  const exitCode = Number.isInteger(structuredExitCode)
    ? structuredExitCode
    : (Number.isInteger(error?.code) ? error.code : null);
  const signal = structuredSignal || error?.signal || null;
  const timedOut = Boolean(
    structuredTimedOut || (error && (
      error.code === 'ETIMEDOUT'
      || error.killed === true
      || /timed out/i.test(error?.message || '')
      || /exceeded absolute timeout/i.test(error?.message || '')
      || /idle.*timeout/i.test(error?.message || '')
    ))
  );
  const status = timedOut ? 'timeout' : error ? 'error' : 'ok';
  const errorMessage = deriveErrorMessage({ status, timedOut, exitCode, signal, rawError: error }, timeoutMs);

  const blocks = [
    formatOutputBlock('stdout', stdoutExcerpt, stdoutOffloaded, stdoutBytes),
    formatOutputBlock('stderr', stderrExcerpt, stderrOffloaded, stderrBytes),
  ].filter(Boolean);
  if (blocks.length === 0 && errorMessage) blocks.push(errorMessage);
  const previewText = blocks.join('\n\n').trim() || '(no output)';
  // Keep an explicit summary for operators and run history, but do not turn a
  // successful zero-byte result into a user-facing placeholder. This also
  // makes an accidentally configured announce-always job quiet when the
  // script intentionally communicates only through its own durable outbox.
  const deliveryText = status === 'ok' && blocks.length === 0 ? '' : previewText;

  return {
    status,
    exitCode,
    signal,
    timedOut,
    stdout: stdoutStored.text,
    stderr: stderrStored.text,
    stdoutPath: stdoutOffloaded,
    stderrPath: stderrOffloaded,
    stdoutBytes,
    stderrBytes,
    stdoutSha256,
    stderrSha256,
    stdoutTruncated: stdoutStored.truncated,
    stderrTruncated: stderrStored.truncated,
    summary: truncateText(previewText, summaryLimit).text,
    deliveryText,
    imageAttachments,
    errorMessage,
    contextSummary: {
      shell_result: {
        exit_code: exitCode,
        signal,
        timed_out: timedOut,
        aborted: Boolean(aborted),
        max_buffer_exceeded: Boolean(maxBufferExceeded),
        error_message: errorMessage,
        stdout_excerpt: stdoutExcerpt.text,
        stderr_excerpt: stderrExcerpt.text,
        stdout_truncated: stdoutStored.truncated || stdoutExcerpt.truncated,
        stderr_truncated: stderrStored.truncated || stderrExcerpt.truncated,
        stdout_path: stdoutOffloaded,
        stderr_path: stderrOffloaded,
        stdout_bytes: stdoutBytes,
        stderr_bytes: stderrBytes,
      }
    }
  };
}

export function extractShellResultFromRun(run) {
  if (!run) return null;

  const hasDirectFields = run.shell_exit_code != null
    || run.shell_signal != null
    || run.shell_timed_out != null
    || (typeof run.shell_stdout === 'string' && run.shell_stdout.length > 0)
    || (typeof run.shell_stderr === 'string' && run.shell_stderr.length > 0)
    || typeof run.shell_stdout_path === 'string'
    || typeof run.shell_stderr_path === 'string';

  if (hasDirectFields) {
    return {
      exitCode: run.shell_exit_code ?? null,
      signal: run.shell_signal ?? null,
      timedOut: Boolean(run.shell_timed_out),
      stdout: run.shell_stdout || '',
      stderr: run.shell_stderr || '',
      stdoutPath: run.shell_stdout_path || null,
      stderrPath: run.shell_stderr_path || null,
      stdoutBytes: run.shell_stdout_bytes ?? textBytes(run.shell_stdout || ''),
      stderrBytes: run.shell_stderr_bytes ?? textBytes(run.shell_stderr || ''),
      errorMessage: run.error_message || null,
    };
  }

  if (!run.context_summary) return null;

  try {
    const parsed = JSON.parse(run.context_summary);
    const shell = parsed?.shell_result;
    if (!shell) return null;
    return {
      exitCode: shell.exit_code ?? null,
      signal: shell.signal ?? null,
      timedOut: Boolean(shell.timed_out),
      stdout: shell.stdout_excerpt || '',
      stderr: shell.stderr_excerpt || '',
      stdoutPath: shell.stdout_path || null,
      stderrPath: shell.stderr_path || null,
      stdoutBytes: shell.stdout_bytes ?? 0,
      stderrBytes: shell.stderr_bytes ?? 0,
      errorMessage: shell.error_message || null,
    };
  } catch {
    return null;
  }
}
