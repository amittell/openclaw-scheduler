import { realpathSync, writeFileSync } from 'fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, parse, resolve, sep } from 'path';
import { getResolvedDbPath } from './db.js';
import { ensureArtifactsDir, resolveArtifactsDir } from './paths.js';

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
    const baseDir = ensureArtifactsDir(join(artifactsDir, 'runs', safeRunId));
    const filePath = join(baseDir, `${safeKind}.txt`);
    writeFileSync(filePath, text, 'utf8');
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

// [IMAGE:/abs/path] markers in shell stdout become delivery attachments. Any
// text a job prints (a fetched feed, an issue title, a log tail) can contain
// such a line, so a marker is only honoured for a file under an attachment
// root: the OS temp directory, /tmp, the scheduler artifacts directory
// (except the scheduler's own runs/ and deliveries/ output), and any absolute
// directories listed in SCHEDULER_ATTACHMENT_ROOTS (path-delimiter separated).
// Shell jobs have no per-job working directory: they inherit the
// dispatcher's, normally the scheduler home, which holds the database and
// credentials, so it is deliberately not a root.
export const ATTACHMENT_ROOTS_ENV = 'SCHEDULER_ATTACHMENT_ROOTS';

function realpathOrNull(path) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function isStrictlyWithin(root, candidate) {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate.startsWith(prefix);
}

function isFilesystemRoot(path) {
  return parse(path).root === path;
}

/** Directories under which an [IMAGE:] marker may name a file. */
export function resolveAttachmentRoots({ artifactsDir = null, env = process.env } = {}) {
  const allowed = [tmpdir(), '/tmp'];
  if (artifactsDir) allowed.push(artifactsDir);
  for (const entry of String(env?.[ATTACHMENT_ROOTS_ENV] || '').split(delimiter)) {
    const trimmed = entry.trim();
    if (trimmed && isAbsolute(trimmed)) allowed.push(trimmed);
  }
  const denied = artifactsDir
    ? [join(artifactsDir, 'runs'), join(artifactsDir, 'deliveries')]
    : [];
  const real = paths => [...new Set(paths
    .map(path => realpathOrNull(resolve(path)))
    .filter(path => path && !isFilesystemRoot(path)))];
  return { allowed: real(allowed), denied: real(denied) };
}

/**
 * Check one [IMAGE:] marker path against the attachment roots. Symbolic links
 * are resolved first, so a link under /tmp cannot point outside it. A path
 * whose directory does not exist is refused: there is no file to attach.
 */
export function checkAttachmentPath(path, roots) {
  if (!isAbsolute(path)) return { ok: false, reason: 'path is not absolute' };
  const lexical = resolve(path);
  let real = realpathOrNull(lexical);
  if (!real) {
    const parent = realpathOrNull(dirname(lexical));
    if (!parent) return { ok: false, reason: 'directory does not exist' };
    real = join(parent, basename(lexical));
  }
  if (roots.denied.some(root => real === root || isStrictlyWithin(root, real))) {
    return { ok: false, reason: 'path is scheduler-internal output' };
  }
  if (!roots.allowed.some(root => isStrictlyWithin(root, real))) {
    return { ok: false, reason: 'path is outside the attachment roots' };
  }
  return { ok: true };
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
    attachmentRoots = null,
  } = {}
) {
  const rawStdout = toText(stdout);

  // Extract [IMAGE:path] markers from stdout before processing.
  // Scripts can signal image attachments by writing lines like:
  //   [IMAGE:/tmp/chart.png]
  //   [IMAGE:/tmp/report.pdf]
  // Paths under an attachment root are passed through to the delivery layer;
  // others are reported in skippedAttachments and not attached.
  const IMAGE_MARKER_RE = /^\[IMAGE:(\/[^\]\n]+)\]$/gm;
  const imageAttachments = [];
  const skippedAttachments = [];
  let roots = null;
  let match;
  let markerCount = 0;
  while ((match = IMAGE_MARKER_RE.exec(rawStdout)) !== null) {
    markerCount += 1;
    roots ||= attachmentRoots || resolveAttachmentRoots({ artifactsDir });
    const check = checkAttachmentPath(match[1], roots);
    if (check.ok) imageAttachments.push(match[1]);
    else skippedAttachments.push({ path: match[1], reason: check.reason });
  }
  // Strip every marker (honoured or not) so none appears in delivery text
  const stdoutText = markerCount > 0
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
    skippedAttachments,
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
