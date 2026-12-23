import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { type FileHandle, open as openFile } from "node:fs/promises";
import path from "node:path";
import { createGzip } from "node:zlib";
import type { Config } from "../../core/config.js";
import { storedSchemaVersion } from "../../core/schema-version.js";
import { appVersion } from "../../core/version.js";
import { vaultKeyPath } from "../../vault/store.js";
import { deriveKey, encryptFrames, keyCheck } from "./crypto.js";
import { assertIntact, defaultArchivePath, ensurePrivateDir, fileTimestamp, listArchives } from "./files.js";
import {
  type BackupCounts,
  BackupError,
  CHUNK,
  END,
  FORMAT,
  type Header,
  MANIFEST,
  type Manifest,
  type ManifestFile,
  encodeHeader,
  entryHead,
} from "./format.js";
import { readExactly, throughTransform } from "./streams.js";

const MIN_PASSPHRASE = 12;

/** scrypt cost: N = 2^17, r = 8, p = 1 needs 128 MiB and takes about half a second. */
const DEFAULT_SCRYPT_N = 2 ** 17;

const SCRYPT_R = 8;

const SCRYPT_P = 1;

/**
 * A consistent copy of an open database with VACUUM INTO. Safe while other
 * connections write (WAL), and the copy has no -wal file to carry along.
 */
