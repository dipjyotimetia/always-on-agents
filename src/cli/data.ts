import { loadConfig, type Config } from "../core/config.js";
import { inspectSchema } from "../core/schema-version.js";
import { managedBackup } from "../ops/auto-backup.js";
import { readPassphrase } from "../ops/backup/crypto.js";
import { restoreBackup } from "../ops/backup/restore.js";
import { verifyBackup } from "../ops/backup/read.js";
import { listArchives } from "../ops/backup/files.js";
import { createBackup } from "../ops/backup/create.js";
import { serviceActive } from "./service-state.js";
import { tell } from "./terminal.js";

/** Schema and backup state for `doctor` and `db status`. */
export function databaseSummary(config: Config) {
  const status = inspectSchema(config.dbPath, { integrity: true });
  const archives = listArchives(config);
  return {
    schema: { stored: status.stored, supported: status.supported, state: status.state },
    integrity: status.integrity?.join("; ") ?? status.error ?? "not checked",
    latestBackup: archives[0] ?? null,
    /** The database file, when it cannot be opened and is not known to be damaged. */
    unopened: status.damaged === false ? status.path : null,
  };
}

// backup, backup verify, restore and db status: no runtime, so nothing here changes the database.

export interface PassphraseOptions {
  passphraseFile?: string;
}

function passphraseFrom(options: PassphraseOptions): { passphrase?: string } {
  const passphrase = readPassphrase(options.passphraseFile);
  return passphrase !== undefined ? { passphrase } : {};
}

export function dbStatusCommand(): void {
  const config = loadConfig();
  const status = inspectSchema(config.dbPath, { integrity: true });
  console.log(JSON.stringify({ ...status, backups: listArchives(config) }, null, 2));
  if (
    status.state === "does not match this build" ||
    status.state === "unreadable" ||
    (status.integrity && status.integrity.join() !== "ok")
  )
    process.exitCode = 1;
}

export async function backupVerifyCommand(input: string, options: PassphraseOptions): Promise<void> {
  const config = loadConfig();
  const result = await verifyBackup({ input, tmpDir: config.backupsDir, ...passphraseFrom(options) });
  const { files: _files, excluded, ...manifest } = result.manifest;
  console.log(JSON.stringify({ ...result, manifest: { ...manifest, excluded } }, null, 2));
  if (!result.schema.restorable) process.exitCode = 1;
}

export interface BackupOptions extends PassphraseOptions {
  /** The daily backup of `serve`: verify, copy to BACKUP_COPY_DIR, keep BACKUP_KEEP. */
  managed?: boolean;
  out?: string;
  keep?: number;
  includeWorkspace?: boolean;
  includeVaultKey?: boolean;
}

export async function backupCommand(options: BackupOptions): Promise<void> {
  const config = loadConfig();
  if (options.managed) {
    const { passphrase } = passphraseFrom(options);
    console.log(JSON.stringify(await managedBackup(config, passphrase), null, 2));
    return;
  }
  const result = await createBackup({
    config,
    includeWorkspace: options.includeWorkspace === true,
    includeVaultKey: options.includeVaultKey === true,
    ...(options.out !== undefined ? { out: options.out } : {}),
    ...(options.keep !== undefined ? { keep: options.keep } : {}),
    ...passphraseFrom(options),
  });
  const { files, excluded, ...manifest } = result.manifest;
  const summary = JSON.stringify(
    {
      out: result.out,
      bytes: result.bytes,
      files: files.length,
      manifest,
      excluded,
      pruned: result.pruned,
    },
    null,
    2,
  );
  // With --out - the archive is on stdout, so the summary goes to stderr.
  if (result.out === "-") tell(summary);
  else console.log(summary);
  for (const warning of result.warnings) console.error(`warning: ${warning}`);
}

export interface RestoreOptions extends PassphraseOptions {
  force?: boolean;
  /** False with --no-stop. */
  stop?: boolean;
}

export async function restoreCommand(input: string, options: RestoreOptions): Promise<void> {
  const config = loadConfig();
  // A damaged database cannot say who uses it, so ask the service manager.
  if (inspectSchema(config.dbPath).state === "unreadable" && serviceActive())
    throw new Error("the agent is running; stop it first with `nightporter service stop`");
  const result = await restoreBackup({
    config,
    input,
    force: options.force === true,
    stop: options.stop !== false,
    ...passphraseFrom(options),
  });
  console.log(JSON.stringify(result, null, 2));
  for (const warning of result.warnings) console.error(`warning: ${warning}`);
}
