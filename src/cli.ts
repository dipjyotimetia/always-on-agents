#!/usr/bin/env bun
import { localCommands, localControl } from "./operator/local.js";

function usage(): never {
  console.log(`always-on-agents

Usage:
  always-on auth setup|status|change-password|reset-password|revoke-all
  always-on login [--server <origin>] [--password-stdin]
  always-on whoami|logout [--server <origin>]
  always-on remote status|approval list|approval approve <id>|approval deny <id> [--server <origin>]
  always-on serve              Start HTTP + worker + scheduler + dispatcher
  always-on once               Fire timers, process one worker batch, drain outbox
  always-on ingest <json>      Insert an inbox event (JSON object)
  always-on followup <secs> [note]
  always-on schedule <secs>    Create recurring schedule every <secs>
  always-on routine save [--agent <name>] [--skill <skill>] <name> <secs|cron:EXPR|@daily> [instruction]
                               The instruction is optional when --skill is given
  always-on routine list|pause|resume|test|history [name]
  always-on dream enable [cron]  Nightly memory curation routine (default 03:30)
  always-on heartbeat enable [cron]  Routine that advances active goals (default hourly)
  always-on heartbeat disable  Pause the heartbeat routine
  always-on goal list          Goals, one line each
  always-on goal show <slug>   Print a goal file
  always-on goal pause|resume|abandon|complete <slug>
  always-on offers             Recent offers and whether an offer is allowed now
  always-on offers reopen <topic>  Allow offers about a declined topic again
  always-on agents             List custom agents from DATA_DIR/agents
  always-on skill list|pending|approve|reject [name]
  always-on skill schedule <skill> [cron]  Run a skill as a routine (cron or its schedule: frontmatter)
  always-on approval list|show|approve|deny [id]
  always-on untaint <session-key>  Clear a session's untrusted-content mark
  always-on checkpoint list|diff|rollback [id] [file]
  always-on policy check <tool> [json-args]
  always-on secrets list|check|audit [limit]  Secret catalog, a fetch test (no values), access log
  always-on vault put <name> <secret|note> <label>
                               Seal a value from stdin (not argv). Reference it as vault:<name>
  always-on vault list|retire|reveal [name]
  always-on wallet balance [account]
  always-on wallet ledger [account]
  always-on wallet fund <account> <usd> <idempotencyKey> [note]
  always-on wallet transfer <from> <to> <usd> <idempotencyKey> [note]
  always-on doctor [--probe]   Check sandbox, workspace and configuration
                               --probe also sends an empty OTLP request to each telemetry destination
  always-on telemetry status   OpenTelemetry / Langfuse settings (never keys)
  always-on telemetry test     Send one test trace, flush it, print what each destination accepted
  always-on usage [days]       Tokens and estimated cost by day and agent
  always-on pricing            Per-model prices in use, and whether each came from pricing.json, the built-in table or the fallback
  always-on backup [--out <file>|-] [--passphrase-file <file>] [--include-workspace]
                   [--include-vault-key] [--keep <n>]
                               Database snapshot, memory and operator files in one archive
                               (default DATA_DIR/backups/backup-<time>.aoa; - writes to stdout)
  always-on backup verify <file|-> [--passphrase-file <file>]
                               Check checksums, decryption and the database's integrity
  always-on restore <file|-> [--passphrase-file <file>] [--force] [--no-stop]
                               Restore into DATA_DIR with the service stopped; sets STOP
  always-on db status          Schema version, migrations, snapshots, integrity_check
  always-on outbox list|uncertain|retry <id>|reconcile <id> sent|missing
  always-on stop               Create STOP kill switch
  always-on resume             Remove STOP kill switch
  always-on metrics            Print backlog / STOP / budget metrics
  always-on silences           Export recent silence outcomes for eval labeling

Env: see .env.example
`);
  process.exit(1);
}

async function main(): Promise<void> {
  const [cmd, ...args] = process.argv.slice(2);
  if (!cmd) usage();

  if (["auth", "login", "whoami", "logout", "remote"].includes(cmd)) {
    const { operatorCommand } = await import("./operator/cli.js");
    await operatorCommand(cmd, args);
    return;
  }

  // These work on DATA_DIR directly and must not open (or migrate) the database first.
  if (cmd === "backup" || cmd === "restore" || cmd === "db") {
    const { dataCommand } = await import("./cli/data.js");
    await dataCommand(cmd, args, usage);
    return;
  }

  if (localCommands.has(cmd)) {
    console.log(JSON.stringify(localControl(cmd, args), null, 2));
    return;
  }
  const { runtimeCommand } = await import("./cli/runtime.js");
  await runtimeCommand(cmd, args, usage);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? `error: ${err.message}` : "Command failed.");
  process.exitCode = 1;
});