function vacuumInto(db: Database, target: string): void {
  if (existsSync(target)) throw new Error(`refusing to overwrite ${target}`);
  db.prepare("VACUUM INTO ?").run(target);
  chmodSync(target, 0o600);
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

export type BackupOptions = {
  config: Config;
  /** File path, or "-" for stdout. Default DATA_DIR/backups/backup-<timestamp>.npbak. */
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

type Snapshot = Pick<Manifest, "schemaVersion" | "instanceId" | "counts">;

/** Copy the live database to `file` without sign-in sessions, and check the copy. */
function snapshotDatabase(config: Config, file: string): Snapshot {
  const live = new Database(config.dbPath, { readonly: true, strict: true });
  try {
    live.run("PRAGMA busy_timeout = 5000");
    vacuumInto(live, file);
  } finally {
    live.close();
  }
  const copy = new Database(file, { strict: true });
  try {
    if (copy.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operator_sessions'").get()) {
      copy.run("PRAGMA secure_delete=ON; DELETE FROM operator_sessions; PRAGMA wal_checkpoint(TRUNCATE)");
    }
    assertIntact(copy, "database snapshot");
    return { schemaVersion: storedSchemaVersion(copy), instanceId: instanceIdOf(copy), counts: countRows(copy) };
  } finally {
    copy.close();
  }
}

/** What goes into an archive, what stays out and why, and what the operator should know about it. */
type Contents = Pick<Manifest, "vaultKey" | "excluded"> & { sources: Source[]; warnings: string[] };

function vaultKeyContents(opts: BackupOptions): Pick<Contents, "vaultKey" | "sources" | "warnings"> {
  const { config } = opts;
  const encrypted = opts.passphrase !== undefined;
  const file = vaultKeyPath(config);
  if (config.vaultKey) {
    return {
      vaultKey: "env",
      sources: [],
      warnings: [
        "the vault key comes from VAULT_KEY and is not in the archive; keep it with the backup, a restore needs it",
      ],
    };
  }
  if (!existsSync(file)) return { vaultKey: "none", sources: [], warnings: [] };
  if (!encrypted && !opts.includeVaultKey) {
    return {
      vaultKey: "excluded",
      sources: [],
      warnings: [
        "the vault key is not in this unencrypted archive; copy DATA_DIR/vault.key separately, or use a passphrase",
      ],
    };
  }
  return {
    vaultKey: "included",
    sources: [{ entry: "data/vault.key", file }],
    warnings: encrypted
      ? []
      : ["the vault key is in an UNENCRYPTED archive: anyone with the file can open every vault entry"],
  };
}

/** Choose the files of a backup from the paths the runtime owns, so nothing is left out without a reason. */
function collectContents(opts: BackupOptions, snapshot: string): Contents {
  const { config } = opts;
  const { vaultKey, sources: vaultSources, warnings } = vaultKeyContents(opts);
  const sources: Source[] = [{ entry: "data/runtime.db", file: snapshot }, ...vaultSources];
  const excluded: Manifest["excluded"] = [];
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
    config.pluginDataDir,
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
  const vaultFile = vaultKeyPath(config);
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
    [path.basename(config.pushPath)]: "devices that get alerts; turn alerts on again on a new machine",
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
  return { sources, excluded, vaultKey, warnings };
}

/** Everything of the manifest except the files, which are only known once they are written. */
type ManifestBase = Omit<Manifest, "files">;

/**
 * The archive's files and then its manifest, as one stream. Fills `written` as
 * it goes, and adds a file that is gone by now to the manifest's `excluded`.
 */
async function* container(
  sources: readonly Source[],
  base: ManifestBase,
  written: ManifestFile[],
): AsyncGenerator<Buffer> {
  for (const source of sources) {
    const fd = openSource(source);
    if (fd === undefined) {
      base.excluded.push({ path: source.entry, reason: "removed while the backup ran" });
      continue;
    }
    try {
      const stat = fstatSync(fd);
      const hash = createHash("sha256");
      yield entryHead("F", source.entry, stat.mode, stat.size);
      for (const piece of readExactly(fd, stat.size, source.entry)) {
        hash.update(piece);
        yield piece;
      }
      written.push({ path: source.entry, size: stat.size, sha256: hash.digest("hex") });
    } finally {
      closeSync(fd);
    }
  }
  const manifest: Manifest = { ...base, files: written };
  const json = Buffer.from(JSON.stringify(manifest), "utf8");
  yield entryHead("F", MANIFEST, 0o600, json.length);
  yield json;
  yield END;
}

/** Undefined for a memory or transcript file deleted since the walk: it is simply not in this backup. */
function openSource(source: Source): number | undefined {
  try {
    return openSync(source.file, "r");
  } catch (error) {
    if (source.entry !== "data/runtime.db" && !existsSync(source.file)) return undefined;
    throw error;
  }
}

/** Compress, encrypt when there is a passphrase, and write header and body to `sink`. Returns the bytes written. */
async function writeArchive(sink: Sink, content: AsyncIterable<Buffer>, opts: BackupOptions): Promise<number> {
  const encryption = opts.passphrase === undefined ? undefined : await newEncryption(opts.passphrase, opts.scryptN);
  const { bytes: head, digest } = encodeHeader({
    format: FORMAT,
    compression: "gzip",
    encrypted: encryption !== undefined,
    ...encryption?.params,
  });
  const compressed = throughTransform(content, createGzip({ level: 6 }));
  const body = encryption
    ? encryptFrames(compressed, encryption.key, encryption.noncePrefix, digest, CHUNK)
    : compressed;
  let bytes = head.length;
  await sink.write(head);
  for await (const chunk of body) {
    bytes += chunk.length;
    await sink.write(chunk);
  }
  await sink.close();
  return bytes;
}

/** A fresh key and nonce for one archive, and the header fields to find the key again. */
async function newEncryption(
  passphrase: string,
  N = DEFAULT_SCRYPT_N,
): Promise<{ key: Buffer; noncePrefix: Buffer; params: Required<Pick<Header, "kdf" | "cipher">> }> {
  const salt = randomBytes(16);
  const key = await deriveKey(passphrase, salt, N, SCRYPT_R, SCRYPT_P);
  const noncePrefix = randomBytes(8);
  return {
    key,
    noncePrefix,
    params: {
      kdf: { name: "scrypt", N, r: SCRYPT_R, p: SCRYPT_P, salt: salt.toString("base64"), check: keyCheck(key) },
      cipher: { name: "aes-256-gcm", chunkSize: CHUNK, noncePrefix: noncePrefix.toString("base64") },
    },
  };
}

async function openSink(out: string, stdout: NodeJS.WritableStream): Promise<Sink> {
  if (out === "-") return streamSink(stdout);
  if (existsSync(out)) throw new BackupError(`${out} already exists`);
  const file = path.resolve(out);
  mkdirSync(path.dirname(file), { recursive: true });
  return await fileSink(file);
}

/** Remove all but the newest `keep` archives from the default folder. */
function pruneArchives(config: Config, keep: number): string[] {
  if (!Number.isSafeInteger(keep) || keep < 1) throw new BackupError("--keep must be a positive integer");
  const old = listArchives(config).slice(keep);
  for (const file of old) rmSync(file, { force: true });
  return old;
}

/**
 * Write a backup archive: a VACUUM INTO snapshot of the database (safe while
 * the service runs), memory, operator files and, on request, the workspace.
 */
export async function createBackup(opts: BackupOptions): Promise<BackupResult> {
  const { config } = opts;
  const now = opts.now ?? new Date();
  if (!existsSync(config.dbPath)) throw new BackupError(`no database at ${config.dbPath}; nothing to back up`);
  if (opts.passphrase !== undefined && opts.passphrase.length < MIN_PASSPHRASE) {
    throw new BackupError(`the backup passphrase must be at least ${MIN_PASSPHRASE} characters`);
  }

  ensurePrivateDir(config.backupsDir);
  const snapshot = path.join(config.backupsDir, `.snapshot-${fileTimestamp(now)}-${process.pid}.db`);
  let sink: Sink | undefined;
  try {
    const database = snapshotDatabase(config, snapshot);
    const { sources, excluded, vaultKey, warnings } = collectContents(opts, snapshot);
    const base: ManifestBase = {
      format: FORMAT,
      createdAt: now.toISOString(),
      appVersion: appVersion(),
      schemaVersion: database.schemaVersion,
      instanceId: database.instanceId,
      encrypted: opts.passphrase !== undefined,
      vaultKey,
      workspace: opts.includeWorkspace === true,
      excluded,
      counts: database.counts,
    };
    const out = opts.out ?? defaultArchivePath(config, now);
    sink = await openSink(out, opts.stdout ?? process.stdout);
    const files: ManifestFile[] = [];
    const bytes = await writeArchive(sink, container(sources, base, files), opts);
    sink = undefined;
    return {
      out: out === "-" ? "-" : path.resolve(out),
      bytes,
      manifest: { ...base, files },
      warnings,
      pruned: opts.keep !== undefined && out !== "-" ? pruneArchives(config, opts.keep) : [],
    };
  } catch (error) {
    await sink?.abort();
    throw error;
  } finally {
    rmSync(snapshot, { force: true });
  }
}
