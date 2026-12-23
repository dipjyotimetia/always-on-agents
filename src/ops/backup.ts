import { Database } from "bun:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  cpSync,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { open as openFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import type { Transform } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import type { Config } from "../core/config.js";
import { openDb } from "../core/db.js";
import { SCHEMA_VERSION, storedSchemaVersion } from "../core/schema-version.js";
import { PASSWORD_FILE } from "../operator/sessions.js";
import { appVersion } from "../core/version.js";
import { reclaimStaleRunning } from "../inbox/store.js";
import { markSendingUncertain } from "../outbox/store.js";
import { expireDeferredCalls } from "../permissions/defer.js";
import { errorMessage } from "../util/errors.js";
import { isRecord, type JsonObject, numberField, parseJson, stringField } from "../util/json.js";
import { checkVaultKey, type VaultKeyCheck, vaultKeyPath } from "../vault/store.js";
import { releaseExpiredHolds } from "../wallet/ledger.js";

/*
 * Archive layout (all integers big-endian):
 *
 *   "AOABAK1\n"                    8-byte magic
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

const MAGIC = Buffer.from("AOABAK1\n", "ascii");
const FORMAT = 1;
const MANIFEST = "manifest.json";
const CHUNK = 1024 * 1024;
const TAG_BYTES = 16;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_PATH_BYTES = 4096;
/** A line for every file: a few hundred bytes each, and each run leaves a transcript file. */
const MAX_MANIFEST_BYTES = 512 * 1024 * 1024;
const MIN_PASSPHRASE = 12;
/** scrypt cost: N = 2^17, r = 8, p = 1 needs 128 MiB and takes about half a second. */
export const DEFAULT_SCRYPT_N = 2 ** 17;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const FAR_FUTURE = "9999-12-31T23:59:59.999Z";

export class BackupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BackupError";
  }
}

type KdfParams = { name: "scrypt"; N: number; r: number; p: number; salt: string; check: string };
type CipherParams = { name: "aes-256-gcm"; chunkSize: number; noncePrefix: string };
type Header = { format: number; compression: "gzip"; encrypted: boolean; kdf?: KdfParams; cipher?: CipherParams };

export type ManifestFile = { path: string; size: number; sha256: string };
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
  /** included: DATA_DIR/vault.key is in the archive. env: the key came from VAULT_KEY and must be supplied on restore. */
  vaultKey: "included" | "excluded" | "env" | "none";
  workspace: boolean;
  files: ManifestFile[];
  excluded: Array<{ path: string; reason: string }>;
  counts: BackupCounts;
};

/* ------------------------------------------------------------------ streams */

/** Run an async iterable through a zlib transform, as an async iterable. Errors on either side propagate. */
async function* throughTransform(source: AsyncIterable<Buffer>, transform: Transform): AsyncGenerator<Buffer> {
  const abort = new AbortController();
  const pump = (async () => {
    try {
      for await (const chunk of source) {
        if (!transform.write(chunk)) await once(transform, "drain", { signal: abort.signal });
      }
      transform.end();
    } catch (error) {
      if (!abort.signal.aborted) transform.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  })();
  try {
    for await (const chunk of transform) yield toBuffer(chunk);
  } finally {
    abort.abort();
    transform.destroy();
    await pump;
  }
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === "string") return Buffer.from(chunk);
  throw new BackupError("unexpected chunk type in stream");
}

async function* bufferChunks(source: AsyncIterable<unknown>): AsyncGenerator<Buffer> {
  for await (const chunk of source) yield toBuffer(chunk);
}

/** Pull-based reader over an async iterable of buffers. */
class ByteReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;

  constructor(source: AsyncIterable<Buffer>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async fill(n: number): Promise<boolean> {
    while (this.buffer.length < n && !this.ended) {
      const next = await this.iterator.next();
      if (next.done) this.ended = true;
      else if (next.value.length > 0) {
        this.buffer = this.buffer.length === 0 ? next.value : Buffer.concat([this.buffer, next.value]);
      }
    }
    return this.buffer.length >= n;
  }

  async exact(n: number, what: string): Promise<Buffer> {
    if (!(await this.fill(n))) throw new BackupError(`archive is truncated (reading ${what})`);
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }

  async atEnd(): Promise<boolean> {
    return !(await this.fill(1));
  }

  /** The next `n` bytes, in pieces, without holding them all. */
  async *pieces(n: number, what: string): AsyncGenerator<Buffer> {
    let remaining = n;
    while (remaining > 0) {
      if (!(await this.fill(1))) throw new BackupError(`archive is truncated (reading ${what})`);
      const take = Math.min(remaining, this.buffer.length, CHUNK);
      const out = this.buffer.subarray(0, take);
      this.buffer = this.buffer.subarray(take);
      remaining -= take;
      yield out;
    }
  }

  /** Everything that is left. */
  async *rest(): AsyncGenerator<Buffer> {
    while (await this.fill(1)) {
      const out = this.buffer;
      this.buffer = Buffer.alloc(0);
      yield out;
    }
  }

  async close(): Promise<void> {
    await this.iterator.return?.();
  }
}

/* ------------------------------------------------------------------- crypto */

