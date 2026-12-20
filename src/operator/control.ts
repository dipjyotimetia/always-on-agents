import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";

export function setStopped(config: Config, stop: boolean, actor: string) {
  if (stop) writeFileSync(config.stopPath, `stopped by ${actor} at ${new Date().toISOString()}\n`);
  else if (existsSync(config.stopPath)) unlinkSync(config.stopPath);
  return stop ? { stop, path: config.stopPath } : { stop };
}

export function clearTaint(db: Db, key: string): boolean {
  return db.prepare("UPDATE sessions SET tainted = 0 WHERE session_key = ?").run(key).changes > 0;
}
