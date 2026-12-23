import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { trustFilesOf } from "../policy/untrusted-files.js";

export function setStopped(config: Config, stop: boolean, actor: string) {
  if (stop) writeFileSync(config.stopPath, `stopped by ${actor} at ${new Date().toISOString()}\n`);
  else if (existsSync(config.stopPath)) unlinkSync(config.stopPath);
  return stop ? { stop, path: config.stopPath } : { stop };
}

/** Clears the untrusted mark of a session and of the files it wrote, once the operator has checked it. */
export function clearTaint(db: Db, key: string): boolean {
  const files = trustFilesOf(db, key);
  return db.query("UPDATE sessions SET tainted = 0 WHERE session_key = ?").run(key).changes > 0 || files;
}
