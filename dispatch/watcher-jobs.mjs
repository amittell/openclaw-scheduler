/**
 * Is a delivery watcher run live for a dispatch label? Shared by `dispatch
 * stuck` (index.mjs) and the completion safety net so both find the scheduler
 * DB the same way the scheduler does and match watcher jobs exactly.
 */

import { statSync } from 'node:fs';

import Database from 'better-sqlite3';

import { resolveSchedulerDbPath } from '../paths.js';

const ACTIVE_WATCHER_RUNS_SQL = `
  SELECT DISTINCT j.id, j.name
  FROM jobs j
  JOIN runs r ON r.job_id = j.id
  WHERE (
      r.status = 'running'
      OR (r.status = 'pending' AND r.started_at > datetime('now','-5 minutes'))
    )
`;

const DELIVER_LABEL_MARKER = '-deliver:';

/**
 * Exact watcher-job match for a label. The recorded job id wins: it belongs to
 * this label's run. Legacy labels only have the literal watcher name
 * `<brand>-deliver:<label>` (with an optional `:handoff:<n>` suffix). The label
 * is everything after the first `-deliver:` (as the scheduler's own prune
 * parses it) and must equal this label exactly: a suffix match would let the
 * watcher of `other-deliver:backup` suppress `backup`, SQL LIKE or a prefix
 * match would let `backup-extra` suppress `backup`, and `_`/`%` in a label
 * would act as wildcards.
 */
export function isDeliveryWatcherJobForLabel(job, label, entry = null) {
  if (!job) return false;
  if (entry?.deliveryWatcherJobId) return job.id === entry.deliveryWatcherJobId;
  const name = String(job.name ?? '');
  const markerIndex = name.indexOf(DELIVER_LABEL_MARKER);
  if (markerIndex <= 0) return false;
  const watchedLabel = name.slice(markerIndex + DELIVER_LABEL_MARKER.length);
  return watchedLabel === label || watchedLabel.replace(/:handoff:\d+$/, '') === label;
}

/**
 * 'missing' only when the path provably does not exist (ENOENT/ENOTDIR);
 * any other lookup failure (EACCES on a parent directory, EIO) is returned as
 * an error so the caller reports unknown watcher state instead of "no
 * watcher". existsSync() would fold those into false.
 */
function schedulerDbPresence(path) {
  try {
    statSync(path);
    return { present: true, error: null };
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { present: false, error: null };
    return { present: null, error };
  }
}

/** True when `db` holds a running (or just-started pending) watcher run for the label. Throws on DB errors. */
export function hasActiveDeliveryWatcherRun(db, label, entry = null) {
  return db.prepare(ACTIVE_WATCHER_RUNS_SQL).all()
    .some((job) => isDeliveryWatcherJobForLabel(job, label, entry));
}

/**
 * Probe the scheduler DB (resolved like the scheduler: SCHEDULER_DB, then
 * SCHEDULER_HOME / the module-dir DB) for a live watcher run.
 * Returns true or false, or null when the DB cannot be looked up or read
 * (for example a parent directory this user cannot traverse): callers must
 * treat null as "unknown" and not act on the label.
 */
export function probeActiveDeliveryWatcher(label, entry = null, { env = process.env, dbPath } = {}) {
  const path = dbPath || resolveSchedulerDbPath({ env });
  // No scheduler database means no watcher job can exist.
  if (!path || path === ':memory:') return { active: false, dbPath: path, error: null };
  const presence = schedulerDbPresence(path);
  if (presence.error) return { active: null, dbPath: path, error: presence.error };
  if (!presence.present) return { active: false, dbPath: path, error: null };
  let db = null;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true, timeout: 2000 });
    return { active: hasActiveDeliveryWatcherRun(db, label, entry), dbPath: path, error: null };
  } catch (error) {
    return { active: null, dbPath: path, error };
  } finally {
    try { db?.close(); } catch {}
  }
}
