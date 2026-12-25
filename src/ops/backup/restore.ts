import { Database } from "bun:sqlite";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { Config } from "../../core/config.js";
import { openDb } from "../../core/db.js";
import { replaceKeyFile, vaultKeyPath } from "../../core/sealed-file.js";
import { isDamaged, SCHEMA_VERSION } from "../../core/schema-version.js";
import { forgetDiscordPlaces } from "../../gateway/discord/catch-up.js";
import { reclaimStaleRunning } from "../../inbox/store.js";
import { markSendingUncertain } from "../../outbox/store.js";
import { expireDeferredCalls } from "../../permissions/defer.js";
import { type VaultKeyCheck, checkVaultKey } from "../../vault/store.js";
import { releaseExpiredHolds } from "../../wallet/ledger.js";
import { checkDatabase, ensurePrivateDir, fileTimestamp, writeEntryFile } from "./files.js";
import { BackupError, type Manifest } from "./format.js";
import { type ArchiveInput, readArchive } from "./read.js";

const FAR_FUTURE = "9999-12-31T23:59:59.999Z";

/** Resolve an archive path under a root, and prove it stays there. */
function targetFor(root: string, relative: string): string {
  const full = path.resolve(root, ...relative.split("/"));
  if (full !== root && !full.startsWith(root + path.sep))
    throw new BackupError(`archive entry ${relative} escapes the target`);
  return full;
}

export type RestoreOptions = {
  config: Config;
  input: ArchiveInput;
  passphrase?: string;
  /** Replace a DATA_DIR that already holds data. */
  force?: boolean;
  /** Create the STOP file so nothing runs until `nightporter resume` (default true). */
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
  } catch (error) {
    // Nothing can run on a damaged database, and a restore must be able to replace it.
    if (isDamaged(error)) return [];
    throw error;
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
      "`nightporter service stop`, `systemctl stop nightporter` for a system unit, or `docker compose stop agent` and run the restore with " +
      "`docker compose run --rm -T agent restore - < backup.npbak`. A crashed process's lease expires after 30 s.",
  );
}

