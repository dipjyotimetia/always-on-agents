#!/usr/bin/env bun
import { getDeferredCall, submitApproval } from "./permissions/defer.js";
import { createRuntime } from "./core/runtime.js";
import { insertEvent } from "./inbox/store.js";
import {
  findRoutine, listRoutineHistory, listRoutines, parseRoutineSchedule, saveRoutine, setRoutinePaused, testRoutine,
} from "./timers/routines.js";
import { approveSkill, listSkills, rejectSkill, skillExists, skillSchedule } from "./memory/skills.js";
import { HEARTBEAT_INSTRUCTION, HEARTBEAT_ROUTINE } from "./agent/heartbeat.js";
import { goalLine, listGoals, readGoalText, setGoalStatus, isGoalStatus } from "./memory/goals.js";
import { listOffers, outreachState, reopenTopic } from "./outbox/offers.js";
import { diffCheckpoint, listCheckpoints, rollback } from "./tools/checkpoint.js";
import { loadAgents } from "./agent/custom-agents.js";
import { evaluatePolicy, loadPolicy } from "./policy/policy.js";
import { checkDocker, probeBwrap, resolveSandbox, runCommand } from "./tools/sandbox.js";
import { getUsageReport } from "./ops/metrics.js";
import { pricingDoctor, pricingReport } from "./ops/pricing-report.js";
import { DREAM_INSTRUCTION } from "./memory/dream.js";
import { createFollowup, createSchedule } from "./timers/store.js";
import { writeFileSync, unlinkSync, existsSync } from "node:fs";
import { getBacklogMetrics } from "./ops/metrics.js";
import { probeTelemetry, sendTestTrace, telemetryStatus, traceUrl } from "./ops/telemetry.js";
import { listSilences, silenceStats } from "./ops/silence.js";
import { trustsServeHeaders } from "./http/auth.js";
import { listSecretAccess } from "./secrets/broker.js";
import { listVault, putVault, retireVault, revealVault, vaultKeyPath } from "./vault/store.js";
import { fundAccount, inboxAccount, parseUsd, transfer, walletView } from "./wallet/ledger.js";
import { errorMessage } from "./util/errors.js";
import { parseJson, recordOrEmpty } from "./util/json.js";
import { loadConfig, type Config } from "./core/config.js";
import { inspectSchema, SchemaTooNewError } from "./core/migrations.js";
import { BackupError, createBackup, listArchives, readPassphrase, restoreBackup, verifyBackup } from "./ops/backup.js";
import { retryOutbox } from "./outbox/store.js";

