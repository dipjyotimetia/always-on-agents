import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import { log } from "../ops/log.js";
import { errorMessage } from "../util/errors.js";
import { appVersion } from "./version.js";

/**
 * Schema versioning.
 *
 * SCHEMA_VERSION is the newest schema this build knows. It is stored in two
 * places: `schema_meta.version` (what every release has written) and SQLite's
 * `PRAGMA user_version` (in the file header, which older builds never touch).
 * A database stamped higher than SCHEMA_VERSION is refused before anything is
 * changed. Pending migrations run in order inside one IMMEDIATE transaction,
 * after a `VACUUM INTO` snapshot of the old file: that snapshot is the way
 * back to the previous image.
 *
 * Builds before versioning ran an unordered list of idempotent ADD COLUMN
 * checks and stamped '7' whatever columns they had, so migration 7 (the
 * baseline) runs those checks again for any database at version 7 or lower.
 * Every migration must stay idempotent: a database may already have part of it.
 */
export const SCHEMA_VERSION = 11;

/** The version every build before schema versioning wrote. */
export const BASELINE_VERSION = 7;

/** Pre-migration snapshots kept in DATA_DIR/backups. */
export const SNAPSHOT_KEEP = 3;

export type Migration = {
  version: number;
  name: string;
  up(db: Database): void;
};

function addColumn(db: Database, table: string, column: string, definition: string): void {
  const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
  if (!columns.some((item) => item.name === column)) db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: BASELINE_VERSION,
    name: "baseline: columns added before schema versioning",
    up(db) {
      addColumn(db, "timers", "cron", "TEXT");
      addColumn(db, "routines", "agent", "TEXT");
      addColumn(db, "sessions", "sdk_session_id", "TEXT");
      addColumn(db, "run_log", "agent", "TEXT");
      addColumn(db, "run_log", "cost_usd", "REAL");
      addColumn(db, "sessions", "tainted", "INTEGER NOT NULL DEFAULT 0");
      addColumn(db, "sessions", "sdk_cost_total", "REAL NOT NULL DEFAULT 0");
      addColumn(db, "routines", "skill", "TEXT");
    },
  },
  {
    version: 8,
    name: "telemetry: run trace id and queued traceparent",
    up(db) {
      addColumn(db, "run_log", "trace_id", "TEXT");
      addColumn(db, "events", "trace_parent", "TEXT");
      addColumn(db, "deferred_calls", "trace_parent", "TEXT");
    },
  },
  {
    version: 9,
    name: "revocable operator sessions",
    up(db) {
      db.run(`CREATE TABLE IF NOT EXISTS operator_sessions (
        digest TEXT PRIMARY KEY, credential TEXT NOT NULL, client TEXT NOT NULL, expires_at INTEGER NOT NULL
      )`);
    },
  },
  {
    version: 10,
    name: "change counters for the control UI",
    up(db) {
      db.run(`CREATE TABLE IF NOT EXISTS change_versions (topic TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0)`);
      for (const [table, topic] of CHANGE_TRIGGERS) {
        db.run("INSERT OR IGNORE INTO change_versions (topic, version) VALUES (?, 0)", [topic]);
        for (const op of ["INSERT", "UPDATE", "DELETE"]) {
          db.run(`CREATE TRIGGER IF NOT EXISTS changes_${table}_${op.toLowerCase()} AFTER ${op} ON ${table}
            BEGIN UPDATE change_versions SET version = version + 1 WHERE topic = '${topic}'; END`);
        }
      }
    },
  },
  {
    version: 11,
    name: "outage retries and who decided an approval",
    up(db) {
      addColumn(db, "events", "outage_attempts", "INTEGER NOT NULL DEFAULT 0");
      addColumn(db, "deferred_calls", "resolved_by", "TEXT");
    },
  },
];

/**
 * Tables whose writes bump a change topic (see src/ops/changes.ts). Constants,
 * not input: they are interpolated into the trigger DDL above. Append only;
 * a new pair needs a new migration.
 */
