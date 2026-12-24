import type { Db } from "../core/db.js";

/** Small values that chat adapters and connectors keep over a restart, in schema_meta. */

export function readKept(db: Db, key: string): string | undefined {
  return db.query<{ value: string }, [string]>("SELECT value FROM schema_meta WHERE key = ?").get(key)?.value;
}

export function keep(db: Db, key: string, value: string): void {
  db.query(
    "INSERT INTO schema_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

/** What is kept under PREFIX, by the rest of the key. */
export function keptUnder(db: Db, prefix: string): Map<string, string> {
  const rows = db
    .query<{ key: string; value: string }, [string]>(
      "SELECT key, value FROM schema_meta WHERE substr(key, 1, length(?1)) = ?1 ORDER BY key",
    )
    .all(prefix);
  return new Map(rows.map(({ key, value }) => [key.slice(prefix.length), value]));
}

export function forgetUnder(db: Db, prefix: string): void {
  db.query("DELETE FROM schema_meta WHERE substr(key, 1, length(?1)) = ?1").run(prefix);
}

export function forget(db: Db, key: string): void {
  db.query("DELETE FROM schema_meta WHERE key = ?").run(key);
}
