import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { open as openFile } from "node:fs/promises";
import path from "node:path";
import type { Config } from "../../core/config.js";
import { storedSchemaVersion } from "../../core/schema-version.js";
import { BackupError } from "./format.js";

/** A filesystem-safe UTC timestamp, sortable as text. */
export function fileTimestamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/** Create a private directory (0700) or tighten an existing one. */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

export function defaultArchivePath(config: Pick<Config, "backupsDir">, now = new Date()): string {
  return path.join(config.backupsDir, `backup-${fileTimestamp(now)}.npbak`);
}

/** Archives written to the default folder, newest first. */
export function listArchives(config: Pick<Config, "backupsDir">): string[] {
  if (!existsSync(config.backupsDir)) return [];
  return readdirSync(config.backupsDir)
    .filter((file) => /^backup-.+\.npbak$/.test(file))
    .sort()
    .reverse()
    .map((file) => path.join(config.backupsDir, file));
}

export async function writeEntryFile(file: string, mode: number, data: AsyncIterable<Buffer>): Promise<void> {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const handle = await openFile(file, "wx", mode);
  try {
    for await (const piece of data) await handle.write(piece);
  } finally {
    await handle.close();
  }
  chmodSync(file, mode);
}

/** Throws when SQLite finds damage in the database. */
export function assertIntact(db: Database, what: string): void {
  const problems = db
    .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
    .all()
    .map((row) => row.integrity_check);
  if (problems.join() !== "ok")
    throw new BackupError(`${what} failed integrity_check: ${problems.slice(0, 5).join("; ")}`);
}

/** Check a database file taken from an archive. Returns its schema version. */
export function checkDatabase(dbFile: string): number {
  const db = new Database(dbFile, { readonly: true, strict: true });
  try {
    assertIntact(db, "database");
    return storedSchemaVersion(db);
  } finally {
    db.close();
  }
}