export const CHANGE_TRIGGERS: readonly (readonly [table: string, topic: string])[] = [
  ["events", "events"], ["outbox", "outbox"], ["deferred_calls", "approvals"], ["sessions", "sessions"],
  ["run_log", "runs"], ["timers", "schedules"], ["routines", "schedules"], ["wallet_entries", "wallet"],
  ["offers", "outreach"], ["mcp_servers", "mcp"], ["mcp_elicitations", "mcp"], ["secret_access", "secrets"],
  ["vault_entries", "secrets"],
];

const TOO_NEW_MESSAGE = "database schema is newer than this build; upgrade the image or binary, " +
  "or restore the pre-upgrade snapshot in DATA_DIR/backups (see docs/backup-and-restore.md)";

/**
 * schema_migrations records what ran. The trigger is a tripwire for builds that
 * predate versioning: they all upsert schema_meta.version = '7' on start, and
 * the upsert's UPDATE fires this trigger, so they stop with TOO_NEW_MESSAGE
 * instead of running against a schema they do not know.
 */
const VERSIONING_SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  app_version TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS schema_meta_version_no_downgrade
BEFORE UPDATE OF value ON schema_meta
WHEN OLD.key = 'version' AND CAST(NEW.value AS INTEGER) < CAST(OLD.value AS INTEGER)
BEGIN
  SELECT RAISE(ABORT, '${TOO_NEW_MESSAGE}');
END;

CREATE TRIGGER IF NOT EXISTS schema_meta_version_no_delete
BEFORE DELETE ON schema_meta
WHEN OLD.key = 'version'
BEGIN
  SELECT RAISE(ABORT, 'schema_meta.version cannot be deleted');
