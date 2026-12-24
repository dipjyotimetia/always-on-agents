import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { errorMessage } from "../util/errors.js";

/**
 * The schema this build creates (see SCHEMA in ./db.ts), stored in the database
 * header as `PRAGMA user_version`. A database with any other version is refused
 * before anything in it is changed: there are no migrations. Raise it with every
 * change to the schema.
 */
export const SCHEMA_VERSION = 6;

export class SchemaMismatchError extends Error {
  readonly stored: number;
  readonly supported = SCHEMA_VERSION;

  constructor(stored: number) {
    super(
      `database schema ${stored} does not match this build (${SCHEMA_VERSION}); ` +
        "run the build that wrote it, or start with an empty DATA_DIR",
    );
    this.name = "SchemaMismatchError";
    this.stored = stored;
  }
}

/** SQLite cannot make sense of the file, so only a backup helps. */
export function isDamaged(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    /^SQLITE_(NOTADB|CORRUPT)/.test(error.code)
  );
}

export function storedSchemaVersion(db: Database): number {
  return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
}

/** True for a database nothing has been written to; throws when it holds another schema. */
export function needsSchema(db: Database): boolean {
  const stored = storedSchemaVersion(db);
  if (stored === SCHEMA_VERSION) return false;
  const objects = db.query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master").get()?.n;
  if (stored === 0 && objects === 0) return true;
  throw new SchemaMismatchError(stored);
}

export type SchemaStatus = {
  path: string;
  exists: boolean;
  stored: number | null;
  supported: number;
  state: "missing" | "unreadable" | "current" | "does not match this build";
  integrity?: string[];
  error?: string;
  /** False when the file may be fine and only cannot be opened: another owner, a full disk. */
  damaged?: boolean;
};

/** Read-only look at a database file: version and optional integrity check. */
export function inspectSchema(dbPath: string, opts: { integrity?: boolean } = {}): SchemaStatus {
  const base = { path: dbPath, supported: SCHEMA_VERSION };
  if (!existsSync(dbPath)) return { ...base, exists: false, stored: null, state: "missing" };
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true, strict: true });
    db.run("PRAGMA busy_timeout = 5000");
    const stored = storedSchemaVersion(db);
    const integrity = opts.integrity
      ? db
          .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
          .all()
          .map((row) => row.integrity_check)
      : undefined;
    return {
      ...base,
      exists: true,
      stored,
      state: stored === SCHEMA_VERSION ? "current" : "does not match this build",
      ...(integrity ? { integrity } : {}),
    };
  } catch (error) {
    return {
      ...base,
      exists: true,
      stored: null,
      state: "unreadable",
      error: errorMessage(error),
      damaged: isDamaged(error),
    };
  } finally {
    db?.close();
  }
}
