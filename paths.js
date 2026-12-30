import { accessSync, chmodSync, constants, existsSync, mkdirSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));

function firstNonEmpty(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : '';
}

function ensureWritableDir(dirPath) {
  try {
    mkdirSync(dirPath, { recursive: true });
    accessSync(dirPath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function isNodeModulesInstall(moduleDir) {
  return /[\\/]node_modules[\\/](?:@[^\\/]+[\\/])?openclaw-scheduler(?:[\\/]|$)/.test(moduleDir);
}

function isUsableWorkingDirectory(dirPath) {
  const candidate = firstNonEmpty(dirPath);
  if (!candidate) return false;
  try {
    accessSync(candidate, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveSchedulerHome(env = process.env) {
  const explicitHome = firstNonEmpty(env.SCHEDULER_HOME);
  if (explicitHome) return explicitHome;
  const home = firstNonEmpty(env.HOME) || homedir();
  return join(home, '.openclaw', 'scheduler');
}

export function resolveSchedulerDbPath(params = {}) {
  const env = params.env || process.env;
  const explicitPath = firstNonEmpty(params.explicitPath);
  if (explicitPath) return explicitPath;

  const envDbPath = firstNonEmpty(env.SCHEDULER_DB);
  if (envDbPath) return envDbPath;

  const moduleDir = firstNonEmpty(params.moduleDir) || __dirname;
  const moduleDbPath = join(moduleDir, 'scheduler.db');
  const runtimeDbPath = join(resolveSchedulerHome(env), 'scheduler.db');
  if (existsSync(runtimeDbPath)) return runtimeDbPath;

  const moduleDirWritable = !isNodeModulesInstall(moduleDir) && ensureWritableDir(moduleDir);
  if (!isNodeModulesInstall(moduleDir) && (existsSync(moduleDbPath) || moduleDirWritable)) {
    return moduleDbPath;
  }

  return runtimeDbPath;
}

// Owner-only mode for directories the scheduler creates for its own data
// (database, run artifacts, logs). Job output, payloads and attachment blobs
// must not be readable by other local accounts.
export const PRIVATE_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

/**
 * Create a directory (and missing parents) owner-only and tighten it to 0700
 * if it already exists. Best effort on platforms without POSIX modes.
 */
export function ensurePrivateDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE });
  if (process.platform !== 'win32') {
    try { chmodSync(dirPath, PRIVATE_DIR_MODE); } catch { /* not ours to change */ }
  }
  return dirPath;
}

export function ensureSchedulerDbParent(dbPath) {
  const parent = dirname(dbPath);
  // New directories are created owner-only. An existing parent (for example a
  // source checkout that holds scheduler.db) keeps its mode; the database
  // file itself is made 0600 when it is opened.
  mkdirSync(parent, { recursive: true, mode: PRIVATE_DIR_MODE });
  return parent;
}

/** Default service log file: <scheduler home>/logs/scheduler.log. */
export function resolveSchedulerLogPath(env = process.env) {
  return join(resolveSchedulerHome(env), 'logs', 'scheduler.log');
}

export function resolveBackupStagingDir(env = process.env) {
  const explicit = firstNonEmpty(env.SCHEDULER_BACKUP_STAGING_DIR);
  if (explicit) return explicit;
  return join(resolveSchedulerHome(env), '.backup-staging');
}

export function resolveServiceWorkingDirectory(params = {}) {
  const env = params.env || process.env;
  const explicitPath = firstNonEmpty(params.explicitPath);
  if (explicitPath) {
    try {
      mkdirSync(explicitPath, { recursive: true });
      if (isUsableWorkingDirectory(explicitPath)) return explicitPath;
    } catch {
      // Fall through to install-root/scheduler-home heuristics.
    }
  }

  const moduleDir = firstNonEmpty(params.moduleDir) || __dirname;
  if (!isNodeModulesInstall(moduleDir) && isUsableWorkingDirectory(moduleDir)) {
    return moduleDir;
  }

  const schedulerHome = resolveSchedulerHome(env);
  try {
    mkdirSync(schedulerHome, { recursive: true });
    if (isUsableWorkingDirectory(schedulerHome)) return schedulerHome;
  } catch {
    // Fall through to other safe directories.
  }

  const home = firstNonEmpty(env.HOME) || homedir();
  if (isUsableWorkingDirectory(home)) return home;

  return tmpdir();
}

export function resolveArtifactsDir(params = {}) {
  const env = params.env || process.env;
  const explicit = firstNonEmpty(params.explicitPath) || firstNonEmpty(env.SCHEDULER_ARTIFACTS_DIR);
  if (explicit) return explicit;
  const dbPath = firstNonEmpty(params.dbPath);
  if (dbPath && dbPath !== ':memory:') {
    return join(dirname(dbPath), 'artifacts');
  }
  return join(resolveSchedulerHome(env), 'artifacts');
}

export function ensureArtifactsDir(dirPath) {
  mkdirSync(dirPath, { recursive: true, mode: PRIVATE_DIR_MODE });
  return dirPath;
}
