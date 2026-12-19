/**
 * Is a delivery watcher run live for a dispatch label? Shared by `dispatch
 * stuck` (index.mjs) and the completion safety net so both find the scheduler
 * DB the same way the scheduler does and match watcher jobs exactly.
 */

import { existsSync } from 'node:fs';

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

/**
 * Exact watcher-job match for a label. The recorded job id wins: it belongs to
 * this label's run. Legacy labels only have the literal watcher name
 * `<brand>-deliver:<label>` (with an optional `:handoff:<n>` suffix). SQL LIKE
 * or a prefix match would let `backup-extra` suppress `backup`, and `_`/`%` in
 * a label would act as wildcards.
 */
export function isDeliveryWatcherJobForLabel(job, label, entry = null) {
  if (!job) return false;
  if (entry?.deliveryWatcherJobId) return job.id === entry.deliveryWatcherJobId;
  const name = String(job.name ?? '');
  const suffix = `-deliver:${label}`;
  return name.endsWith(suffix) || name.replace(/:handoff:\d+$/, '').endsWith(suffix);
}

/** True when `db` holds a running (or just-started pending) watcher run for the label. Throws on DB errors. */
export function hasActiveDeliveryWatcherRun(db, label, entry = null) {
  return db.prepare(ACTIVE_WATCHER_RUNS_SQL).all()
    .some((job) => isDeliveryWatcherJobForLabel(job, label, entry));
}

/**
 * Probe the scheduler DB (resolved like the scheduler: SCHEDULER_DB, then
 * SCHEDULER_HOME / the module-dir DB) for a live watcher run.
 * Returns true or false, or null when the DB exists but cannot be read:
 * callers must treat null as "unknown" and not act on the label.
 */
export function probeActiveDeliveryWatcher(label, entry = null, { env = process.env, dbPath } = {}) {
  const path = dbPath || resolveSchedulerDbPath({ env });
  // No scheduler database means no watcher job can exist.
  if (!path || path === ':memory:' || !existsSync(path)) return { active: false, dbPath: path, error: null };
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
