import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { copyFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { selfCommand } from "../core/self.js";
import { enqueueOutbox } from "../outbox/store.js";
import { errorMessage } from "../util/errors.js";
import { verifyBackup } from "./backup/read.js";
import { listArchives } from "./backup/files.js";
import { BackupError } from "./backup/format.js";
import { createBackup } from "./backup/create.js";
import { log } from "./log.js";

/** A backup is due when the newest archive is older than this. */
export const BACKUP_EVERY_MS = 24 * 3_600_000;
const CHECK_EVERY_MS = 3_600_000;
const FIRST_CHECK_MS = 60_000;
const CHILD_TIMEOUT_MS = 30 * 60_000;
const SPARE_BYTES = 64 * 1024 * 1024;

export type ManagedBackup = {
  out: string;
  bytes: number;
  encrypted: boolean;
  copy: string | null;
  pruned: string[];
  warnings: string[];
};

function archivesIn(dir: string): string[] {
  return readdirSync(dir)
    .filter((name) => /^backup-.+\.npbak$/.test(name))
    .sort()
    .reverse()
    .map((name) => path.join(dir, name));
}

/** Keeps the archive just written, whatever date the names of the others give. */
function prune(archives: string[], keep: number, written: string): string[] {
  const old = archives.filter((file) => path.basename(file) !== path.basename(written)).slice(Math.max(0, keep - 1));
  for (const file of old) rmSync(file, { force: true });
  return old;
}

/** Temporary files a killed backup left behind. Only names this module's tools create, and only old ones. */
function sweepLeftovers(dir: string, now = Date.now()): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    if (!/^\.(snapshot|verify)-|^backup-.+\.npbak\.partial-\d+$/.test(name)) continue;
    const file = path.join(dir, name);
    if (now - statSync(file).mtimeMs > 2 * CHILD_TIMEOUT_MS) rmSync(file, { recursive: true, force: true });
  }
}

function filesSize(dir: string): number {
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { withFileTypes: true, recursive: true }).reduce(
    (sum, item) =>
      sum +
      (item.isFile() ? (statSync(path.join(item.parentPath, item.name), { throwIfNoEntry: false })?.size ?? 0) : 0),
    0,
  );
}

/** Refuse before writing: filling the disk would stop the agent itself. The snapshot, archive and check each need a copy. */
function assertSpace(config: Config): void {
  if (!existsSync(config.dbPath)) return;
  const stats = statfsSync(config.dataDir);
  const free = stats.bavail * stats.bsize;
  // The transcripts, a file for each run, can outgrow the database. They go into the archive only.
  const need =
    statSync(config.dbPath).size * 3 + filesSize(config.transcriptsDir) + filesSize(config.memoryDir) + SPARE_BYTES;
  if (free < need) {
    throw new BackupError(
      `not enough free disk space for a backup: ${Math.floor(free / 1e6)} MB free, about ${Math.ceil(need / 1e6)} MB needed`,
    );
  }
}

const copyFolder = (root: string, instanceId: string | null) =>
  path.join(root, `nightporter-${(instanceId ?? "unknown").slice(0, 8)}`);

/**
 * Copy an archive to BACKUP_COPY_DIR/<instance>/. The folder itself must exist,
 * so an unmounted disk is an error rather than a new folder on the system disk,
 * and pruning stays inside this instance's own subfolder.
 */
