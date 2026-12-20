import { loadConfig, type Config } from "../core/config.js";
import { inspectSchema } from "../core/migrations.js";
import { createBackup, listArchives, readPassphrase, restoreBackup, verifyBackup } from "../ops/backup.js";

import { takeFlag } from "./args.js";

/** Remove a bare `--flag` from args and say whether it was there. */
function takeSwitch(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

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

/** backup, backup verify, restore and db status: no runtime, so nothing opens or migrates the database. */
export async function dataCommand(cmd: "backup" | "restore" | "db", rawArgs: string[], usage: () => never): Promise<void> {
  const args = [...rawArgs];
  const config = loadConfig();
  const passphrase = readPassphrase(takeFlag(args, "--passphrase-file"));
  if (cmd === "db") {
    if (args[0] !== "status") usage();
    const status = inspectSchema(config.dbPath, { backupsDir: config.backupsDir, integrity: true });
    console.log(JSON.stringify({ ...status, backups: listArchives(config) }, null, 2));
    if (status.state === "newer than this build" || status.state === "unreadable" ||
        (status.integrity && status.integrity.join() !== "ok")) process.exitCode = 1;
    return;
  }
  if (cmd === "backup" && args[0] === "verify") {
    const input = args[1];
    if (!input) usage();
    const result = await verifyBackup({ input, tmpDir: config.backupsDir, ...(passphrase !== undefined ? { passphrase } : {}) });
    const { files: _files, excluded, ...manifest } = result.manifest;
    console.log(JSON.stringify({ ...result, manifest: { ...manifest, excluded } }, null, 2));
    if (!result.schema.restorable) process.exitCode = 1;
    return;
  }
  if (cmd === "backup") {
    const out = takeFlag(args, "--out");
    const keepRaw = takeFlag(args, "--keep");
    const includeWorkspace = takeSwitch(args, "--include-workspace");
    const includeVaultKey = takeSwitch(args, "--include-vault-key");
    if (args.length > 0) usage();
    const keep = keepRaw === undefined ? undefined : Number(keepRaw);
    const result = await createBackup({
      config, includeWorkspace, includeVaultKey,
      ...(out !== undefined ? { out } : {}),
      ...(passphrase !== undefined ? { passphrase } : {}),
      ...(keep !== undefined ? { keep } : {}),
    });
    const { files, excluded, ...manifest } = result.manifest;
    const summary = JSON.stringify({
      out: result.out, bytes: result.bytes, files: files.length, manifest, excluded, pruned: result.pruned,
    }, null, 2);
    // With --out - the archive is on stdout, so the summary goes to stderr.
    if (result.out === "-") console.error(summary);
    else console.log(summary);
    for (const warning of result.warnings) console.error(`warning: ${warning}`);
    return;
  }
  const force = takeSwitch(args, "--force");
  const noStop = takeSwitch(args, "--no-stop");
  const input = args[0];
  if (!input || args.length > 1) usage();
  const result = await restoreBackup({
    config, input, force, stop: !noStop,
    ...(passphrase !== undefined ? { passphrase } : {}),
  });
  console.log(JSON.stringify(result, null, 2));
  for (const warning of result.warnings) console.error(`warning: ${warning}`);
}
