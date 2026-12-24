import { createHash } from "node:crypto";
import { type JsonObject, isRecord, numberField, parseJson, stringField } from "../../util/json.js";

/*
 * Archive layout (all integers big-endian):
 *
 *   "NPBACK1\n"                    8-byte magic
 *   u32 header length, header JSON  plaintext: format, compression, and when
 *                                   encrypted the scrypt and cipher parameters
 *   body                            gzip of the container below; when encrypted,
 *                                   that gzip stream cut into AES-256-GCM frames:
 *                                   u32 plaintext length, u8 final flag,
 *                                   ciphertext, 16-byte tag. Nonce = 8-byte random
 *                                   prefix + u32 frame counter. AAD = SHA-256 of
 *                                   the magic and header, the counter and the flag,
 *                                   so frames cannot be reordered, dropped or cut
 *                                   short and the header cannot be edited.
 *
 * Container: file entries of u8 'F', u16 path length, UTF-8 path, u32 mode,
 * u64 size, data; then one 'E' byte. The last file is manifest.json, with the
 * size and SHA-256 of every other entry, so a backup streams in one pass and a
 * restore checks everything before it touches DATA_DIR.
 */

export const MAGIC = Buffer.from("NPBACK1\n", "ascii");

export const FORMAT = 1;

export const MANIFEST = "manifest.json";

export const CHUNK = 1024 * 1024;

export const MAX_HEADER_BYTES = 64 * 1024;

export const MAX_PATH_BYTES = 4096;

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

type KdfParams = { name: "scrypt"; N: number; r: number; p: number; salt: string; check: string };

type CipherParams = { name: "aes-256-gcm"; chunkSize: number; noncePrefix: string };

export type Header = {
  format: number;
  compression: "gzip";
  encrypted: boolean;
  kdf?: KdfParams;
  cipher?: CipherParams;
};

export type ManifestFile = {
  path: string;
  size: number;
  sha256: string;
  /** When the file was last changed, in ms: recalled notes carry that date. Archives before 0.2.2 have none. */
  modified?: number;
};

export type BackupCounts = {
  pendingEvents: number;
  runningEvents: number;
  pendingApprovals: number;
  queuedOutbox: number;
  sendingOutbox: number;
  activeTimers: number;
  vaultEntries: number;
};

export type Manifest = {
  format: number;
  createdAt: string;
  appVersion: string;
  schemaVersion: number;
  instanceId: string | null;
  encrypted: boolean;
  /** included: DATA_DIR/secrets/vault.key is in the archive. env: the key came from VAULT_KEY and must be supplied on restore. */
  vaultKey: "included" | "excluded" | "env" | "none";
  workspace: boolean;
  files: ManifestFile[];
  excluded: Array<{ path: string; reason: string }>;
  counts: BackupCounts;
};

export function encodeHeader(header: Header): { bytes: Buffer; digest: Buffer } {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.length, 0);
  const bytes = Buffer.concat([MAGIC, length, json]);
  return { bytes, digest: createHash("sha256").update(bytes).digest() };
}

function intIn(record: JsonObject, key: string, min: number, max: number): number {
  const value = numberField(record, key);
  if (value === undefined || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new BackupError(`archive header has an invalid ${key}`);
  }
  return value;
}

export function parseHeader(raw: unknown): Header {
  if (!isRecord(raw)) throw new BackupError("archive header is not an object");
  const format = intIn(raw, "format", 1, 1_000_000);
  if (format > FORMAT)
    throw new BackupError(`archive format ${format} is newer than this build reads (${FORMAT}); upgrade first`);
  if (stringField(raw, "compression") !== "gzip") throw new BackupError("archive uses an unknown compression");
  const { encrypted, kdf, cipher } = raw;
  if (typeof encrypted !== "boolean") throw new BackupError("archive header is missing 'encrypted'");
  if (!encrypted) return { format, compression: "gzip", encrypted };
  if (!isRecord(kdf) || !isRecord(cipher)) throw new BackupError("encrypted archive header is incomplete");
  if (stringField(kdf, "name") !== "scrypt" || stringField(cipher, "name") !== "aes-256-gcm") {
    throw new BackupError("archive uses an unknown key derivation or cipher");
  }
  const N = intIn(kdf, "N", 2 ** 14, 2 ** 20);
  if ((N & (N - 1)) !== 0) throw new BackupError("archive header has an invalid N");
  const salt = stringField(kdf, "salt");
  const check = stringField(kdf, "check");
  const noncePrefix = stringField(cipher, "noncePrefix");
  if (!salt || !check || !noncePrefix || Buffer.from(noncePrefix, "base64").length !== 8) {
    throw new BackupError("encrypted archive header is incomplete");
  }
  return {
    format,
    compression: "gzip",
    encrypted,
    kdf: { name: "scrypt", N, r: intIn(kdf, "r", 1, 32), p: intIn(kdf, "p", 1, 16), salt, check },
    cipher: { name: "aes-256-gcm", chunkSize: intIn(cipher, "chunkSize", 1024, 16 * CHUNK), noncePrefix },
  };
}