async function deriveKey(passphrase: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    scrypt(passphrase.normalize("NFKC"), salt, 32, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

function keyCheck(key: Buffer): string {
  return createHmac("sha256", key).update("always-on-agents backup key check").digest("base64").slice(0, 22);
}

function frameNonce(prefix: Buffer, counter: number): Buffer {
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce, 0, 0, 8);
  nonce.writeUInt32BE(counter, 8);
  return nonce;
}

function frameAad(headerDigest: Buffer, counter: number, final: boolean): Buffer {
  const aad = Buffer.alloc(headerDigest.length + 5);
  headerDigest.copy(aad, 0);
  aad.writeUInt32BE(counter, headerDigest.length);
  aad.writeUInt8(final ? 1 : 0, headerDigest.length + 4);
  return aad;
}

function sealFrame(
  key: Buffer,
  prefix: Buffer,
  digest: Buffer,
  counter: number,
  final: boolean,
  plain: Buffer,
): Buffer {
  if (counter > 0xffff_ffff) throw new BackupError("archive too large for one key");
  const cipher = createCipheriv("aes-256-gcm", key, frameNonce(prefix, counter));
  cipher.setAAD(frameAad(digest, counter, final));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const head = Buffer.alloc(5);
  head.writeUInt32BE(plain.length, 0);
  head.writeUInt8(final ? 1 : 0, 4);
  return Buffer.concat([head, body, cipher.getAuthTag()]);
}

async function* encryptFrames(
  source: AsyncIterable<Buffer>,
  key: Buffer,
  prefix: Buffer,
  digest: Buffer,
  chunkSize: number,
): AsyncGenerator<Buffer> {
  let pending: Buffer = Buffer.alloc(0);
  let counter = 0;
  for await (const chunk of source) {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    // Keep at least one byte back so the last frame is always the one marked final.
    while (pending.length > chunkSize) {
      yield sealFrame(key, prefix, digest, counter, false, pending.subarray(0, chunkSize));
      pending = pending.subarray(chunkSize);
      counter += 1;
    }
  }
  yield sealFrame(key, prefix, digest, counter, true, pending);
}

async function* decryptFrames(
  reader: ByteReader,
  key: Buffer,
  prefix: Buffer,
  digest: Buffer,
  chunkSize: number,
): AsyncGenerator<Buffer> {
  for (let counter = 0; ; counter += 1) {
    if (counter > 0xffff_ffff) throw new BackupError("archive has too many frames");
    const head = await reader.exact(5, "encrypted frame");
    const length = head.readUInt32BE(0);
    const flag = head.readUInt8(4);
    if (length > chunkSize || flag > 1) throw new BackupError("archive is corrupt: bad encrypted frame header");
    const sealed = await reader.exact(length + TAG_BYTES, "encrypted frame");
    const decipher = createDecipheriv("aes-256-gcm", key, frameNonce(prefix, counter));
    decipher.setAAD(frameAad(digest, counter, flag === 1));
    decipher.setAuthTag(sealed.subarray(length));
    let plain: Buffer;
    try {
      plain = Buffer.concat([decipher.update(sealed.subarray(0, length)), decipher.final()]);
    } catch {
      throw new BackupError("archive failed authentication: it was modified or is corrupt");
    }
    yield plain;
    if (flag === 1) {
      if (!(await reader.atEnd())) throw new BackupError("archive has data after its final frame");
      return;
    }
  }
}

/** A filesystem-safe UTC timestamp, sortable as text. */
function fileTimestamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

/** Create a private directory (0700) or tighten an existing one. */
function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

/**
 * A consistent copy of an open database with VACUUM INTO. Safe while other
 * connections write (WAL), and the copy has no -wal file to carry along.
 */
function vacuumInto(db: Database, target: string): void {
  if (existsSync(target)) throw new Error(`refusing to overwrite ${target}`);
  db.prepare("VACUUM INTO ?").run(target);
  chmodSync(target, 0o600);
}

/* ------------------------------------------------------------------- header */

function encodeHeader(header: Header): { bytes: Buffer; digest: Buffer } {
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

function parseHeader(raw: unknown): Header {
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

/* ---------------------------------------------------------------- container */

const END = Buffer.from("E", "ascii");

function entryHead(type: "F", entryPath: string, mode: number, size: number): Buffer {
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
    (first?.toLowerCase().startsWith(PASSWORD_FILE) ||
      first === "backups" ||
      first === "STOP" ||
      first?.startsWith(".restore-"))
  ) {
    throw bad("reserved DATA_DIR path");
  }
}

/** Resolve an archive path under a root, and prove it stays there. */
function targetFor(root: string, relative: string): string {
  const full = path.resolve(root, ...relative.split("/"));
  if (full !== root && !full.startsWith(root + path.sep))
    throw new BackupError(`archive entry ${relative} escapes the target`);
  return full;
}

type Source = { entry: string; file: string };

function walkFiles(dir: string, entryPrefix: string, out: Source[], excluded: Manifest["excluded"]): void {
  if (!existsSync(dir)) return;
  for (const item of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, item.name);
    const entry = `${entryPrefix}/${item.name}`;
    if (item.isSymbolicLink()) excluded.push({ path: entry, reason: "symbolic link" });
    else if (item.isDirectory()) walkFiles(file, entry, out, excluded);
    else if (item.isFile()) out.push({ entry, file });
    else excluded.push({ path: entry, reason: "not a regular file" });
  }
}

/** Read exactly `size` bytes of an open file, or fail if it shrank. */
function* readExactly(fd: number, size: number, entry: string): Generator<Buffer> {
  let offset = 0;
  while (offset < size) {
    const buffer = Buffer.alloc(Math.min(CHUNK, size - offset));
    const n = readSync(fd, buffer, 0, buffer.length, offset);
    if (n === 0) throw new BackupError(`${entry} changed while it was being backed up; run the backup again`);
    offset += n;
    yield n === buffer.length ? buffer : buffer.subarray(0, n);
  }
}

/* ------------------------------------------------------------------- backup */

export type BackupOptions = {
  config: Config;
  /** File path, or "-" for stdout. Default DATA_DIR/backups/backup-<timestamp>.aoa. */
  out?: string;
  passphrase?: string;
  includeWorkspace?: boolean;
  /** Put DATA_DIR/vault.key in an unencrypted archive. */
  includeVaultKey?: boolean;
  /** Keep only the newest n archives in DATA_DIR/backups after writing one there. */
  keep?: number;
  /** Lower scrypt cost for tests. */
  scryptN?: number;
  /** Where "-" writes; defaults to process.stdout. */
  stdout?: NodeJS.WritableStream;
  now?: Date;
};

export type BackupResult = {
  out: string;
  bytes: number;
  manifest: Manifest;
  warnings: string[];
  pruned: string[];
};

function countRows(db: Database): BackupCounts {
  const count = (sql: string): number => {
    try {
      return db.query<{ n: number }, []>(sql).get()?.n ?? 0;
    } catch {
      return 0;
    }
  };
  return {
    pendingEvents: count("SELECT count(*) AS n FROM events WHERE status = 'pending'"),
    runningEvents: count("SELECT count(*) AS n FROM events WHERE status = 'running'"),
    pendingApprovals: count("SELECT count(*) AS n FROM deferred_calls WHERE status = 'pending'"),
    queuedOutbox: count("SELECT count(*) AS n FROM outbox WHERE status = 'pending'"),
    sendingOutbox: count("SELECT count(*) AS n FROM outbox WHERE status = 'sending'"),
    activeTimers: count("SELECT count(*) AS n FROM timers WHERE status = 'active'"),
    vaultEntries: count("SELECT count(*) AS n FROM vault_entries WHERE status = 'active'"),
  };
}

function instanceIdOf(db: Database): string | null {
  try {
    return (
      db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key = 'instance_id'").get()?.value ?? null
    );
  } catch {
    return null;
  }
}

export function defaultArchivePath(config: Pick<Config, "backupsDir">, now = new Date()): string {
  return path.join(config.backupsDir, `backup-${fileTimestamp(now)}.aoa`);
}

/** Archives written to the default folder, newest first. */
export function listArchives(config: Pick<Config, "backupsDir">): string[] {
  if (!existsSync(config.backupsDir)) return [];
  return readdirSync(config.backupsDir)
    .filter((file) => /^backup-.+\.aoa$/.test(file))
    .sort()
    .reverse()
    .map((file) => path.join(config.backupsDir, file));
}

type Sink = { write(chunk: Buffer): Promise<void>; close(): Promise<void>; abort(): Promise<void> };

async function fileSink(file: string): Promise<Sink> {
  const partial = `${file}.partial-${process.pid}`;
  const handle: FileHandle = await openFile(partial, "wx", 0o600);
  return {
    async write(chunk) {
      await handle.write(chunk);
    },
    async close() {
      await handle.sync();
      await handle.close();
      chmodSync(partial, 0o600);
      renameSync(partial, file);
    },
    async abort() {
      await handle.close().catch(() => undefined);
      rmSync(partial, { force: true });
    },
  };
}

function streamSink(stream: NodeJS.WritableStream): Sink {
  return {
    async write(chunk) {
      if (!stream.write(chunk)) await once(stream, "drain");
    },
    async close() {
      // stdout stays open for the process; nothing to finish.
    },
    async abort() {
      // A partial archive on stdout fails verification; the error goes to stderr.
    },
  };
}

/**
 * Write a backup archive: a VACUUM INTO snapshot of the database (safe while
 * the service runs), memory, operator files and, on request, the workspace.
 */
export async function createBackup(opts: BackupOptions): Promise<BackupResult> {
  const { config } = opts;
  const now = opts.now ?? new Date();
  const warnings: string[] = [];
  if (!existsSync(config.dbPath)) throw new BackupError(`no database at ${config.dbPath}; nothing to back up`);
  const encrypted = opts.passphrase !== undefined;
  if (opts.passphrase !== undefined && opts.passphrase.length < MIN_PASSPHRASE) {
    throw new BackupError(`the backup passphrase must be at least ${MIN_PASSPHRASE} characters`);
  }

  ensurePrivateDir(config.backupsDir);
  const snapshot = path.join(config.backupsDir, `.snapshot-${fileTimestamp(now)}-${process.pid}.db`);
  let manifestCounts: BackupCounts;
  let schemaVersion: number;
  let instanceId: string | null;
  const live = new Database(config.dbPath, { readonly: true, strict: true });
  try {
    live.run("PRAGMA busy_timeout = 5000");
    vacuumInto(live, snapshot);
  } finally {
    live.close();
  }

  let sink: Sink | undefined;
  try {
    const copy = new Database(snapshot, { strict: true });
    try {
      if (copy.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_sessions'").get()) {
        copy.run("PRAGMA secure_delete=ON; DELETE FROM operator_sessions; PRAGMA wal_checkpoint(TRUNCATE)");
      }
      const integrity = copy
        .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
        .all()
        .map((row) => row.integrity_check);
      if (integrity.join() !== "ok")
        throw new BackupError(`database snapshot failed integrity_check: ${integrity.slice(0, 5).join("; ")}`);
      manifestCounts = countRows(copy);
      schemaVersion = storedSchemaVersion(copy);
      instanceId = instanceIdOf(copy);
    } finally {
      copy.close();
    }

    const sources: Source[] = [{ entry: "data/runtime.db", file: snapshot }];
    const excluded: Manifest["excluded"] = [];
    const vaultFile = vaultKeyPath(config);
    let vaultKey: Manifest["vaultKey"];
    if (config.vaultKey) {
      vaultKey = "env";
      warnings.push(
        "the vault key comes from VAULT_KEY and is not in the archive; keep it with the backup, a restore needs it",
      );
    } else if (!existsSync(vaultFile)) {
      vaultKey = "none";
    } else if (encrypted || opts.includeVaultKey) {
      vaultKey = "included";
      sources.push({ entry: "data/vault.key", file: vaultFile });
      if (!encrypted)
        warnings.push("the vault key is in an UNENCRYPTED archive: anyone with the file can open every vault entry");
    } else {
      vaultKey = "excluded";
      warnings.push(
        "the vault key is not in this unencrypted archive; copy DATA_DIR/vault.key separately, or use a passphrase",
      );
    }

    // What a backup holds, from the paths the runtime owns.
    const files = [
      config.policyPath,
      config.secretsPath,
      config.mcpConfigPath,
      config.pricingPath,
      config.pluginsConfigPath,
      config.webhooksConfigPath,
      config.modelChoicePath,
    ];
    const dirs = [
      config.memoryDir,
      config.transcriptsDir,
      config.agentsDir,
      config.skillsDir,
      config.skillsPendingDir,
      config.pluginsDir,
    ];
    if (opts.includeWorkspace) dirs.push(config.checkpointsDir);
    const rel = (file: string) => path.relative(config.dataDir, file).split(path.sep).join("/");
    for (const file of files) {
      if (!existsSync(file)) continue;
      if (lstatSync(file).isFile()) sources.push({ entry: `data/${rel(file)}`, file });
      else excluded.push({ path: `data/${rel(file)}`, reason: "not a regular file" });
    }
    for (const dir of dirs) walkFiles(dir, `data/${rel(dir)}`, sources, excluded);
    if (opts.includeWorkspace) {
      walkFiles(config.workspaceDir, "workspace", sources, excluded);
    }

    // Everything else at the top of DATA_DIR is named in the manifest, with why it was left out.
    const covered = new Set([config.dbPath, ...files, ...dirs].map((file) => path.basename(file)));
    const reasons: Record<string, string> = {
      "update.json": "belongs to this machine's installed version",
      [path.basename(config.stopPath)]: "kill switch; restore creates its own",
      [path.basename(config.backupsDir)]: "snapshots and backup archives",
      [path.basename(config.browserProfileDir)]: "browser profile and caches",
      [path.basename(config.sdkHomeDir)]: "Agent SDK runtime home",
      [path.basename(config.chatgptAuthPath)]: "ChatGPT sign-in; sign in again on a new machine",
      [path.basename(config.modelKeysPath)]:
        "provider keys entered on the Models screen; enter them again on a new machine",
      [path.basename(config.openrouterAuthPath)]: "OpenRouter sign-in; sign in again on a new machine",
      [path.basename(config.checkpointsDir)]: "workspace checkpoints; use --include-workspace",
      [path.basename(vaultFile)]: "vault key: only in encrypted archives, or with --include-vault-key",
      [`${path.basename(config.dbPath)}-wal`]: "captured in the database snapshot",
      [`${path.basename(config.dbPath)}-shm`]: "captured in the database snapshot",
      [`${path.basename(config.dbPath)}-journal`]: "captured in the database snapshot",
    };
    for (const name of readdirSync(config.dataDir).sort()) {
      if (covered.has(name) || (name === path.basename(vaultFile) && vaultKey === "included")) continue;
      excluded.push({ path: `data/${name}`, reason: reasons[name] ?? "not part of the DATA_DIR layout" });
    }
    if (!opts.includeWorkspace) excluded.push({ path: "workspace", reason: "use --include-workspace" });

    const manifestBase = {
      format: FORMAT,
      createdAt: now.toISOString(),
      appVersion: appVersion(),
      schemaVersion,
      instanceId,
      encrypted,
      vaultKey,
      workspace: opts.includeWorkspace === true,
      excluded,
      counts: manifestCounts,
    };

    // Header and keys.
    let header: Header = { format: FORMAT, compression: "gzip", encrypted };
    let key: Buffer | undefined;
    let noncePrefix: Buffer | undefined;
    if (opts.passphrase !== undefined) {
      const salt = randomBytes(16);
      const N = opts.scryptN ?? DEFAULT_SCRYPT_N;
      key = await deriveKey(opts.passphrase, salt, N, SCRYPT_R, SCRYPT_P);
      noncePrefix = randomBytes(8);
      header = {
        ...header,
        kdf: { name: "scrypt", N, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString("base64"), check: keyCheck(key) },
        cipher: { name: "aes-256-gcm", chunkSize: CHUNK, noncePrefix: noncePrefix.toString("base64") },
      };
    }
    const { bytes: headerBytes, digest } = encodeHeader(header);

    const manifestFiles: ManifestFile[] = [];
    async function* container(): AsyncGenerator<Buffer> {
      for (const source of sources) {
        let fd: number;
        try {
          fd = openSync(source.file, "r");
        } catch (error) {
          // A memory or transcript file deleted since the walk is simply not in this backup.
          if (source.entry !== "data/runtime.db" && !existsSync(source.file)) {
            excluded.push({ path: source.entry, reason: "removed while the backup ran" });
            continue;
          }
          throw error;
        }
        try {
          const stat = fstatSync(fd);
          const hash = createHash("sha256");
          yield entryHead("F", source.entry, stat.mode, stat.size);
          for (const piece of readExactly(fd, stat.size, source.entry)) {
            hash.update(piece);
            yield piece;
          }
          manifestFiles.push({ path: source.entry, size: stat.size, sha256: hash.digest("hex") });
        } finally {
          closeSync(fd);
        }
      }
      const manifest: Manifest = { ...manifestBase, files: manifestFiles };
      const json = Buffer.from(JSON.stringify(manifest), "utf8");
      yield entryHead("F", MANIFEST, 0o600, json.length);
      yield json;
      yield END;
    }

    const out = opts.out ?? defaultArchivePath(config, now);
    if (out !== "-") {
      if (existsSync(out)) throw new BackupError(`${out} already exists`);
      mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    }
    sink = out === "-" ? streamSink(opts.stdout ?? process.stdout) : await fileSink(path.resolve(out));
    const gz = throughTransform(container(), createGzip({ level: 6 }));
    const body = key && noncePrefix ? encryptFrames(gz, key, noncePrefix, digest, CHUNK) : gz;
    let bytes = headerBytes.length;
    await sink.write(headerBytes);
    for await (const chunk of body) {
      bytes += chunk.length;
      await sink.write(chunk);
    }
    await sink.close();
    sink = undefined;

    const pruned: string[] = [];
    if (opts.keep !== undefined && out !== "-") {
      if (!Number.isSafeInteger(opts.keep) || opts.keep < 1) throw new BackupError("--keep must be a positive integer");
      for (const old of listArchives(config).slice(opts.keep)) {
        rmSync(old, { force: true });
        pruned.push(old);
      }
    }
    return {
      out: out === "-" ? "-" : path.resolve(out),
      bytes,
      manifest: { ...manifestBase, files: manifestFiles },
      warnings,
      pruned,
    };
  } catch (error) {
    await sink?.abort();
    throw error;
  } finally {
    rmSync(snapshot, { force: true });
  }
}

/* ------------------------------------------------------------------- reading */

export type ArchiveInput = string | AsyncIterable<unknown>;

function inputStream(input: ArchiveInput): AsyncIterable<Buffer> {
  if (typeof input !== "string") return bufferChunks(input);
  if (input === "-") return bufferChunks(process.stdin);
  if (!existsSync(input)) throw new BackupError(`no such archive: ${input}`);
  if (!statSync(input).isFile()) throw new BackupError(`${input} is not a file`);
  return bufferChunks(createReadStream(input, { highWaterMark: CHUNK }));
}

async function readHeader(reader: ByteReader): Promise<{ header: Header; digest: Buffer }> {
  const magic = await reader.exact(MAGIC.length, "header");
  if (!magic.equals(MAGIC)) throw new BackupError("not an always-on-agents backup (bad magic)");
  const lengthBytes = await reader.exact(4, "header");
  const length = lengthBytes.readUInt32BE(0);
  if (length < 2 || length > MAX_HEADER_BYTES) throw new BackupError("archive header has an invalid length");
  const json = await reader.exact(length, "header");
  let raw: unknown;
  try {
    raw = parseJson(json.toString("utf8"));
  } catch {
    throw new BackupError("archive header is not valid JSON");
  }
  const digest = createHash("sha256")
    .update(Buffer.concat([magic, lengthBytes, json]))
    .digest();
  return { header: parseHeader(raw), digest };
}

type EntrySink = (entry: string, mode: number, size: number, data: AsyncIterable<Buffer>) => Promise<void>;

/**
 * Stream every entry of an archive to `onEntry` (which must consume `data`),
 * check each one against the manifest at the end, and return the manifest.
 * Throws BackupError on a bad header, wrong passphrase, failed authentication,
 * unsafe path, checksum mismatch, missing or extra file.
 */
async function readArchive(input: ArchiveInput, passphrase: string | undefined, onEntry: EntrySink): Promise<Manifest> {
  const raw = new ByteReader(inputStream(input));
  let reader: ByteReader | undefined;
  try {
    const { header, digest } = await readHeader(raw);
    let plain: AsyncIterable<Buffer>;
    if (header.encrypted) {
      const { kdf, cipher } = header;
      if (!kdf || !cipher) throw new BackupError("encrypted archive header is incomplete");
      if (passphrase === undefined) {
        throw new BackupError(
          "the archive is encrypted: give --passphrase-file, BACKUP_PASSPHRASE_FILE or BACKUP_PASSPHRASE",
        );
      }
      const key = await deriveKey(passphrase, Buffer.from(kdf.salt, "base64"), kdf.N, kdf.r, kdf.p);
      const expected = Buffer.from(kdf.check);
      const actual = Buffer.from(keyCheck(key));
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
        throw new BackupError("wrong passphrase for this archive");
      }
      plain = decryptFrames(raw, key, Buffer.from(cipher.noncePrefix, "base64"), digest, cipher.chunkSize);
    } else {
      plain = raw.rest();
    }
    reader = new ByteReader(throughTransform(plain, createGunzip()));

    const seen = new Map<string, { size: number; sha256: string }>();
    let manifest: Manifest | undefined;
    for (;;) {
      const type = String.fromCharCode((await reader.exact(1, "entry")).readUInt8(0));
      if (type === "E") break;
      if (type !== "F") throw new BackupError("archive is corrupt: unknown entry type");
      if (manifest) throw new BackupError("archive is corrupt: entries after the manifest");
      const nameLength = (await reader.exact(2, "entry")).readUInt16BE(0);
      if (nameLength > MAX_PATH_BYTES) throw new BackupError("archive is corrupt: path too long");
      const entry = (await reader.exact(nameLength, "entry")).toString("utf8");
      const mode = (await reader.exact(4, "entry")).readUInt32BE(0) & 0o777;
      const bigSize = (await reader.exact(8, "entry")).readBigUInt64BE(0);
      if (bigSize > BigInt(Number.MAX_SAFE_INTEGER)) throw new BackupError("archive is corrupt: entry too large");
      const size = Number(bigSize);
      assertSafeEntryPath(entry);
      if (seen.has(entry)) throw new BackupError(`archive has ${entry} twice`);
      if (entry === MANIFEST) {
        if (size > MAX_MANIFEST_BYTES) throw new BackupError("archive manifest is too large");
        const body = await reader.exact(size, "manifest");
        manifest = parseManifest(body.toString("utf8"));
        continue;
      }
      const hash = createHash("sha256");
      const source = reader;
      async function* hashed(): AsyncGenerator<Buffer> {
        for await (const piece of source.pieces(size, entry)) {
          hash.update(piece);
          yield piece;
        }
      }
      let consumed = false;
      const data = (async function* () {
        yield* hashed();
        consumed = true;
      })();
      await onEntry(entry, mode, size, data);
      if (!consumed)
        for await (const _ of data) {
          /* drain what the sink did not read */
        }
      seen.set(entry, { size, sha256: hash.digest("hex") });
    }
    if (!(await reader.atEnd())) throw new BackupError("archive has data after its end marker");
    if (!manifest) throw new BackupError("archive has no manifest");

    const listed = new Set<string>();
    for (const file of manifest.files) {
      listed.add(file.path);
      const got = seen.get(file.path);
      if (!got) throw new BackupError(`archive is missing ${file.path}`);
      if (got.size !== file.size || got.sha256 !== file.sha256)
        throw new BackupError(`checksum mismatch for ${file.path}`);
    }
    for (const entry of seen.keys()) {
      if (!listed.has(entry)) throw new BackupError(`archive has ${entry}, which its manifest does not list`);
    }
    if (manifest.encrypted !== header.encrypted) throw new BackupError("manifest and header disagree on encryption");
    return manifest;
  } finally {
    await reader?.close();
    await raw.close();
  }
}

