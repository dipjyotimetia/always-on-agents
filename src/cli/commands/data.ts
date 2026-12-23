import { type Command, Option } from "commander";
import type { OutputOptions } from "../output.js";
import { data, integer, jsonOption, passphraseOption, runtime, store } from "./shared.js";

/** Backups, the database and observability. */
export function addDataCommands(program: Command): void {
  program.commandsGroup("Data and observability:");

  const backup = passphraseOption(program.command("backup"))
    .description("database snapshot, memory and operator files in one archive")
    .option("--out <file>", "archive path, or - for stdout (default DATA_DIR/backups/backup-<time>.npbak)")
    .option("--include-workspace", "include the workspace")
    .option("--include-vault-key", "include the vault key (needs a passphrase)")
    .option("--keep <n>", "keep the newest n archives", integer("keep", 1))
    .addOption(new Option("--managed").hideHelp())
    .action(
      async (options: {
        managed?: boolean;
        out?: string;
        keep?: number;
        includeWorkspace?: boolean;
        includeVaultKey?: boolean;
        passphraseFile?: string;
      }) => (await data()).backupCommand(options),
    );
  passphraseOption(backup.command("verify"))
    .description("check checksums, decryption and the database's integrity")
    .argument("<file>", "archive, or - for stdin")
    .action(async (file: string, options: { passphraseFile?: string }) =>
      (await data()).backupVerifyCommand(file, options),
    );

  passphraseOption(program.command("restore"))
    .description("restore into DATA_DIR with the service stopped; sets STOP")
    .argument("<file>", "archive, or - for stdin")
    .option("--force", "replace existing data")
    .option("--no-stop", "do not set STOP after restoring")
    .action(async (file: string, options: { passphraseFile?: string; force?: boolean; stop: boolean }) =>
      (await data()).restoreCommand(file, options),
    );

  program
    .command("db")
    .description("database schema")
    .command("status")
    .description("schema version and integrity_check")
    .action(async () => (await data()).dbStatusCommand());

  const telemetry = program.command("telemetry").description("OpenTelemetry and Langfuse");
  telemetry
    .command("status")
    .description("settings (never keys)")
    .action(async () => (await runtime()).telemetryStatusCommand());
  telemetry
    .command("test")
    .description("send one test trace and report what each destination accepted")
    .action(async () => (await runtime()).telemetryTest());

  jsonOption(program.command("usage"))
    .description("tokens and estimated cost by day and agent")
    .argument("[days]", "days", integer("days", 1), 7)
    .action(async (days: number, options: OutputOptions) => (await store()).usage(days, options));

  program
    .command("pricing")
    .description("per-model prices in use and where each came from")
    .action(async () => (await store()).pricing());
}
