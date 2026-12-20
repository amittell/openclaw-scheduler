// Database layer -- SQLite via better-sqlite3
import Database from 'better-sqlite3';
import { readFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { ensureSchedulerDbParent, resolveSchedulerDbPath } from './paths.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let _db;
let _dbPath;

/**
 * Override the DB path at runtime (must be called before getDb/initDb).
 * Pass ':memory:' for in-memory test databases.
 */
export function setDbPath(path) {
  if (_db) { _db.close(); _db = null; }
  _dbPath = path;
}

export function getDb() {
  if (!_db) {
    const dbPath = _dbPath || resolveSchedulerDbPath({ env: process.env });
    if (dbPath !== ':memory:') ensureSchedulerDbParent(dbPath);
    _db = new Database(dbPath);
    if (dbPath !== ':memory:') _db.pragma('journal_mode = WAL');
    _db.pragma('busy_timeout = 5000');
    _db.pragma('foreign_keys = ON');
  }
  return _db;
}

export function getResolvedDbPath() {
  return _dbPath || resolveSchedulerDbPath({ env: process.env });
}

function dbInitError(phase, err) {
  const wrapped = new Error(`Database initialization failed during ${phase}: ${err.message}`, { cause: err });
  wrapped.code = 'DB_INIT_FAILED';
  wrapped.phase = phase;
  wrapped.dbPath = getResolvedDbPath();
  return wrapped;
}

function readBundledSchema() {
  try {
    return readFileSync(join(__dirname, 'schema.sql'), 'utf8');
  } catch (err) {
    throw dbInitError('schema read', err);
  }
}

function applySchemaText(db, schema, label) {
  try {
    db.transaction(() => db.exec(schema))();
  } catch (err) {
    throw dbInitError(label, err);
  }
}

// Apply the schema under BEGIN IMMEDIATE, which takes the write lock before
// the first statement reads (the inner transaction becomes a savepoint). A
// deferred transaction that starts by reading cannot wait for another writer
// when it upgrades to a write; it fails at once with "database is locked",
// which is what a second process starting at the same time hit.
function applySchemaWithWriteLock(db, schema, label) {
  try {
    db.transaction(() => applySchemaText(db, schema, label)).immediate();
  } catch (err) {
    if (err?.code === 'DB_INIT_FAILED') throw err;
    throw dbInitError(label, err);
  }
}

/** Apply the package-owned schema file through the fixed module-relative path. */
export function applyBundledSchema(label = 'schema apply') {
  const db = getDb();
  applySchemaWithWriteLock(db, readBundledSchema(), label);
  return db;
}

export async function initDb() {
  let db;
  try {
    db = getDb();
  } catch (err) {
    throw dbInitError('database open', err);
  }
  const schema = readBundledSchema();
  let hasUserTables;
  try {
    hasUserTables = (db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM sqlite_master
      WHERE type = 'table'
        AND name NOT LIKE 'sqlite_%'
    `).get()?.cnt ?? 0) > 0;
  } catch (err) {
    throw dbInitError('database inspect', err);
  }
  let consolidation;
  try {
    consolidation = await import('./migrate-consolidate.js');
  } catch (err) {
    throw dbInitError('consolidation migration', err);
  }
  const applySchema = (label) => {
    applySchemaWithWriteLock(db, schema, label);
  };
  const runConsolidate = () => {
    try {
      const applied = consolidation.default();
      if (applied) {
        process.stderr.write(`${new Date().toISOString()} [db] Consolidation migration applied\n`);
      }
      return applied;
    } catch (err) {
      throw dbInitError('consolidation migration', err);
    }
  };

  // Several processes can run this at once on the first start after an
  // upgrade. Keep the consolidation's longer busy timeout through the schema
  // (re-)apply too, so a process that has finished consolidating waits for
  // one that is still migrating instead of failing with "database is locked".
  const previousBusyTimeout = Number(db.pragma('busy_timeout', { simple: true })) || 0;
  db.pragma(`busy_timeout = ${Math.max(previousBusyTimeout, consolidation.MIGRATION_BUSY_TIMEOUT_MS)}`);
  try {
    if (hasUserTables) {
      // Existing installs: normalize via migration first so schema re-apply doesn't
      // trip over legacy partial tables/indexes.
      if (runConsolidate()) applySchema('schema apply');
      return db;
    }

    // Net-new installs: create the baseline schema, then run consolidation in case
    // a package upgrade adds idempotent backfills the base schema doesn't need.
    applySchema('initial schema apply');

    // Re-apply schema so indexes/table defs are fully aligned after consolidation.
    if (runConsolidate()) applySchema('schema re-apply');

    return db;
  } finally {
    db.pragma(`busy_timeout = ${previousBusyTimeout}`);
  }
}

/**
 * Checkpoint WAL to main DB file. Call periodically to minimize
 * data loss window on crash/SIGKILL. Returns checkpoint stats.
 */
export function checkpointWal() {
  if (!_db) return null;
  try {
    const result = _db.pragma('wal_checkpoint(PASSIVE)');
    return result?.[0] || null;
  } catch (err) {
    const ts = new Date().toISOString();
    process.stderr.write(`${ts} [db] WAL checkpoint error: ${err.message}\n`);
    return null;
  }
}

export function closeDb() {
  if (_db) {
    try {
      // Checkpoint WAL to main DB before closing to prevent data loss
      const result = _db.pragma('wal_checkpoint(TRUNCATE)');
      const ts = new Date().toISOString();
      if (result && result[0]) {
        const r = result[0];
        process.stderr.write(`${ts} [db] WAL checkpoint on close: busy=${r.busy}, checkpointed=${r.checkpointed}, log=${r.log}\n`);
      } else {
        process.stderr.write(`${ts} [db] WAL checkpoint on close: ok\n`);
      }
    } catch (err) {
      const ts = new Date().toISOString();
      process.stderr.write(`${ts} [db] WAL checkpoint failed on close: ${err.message}\n`);
    }
    _db.close();
    _db = null;
  }
}