END;
`;

export class SchemaTooNewError extends Error {
  readonly stored: number;
  readonly supported: number;
  readonly snapshot: string | undefined;

  constructor(stored: number, supported: number, snapshot: string | undefined) {
    super(
      `database schema ${stored} is newer than this build supports (${supported}); ` +
      "upgrade the image or binary, or restore the pre-upgrade snapshot" +
      (snapshot ? ` ${snapshot}` : " (none found in DATA_DIR/backups)") +
      " as described in docs/backup-and-restore.md",
    );
    this.name = "SchemaTooNewError";
    this.stored = stored;
    this.supported = supported;
    this.snapshot = snapshot;
  }
}

export interface MigrateOptions {
  /** Where pre-migration snapshots go; defaults to <dir of the database>/backups. */
  backupsDir?: string;
  /** Migrate even when the snapshot cannot be written. Also SCHEMA_MIGRATE_WITHOUT_SNAPSHOT=true. */
  allowWithoutSnapshot?: boolean;
  /** Called with what happened, when anything did. */
  onMigrated?: (result: MigrationResult) => void;
}

export type MigrationResult = {
  from: number;
  to: number;
  applied: number[];
  snapshot: string | undefined;
};

function hasTable(db: Database, name: string): boolean {
  return db.query<{ one: number }, [string]>(
    "SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name) !== null;
}

function userVersion(db: Database): number {
  return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
}

function metaVersion(db: Database): number {
  if (!hasTable(db, "schema_meta")) return 0;
  const raw = db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key = 'version'").get()?.value;
  const parsed = raw === undefined ? 0 : Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

/** The higher of schema_meta.version and PRAGMA user_version. */
export function storedSchemaVersion(db: Database): number {
  return Math.max(userVersion(db), metaVersion(db));
}

function isEmpty(db: Database): boolean {
  return db.query<{ n: number }, []>(
    "SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
  ).get()?.n === 0;
}

function isPersistent(dbPath: string): boolean {
  return dbPath !== "" && dbPath !== ":memory:" && !dbPath.startsWith("file:");
}

function pendingMigrations(stored: number): Migration[] {
  return MIGRATIONS.filter((migration) =>
    migration.version > stored || (migration.version === BASELINE_VERSION && stored <= BASELINE_VERSION));
}

export function defaultBackupsDir(dbPath: string): string {
  return path.join(path.dirname(path.resolve(dbPath)), "backups");
}

/** A filesystem-safe UTC timestamp, sortable as text. */
export function fileTimestamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/** Create a private directory (0700) or tighten an existing one. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/**
 * A consistent copy of an open database with VACUUM INTO. Safe while other
 * connections write (WAL), and the copy has no -wal file to carry along.
 */
export function vacuumInto(db: Database, target: string): void {
  if (existsSync(target)) throw new Error(`refusing to overwrite ${target}`);
  db.prepare("VACUUM INTO ?").run(target);
  chmodSync(target, 0o600);
}

export type SnapshotInfo = { file: string; path: string; bytes: number; modifiedAt: string };

/** Pre-migration snapshots, newest first. */
export function listSnapshots(backupsDir: string): SnapshotInfo[] {
  if (!existsSync(backupsDir)) return [];
  return readdirSync(backupsDir)
    .filter((file) => /^pre-migrate-v\d+-to-v\d+-.+\.db$/.test(file))
    .map((file) => {
      const full = path.join(backupsDir, file);
      const stat = statSync(full);
      return { file, path: full, bytes: stat.size, modifiedAt: stat.mtime.toISOString() };
    })
    .sort((a, b) => b.file.localeCompare(a.file) || b.modifiedAt.localeCompare(a.modifiedAt));
}

function pruneSnapshots(backupsDir: string, keep: number): void {
  for (const old of listSnapshots(backupsDir).slice(keep)) {
    try {
      unlinkSync(old.path);
    } catch (error) {
      log.warn("schema_snapshot_prune_failed", { path: old.path, error: errorMessage(error) });
    }
  }
}

function snapshotAllowedToFail(opts: MigrateOptions): boolean {
  if (opts.allowWithoutSnapshot) return true;
  const { SCHEMA_MIGRATE_WITHOUT_SNAPSHOT: raw } = process.env;
  return ["1", "true", "yes", "on"].includes((raw ?? "").toLowerCase());
}

function writeSnapshot(db: Database, backupsDir: string, from: number, opts: MigrateOptions): string | undefined {
  const target = path.join(backupsDir, `pre-migrate-v${from}-to-v${SCHEMA_VERSION}-${fileTimestamp()}.db`);
  try {
    ensurePrivateDir(backupsDir);
    vacuumInto(db, target);
    return target;
  } catch (error) {
    if (existsSync(target)) {
      try {
        unlinkSync(target);
      } catch {
        // Best effort: a partial snapshot is not used.
      }
    }
    if (!snapshotAllowedToFail(opts)) {
      throw new Error(
        `cannot snapshot the database before migrating schema ${from} to ${SCHEMA_VERSION} (${errorMessage(error)}); ` +
        "free space or fix permissions on DATA_DIR/backups, or set SCHEMA_MIGRATE_WITHOUT_SNAPSHOT=true to migrate without one",
      );
    }
    log.warn("schema_snapshot_skipped", { from, to: SCHEMA_VERSION, error: errorMessage(error) });
    return undefined;
  }
}

/**
 * Bring an open database to SCHEMA_VERSION. `baseSchema` holds the CREATE ...
 * IF NOT EXISTS statements of the current schema; it runs only after the
 * version check, so a newer database is left exactly as it was.
 */
export function migrateDatabase(
  db: Database,
  dbPath: string,
  baseSchema: string,
  opts: MigrateOptions = {},
): MigrationResult {
  const backupsDir = opts.backupsDir ?? defaultBackupsDir(dbPath);
  const from = storedSchemaVersion(db);
  if (from > SCHEMA_VERSION) {
    const latest = isPersistent(dbPath) ? listSnapshots(backupsDir)[0]?.path : undefined;
    throw new SchemaTooNewError(from, SCHEMA_VERSION, latest);
  }
  const fresh = isEmpty(db);
  let snapshot: string | undefined;
  if (!fresh && isPersistent(dbPath) && pendingMigrations(from).length > 0) {
    snapshot = writeSnapshot(db, backupsDir, from, opts);
  }

  db.run(baseSchema);
  db.run(VERSIONING_SCHEMA);

  const applied = db.transaction(() => {
    // Another process may have migrated between the check above and this lock.
    const current = storedSchemaVersion(db);
    if (current > SCHEMA_VERSION) throw new SchemaTooNewError(current, SCHEMA_VERSION, undefined);
    const pending = pendingMigrations(current);
    const record = db.prepare(
      `INSERT INTO schema_migrations (version, name, applied_at, app_version) VALUES (?, ?, ?, ?)
       ON CONFLICT(version) DO UPDATE SET name = excluded.name, applied_at = excluded.applied_at,
         app_version = excluded.app_version`,
    );
    const now = new Date().toISOString();
    for (const migration of pending) {
      migration.up(db);
      record.run(migration.version, migration.name, now, appVersion());
    }
    if (metaVersion(db) !== SCHEMA_VERSION) {
      db.prepare(
        `INSERT INTO schema_meta (key, value) VALUES ('version', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ).run(String(SCHEMA_VERSION));
    }
    if (userVersion(db) !== SCHEMA_VERSION) db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    return pending.map((migration) => migration.version);
  }).immediate();

  if (applied.length > 0 && !fresh) {
    log.info("schema_migrated", {
      from, to: SCHEMA_VERSION, applied, ...(snapshot ? { snapshot } : {}),
    });
  }
  if (snapshot) pruneSnapshots(backupsDir, SNAPSHOT_KEEP);
  const result = { from, to: SCHEMA_VERSION, applied, snapshot };
  if (applied.length > 0) opts.onMigrated?.(result);
  return result;
}