/** True when DATA_DIR holds anything but empty directories, backups/ and secrets/, which a restore keeps. */
function hasData(config: Config): boolean {
  const walk = (dir: string): boolean => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if ([config.backupsDir, config.secretsDir].includes(full) || item.name.startsWith(".restore-")) continue;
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
function reconcileAfterRestore(db: Database): ReconcileReport {
  db.run("DELETE FROM operator_sessions");
  forgetDiscordPlaces(db);
  skipUsedOutboxIds(db);
  const inboxes = db
    .query<{ inbox_id: string }, []>("SELECT DISTINCT inbox_id FROM events WHERE status = 'running'")
    .all();
  let eventsRequeued = 0;
  for (const { inbox_id: inboxId } of inboxes) eventsRequeued += reclaimStaleRunning(db, inboxId);
  const outboxUncertain = markSendingUncertain(
    db,
    "uncertain: was being sent when the backup was taken and may have been delivered; check, then `nightporter outbox reconcile <id> missing`",
  );
  const approvalsExpired = expireDeferredCalls(db);
  // No run survives a restore, so every open hold is released.
  const holdsReleased = releaseExpiredHolds(db, FAR_FUTURE);
  const leasesCleared = db
    .query("UPDATE leases SET expires_at = ? WHERE expires_at > ?")
    .run(new Date().toISOString(), new Date().toISOString()).changes;
  return { eventsRequeued, outboxUncertain, approvalsExpired, holdsReleased, leasesCleared };
}

type Staging = { work: string; dataRoot: string; workspaceRoot: string };

/** Extract the archive next to the live data and check everything in it. Removes what it wrote on failure. */
async function extractArchive(opts: RestoreOptions, now: Date, staging: Staging): Promise<Manifest> {
  const { config } = opts;
  const { work, dataRoot, workspaceRoot } = staging;
  ensurePrivateDir(work);
  ensurePrivateDir(dataRoot);
  try {
    const target = (entry: string) => {
      const [root = "", ...relative] = entry.split("/");
      return targetFor(root === "data" ? dataRoot : workspaceRoot, relative.join("/"));
    };
    const manifest = await readArchive(opts.input, opts.passphrase, async (entry, mode, _size, data) => {
      await writeEntryFile(target(entry), entry.startsWith("data/") ? 0o600 : (mode & 0o755) | 0o600, data);
    });
    for (const { path: entry, modified } of manifest.files) {
      if (modified !== undefined) utimesSync(target(entry), modified / 1_000, modified / 1_000);
    }
    const restoredDb = path.join(dataRoot, path.basename(config.dbPath));
    if (!existsSync(restoredDb)) throw new BackupError("archive has no database");
    const archiveSchema = checkDatabase(restoredDb);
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
    // The service may have started while we read.
    assertNotRunning(config);
    return manifest;
  } catch (error) {
    rmSync(work, { recursive: true, force: true });
    throw error;
  }
}

/** Move the live data aside and the restored data in. Returns the folder that holds the old data. */
function swapIn(config: Config, staging: Staging, withWorkspace: boolean, now: Date): string {
  const { work, dataRoot, workspaceRoot } = staging;
  ensurePrivateDir(config.backupsDir);
  const aside = path.join(config.backupsDir, `pre-restore-${fileTimestamp(now)}`);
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
  // Left in place: what a backup never holds (secrets, browser sign-ins, the SDK home),
  // and the checkpoints when this archive does not bring its own.
  const secrets = path.basename(config.secretsDir);
  const incoming = new Set(readdirSync(dataRoot).filter((name) => name !== secrets));
  const keep = new Set([
    path.basename(config.backupsDir),
    path.basename(work),
    path.basename(config.secretsDir),
    path.basename(config.browserProfileDir),
    path.basename(config.sdkHomeDir),
    "update.json",
  ]);
  keep.add(path.basename(config.checkpointsDir));
  for (const name of incoming) keep.delete(name);
  for (const name of readdirSync(config.dataDir)) {
    if (keep.has(name)) continue;
    renameSync(path.join(config.dataDir, name), path.join(aside, name));
  }
  for (const name of incoming) {
    renameSync(path.join(dataRoot, name), path.join(config.dataDir, name));
  }
  const newKey = path.join(dataRoot, secrets, path.basename(vaultKeyPath(config)));
  if (existsSync(newKey)) {
    // The archive's records need its key, and the secrets that stay here must open with it too.
    if (existsSync(config.secretsDir)) cpSync(config.secretsDir, path.join(aside, secrets), { recursive: true });
    replaceKeyFile(config, newKey);
  }
  if (withWorkspace && existsSync(workspaceRoot)) {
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
  return aside;
}

/** What the operator still has to do before the restored agent can open all its secrets and files. */
function restoreWarnings(db: Database, config: Config, manifest: Manifest, vault: VaultKeyCheck): string[] {
  const warnings: string[] = [];
  if (manifest.vaultKey === "env" && !config.vaultKey) {
    warnings.push("the backup's vault key came from VAULT_KEY; set the same VAULT_KEY before resuming");
  }
  if (manifest.vaultKey === "excluded" && vault.source === "none") {
    warnings.push(
      "the vault key was not in the backup; put the original DATA_DIR/secrets/vault.key back, or set VAULT_KEY",
    );
  }
  const lost = vault.keyId === null ? 0 : mcpServersSealedElsewhere(db, vault.keyId);
  if (lost > 0) {
    warnings.push(
      `the stored credentials of ${lost} MCP server${lost === 1 ? "" : "s"} were sealed with another vault key; put the original DATA_DIR/secrets/vault.key back (or set VAULT_KEY), or enter them again`,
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
  return warnings;
}

function restoredState(db: Database): RestoreResult["state"] {
  const count = (sql: string) => db.query<{ n: number }, []>(sql).get()?.n ?? 0;
  return {
    pendingEvents: count("SELECT count(*) AS n FROM events WHERE status = 'pending'"),
    pendingApprovals: count("SELECT count(*) AS n FROM deferred_calls WHERE status = 'pending'"),
    queuedOutbox: count("SELECT count(*) AS n FROM outbox WHERE status = 'pending'"),
    uncertainOutbox: count(
      "SELECT count(*) AS n FROM outbox WHERE status = 'failed' AND json_extract(meta, '$.uncertain') = 1",
    ),
    activeTimers: count("SELECT count(*) AS n FROM timers WHERE status = 'active'"),
  };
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
  assertNotRunning(config);
  if (hasData(config) && !opts.force) {
    throw new BackupError(`${config.dataDir} already holds data; add --force to move it aside and restore over it`);
  }
  const work = path.join(config.dataDir, `.restore-${fileTimestamp(now)}`);
  const staging = { work, dataRoot: path.join(work, "data"), workspaceRoot: path.join(work, "workspace") };
  const manifest = await extractArchive(opts, now, staging);
  const aside = swapIn(config, staging, manifest.workspace, now);

  const db = openDb(config.dbPath);
  try {
    const reconciled = reconcileAfterRestore(db);
    const vault = checkVaultKey(db, config);
    const warnings = restoreWarnings(db, config, manifest, vault);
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
      state: restoredState(db),
      vault,
      warnings,
      next: [
        ...(stopped ? ["review, then `nightporter resume` to let the agent run and send"] : []),
        ...(reconciled.outboxUncertain > 0
          ? [
              "check the receivers of uncertain outbox rows, then `nightporter outbox reconcile <id> missing` the ones that did not arrive",
            ]
          : []),
        "`nightporter approval list` for approvals still waiting",
        "`nightporter doctor` to check the configuration",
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