export const END = Buffer.from("E", "ascii");

export function entryHead(type: "F", entryPath: string, mode: number, size: number): Buffer {
  const name = Buffer.from(entryPath, "utf8");
  if (name.length > MAX_PATH_BYTES) throw new BackupError(`path too long for the archive: ${entryPath}`);
  const head = Buffer.alloc(1 + 2 + name.length + 4 + 8);
  let at = head.writeUInt8(type.charCodeAt(0), 0);
  at = head.writeUInt16BE(name.length, at);
  at += name.copy(head, at);
  at = head.writeUInt32BE(mode & 0o777, at);
  head.writeBigUInt64BE(BigInt(size), at);
  return head;
}

/** The only entry an archive may have under secrets/: what else is there belongs to one installation. */
export const VAULT_KEY_ENTRY = "data/secrets/vault.key";

/**
 * Reject anything that is not a plain relative path inside data/ or workspace/
 * (or the manifest): absolute paths, backslashes, NUL, empty, "." and ".."
 * segments, and DATA_DIR files a restore must never write.
 */
export function assertSafeEntryPath(entryPath: string): void {
  const bad = (why: string) => new BackupError(`archive entry ${JSON.stringify(entryPath)} rejected: ${why}`);
  if (entryPath === MANIFEST) return;
  if (!entryPath || entryPath.includes("\0") || entryPath.includes("\\")) throw bad("invalid characters");
  if (entryPath.startsWith("/") || /^[A-Za-z]:/.test(entryPath)) throw bad("absolute path");
  const parts = entryPath.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) throw bad("path traversal");
  const [root, first] = parts;
  if (parts.length < 2 || (root !== "data" && root !== "workspace")) throw bad("outside data/ and workspace/");
  if (
    root === "data" &&
    ((first?.toLowerCase() === "secrets" && entryPath !== VAULT_KEY_ENTRY) ||
      first === "backups" ||
      first === "STOP" ||
      first?.startsWith(".restore-"))
  ) {
    throw bad("reserved DATA_DIR path");
  }
}

export function parseManifest(text: string): Manifest {
  let raw: unknown;
  try {
    raw = parseJson(text);
  } catch {
    throw new BackupError("archive manifest is not valid JSON");
  }
  if (!isRecord(raw)) throw new BackupError("archive manifest is not an object");
  const { files, excluded, counts, encrypted, workspace, vaultKey, instanceId } = raw;
  const format = numberField(raw, "format");
  const schemaVersion = numberField(raw, "schemaVersion");
  const createdAt = stringField(raw, "createdAt");
  if (format === undefined || schemaVersion === undefined || !Number.isSafeInteger(schemaVersion) || !createdAt) {
    throw new BackupError("archive manifest is incomplete");
  }
  if (format > FORMAT) throw new BackupError(`archive manifest format ${format} is newer than this build reads`);
  if (!Array.isArray(files) || typeof encrypted !== "boolean" || typeof workspace !== "boolean") {
    throw new BackupError("archive manifest is incomplete");
  }
  const parsedFiles: ManifestFile[] = files.map((item) => {
    if (!isRecord(item)) throw new BackupError("archive manifest lists a bad file");
    const filePath = stringField(item, "path");
    const size = numberField(item, "size");
    const sha256 = stringField(item, "sha256");
    if (!filePath || size === undefined || !sha256 || !/^[0-9a-f]{64}$/.test(sha256)) {
      throw new BackupError("archive manifest lists a bad file");
    }
    assertSafeEntryPath(filePath);
    const modified = numberField(item, "modified");
    return { path: filePath, size, sha256, ...(modified !== undefined ? { modified } : {}) };
  });
  const vault = vaultKey === "included" || vaultKey === "excluded" || vaultKey === "env" ? vaultKey : "none";
  const countRecord = isRecord(counts) ? counts : {};
  const n = (key: string) => numberField(countRecord, key) ?? 0;
  return {
    format,
    createdAt,
    appVersion: stringField(raw, "appVersion") ?? "unknown",
    schemaVersion,
    instanceId: typeof instanceId === "string" ? instanceId : null,
    encrypted,
    vaultKey: vault,
    workspace,
    files: parsedFiles,
    excluded: Array.isArray(excluded)
      ? excluded
          .filter(isRecord)
          .map((item) => ({ path: stringField(item, "path") ?? "", reason: stringField(item, "reason") ?? "" }))
      : [],
    counts: {
      pendingEvents: n("pendingEvents"),
      runningEvents: n("runningEvents"),
      pendingApprovals: n("pendingApprovals"),
      queuedOutbox: n("queuedOutbox"),
      sendingOutbox: n("sendingOutbox"),
      activeTimers: n("activeTimers"),
      vaultEntries: n("vaultEntries"),
    },
  };
}