function parseManifest(text: string): Manifest {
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
    return { path: filePath, size, sha256 };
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

async function writeEntryFile(file: string, mode: number, data: AsyncIterable<Buffer>): Promise<void> {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const handle = await openFile(file, "wx", mode);
  try {
    for await (const piece of data) await handle.write(piece);
  } finally {
    await handle.close();
  }
  chmodSync(file, mode);
}

function integrityOf(dbFile: string): string[] {
  const db = new Database(dbFile, { readonly: true, strict: true });
  try {
    return db
      .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
      .all()
      .map((row) => row.integrity_check);
  } finally {
    db.close();
  }
}

function schemaOf(dbFile: string): number {
  const db = new Database(dbFile, { readonly: true, strict: true });
  try {
    return storedSchemaVersion(db);
  } finally {
    db.close();
  }
}

/* -------------------------------------------------------------------- verify */

export type VerifyResult = {
  ok: true;
  encrypted: boolean;
  manifest: Manifest;
  files: number;
  bytes: number;
  integrity: string;
  schema: { archive: number; supported: number; restorable: boolean };
};

/** Check an archive end to end: header, authentication, every checksum, and integrity_check of its database. */
export async function verifyBackup(opts: {
  input: ArchiveInput;
  passphrase?: string;
  tmpDir: string;
}): Promise<VerifyResult> {
  ensurePrivateDir(opts.tmpDir);
  const work = path.join(opts.tmpDir, `.verify-${fileTimestamp()}-${process.pid}`);
  ensurePrivateDir(work);
  try {
    let dbFile: string | undefined;
    let bytes = 0;
    const manifest = await readArchive(opts.input, opts.passphrase, async (entry, _mode, size, data) => {
      bytes += size;
      if (entry === "data/runtime.db") {
        dbFile = path.join(work, "runtime.db");
        await writeEntryFile(dbFile, 0o600, data);
      }
    });
    if (!dbFile) throw new BackupError("archive has no database");
    const integrity = integrityOf(dbFile);
    if (integrity.join() !== "ok")
      throw new BackupError(`database failed integrity_check: ${integrity.slice(0, 5).join("; ")}`);
    const archiveSchema = schemaOf(dbFile);
    return {
      ok: true,
      encrypted: manifest.encrypted,
      manifest,
      files: manifest.files.length,
      bytes,
      integrity: "ok",
      schema: { archive: archiveSchema, supported: SCHEMA_VERSION, restorable: archiveSchema === SCHEMA_VERSION },
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/* ------------------------------------------------------------------- restore */

export type RestoreOptions = {
  config: Config;
  input: ArchiveInput;
  passphrase?: string;
  /** Replace a DATA_DIR that already holds data. */
  force?: boolean;
  /** Create the STOP file so nothing runs until `always-on resume` (default true). */
  stop?: boolean;
  now?: Date;
};

export type ReconcileReport = {
  eventsRequeued: number;
  outboxUncertain: number;
  approvalsExpired: number;
  holdsReleased: number;
  leasesCleared: number;
};

export type RestoreResult = {
  restoredFrom: string;
  manifest: Pick<
    Manifest,
    "createdAt" | "appVersion" | "schemaVersion" | "instanceId" | "encrypted" | "vaultKey" | "workspace"
  >;
  files: number;
  previousData: string | null;
  stopped: boolean;
  reconciled: ReconcileReport;
  state: {
    pendingEvents: number;
    pendingApprovals: number;
    queuedOutbox: number;
    uncertainOutbox: number;
    activeTimers: number;
  };
  vault: VaultKeyCheck;
  warnings: string[];
  next: string[];
};

type LiveLease = { inbox_id: string; owner: string; expires_at: string };

/** Worker leases that have not expired: the service is (or was within the 30 s lease) running on this database. */
export function liveLeases(dbPath: string, now = new Date()): LiveLease[] {
  if (!existsSync(dbPath)) return [];
  const db = new Database(dbPath, { readonly: true, strict: true });
  try {
    db.run("PRAGMA busy_timeout = 5000");
    const table = db
      .query<{ one: number }, []>("SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = 'leases'")
      .get();
    if (!table) return [];
    return db
      .query<LiveLease, [string]>("SELECT inbox_id, owner, expires_at FROM leases WHERE expires_at > ?")
      .all(now.toISOString());
  } finally {
    db.close();
  }
}

function assertNotRunning(config: Config): void {
  const leases = liveLeases(config.dbPath);
  if (leases.length === 0) return;
  const until =
    leases
      .map((lease) => lease.expires_at)
      .sort()
      .at(-1) ?? "";
  throw new BackupError(
    `the runtime is using ${config.dbPath} (worker lease held until ${until}). Stop it first: ` +
      "`always-on service stop`, `systemctl stop always-on-agents` for a system unit, or `docker compose stop agent` and run the restore with " +
      "`docker compose run --rm -T agent restore - < backup.aoa`. A crashed process's lease expires after 30 s.",
  );
}

/** True when DATA_DIR holds anything but empty directories and backups/. */
function hasData(config: Config): boolean {
  const walk = (dir: string): boolean => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (full === config.backupsDir || item.name.startsWith(".restore-")) continue;
      if (!item.isDirectory() || walk(full)) return true;
    }
    return false;
  };
  return existsSync(config.dataDir) && walk(config.dataDir);
}

/** rename, or copy and remove when source and target are on different filesystems. */
function move(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "EXDEV") throw error;
    cpSync(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true });
    rmSync(from, { recursive: true, force: true });
  }
}

