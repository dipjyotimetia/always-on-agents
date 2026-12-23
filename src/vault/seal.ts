import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { openString, sealString } from "../core/sealed-file.js";
import { log } from "../ops/log.js";
import { errorMessage } from "../util/errors.js";

/**
 * Seals single database columns with the vault key, for credentials the runtime
 * keeps outside the vault table (MCP server secrets and OAuth tokens). The key
 * belongs to a data directory, as the database does, so it is bound to the
 * database handle once and every store function can keep taking only `db`.
 *
 * A value's context (table, row, field) is authenticated, so it cannot be moved
 * to another row.
 */
const configs = new WeakMap<Db, Config>();

export function bindSealing(db: Db, config: Config): void {
  configs.set(db, config);
}

export function sealText(db: Db, context: string, plain: string): string {
  if (!plain) return plain;
  const config = configs.get(db);
  if (!config) throw new Error("this database has no key bound to it, so a credential cannot be stored");
  return sealString(config, context, plain);
}

/** The plain value, or "" when it is not sealed or cannot be opened (another key), which reads as not set. */
export function openText(db: Db, context: string, stored: string): string {
  if (!stored) return "";
  try {
    const config = configs.get(db);
    if (!config) throw new Error("no key is bound to this database");
    return openString(config, context, stored);
  } catch (error) {
    log.warn("seal.open_failed", { context: context.split(":").at(-1), error: errorMessage(error) });
    return "";
  }
}