async function copyArchive(root: string, instanceId: string | null, archive: string, keep: number): Promise<string> {
  if (!existsSync(root) || !statSync(root).isDirectory()) {
    throw new BackupError(`BACKUP_COPY_DIR ${root} does not exist; is the disk mounted?`);
  }
  const dir = copyFolder(root, instanceId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = path.join(dir, path.basename(archive));
  const partial = `${target}.partial`;
  try {
    await copyFile(archive, partial);
    chmodSync(partial, 0o600);
    if (statSync(partial).size !== statSync(archive).size) throw new BackupError(`the copy in ${dir} is incomplete`);
    renameSync(partial, target);
  } catch (error) {
    rmSync(partial, { force: true });
    throw error;
  }
  prune(archivesIn(dir), keep, target);
  return target;
}

/** Names the archive that was copied last. */
const lastCopyFile = (config: Pick<Config, "backupsDir">) => path.join(config.backupsDir, ".copied");
/** Names the archive that could not be copied, so that the service tries that one again and not a new backup. */
const pendingCopyFile = (config: Pick<Config, "backupsDir">) => path.join(config.backupsDir, ".copy-pending");

async function copyOrRemember(
  config: Config,
  root: string,
  instanceId: string | null,
  archive: string,
  keep: number,
): Promise<string> {
  const pending = pendingCopyFile(config);
  try {
    const copy = await copyArchive(root, instanceId, archive, keep);
    rmSync(pending, { force: true });
    writeFileSync(lastCopyFile(config), `${path.basename(archive)}\n`, { mode: 0o600 });
    return copy;
  } catch (error) {
    writeFileSync(pending, `${path.basename(archive)}\n`, { mode: 0o600 });
    throw new BackupError(`${archive} is saved, but not copied: ${errorMessage(error)}`);
  }
}

/** The archive whose copy failed, while it still exists and copies are wanted. */
function pendingCopy(config: Config): string | undefined {
  const pending = pendingCopyFile(config);
  if (!config.backupCopyDir || !existsSync(pending)) return undefined;
  const name = readFileSync(pending, "utf8").trim();
  return listArchives(config).find((file) => path.basename(file) === name);
}

function instanceIdOf(db: Db): string | null {
  return (
    db.query<{ value: string }, []>("SELECT value FROM schema_meta WHERE key = 'instance_id'").get()?.value ?? null
  );
}

/**
 * The backup the service makes every day, and `update` makes first: write an
 * archive, read it back in full, drop old ones, and copy it to BACKUP_COPY_DIR.
 * An archive that does not verify is deleted and never replaces a good one.
 */
export async function managedBackup(config: Config, passphrase: string | undefined): Promise<ManagedBackup> {
  sweepLeftovers(config.backupsDir);
  assertSpace(config);
  const secret = passphrase !== undefined ? { passphrase } : {};
  const result = await createBackup({ config, ...secret });
  try {
    await verifyBackup({ input: result.out, tmpDir: config.backupsDir, ...secret });
  } catch (error) {
    rmSync(result.out, { force: true });
    throw new BackupError(`the new backup did not verify and was deleted: ${errorMessage(error)}`);
  }
  // With 0 there are no daily backups, so every archive here was made by hand or for an update.
  const keep = config.backupKeep > 0 ? config.backupKeep : Number.POSITIVE_INFINITY;
  // Before the copy: a disk that stays away must not let the archives here pile up.
  const pruned = prune(listArchives(config), keep, result.out);
  const copy = config.backupCopyDir
    ? await copyOrRemember(config, config.backupCopyDir, result.manifest.instanceId, result.out, keep)
    : null;
  return {
    out: result.out,
    bytes: result.bytes,
    encrypted: result.manifest.encrypted,
    copy,
    pruned,
    warnings: result.warnings,
  };
}

/** Up to here a time ahead of the clock is a small correction of it, not an archive from a wrong date. */
const CLOCK_SLACK_MS = 3_600_000;

/**
 * Age of the newest archive in milliseconds, or null without one. An archive written while
 * the clock was wrong and ahead does not count, or no other would be made until that date.
 */
export function latestBackupAge(config: Pick<Config, "backupsDir">, now = Date.now()): number | null {
  return ageOfNewest(listArchives(config), now);
}

/**
 * The same for the newest archive that is in BACKUP_COPY_DIR too; one made by hand is not copied there.
 * By the time of the archive here: the other disk may be one of a machine whose clock is wrong.
 */
export function latestCopyAge(
  config: Pick<Config, "backupsDir" | "backupCopyDir">,
  db: Db,
  now = Date.now(),
): number | null {
  if (!config.backupCopyDir) return null;
  const dir = copyFolder(config.backupCopyDir, instanceIdOf(db));
  const copied = listArchives(config).filter((file) => existsSync(path.join(dir, path.basename(file))));
  return ageOfNewest(copied, now);
}

/**
 * Whether the archive copied last is less than a day old. Where the copy is by now does not matter: another
 * program may move it on, or the disk be unplugged, and a new backup each hour would push out the older ones.
 */
function copiedToday(config: Config, db: Db): boolean {
  const recent = (age: number | null) => age !== null && age < BACKUP_EVERY_MS;
  if (recent(latestCopyAge(config, db))) return true;
  if (!existsSync(lastCopyFile(config))) return false;
  const name = readFileSync(lastCopyFile(config), "utf8").trim();
  return recent(
    ageOfNewest(
      listArchives(config).filter((file) => path.basename(file) === name),
      Date.now(),
    ),
  );
}

function ageOfNewest(archives: string[], now: number): number | null {
  const ages = archives.flatMap((file) => {
    const written = statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    return written === undefined || written > now + CLOCK_SLACK_MS ? [] : [Math.max(0, now - written)];
  });
  return ages.length > 0 ? Math.min(...ages) : null;
}

/**
 * Run the backup in a child process: snapshotting and checking a large database
 * blocks, and the worker must keep renewing its lease meanwhile.
 */
function backupInChild(signal: AbortSignal): Promise<void> {
  const [file = process.execPath, ...args] = selfCommand();
  return new Promise((resolve, reject) => {
    const child = spawn(file, [...args, "backup", "--managed"], {
      stdio: ["ignore", "ignore", "pipe"],
      signal,
      timeout: CHILD_TIMEOUT_MS,
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
    });
    child.once("error", reject);
    child.once("close", (code, killed) => {
      if (code === 0) return resolve();
      const last = stderr
        .trim()
        .split("\n")
        .at(-1)
        ?.replace(/^error: /, "");
      reject(new Error(last || `backup exited with ${code ?? killed ?? "no status"}`));
    });
  });
}

/** One check: back up when due, and tell the operator once a day when it fails. */
export async function backupTick(opts: {
  db: Db;
  config: Config;
  signal: AbortSignal;
  run?: (signal: AbortSignal) => Promise<void>;
}): Promise<"off" | "fresh" | "done" | "failed"> {
  const { db, config, signal } = opts;
  if (config.backupKeep === 0) return "off";
  const recent = (age: number | null) => age !== null && age < BACKUP_EVERY_MS;
  const uncopied = recent(latestBackupAge(config)) ? pendingCopy(config) : undefined;
  const done = config.backupCopyDir ? copiedToday(config, db) : recent(latestBackupAge(config));
  if (done && !uncopied) return "fresh";
  try {
    if (uncopied && config.backupCopyDir)
      await copyOrRemember(config, config.backupCopyDir, instanceIdOf(db), uncopied, config.backupKeep);
    else await (opts.run ?? backupInChild)(signal);
    log.info("backup.done", { latest: listArchives(config)[0] ?? null });
    return "done";
  } catch (error) {
    if (signal.aborted) return "failed";
    const message = errorMessage(error);
    log.error("backup.failed", { error: message });
    enqueueOutbox(db, {
      channel: "notification",
      body: `The daily backup failed: ${message.slice(0, 300)}\nI try again every hour. Run \`nightporter backup\` to see the full error.`,
      idempotencyKey: `backup-failed:${new Date().toISOString().slice(0, 10)}`,
    });
    return "failed";
  }
}

/** The daily backup loop of `serve`. It never throws: a failed backup must not stop the agent. */
export async function runBackups(opts: { db: Db; config: Config; signal: AbortSignal }): Promise<void> {
  let wait = FIRST_CHECK_MS;
  while (!opts.signal.aborted) {
    await delay(wait, undefined, { signal: opts.signal }).catch(() => undefined);
    if (opts.signal.aborted) return;
    await backupTick(opts).catch((error: unknown) => log.error("backup.failed", { error: errorMessage(error) }));
    wait = CHECK_EVERY_MS;
  }
}
