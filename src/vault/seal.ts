import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { log } from "../ops/log.js";
import { errorMessage } from "../util/errors.js";
import { loadVaultKey, open, seal } from "./store.js";

/**
 * Seals single database columns with the vault key, for credentials the runtime
 * keeps outside the vault table (MCP server secrets and OAuth tokens). The key
 * belongs to a data directory, as the database does, so it is bound to the
 * database handle once and every store function can keep taking only `db`.
 *
 * A sealed value reads `sealed:v1:<key id>:<nonce>:<tag>:<ciphertext>`. Its
 * context (table, row, field) is authenticated, so a value cannot be moved to
 * another row. Values from before sealing are plain text and still open.
 */
const PREFIX = "sealed:v1:";
const configs = new WeakMap<Db, Config>();

export function bindSealing(db: Db, config: Config): void {
  configs.set(db, config);
}

export function isSealed(value: string): boolean {
  return value.startsWith(PREFIX);
}

export function sealText(db: Db, context: string, plain: string): string {
  if (!plain) return plain;
  const config = configs.get(db);
  if (!config) throw new Error("this database has no key bound to it, so a credential cannot be stored");
  const { key, keyId } = loadVaultKey(config, true);
  const sealed = seal(key, Buffer.from(context, "utf8"), plain);
  return `${PREFIX}${keyId}:${sealed.nonce}:${sealed.tag}:${sealed.ciphertext}`;
}

/** The plain value, or "" when it cannot be opened (another key), which reads as not set. */
export function openText(db: Db, context: string, stored: string): string {
  if (!isSealed(stored)) return stored;
  const [keyId = "", nonce = "", tag = "", ciphertext = ""] = stored.slice(PREFIX.length).split(":");
  try {
    const config = configs.get(db);
    if (!config) throw new Error("no key is bound to this database");
    const current = loadVaultKey(config, false);
    if (current.keyId !== keyId) throw new Error("sealed with a different key");
    return open(current.key, Buffer.from(context, "utf8"), { nonce, tag, ciphertext });
  } catch (error) {
    log.warn("seal.open_failed", { context: context.split(":").at(-1), error: errorMessage(error) });
    return "";
  }
}
