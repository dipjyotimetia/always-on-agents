import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { withTransaction, type Db } from "../core/db.js";

const NAME = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_SECRET_BYTES = 8_192;

export type VaultKind = "secret" | "note";
export type VaultStatus = "active" | "retired" | "replaced";

export type VaultInfo = {
  name: string;
  kind: VaultKind;
  label: string;
  version: number;
  status: VaultStatus;
  expiresAt: string | null;
  createdAt: string;
  /** Hash prefix of the key that sealed this version. Not the key. */
  keyId: string;
};

type Row = {
  id: number;
  inbox_id: string;
  name: string;
  kind: VaultKind;
  label: string;
  version: number;
  status: VaultStatus;
  ciphertext: string;
  nonce: string;
  tag: string;
  key_id: string;
  expires_at: string | null;
  created_at: string;
};

export class VaultError extends Error {
  readonly code: "invalid" | "not_found" | "sealed";

  constructor(code: "invalid" | "not_found" | "sealed", message: string) {
    super(message);
    this.name = "VaultError";
    this.code = code;
  }
}

export function vaultKeyPath(config: Pick<Config, "dataDir">): string {
  return path.join(config.dataDir, "vault.key");
}

/** Latest version of each name. Ciphertext is never included. */
export function listVault(db: Db, inboxId = "default"): VaultInfo[] {
  const rows = db
    .prepare<Row, [string]>(
      `SELECT id, inbox_id, name, kind, label, version, status, '' AS ciphertext, '' AS nonce, '' AS tag,
            key_id, expires_at, created_at
     FROM vault_entries v
     WHERE inbox_id = ?
       AND version = (
         SELECT MAX(version) FROM vault_entries
         WHERE inbox_id = v.inbox_id AND name = v.name
       )
     ORDER BY name`,
    )
    .all(inboxId);
  return rows.map(toInfo);
}

