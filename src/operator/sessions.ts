import { createHash, randomBytes } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { makeSecretsDir } from "../core/sealed-file.js";
import { log } from "../ops/log.js";
import { secretsEqual } from "../util/secrets-equal.js";

export const PASSWORD_FILE = "operator.argon2";
export const SESSION_SECONDS = 24 * 60 * 60;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

export function verifier(config: Config): string | undefined {
  try {
    const hash = readFileSync(path.join(config.secretsDir, PASSWORD_FILE), "utf8");
    if (!hash.startsWith("$argon2id$")) throw new Error("Invalid operator verifier. Run auth reset-password.");
    return hash;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

export async function setPassword(
  db: Db,
  config: Config,
  action: "setup" | "change-password" | "reset-password",
  password: string,
  current?: string,
): Promise<void> {
  const before = action === "reset-password" ? undefined : verifier(config);
  if (action === "setup" && before) throw new Error("Password already configured. Use auth change-password.");
  if (action === "change-password" && (!before || !current || !(await Bun.password.verify(current, before)))) {
    throw new Error("Current password was not accepted.");
  }
  if (Array.from(password).length < 15 || Buffer.byteLength(password) > 1024 || !password.trim()) {
    throw new Error("Use at least 15 characters and at most 1024 bytes.");
  }
  const hash = await Bun.password.hash(password, { algorithm: "argon2id", memoryCost: 65536, timeCost: 3 });
  db.transaction(() => {
    if (action !== "reset-password" && verifier(config) !== before) throw new Error("Password changed. Retry.");
    const file = path.join(config.secretsDir, PASSWORD_FILE);
    makeSecretsDir(config);
    const temp = file + "." + randomBytes(12).toString("hex");
    writeFileSync(temp, hash, { flag: "wx", mode: 0o600 });
    renameSync(temp, file);
    db.run("DELETE FROM operator_sessions");
  }).immediate();
  log.info("operator_password_updated", { action });
}

// Bind sessions to the exact verifier so even a crash between rename and commit invalidates old logins.
export async function login(db: Db, config: Config, password: string, cli: boolean) {
  const hash = verifier(config);
  const accepted = hash
    ? await Bun.password.verify(password, hash)
    : !cli && secretsEqual(password, config.approvalSecret);
  if (!accepted) return undefined;
  return db
    .transaction(() => {
      if (verifier(config) !== hash) return undefined;
      const token = randomBytes(32).toString("hex");
      const expiresAt = Date.now() + SESSION_SECONDS * 1000;
      db.run("DELETE FROM operator_sessions WHERE expires_at <= ?", [Date.now()]);
      db.run("INSERT INTO operator_sessions (digest, credential, client, expires_at) VALUES (?, ?, ?, ?)", [
        digest(token),
        digest(hash ?? config.approvalSecret),
        cli ? "cli" : "browser",
        expiresAt,
      ]);
      return { token, expiresAt };
    })
    .immediate();
}

export function session(db: Db, config: Config, token: string, cli: boolean) {
  const row = db
    .query<{ credential: string; expires_at: number }, [string, string, number]>(
      "SELECT credential, expires_at FROM operator_sessions WHERE digest = ? AND client = ? AND expires_at > ?",
    )
    .get(digest(token), cli ? "cli" : "browser", Date.now());
  if (!row) return undefined;
  const hash = verifier(config);
  if (row.credential !== digest(hash ?? config.approvalSecret)) return undefined;
  return { via: hash ? ("password" as const) : ("secret" as const), expiresAt: row.expires_at };
}

export function revoke(db: Db, token?: string): void {
  if (token) db.run("DELETE FROM operator_sessions WHERE digest = ?", [digest(token)]);
  else db.run("DELETE FROM operator_sessions");
  log.info(token ? "operator_logout" : "operator_revoke_all");
}
