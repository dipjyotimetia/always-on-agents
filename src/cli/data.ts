import { loadConfig, type Config } from "../core/config.js";
import { inspectSchema } from "../core/migrations.js";
import { createBackup, listArchives, readPassphrase, restoreBackup, verifyBackup } from "../ops/backup.js";

/** Schema and backup state for `doctor` and `db status`. */
export function databaseSummary(config: Config) {
  const status = inspectSchema(config.dbPath, { backupsDir: config.backupsDir, integrity: true });
  const last = status.migrations.at(-1);
  const archives = listArchives(config);
  return {
    schema: { stored: status.stored, supported: status.supported, state: status.state },
    integrity: status.integrity?.join("; ") ?? status.error ?? "not checked",
    lastMigration: last ? { version: last.version, name: last.name, appliedAt: last.applied_at, appVersion: last.app_version } : null,
    preMigrateSnapshots: status.snapshots.length,
    latestBackup: archives[0] ?? null,
  };
}

// backup, backup verify, restore and db status: no runtime, so nothing opens or migrates the database.

export interface PassphraseOptions {
  passphraseFile?: string;
}

function passphraseFrom(options: PassphraseOptions): { passphrase?: string } {
  const passphrase = readPassphrase(options.passphraseFile);
  return passphrase !== undefined ? { passphrase } : {};
}

export function dbStatusCommand(): void {
  const config = loadConfig();
  const status = inspectSchema(config.dbPath, { backupsDir: config.backupsDir, integrity: true });
  console.log(JSON.stringify({ ...status, backups: listArchives(config) }, null, 2));
  if (status.state === "newer than this build" || status.state === "unreadable" ||
      (status.integrity && status.integrity.join() !== "ok")) process.exitCode = 1;
}

export async function backupVerifyCommand(input: string, options: PassphraseOptions): Promise<void> {
  const config = loadConfig();
  const result = await verifyBackup({ input, tmpDir: config.backupsDir, ...passphraseFrom(options) });
  const { files: _files, excluded, ...manifest } = result.manifest;
  console.log(JSON.stringify({ ...result, manifest: { ...manifest, excluded } }, null, 2));
  if (!result.schema.restorable) process.exitCode = 1;
}

export interface BackupOptions extends PassphraseOptions {
  out?: string;
  keep?: number;
  includeWorkspace?: boolean;
  includeVaultKey?: boolean;
}

export async function backupCommand(options: BackupOptions): Promise<void> {
  const config = loadConfig();
  const result = await createBackup({
    config,
    includeWorkspace: options.includeWorkspace === true,
    includeVaultKey: options.includeVaultKey === true,
    ...(options.out !== undefined ? { out: options.out } : {}),
    ...(options.keep !== undefined ? { keep: options.keep } : {}),
    ...passphraseFrom(options),
  });
  const { files, excluded, ...manifest } = result.manifest;
  const summary = JSON.stringify({
    out: result.out, bytes: result.bytes, files: files.length, manifest, excluded, pruned: result.pruned,
  }, null, 2);
  // With --out - the archive is on stdout, so the summary goes to stderr.
  if (result.out === "-") console.error(summary);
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
  const result = await restoreBackup({
    config, input, force: options.force === true, stop: options.stop !== false, ...passphraseFrom(options),
  });
  console.log(JSON.stringify(result, null, 2));
  for (const warning of result.warnings) console.error(`warning: ${warning}`);
}