export type SchemaStatus = {
  path: string;
  exists: boolean;
  /** schema_meta.version / PRAGMA user_version as found, without migrating. */
  stored: number | null;
  metaVersion: number | null;
  userVersion: number | null;
  supported: number;
  state: "missing" | "unreadable" | "current" | "migrates on next start" | "newer than this build";
  migrations: Array<{ version: number; name: string; applied_at: string; app_version: string }>;
  snapshots: SnapshotInfo[];
  integrity?: string[];
  error?: string;
};

/** Read-only look at a database file: version, migration history, snapshots, optional integrity check. */
export function inspectSchema(dbPath: string, opts: { backupsDir?: string; integrity?: boolean } = {}): SchemaStatus {
  const backupsDir = opts.backupsDir ?? defaultBackupsDir(dbPath);
  const base = { path: dbPath, supported: SCHEMA_VERSION, snapshots: listSnapshots(backupsDir) };
  if (!existsSync(dbPath)) {
    return { ...base, exists: false, stored: null, metaVersion: null, userVersion: null, state: "missing", migrations: [] };
  }
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, strict: true });
    db.run("PRAGMA busy_timeout = 5000");
    const meta = metaVersion(db);
    const user = userVersion(db);
    const stored = Math.max(meta, user);
    const migrations = hasTable(db, "schema_migrations")
      ? db.query<{ version: number; name: string; applied_at: string; app_version: string }, []>(
        "SELECT version, name, applied_at, app_version FROM schema_migrations ORDER BY version",
      ).all()
      : [];
    const integrity = opts.integrity
      ? db.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all().map((row) => row.integrity_check)
      : undefined;
    return {
      ...base,
      exists: true,
      stored,
      metaVersion: meta,
      userVersion: user,
      state: stored > SCHEMA_VERSION ? "newer than this build"
        : stored < SCHEMA_VERSION ? "migrates on next start" : "current",
      migrations,
      ...(integrity ? { integrity } : {}),
    };
  } catch (error) {
    return {
      ...base, exists: true, stored: null, metaVersion: null, userVersion: null, state: "unreadable",
      migrations: [], error: errorMessage(error),
    };
  } finally {
    db?.close();
  }
}