/**
 * Number new messages past every id used since the backup. The id is in the key a
 * receiver dedupes by, so a reused one would make it drop a new message. Ids that
 * follow the clock in milliseconds are past any earlier one, also after an earlier
 * restore, and stay safe integers.
 */
function skipUsedOutboxIds(db: Database, now = Date.now()): void {
  const moved = db.query("UPDATE sqlite_sequence SET seq = MAX(seq, ?) WHERE name = 'outbox'").run(now);
  if (moved.changes === 0) db.query("INSERT INTO sqlite_sequence (name, seq) VALUES ('outbox', ?)").run(now);
}

/**
 * Make restored state safe to resume: nothing was running when the restored
 * process starts, but rows say otherwise.
 */
export function reconcileAfterRestore(db: Database): ReconcileReport {
  db.run("DELETE FROM operator_sessions");
  skipUsedOutboxIds(db);
  const inboxes = db
    .query<{ inbox_id: string }, []>("SELECT DISTINCT inbox_id FROM events WHERE status = 'running'")
    .all();
  let eventsRequeued = 0;
  for (const { inbox_id: inboxId } of inboxes) eventsRequeued += reclaimStaleRunning(db, inboxId);
  const outboxUncertain = markSendingUncertain(
    db,
    "uncertain: was being sent when the backup was taken and may have been delivered; check, then `always-on outbox reconcile <id> missing`",
  );
  const approvalsExpired = expireDeferredCalls(db);
  // No run survives a restore, so every open hold is released.
  const holdsReleased = releaseExpiredHolds(db, FAR_FUTURE);
  const leasesCleared = db
    .query("UPDATE leases SET expires_at = ? WHERE expires_at > ?")
    .run(new Date().toISOString(), new Date().toISOString()).changes;
  return { eventsRequeued, outboxUncertain, approvalsExpired, holdsReleased, leasesCleared };
}