function usage(): never {
  console.log(`always-on-agents

Usage:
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
  always-on outbox list|retry [id]  Recent outbox rows; queue a failed one again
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

  // These work on DATA_DIR directly and must not open (or migrate) the database first.
  if (cmd === "backup" || cmd === "restore" || cmd === "db") {
    await dataCommand(cmd, args);
    return;
  }

  const runtime = createRuntime();
  const ac = new AbortController();
  const shutdown = () => ac.abort();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  try {
    switch (cmd) {
      case "serve":
        await runtime.startAll(ac.signal);
        break;
      case "once":
        await runtime.runOnce();
        break;
      case "ingest": {
        const raw = args[0] ?? "{}";
        const parsed = parseJson(raw);
        const { source, sourceId, id: eventId, sessionKey, payload } = recordOrEmpty(parsed);
        const result = insertEvent(runtime.db, {
          source: String(source ?? "cli"),
          sourceId: String(sourceId ?? eventId ?? `cli-${Date.now()}`),
          sessionKey: sessionKey ? String(sessionKey) : null,
          payload: payload ?? parsed,
        });
        runtime.wake.signal();
        console.log(JSON.stringify({ inserted: result.inserted, event: result.event }));
        break;
      }
      case "followup": {
        const secs = Number(args[0] ?? 60);
        const note = args.slice(1).join(" ") || "cli follow-up";
        const timer = createFollowup(runtime.db, {
          dueAt: new Date(Date.now() + secs * 1000),
          note,
          minFollowupSeconds: runtime.config.minFollowupSeconds,
          maxActiveFollowups: runtime.config.maxActiveFollowups,
        });
        console.log(JSON.stringify(timer));
        break;
      }
      case "schedule": {
        const every = Number(args[0] ?? 3600);
        const timer = createSchedule(runtime.db, {
          dueAt: new Date(Date.now() + every * 1000),
          everyS: every,
          payload: { note: "cli schedule" },
        });
        console.log(JSON.stringify(timer));
        break;
      }
      case "routine": {
        const agent = takeFlag(args, "--agent");
        const skill = takeFlag(args, "--skill");
        const [action, name, every, ...instruction] = args;
        if (action === "list") {
          console.log(JSON.stringify({ agent: runtime.config.agentName, routines: listRoutines(runtime.db) }, null, 2));
          break;
        }
        if (!name) usage();
        switch (action) {
          case "save":
            if (name === HEARTBEAT_ROUTINE) {
              throw new Error("heartbeat is provisioned by the runtime; use: always-on heartbeat enable [cron]");
            }
            if (skill && !skillExists(runtime.config.skillsDir, skill)) throw new Error(`no approved skill named ${skill}`);
            console.log(JSON.stringify(saveRoutine(runtime.db, {
              name, ...parseRoutineSchedule(every ?? ""), instruction: instruction.join(" "),
              ...(agent ? { agent } : {}),
              ...(skill ? { skill } : {}),
            })));
            break;
          case "pause":
          case "resume":
            console.log(JSON.stringify(setRoutinePaused(runtime.db, name, action === "pause")));
            break;
          case "test":
            console.log(JSON.stringify(testRoutine(runtime.db, name)));
            break;
          case "history":
            console.log(JSON.stringify(listRoutineHistory(runtime.db, name), null, 2));
            break;
          default:
            usage();
        }
        break;
      }
      case "dream": {
        if (args[0] !== "enable") usage();
        const cron = args.slice(1).join(" ") || "30 3 * * *";
        console.log(JSON.stringify(saveRoutine(runtime.db, { name: "dream", cron, instruction: DREAM_INSTRUCTION })));
        break;
      }
      case "heartbeat": {
        const [action, ...cronParts] = args;
        if (action === "enable") {
          const cron = cronParts.join(" ").replace(/^cron:/, "").trim() || "0 * * * *";
          saveRoutine(runtime.db, { name: HEARTBEAT_ROUTINE, cron, instruction: HEARTBEAT_INSTRUCTION });
          console.log(JSON.stringify(setRoutinePaused(runtime.db, HEARTBEAT_ROUTINE, false)));
        } else if (action === "disable") {
          if (!findRoutine(runtime.db, HEARTBEAT_ROUTINE)) throw new Error("the heartbeat routine does not exist");
          console.log(JSON.stringify(setRoutinePaused(runtime.db, HEARTBEAT_ROUTINE, true)));
        } else usage();
        break;
      }
      case "goal": {
        const [action, slug] = args;
        const { memoryDir } = runtime.config;
        if (action === "list") {
          console.log(listGoals(memoryDir).map(goalLine).join("\n") || "no goals");
        } else if (action === "show" && slug) {
          process.stdout.write(readGoalText(memoryDir, slug));
        } else if (slug && (action === "pause" || action === "resume" || action === "abandon" || action === "complete")) {
          const status = { pause: "paused", resume: "active", abandon: "abandoned", complete: "completed" }[action];
          if (!isGoalStatus(status)) usage();
          console.log(goalLine(setGoalStatus(memoryDir, slug, status)));
        } else usage();
        break;
      }
      case "offers": {
        const [action, topic] = args;
        if (action === undefined) {
          console.log(JSON.stringify({
            now: outreachState(runtime.db, runtime.config),
            offers: listOffers(runtime.db, 20),
          }, null, 2));
        } else if (action === "reopen" && topic) {
          console.log(JSON.stringify({ topic, reopened: reopenTopic(runtime.db, topic) }));
        } else usage();
        break;
      }
      case "agents":
        console.log(JSON.stringify([...loadAgents(runtime.config.agentsDir).values()], null, 2));
        break;
      case "skill": {
        const [action, name] = args;
        if (action === "list") console.log(JSON.stringify(listSkills(runtime.config.skillsDir), null, 2));
        else if (action === "pending") console.log(JSON.stringify(listSkills(runtime.config.skillsPendingDir), null, 2));
        else if (action === "approve" && name) {
          approveSkill(runtime.config.skillsDir, runtime.config.skillsPendingDir, name);
          console.log(JSON.stringify({ approved: name }));
        } else if (action === "reject" && name) {
          rejectSkill(runtime.config.skillsPendingDir, name);
          console.log(JSON.stringify({ rejected: name }));
        } else if (action === "schedule" && name) {
          if (name === HEARTBEAT_ROUTINE) throw new Error("heartbeat is a reserved routine name");
          const given = args.slice(2).join(" ").replace(/^cron:/, "").trim();
          const cron = given || skillSchedule(runtime.config.skillsDir, name);
          if (!cron) throw new Error(`give a cron expression, or add schedule: to the frontmatter of skill ${name}`);
          console.log(JSON.stringify(saveRoutine(runtime.db, { name, cron, skill: name, instruction: "" })));
        } else usage();
        break;
      }
      case "approval": {
        const [action, id] = args;
        if (action === "list") {
          console.log(JSON.stringify(runtime.db.query(
            "SELECT id, session_key, tool_name, created_at, expires_at FROM deferred_calls WHERE status = 'pending' ORDER BY created_at",
          ).all(), null, 2));
        } else if (action === "show" && id) {
          const row = getDeferredCall(runtime.db, id);
          if (!row) throw new Error(`no deferred call ${id}`);
          console.log(JSON.stringify({ ...row, arguments: parseJson(row.arguments_json) }, null, 2));
        } else if ((action === "approve" || action === "deny") && id) {
          console.log(JSON.stringify(submitApproval(runtime.db, id, action === "approve" ? "approved" : "denied")));
        } else usage();
        break;
      }
      case "untaint": {
        const [key] = args;
        if (!key) usage();
        const changed = runtime.db.prepare("UPDATE sessions SET tainted = 0 WHERE session_key = ?").run(key).changes;
        console.log(JSON.stringify({ sessionKey: key, cleared: changed > 0 }));
        break;
      }
      case "checkpoint": {
        const [action, id, file] = args;
        if (action === "list") console.log(JSON.stringify(listCheckpoints(runtime.config), null, 2));
        else if (action === "diff" && id) console.log(diffCheckpoint(runtime.config, id));
        else if (action === "rollback" && id) console.log(rollback(runtime.config, id, file));
        else usage();
        break;
      }
      case "policy": {
        const [action, tool, json] = args;
        if (action !== "check" || !tool) usage();
        const policy = loadPolicy(runtime.config.policyPath);
        const parsed = json ? recordOrEmpty(parseJson(json)) : {};
        console.log(JSON.stringify({
          untainted: evaluatePolicy(policy, { tool, args: parsed }),
          tainted: evaluatePolicy(policy, { tool, args: parsed, tainted: true }),
        }, null, 2));
        break;
      }
      case "secrets": {
        const [action, limit] = args;
        runtime.services();
        if (action === "list") {
          console.log(JSON.stringify({ onePassword: runtime.secrets.onePassword, secrets: runtime.secrets.describe() }, null, 2));
        } else if (action === "check") {
          const errors = await runtime.secrets.warm();
          console.log(JSON.stringify({ count: runtime.secrets.size, onePassword: runtime.secrets.onePassword, ok: errors.length === 0, errors }, null, 2));
        } else if (action === "audit") {
          console.log(JSON.stringify(listSecretAccess(runtime.db, Math.min(Number(limit ?? 50) || 50, 1000)), null, 2));
        } else usage();
        break;
      }
      case "vault": {
        const [action, name, kind, ...labelParts] = args;
        if (action === "list") {
          console.log(JSON.stringify(listVault(runtime.db), null, 2));
        } else if (!name || (action !== "retire" && action !== "reveal" && action !== "put")) {
          usage();
        } else if (action === "retire") {
          console.log(JSON.stringify(retireVault(runtime.db, name)));
        } else if (action === "reveal") {
          process.stdout.write(`${revealVault(runtime.db, runtime.config, name)}\n`);
        } else {
          if (!kind) usage();
          const secret = await readSecretStdin();
          console.log(JSON.stringify(putVault(runtime.db, runtime.config, {
            name, kind, label: labelParts.join(" "), secret,
          })));
        }
        break;
      }
      case "wallet": {
        const [action, ...rest] = args;
        if (action === "balance" || action === "ledger") {
          console.log(JSON.stringify(walletView(runtime.db, rest[0] ?? inboxAccount("default")), null, 2));
        } else if (action === "fund") {
          const [fundAccountId, usd, key, ...note] = rest;
          if (!fundAccountId || !usd || !key) usage();
          const entry = fundAccount(runtime.db, {
            accountId: fundAccountId, amount: parseUsd(usd), idempotencyKey: key,
            reason: note.join(" "), actor: "operator",
          });
          console.log(JSON.stringify({ id: entry.id, account: entry.account_id, wallet: walletView(runtime.db, fundAccountId) }));
        } else if (action === "transfer") {
          const [from, to, usd, key, ...note] = rest;
          if (!from || !to || !usd || !key) usage();
          const moved = transfer(runtime.db, {
            from, to, amount: parseUsd(usd), idempotencyKey: key, reason: note.join(" "), actor: "operator",
          });
          console.log(JSON.stringify({
            from: walletView(runtime.db, from),
            to: walletView(runtime.db, to),
            outId: moved.out.id,
            inId: moved.in.id,
          }));
        } else usage();
        break;
      }
      case "telemetry": {
        const status = telemetryStatus(runtime.config);
        if (args[0] === "status") {
          console.log(JSON.stringify(status, null, 2));
        } else if (args[0] === "test") {
          if (!status.enabled) {
            console.log(JSON.stringify({ ...status, sent: false, hint: "set OTEL_EXPORTER_OTLP_ENDPOINT or LANGFUSE_PUBLIC_KEY/LANGFUSE_SECRET_KEY" }, null, 2));
            process.exitCode = 1;
            break;
          }
          const { traceId, results } = await sendTestTrace();
          const ok = Object.values(results).every((result) => result?.ok === true);
          console.log(JSON.stringify({
            sent: true,
            traceId: traceId ?? null,
            ...(traceId && runtime.config.traceUrlTemplate ? { traceUrl: traceUrl(runtime.config.traceUrlTemplate, traceId) } : {}),
            destinations: results,
            ok,
          }, null, 2));
          if (!ok) process.exitCode = 1;
        } else usage();
        break;
      }
      case "doctor": {
        const probeExporters = args.includes("--probe");
        const sandbox = resolveSandbox(runtime.config);
        let probe = "skipped";
        if (sandbox === "docker") {
          await checkDocker(runtime.config);
          probe = `Docker command succeeded with ${runtime.config.dockerImage}`;
        } else if (sandbox === "none") {
          const bwrap = probeBwrap();
          if (!bwrap.ok) probe = bwrap.reason;
        }
        if (sandbox === "bwrap") {
          const result = await runCommand(runtime.config, {
            command: `test -e "${runtime.config.dbPath}" && echo visible || echo hidden`,
          });
          probe = `data dir ${result.stdout.trim() || result.stderr.trim()} inside the sandbox`;
        }
        runtime.services();
        console.log(JSON.stringify({
          engine: runtime.config.engine,
          sandbox,
          sandboxProbe: probe,
          sandboxNetwork: runtime.config.sandboxNetwork,
          workspace: runtime.config.workspaceDir,
          readRoots: runtime.config.readRoots,
          dataDir: runtime.config.dataDir,
          webhookSecret: runtime.config.webhookSecret ? "set" : "missing",
          secrets: { count: runtime.secrets.size, onePassword: runtime.secrets.onePassword },
          vault: {
            entries: listVault(runtime.db).length,
            key: runtime.config.vaultKey ? "VAULT_KEY" : existsSync(vaultKeyPath(runtime.config)) ? "DATA_DIR/vault.key" : "not created",
          },
          wallet: walletView(runtime.db, inboxAccount("default")),
          chat: runtime.adapters.map((adapter) => adapter.name),
          connectors: runtime.connectors.map((connector) => connector.name),
          ...(runtime.config.agentmailInboxId ? {
            email: {
              inbox: runtime.config.agentmailInboxId,
              websocket: Boolean(runtime.config.agentmailWebsocketUrl),
              pollSeconds: runtime.config.agentmailPollSeconds,
              allowedSenders: runtime.config.agentmailAllowedSenders.length ? runtime.config.agentmailAllowedSenders : "any (all tainted)",
            },
          } : {}),
          inContainer: existsSync("/.dockerenv") || existsSync("/run/.containerenv"),
          agents: [...loadAgents(runtime.config.agentsDir).keys()],
          skills: listSkills(runtime.config.skillsDir).map((skill) => skill.name),
          runningAsRoot: process.getuid?.() === 0,
          database: databaseSummary(runtime.config),
          tailscale: await tailscaleDoctor(runtime),
          pricing: pricingDoctor(runtime.config),
          telemetry: {
            ...telemetryStatus(runtime.config),
            ...(probeExporters ? { probe: await probeTelemetry(runtime.config) } : {}),
          },
        }, null, 2));
        break;
      }
      case "usage":
        console.log(JSON.stringify(getUsageReport(runtime.db, Number(args[0] ?? 7)), null, 2));
        break;
      case "pricing":
        console.log(JSON.stringify(pricingReport(runtime.config), null, 2));
        break;
      case "outbox": {
        const [action, id] = args;
        if (action === "list") {
          console.log(JSON.stringify(runtime.db.query(
            `SELECT id, channel, status, attempts, created_at, updated_at, json_extract(meta, '$.error') AS error,
                    json_extract(meta, '$.uncertain') AS uncertain
             FROM outbox ORDER BY id DESC LIMIT 50`,
          ).all(), null, 2));
        } else if (action === "retry" && id && /^\d+$/.test(id)) {
          const queued = retryOutbox(runtime.db, Number(id));
          console.log(JSON.stringify({ id: Number(id), queued, ...(queued ? {} : { reason: "not a failed outbox row" }) }));
          if (!queued) process.exitCode = 1;
        } else usage();
        break;
      }
      case "stop":
        writeFileSync(runtime.config.stopPath, `stopped at ${new Date().toISOString()}\n`);
        console.log(JSON.stringify({ stop: true, path: runtime.config.stopPath }));
        break;
      case "resume":
        if (existsSync(runtime.config.stopPath)) unlinkSync(runtime.config.stopPath);
        console.log(JSON.stringify({ stop: false }));
        break;
      case "metrics":
        console.log(JSON.stringify(getBacklogMetrics(runtime.db, runtime.config), null, 2));
        break;
      case "silences":
        console.log(
          JSON.stringify(
            {
              stats: silenceStats(runtime.db),
              recent: listSilences(runtime.db, { limit: 20 }),
            },
            null,
            2,
          ),
        );
        break;
      default:
        usage();
    }
  } finally {
    await runtime.close();
  }
}

/** Remove `--flag value` from args and return the value. */
function takeFlag(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
}

/** One secret from stdin. A trailing newline is stripped; the value is never taken from argv. */
async function readSecretStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("vault secret must be passed on stdin");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  let text = Buffer.concat(chunks).toString("utf8");
  if (text.endsWith("\n")) text = text.slice(0, -1);
  return text;
}

/** What the control UI looks like from the tailnet, and the command that publishes it. */
async function tailscaleDoctor(runtime: ReturnType<typeof createRuntime>) {
  const { config } = runtime;
  if (!runtime.tailscale) return { configured: false };
  const client = runtime.tailscale;
  const self = await client.self().catch((error: unknown) => errorMessage(error));
  if (typeof self === "string" || !self) {
    return { reachable: false, socket: config.tailscaleSocket, error: self ?? "not logged in" };
  }
  const loopback = ["127.0.0.1", "::1", "localhost"].includes(config.host);
  return {
    reachable: true,
    node: self.dnsName,
    ips: self.ips,
    users: config.tailscaleUsers,
    headerSignIn: trustsServeHeaders(config),
    serve: config.tailscaleServeSocket
      ? `sudo tailscale serve --bg unix:${config.tailscaleServeSocket}`
      : loopback ? `sudo tailscale serve --bg ${config.port}` : null,
    url: self.dnsName ? `https://${self.dnsName}/ui` : null,
    warnings: [
      ...(config.tailscaleUsers.length === 0 ? ["TAILSCALE_USERS is empty: the UI asks for APPROVAL_SECRET"] : []),
      ...(config.tailscaleUsers.length > 0 && !trustsServeHeaders(config) && loopback
        ? ["TAILSCALE_SERVE_SOCKET is unset: tailscale serve users must enter APPROVAL_SECRET"] : []),
      ...(!config.tailscaleHostname ? ["set TAILSCALE_HOSTNAME=auto so the tailnet name passes the Host check"] : []),
    ],
  };
}

/** Remove a bare `--flag` from args and say whether it was there. */
function takeSwitch(args: string[], flag: string): boolean {
  const index = args.indexOf(flag);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

/** Schema and backup state for `doctor` and `db status`. */
function databaseSummary(config: Config) {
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
async function dataCommand(cmd: "backup" | "restore" | "db", rawArgs: string[]): Promise<void> {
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

main().catch((err) => {
  // Operator mistakes get one line; anything else keeps its stack.
  if (err instanceof BackupError || err instanceof SchemaTooNewError) console.error(`error: ${err.message}`);
  else console.error(err);
  process.exit(1);
});