export function putVault(
  db: Db,
  config: Config,
  input: {
    name: string;
    kind: string;
    label: string;
    secret: string;
    inboxId?: string;
    expiresAt?: string;
  },
): VaultInfo {
  const inboxId = input.inboxId ?? "default";
  const name = vaultName(input.name);
  const kind = vaultKind(input.kind);
  const label = input.label.trim();
  if (!label || label.length > 200) throw new VaultError("invalid", "label must be 1 to 200 characters");
  const secret = input.secret;
  if (!secret || Buffer.byteLength(secret) > MAX_SECRET_BYTES) {
    throw new VaultError("invalid", "secret must be 1 to 8192 bytes");
  }
  const expiresAt = input.expiresAt;
  if (expiresAt !== undefined && Number.isNaN(Date.parse(expiresAt))) {
    throw new VaultError("invalid", "expiresAt must be an ISO timestamp");
  }
  const key = loadVaultKey(config, true);
  return withTransaction(db, () => {
    const latest = latestRow(db, inboxId, name);
    const version = (latest?.version ?? 0) + 1;
    if (latest && latest.status === "active") {
      db.prepare(`UPDATE vault_entries SET status = 'replaced' WHERE id = ?`).run(latest.id);
    }
    const sealed = seal(key.key, aad(inboxId, name, version, kind), secret);
    db.prepare(
      `INSERT INTO vault_entries
        (inbox_id, name, kind, label, version, status, ciphertext, nonce, tag, key_id, expires_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
    ).run(
      inboxId,
      name,
      kind,
      label,
      version,
      sealed.ciphertext,
      sealed.nonce,
      sealed.tag,
      key.keyId,
      expiresAt ?? null,
    );
    const stored = latestRow(db, inboxId, name);
    if (!stored) throw new VaultError("invalid", "vault entry was not stored");
    return toInfo(stored);
  });
}

export function retireVault(db: Db, name: string, inboxId = "default"): VaultInfo {
  const valid = vaultName(name);
  return withTransaction(db, () => {
    const latest = latestRow(db, inboxId, valid);
    if (!latest) throw new VaultError("not_found", `unknown vault entry: ${valid}`);
    if (latest.status !== "retired") {
      db.prepare(`UPDATE vault_entries SET status = 'retired' WHERE id = ?`).run(latest.id);
    }
    const stored = latestRow(db, inboxId, valid);
    if (!stored) throw new VaultError("not_found", `unknown vault entry: ${valid}`);
    return toInfo(stored);
  });
}

/**
 * Open one active entry. `kind` limits what a caller may receive: the secret
 * broker asks only for credentials. The plaintext is the return value and is
 * not logged.
 */
export function revealVault(
  db: Db,
  config: Config,
  name: string,
  opts: {
    inboxId?: string;
    kind?: VaultKind;
  } = {},
): string {
  const inboxId = opts.inboxId ?? "default";
  const valid = vaultName(name);
  const row = latestRow(db, inboxId, valid);
  if (row?.status !== "active") throw new VaultError("not_found", `unknown vault entry: ${valid}`);
  if (opts.kind && row.kind !== opts.kind) {
    throw new VaultError("invalid", `vault entry ${valid} is a ${row.kind}, not a ${opts.kind}`);
  }
  if (row.expires_at && Date.parse(row.expires_at) <= Date.now()) {
    throw new VaultError("not_found", `vault entry ${valid} has expired`);
  }
  const key = loadVaultKey(config, false);
  if (key.keyId !== row.key_id) {
    throw new VaultError("sealed", `vault entry ${valid} was sealed with a different key`);
  }
  try {
    return open(key.key, aad(inboxId, valid, row.version, row.kind), row);
  } catch {
    throw new VaultError("sealed", `vault entry ${valid} cannot be opened`);
  }
}

function latestRow(db: Db, inboxId: string, name: string): Row | undefined {
  return (
    db
      .prepare<Row, [string, string]>(
        `SELECT * FROM vault_entries WHERE inbox_id = ? AND name = ? ORDER BY version DESC LIMIT 1`,
      )
      .get(inboxId, name) ?? undefined
  );
}

function toInfo(row: Row): VaultInfo {
  return {
    name: row.name,
    kind: row.kind,
    label: row.label,
    version: row.version,
    status: row.status,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    keyId: row.key_id,
  };
}

function vaultName(name: string): string {
  if (!NAME.test(name)) throw new VaultError("invalid", "vault name must be lowercase letters, digits, _ and -");
  return name;
}

function vaultKind(kind: string): VaultKind {
  if (kind === "secret" || kind === "note") return kind;
  throw new VaultError("invalid", "vault kind must be secret or note");
}

function aad(inboxId: string, name: string, version: number, kind: string): Buffer {
  return Buffer.from(`${inboxId}\0${name}\0${version}\0${kind}`, "utf8");
}

export function seal(
  key: Buffer,
  aadBytes: Buffer,
  plaintext: string,
): { ciphertext: string; nonce: string; tag: string } {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aadBytes);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

export function open(key: Buffer, aadBytes: Buffer, row: Pick<Row, "nonce" | "tag" | "ciphertext">): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(row.nonce, "base64"));
  decipher.setAAD(aadBytes);
  decipher.setAuthTag(Buffer.from(row.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(row.ciphertext, "base64")), decipher.final()]);
  return plain.toString("utf8");
}

export function loadVaultKey(config: Config, create: boolean): { key: Buffer; keyId: string } {
  if (config.vaultKey) return keyFromHex(config.vaultKey);
  const file = vaultKeyPath(config);
  if (!existsSync(file)) {
    if (!create) throw new VaultError("sealed", "vault key not found; set VAULT_KEY or put an entry first");
    const hex = randomBytes(32).toString("hex");
    writeFileSync(file, `${hex}\n`, { mode: 0o600 });
    chmodSync(file, 0o600);
    return keyFromHex(hex);
  }
  const hex = readFileSync(file, "utf8").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new VaultError("sealed", "vault key file is not 64 hex characters");
  return keyFromHex(hex);
}

export type VaultKeyCheck = {
  /** Where the key comes from: VAULT_KEY, DATA_DIR/vault.key, or nowhere yet. */
  source: "VAULT_KEY" | "DATA_DIR/vault.key" | "none";
  keyId: string | null;
  /** Active entries, all inboxes. */
  active: number;
  /** Active entries sealed with the available key. */
  openable: number;
  error?: string;
};

/** Can the available key open the active vault entries? Compares key ids; decrypts nothing. */
export function checkVaultKey(db: Db, config: Config): VaultKeyCheck {
  const source = config.vaultKey ? "VAULT_KEY" : existsSync(vaultKeyPath(config)) ? "DATA_DIR/vault.key" : "none";
  const rows = db
    .query<{ key_id: string; n: number }, []>(
      "SELECT key_id, count(*) AS n FROM vault_entries WHERE status = 'active' GROUP BY key_id",
    )
    .all();
  const active = rows.reduce((sum, row) => sum + row.n, 0);
  if (source === "none") return { source, keyId: null, active, openable: 0 };
  try {
    const { keyId } = loadVaultKey(config, false);
    const openable = rows.filter((row) => row.key_id === keyId).reduce((sum, row) => sum + row.n, 0);
    return { source, keyId, active, openable };
  } catch (error) {
    return { source, keyId: null, active, openable: 0, error: error instanceof Error ? error.message : String(error) };
  }
}

function keyFromHex(hex: string): { key: Buffer; keyId: string } {
  const key = Buffer.from(hex, "hex");
  const keyId = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return { key, keyId };
}