/**
 * Restore an archive into DATA_DIR (and the workspace when the archive has it).
 * Everything is extracted and checked in DATA_DIR/.restore-<ts> first; then the
 * current contents move to DATA_DIR/backups/pre-restore-<ts> and the restored
 * ones move in. Both stay inside DATA_DIR, which the agent's tools cannot
 * reach, and every move is a rename on the same filesystem.
 */
export async function restoreBackup(opts: RestoreOptions): Promise<RestoreResult> {
  const { config } = opts;
  const now = opts.now ?? new Date();
  const stamp = fileTimestamp(now);
  const warnings: string[] = [];
  assertNotRunning(config);
  if (hasData(config) && !opts.force) {
    throw new BackupError(`${config.dataDir} already holds data; add --force to move it aside and restore over it`);
  }

  const work = path.join(config.dataDir, `.restore-${stamp}`);
  ensurePrivateDir(work);
  const dataRoot = path.join(work, "data");
  const workspaceRoot = path.join(work, "workspace");
  ensurePrivateDir(dataRoot);
  let manifest: Manifest;
  try {
    manifest = await readArchive(opts.input, opts.passphrase, async (entry, mode, _size, data) => {
      const [root] = entry.split("/");
      const relative = entry.slice((root ?? "").length + 1);
      if (root === "data") {
        await writeEntryFile(targetFor(dataRoot, relative), 0o600, data);
      } else {
        await writeEntryFile(targetFor(workspaceRoot, relative), (mode & 0o755) | 0o600, data);
      }
    });
    const restoredDb = path.join(dataRoot, path.basename(config.dbPath));
    if (!existsSync(restoredDb)) throw new BackupError("archive has no database");
    const integrity = integrityOf(restoredDb);
    if (integrity.join() !== "ok")
      throw new BackupError(`database failed integrity_check: ${integrity.slice(0, 5).join("; ")}`);
    const archiveSchema = schemaOf(restoredDb);
    if (archiveSchema !== SCHEMA_VERSION) {
      throw new BackupError(
        `the backup has database schema ${archiveSchema}, which does not match this build (${SCHEMA_VERSION}); restore it with the build that wrote it`,
      );
    }
    if (opts.stop !== false)
      writeFileSync(
        path.join(dataRoot, path.basename(config.stopPath)),
        `stopped by restore at ${now.toISOString()}\n`,
      );
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }

  // Swap. Check the lease again: the service may have started while we read.
  try {
    assertNotRunning(config);
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
  ensurePrivateDir(config.backupsDir);
  const aside = path.join(config.backupsDir, `pre-restore-${stamp}`);
  ensurePrivateDir(aside);
  writeFileSync(
    path.join(aside, "RESTORE.json"),
    `${JSON.stringify(
      {
        startedAt: now.toISOString(),
        note: "DATA_DIR contents before the restore. If the restore stopped half way, move these back into DATA_DIR.",
        restoring: path.basename(work),
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  // Left in place: what a backup never holds (browser sign-ins, the SDK home), and
  // the checkpoints and vault key when this archive does not bring its own.
  const incoming = new Set(readdirSync(dataRoot));
  const keep = new Set([
    path.basename(config.backupsDir),
    path.basename(work),
    PASSWORD_FILE,
    path.basename(config.browserProfileDir),
    path.basename(config.sdkHomeDir),
    path.basename(config.chatgptAuthPath),
    path.basename(config.openrouterAuthPath),
    path.basename(config.modelKeysPath),
    "update.json",
  ]);
  keep.add(path.basename(config.checkpointsDir));
  keep.add(path.basename(vaultKeyPath(config)));
  for (const name of incoming) keep.delete(name);
  for (const name of readdirSync(config.dataDir)) {
    if (keep.has(name)) continue;
    renameSync(path.join(config.dataDir, name), path.join(aside, name));
  }
  for (const name of incoming) {
    renameSync(path.join(dataRoot, name), path.join(config.dataDir, name));
  }
  if (manifest.workspace && existsSync(workspaceRoot)) {
    const asideWorkspace = path.join(aside, "workspace");
    ensurePrivateDir(asideWorkspace);
    mkdirSync(config.workspaceDir, { recursive: true });
    for (const name of readdirSync(config.workspaceDir))
      move(path.join(config.workspaceDir, name), path.join(asideWorkspace, name));
    for (const name of readdirSync(workspaceRoot))
      move(path.join(workspaceRoot, name), path.join(config.workspaceDir, name));
  }
  rmSync(work, { recursive: true, force: true });
  for (const dir of [config.memoryDir, config.transcriptsDir]) mkdirSync(dir, { recursive: true });
  if (existsSync(vaultKeyPath(config))) chmodSync(vaultKeyPath(config), 0o600);

  const db = openDb(config.dbPath);
  try {
    const reconciled = reconcileAfterRestore(db);
    const count = (sql: string) => db.query<{ n: number }, []>(sql).get()?.n ?? 0;
    const vault = checkVaultKey(db, config);
    if (manifest.vaultKey === "env" && !config.vaultKey) {
      warnings.push("the backup's vault key came from VAULT_KEY; set the same VAULT_KEY before resuming");
    }
    if (manifest.vaultKey === "excluded" && vault.source === "none") {
      warnings.push("the vault key was not in the backup; put the original DATA_DIR/vault.key back, or set VAULT_KEY");
    }
    const lost = vault.keyId === null ? 0 : mcpServersSealedElsewhere(db, vault.keyId);
    if (lost > 0) {
      warnings.push(
        `the stored credentials of ${lost} MCP server${lost === 1 ? "" : "s"} were sealed with another vault key; put the original DATA_DIR/vault.key back (or set VAULT_KEY), or enter them again`,
      );
    }
    if (process.getuid?.() === 0 && statSync(config.dataDir).uid !== 0) {
      warnings.push(
        `restored files are owned by root but ${config.dataDir} is not; chown -R them to the service user before starting it`,
      );
    }
    if (vault.active > vault.openable) {
      warnings.push(
        `${vault.active - vault.openable} of ${vault.active} active vault entries cannot be opened with the available key`,
      );
    }
    const stopped = existsSync(config.stopPath);
    return {
      restoredFrom: typeof opts.input === "string" ? opts.input : "stream",
      manifest: {
        createdAt: manifest.createdAt,
        appVersion: manifest.appVersion,
        schemaVersion: manifest.schemaVersion,
        instanceId: manifest.instanceId,
        encrypted: manifest.encrypted,
        vaultKey: manifest.vaultKey,
        workspace: manifest.workspace,
      },
      files: manifest.files.length,
      previousData: aside,
      stopped,
      reconciled,
      state: {
        pendingEvents: count("SELECT count(*) AS n FROM events WHERE status = 'pending'"),
        pendingApprovals: count("SELECT count(*) AS n FROM deferred_calls WHERE status = 'pending'"),
        queuedOutbox: count("SELECT count(*) AS n FROM outbox WHERE status = 'pending'"),
        uncertainOutbox: count(
          "SELECT count(*) AS n FROM outbox WHERE status = 'failed' AND json_extract(meta, '$.uncertain') = 1",
        ),
        activeTimers: count("SELECT count(*) AS n FROM timers WHERE status = 'active'"),
      },
      vault,
      warnings,
      next: [
        ...(stopped ? ["review, then `always-on resume` to let the agent run and send"] : []),
        ...(reconciled.outboxUncertain > 0
          ? [
              "check the receivers of uncertain outbox rows, then `always-on outbox reconcile <id> missing` the ones that did not arrive",
            ]
          : []),
        "`always-on approval list` for approvals still waiting",
        "`always-on doctor` to check the configuration",
      ],
    };
  } finally {
    db.close();
  }
}

/** MCP servers with a secret or token that this key cannot open (src/vault/seal.ts). They would read as not set. */
function mcpServersSealedElsewhere(db: Database, keyId: string): number {
  return db
    .query<{ server_id: string; stored: string }, []>(
      `SELECT server_id, secrets_json AS stored FROM mcp_secrets UNION ALL SELECT server_id, access_token FROM mcp_tokens
     UNION ALL SELECT server_id, tokens_json FROM mcp_auth_state WHERE tokens_json IS NOT NULL`,
    )
    .all()
    .reduce(
      (servers, row) =>
        [...row.stored.matchAll(/sealed:v1:([0-9a-f]+):/g)].some((match) => match[1] !== keyId)
          ? servers.add(row.server_id)
          : servers,
      new Set<string>(),
    ).size;
}

/** A passphrase from --passphrase-file, BACKUP_PASSPHRASE_FILE or BACKUP_PASSPHRASE. Never from argv. */
export function readPassphrase(file: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { BACKUP_PASSPHRASE_FILE: envFile, BACKUP_PASSPHRASE: envValue } = env;
  const source = file ?? envFile;
  if (source) {
    let text: string;
    try {
      text = readTextFile(source);
    } catch (error) {
      throw new BackupError(`cannot read the passphrase file ${source}: ${errorMessage(error)}`);
    }
    const value = text.replace(/\r?\n$/, "");
    if (!value) throw new BackupError(`the passphrase file ${source} is empty`);
    return value;
  }
  return envValue ? envValue : undefined;
}

function readTextFile(file: string): string {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    if (size > 4096) throw new BackupError("passphrase file is larger than 4 KiB");
    return Buffer.concat([...readExactly(fd, size, file)]).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
