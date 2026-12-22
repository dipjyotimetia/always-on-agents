import { createRuntime } from "../core/runtime.js";
import { insertEvent } from "../inbox/store.js";
import {
  deleteRoutine, findRoutine, listRoutineHistory, listRoutines, parseRoutineSchedule, saveRoutine, setRoutinePaused, testRoutine,
} from "../timers/routines.js";
import { approveSkill, listSkills, rejectSkill, skillExists, skillFromUntrusted, skillSchedule } from "../memory/skills.js";
import { HEARTBEAT_INSTRUCTION, HEARTBEAT_ROUTINE } from "../agent/heartbeat.js";
import { goalLine, listGoals, readGoalText, setGoalStatus, isGoalStatus } from "../memory/goals.js";
import { listOffers, outreachState, reopenTopic } from "../outbox/offers.js";
import { diffCheckpoint, listCheckpoints, rollback } from "../tools/checkpoint.js";
import { loadAgents } from "../agent/custom-agents.js";
import { evaluatePolicy, loadPolicy, type Decision } from "../policy/policy.js";
import { addStandingRule, applyStandingRules, commandFolder, listStandingRules, removeStandingRule } from "../policy/rules.js";
import { listAudit, recordAudit } from "../ops/audit.js";
import { listToolCalls, verifyLogs } from "../ops/tool-log.js";
import { assertNotManaged, saveRequestedRoutine } from "../timers/routine-request.js";
import { checkDocker, probeBwrap, resolveSandbox, runCommand } from "../tools/sandbox.js";
import { getUsageReport } from "../ops/metrics.js";
import { pricingDoctor, pricingReport } from "../ops/pricing-report.js";
import { DREAM_INSTRUCTION } from "../memory/dream.js";
import { createFollowup, createSchedule } from "../timers/store.js";
import { existsSync } from "node:fs";
import { probeTelemetry, sendTestTrace, telemetryStatus, traceUrl } from "../ops/telemetry.js";
import { listSilences, silenceStats } from "../ops/silence.js";
import { trustsServeHeaders } from "../http/auth.js";
import { listSecretAccess } from "../secrets/broker.js";
import { listVault, putVault, retireVault, revealVault, vaultKeyPath } from "../vault/store.js";
import { fundAccount, inboxAccount, parseUsd, transfer, walletView } from "../wallet/ledger.js";
import { errorMessage } from "../util/errors.js";
import { parseJson, recordOrEmpty, stringField } from "../util/json.js";
import { databaseSummary } from "./data.js";
import { installationDoctor } from "../ops/installation.js";
import { describeChecks, healthChecks } from "./doctor.js";
import { gatherExposure } from "../ops/exposure.js";
import { systemStatus } from "../http/control.js";
import { SystemMonitor } from "../ops/system.js";

export type Runtime = ReturnType<typeof createRuntime>;

/**
 * Run one command against a full runtime (database, config, services), closing
 * it afterwards. SIGINT and SIGTERM abort the signal so `serve` shuts down cleanly.
 */
async function withRuntime(fn: (runtime: Runtime, signal: AbortSignal) => Promise<void> | void): Promise<void> {
  const runtime = createRuntime();
  const ac = new AbortController();
  const shutdown = () => ac.abort();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  try {
    await fn(runtime, ac.signal);
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    await runtime.close();
  }
}

function print(value: unknown, pretty = false): void {
  console.log(pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value));
}

export const serve = () => withRuntime((runtime, signal) => runtime.startAll(signal));
export const once = () => withRuntime((runtime) => runtime.runOnce());

export const ingest = (raw: string) => withRuntime((runtime) => {
  const parsed = parseJson(raw);
  const { source, sourceId, id: eventId, sessionKey, payload } = recordOrEmpty(parsed);
  const result = insertEvent(runtime.db, {
    source: String(source ?? "cli"),
    sourceId: String(sourceId ?? eventId ?? `cli-${Date.now()}`),
    sessionKey: sessionKey ? String(sessionKey) : null,
    payload: payload ?? parsed,
  });
  runtime.wake.signal();
  print({ inserted: result.inserted, event: result.event });
});

export const followup = (secs: number, note: string) => withRuntime((runtime) => {
  print(createFollowup(runtime.db, {
    dueAt: new Date(Date.now() + secs * 1000),
    note,
    minFollowupSeconds: runtime.config.minFollowupSeconds,
    maxActiveFollowups: runtime.config.maxActiveFollowups,
  }));
});

export const schedule = (every: number) => withRuntime((runtime) => {
  print(createSchedule(runtime.db, {
    dueAt: new Date(Date.now() + every * 1000),
    everyS: every,
    payload: { note: "cli schedule" },
  }));
});

export const routineList = () => withRuntime((runtime) => {
  print({ agent: runtime.config.agentName, routines: listRoutines(runtime.db) }, true);
});

/** Record a change made from this command line in the audit log. */
function audit(runtime: Runtime, action: string, target?: string, detail?: string): void {
  recordAudit(runtime.db, { actor: "cli", action, target, detail });
}

export type RoutineSaveOptions = { agent?: string; skill?: string; on?: string; where?: string[]; maxPerHour?: number };

/** `field=value` is an exact match, `field~value` a part of it. */
function condition(text: string): { field: string; op: "equals" | "contains"; value: string } {
  const match = text.match(/^([^=~]+)([=~])(.+)$/s);
  if (!match) throw new Error(`--where takes field=value or field~value, not ${text}`);
  const [, field = "", sign, value = ""] = match;
  return { field: field.trim(), op: sign === "=" ? "equals" : "contains", value };
}

/** `rest` starts with the schedule, unless --on says what starts the routine. */
export const routineSave = (name: string, rest: string[], options: RoutineSaveOptions) => withRuntime((runtime) => {
  const { agent, skill, on, where, maxPerHour } = options;
  if (on === undefined && (where || maxPerHour !== undefined)) throw new Error("--where and --max-per-hour go with --on");
  const [when, ...words] = rest;
  if (on === undefined && when === undefined) throw new Error("give a schedule (seconds, cron:EXPR or @daily), or --on <source>");
  const start = on === undefined ? parseRoutineSchedule(when ?? "") : {
    trigger: { source: on, where: (where ?? []).map(condition), ...(maxPerHour === undefined ? {} : { maxPerHour }) },
  };
  const routine = saveRequestedRoutine(runtime.db, runtime.config, {
    name, ...start, instruction: (on === undefined ? words : rest).join(" "),
    ...(agent ? { agent } : {}),
    ...(skill ? { skill } : {}),
  });
  audit(runtime, "routine.save", name, on === undefined ? when : `starts on ${on} events`);
  print(routine);
});

export const routineDelete = (name: string) => withRuntime((runtime) => {
  assertNotManaged(name);
  deleteRoutine(runtime.db, name);
  audit(runtime, "routine.delete", name);
  print({ deleted: name });
});

export const routinePause = (name: string, paused: boolean) => withRuntime((runtime) => {
  const routine = setRoutinePaused(runtime.db, name, paused);
  audit(runtime, paused ? "routine.pause" : "routine.resume", name);
  print(routine);
});
export const routineTest = (name: string) => withRuntime((runtime) => {
  const event = testRoutine(runtime.db, name);
  audit(runtime, "routine.run", name);
  print(event);
});
export const routineHistory = (name: string) =>
  withRuntime((runtime) => print(listRoutineHistory(runtime.db, name), true));

export const dreamEnable = (cron: string) => withRuntime((runtime) => {
  print(saveRoutine(runtime.db, { name: "dream", cron: cron || "30 3 * * *", instruction: DREAM_INSTRUCTION }));
  audit(runtime, "routine.save", "dream", cron);
});

export const heartbeatEnable = (given: string) => withRuntime((runtime) => {
  const cron = given.replace(/^cron:/, "").trim() || "0 * * * *";
  saveRoutine(runtime.db, { name: HEARTBEAT_ROUTINE, cron, instruction: HEARTBEAT_INSTRUCTION });
  print(setRoutinePaused(runtime.db, HEARTBEAT_ROUTINE, false));
  audit(runtime, "routine.save", HEARTBEAT_ROUTINE, cron);
});

export const heartbeatDisable = () => withRuntime((runtime) => {
  if (!findRoutine(runtime.db, HEARTBEAT_ROUTINE)) throw new Error("the heartbeat routine does not exist");
  print(setRoutinePaused(runtime.db, HEARTBEAT_ROUTINE, true));
  audit(runtime, "routine.pause", HEARTBEAT_ROUTINE);
});

export const goalList = () => withRuntime((runtime) => {
  console.log(listGoals(runtime.config.memoryDir).map(goalLine).join("\n") || "no goals");
});

export const goalShow = (slug: string) => withRuntime((runtime) => {
  process.stdout.write(readGoalText(runtime.config.memoryDir, slug));
});

const GOAL_STATUS = { pause: "paused", resume: "active", abandon: "abandoned", complete: "completed" } as const;
export type GoalAction = keyof typeof GOAL_STATUS;

export const goalSet = (action: GoalAction, slug: string) => withRuntime((runtime) => {
  const status = GOAL_STATUS[action];
  if (!isGoalStatus(status)) throw new Error(`unknown goal status ${status}`);
  console.log(goalLine(setGoalStatus(runtime.config.memoryDir, slug, status)));
  audit(runtime, "goal.status", slug, status);
});

export const offers = () => withRuntime((runtime) => {
  print({ now: outreachState(runtime.db, runtime.config), offers: listOffers(runtime.db, 20) }, true);
});

export const offersReopen = (topic: string) => withRuntime((runtime) => {
  print({ topic, reopened: reopenTopic(runtime.db, topic) });
  audit(runtime, "outreach.reopen", topic);
});

export const agents = () =>
  withRuntime((runtime) => print([...loadAgents(runtime.config.agentsDir).values()], true));

export const skillList = (pending: boolean) => withRuntime((runtime) => {
  const { skillsDir, skillsPendingDir } = runtime.config;
  print(pending
    ? listSkills(skillsPendingDir).map((skill) => ({
      ...skill, untrusted: skillFromUntrusted(skill.dir), replaces: skillExists(skillsDir, skill.name),
    }))
    : listSkills(skillsDir), true);
});

export const skillApprove = (name: string) => withRuntime((runtime) => {
  approveSkill(runtime.config.skillsDir, runtime.config.skillsPendingDir, name);
  audit(runtime, "skill.approve", name);
  print({ approved: name });
});

export const skillReject = (name: string) => withRuntime((runtime) => {
  rejectSkill(runtime.config.skillsPendingDir, name);
  audit(runtime, "skill.reject", name);
  print({ rejected: name });
});

export const skillScheduleRoutine = (name: string, given: string) => withRuntime((runtime) => {
  if (name === HEARTBEAT_ROUTINE) throw new Error("heartbeat is a reserved routine name");
  const cron = given.replace(/^cron:/, "").trim() || skillSchedule(runtime.config.skillsDir, name);
  if (!cron) throw new Error(`give a cron expression, or add schedule: to the frontmatter of skill ${name}`);
  print(saveRoutine(runtime.db, { name, cron, skill: name, instruction: "" }));
  audit(runtime, "routine.save", name, cron);
});

export const checkpointList = () => withRuntime((runtime) => print(listCheckpoints(runtime.config), true));
export const checkpointDiff = (id: string) => withRuntime((runtime) => console.log(diffCheckpoint(runtime.config, id)));
export const checkpointRollback = (id: string, file: string | undefined) =>
  withRuntime((runtime) => {
    console.log(rollback(runtime.config, id, file));
    audit(runtime, "checkpoint.rollback", id, file);
  });

export const policyCheck = (tool: string, json: string | undefined) => withRuntime((runtime) => {
  const policy = loadPolicy(runtime.config.policyPath);
  const parsed = json ? recordOrEmpty(parseJson(json)) : {};
  const check = (tainted: boolean) => {
    const cwd = commandFolder(runtime.config.workspaceDir, stringField(parsed, "cwd"));
    const input = { tool, args: parsed, tainted, cwd };
    return applyStandingRules(runtime.db, evaluatePolicy(policy, input), input);
  };
  print({ untainted: check(false), tainted: check(true) }, true);
});

export const ruleList = () => withRuntime((runtime) => print(listStandingRules(runtime.db), true));

export const ruleAdd = (
  decision: Decision, tool: string, options: { command?: string; cwd?: string; path?: string; host?: string; note?: string; days?: number },
) => withRuntime((runtime) => {
  print(addStandingRule(runtime.db, { ...options, tool, decision }, { workspaceDir: runtime.config.workspaceDir, actor: "cli" }), true);
});

export const ruleRemove = (id: number) => withRuntime((runtime) => print(removeStandingRule(runtime.db, id, "cli"), true));

export const auditList = (limit: number) => withRuntime((runtime) => print(listAudit(runtime.db, Math.min(limit, 1000)), true));

export const auditCalls = (limit: number, options: { flagged?: boolean; session?: string }) => withRuntime((runtime) =>
  print(listToolCalls(runtime.db, Math.min(limit, 1000), undefined, {
    show: options.flagged ? "flagged" : undefined, sessionKey: options.session,
  }), true));

export const auditVerify = (options: { head?: string }) => withRuntime((runtime) => {
  const result = verifyLogs(runtime.db, options.head);
  print(result, true);
  if (!result.ok || !result.toolCalls.ok) process.exitCode = 1;
});

export const pluginList = () => withRuntime((runtime) => {
  // When it last checked is known only to the running service.
  print(runtime.plugins.status().map(({ lastCheckAt: _last, nextCheckAt: _next, ...plugin }) => plugin), true);
});

export const secretsList = () => withRuntime((runtime) => {
  runtime.services();
  print({ onePassword: runtime.secrets.onePassword, secrets: runtime.secrets.describe(), problems: runtime.secrets.problems }, true);
});

export const secretsCheck = () => withRuntime(async (runtime) => {
  runtime.services();
  const errors = await runtime.secrets.warm();
  errors.unshift(...runtime.secrets.problems);
  print({ count: runtime.secrets.size, onePassword: runtime.secrets.onePassword, ok: errors.length === 0, errors }, true);
  if (errors.length > 0) process.exitCode = 1;
});

export const secretsAudit = (limit: number) => withRuntime((runtime) => {
  runtime.services();
  print(listSecretAccess(runtime.db, Math.min(limit, 1000)), true);
});

export const vaultList = () => withRuntime((runtime) => print(listVault(runtime.db), true));
export const vaultRetire = (name: string) => withRuntime((runtime) => {
  print(retireVault(runtime.db, name));
  audit(runtime, "vault.retire", name);
});
export const vaultReveal = (name: string) => withRuntime((runtime) => {
  const value = revealVault(runtime.db, runtime.config, name);
  audit(runtime, "vault.reveal", name);
  process.stdout.write(`${value}\n`);
});

export const vaultPut = (name: string, kind: string, label: string) => withRuntime(async (runtime) => {
  const secret = await readSecretStdin();
  print(putVault(runtime.db, runtime.config, { name, kind, label, secret }));
  audit(runtime, "vault.put", name);
});

export const walletShow = (account: string | undefined) => withRuntime((runtime) => {
  print(walletView(runtime.db, account ?? inboxAccount("default")), true);
});

export const walletFund = (account: string, usd: string, key: string, note: string) => withRuntime((runtime) => {
  const entry = fundAccount(runtime.db, {
    accountId: account, amount: parseUsd(usd), idempotencyKey: key, reason: note, actor: "operator",
  });
  audit(runtime, "wallet.fund", account, `${usd} USD`);
  print({ id: entry.id, account: entry.account_id, wallet: walletView(runtime.db, account) });
});

export const walletTransfer = (from: string, to: string, usd: string, key: string, note: string) => withRuntime((runtime) => {
  const moved = transfer(runtime.db, {
    from, to, amount: parseUsd(usd), idempotencyKey: key, reason: note, actor: "operator",
  });
  audit(runtime, "wallet.transfer", `${from} to ${to}`, `${usd} USD`);
  print({ from: walletView(runtime.db, from), to: walletView(runtime.db, to), outId: moved.out.id, inId: moved.in.id });
});

export const telemetryStatusCommand = () => withRuntime((runtime) => print(telemetryStatus(runtime.config), true));

export const telemetryTest = () => withRuntime(async (runtime) => {
  const status = telemetryStatus(runtime.config);
  if (!status.enabled) {
    print({ ...status, sent: false, hint: "set OTEL_EXPORTER_OTLP_ENDPOINT or LANGFUSE_PUBLIC_KEY/LANGFUSE_SECRET_KEY" }, true);
    process.exitCode = 1;
    return;
  }
  const { traceId, results } = await sendTestTrace();
  const ok = Object.values(results).every((result) => result?.ok === true);
  print({
    sent: true,
    traceId: traceId ?? null,
    ...(traceId && runtime.config.traceUrlTemplate ? { traceUrl: traceUrl(runtime.config.traceUrlTemplate, traceId) } : {}),
    destinations: results,
    ok,
  }, true);
  if (!ok) process.exitCode = 1;
});

function attempt(work: () => unknown): string | undefined {
  try {
    work();
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

export const doctor = (options: { probe?: boolean; json?: boolean }) => withRuntime(async (runtime) => {
  const probeExporters = options.probe === true;
  const sandbox = resolveSandbox(runtime.config);
  let probe = "skipped";
  if (sandbox === "docker") {
    probe = await checkDocker(runtime.config).then(
      () => `Docker command succeeded with ${runtime.config.dockerImage}`, (error: unknown) => `failed: ${errorMessage(error)}`,
    );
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
  const setupProblem = attempt(() => runtime.services());
  const installation = await installationDoctor(runtime.config);
  const database = databaseSummary(runtime.config);
  const exposure = await gatherExposure(runtime.config, runtime.tailscale, { sandbox });
  const pricing = pricingDoctor(runtime.config);
  const telemetryProbe = probeExporters ? await probeTelemetry(runtime.config) : undefined;
  const checks = await healthChecks({
    config: runtime.config, db: runtime.db, installation, database, exposure, pricing, sandbox, sandboxProbe: probe,
    ...(setupProblem ? { setupProblem } : {}), ...(telemetryProbe ? { telemetryProbe } : {}), probe: probeExporters,
    secretProblems: runtime.secrets.problems, pluginProblems: runtime.plugins.problems,
  });
  const ok = !checks.some((check) => check.status === "fail");
  if (!ok) process.exitCode = 1;
  if (!options.json) {
    console.log(describeChecks(checks));
    return;
  }
  console.log(JSON.stringify({
    ok,
    checks,
    installation,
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
    database,
    tailscale: await tailscaleDoctor(runtime),
    exposure,
    pricing,
    telemetry: {
      ...telemetryStatus(runtime.config),
      ...(telemetryProbe ? { probe: telemetryProbe } : {}),
    },
  }, null, 2));
});

/** Host, process, storage, queue and remote-access posture, as GET /api/system reports them. */
export const system = () => withRuntime(async (runtime) => {
  // Two samples a moment apart, so CPU figures are current rather than since boot.
  const monitor = new SystemMonitor();
  await new Promise((resolve) => setTimeout(resolve, 500));
  try {
    print(await systemStatus({ db: runtime.db, config: runtime.config, tailscale: runtime.tailscale, system: monitor }), true);
  } finally {
    monitor.close();
  }
});

export const usage = (days: number) => withRuntime((runtime) => print(getUsageReport(runtime.db, days), true));
export const pricing = () => withRuntime((runtime) => print(pricingReport(runtime.config), true));
export const silences = () => withRuntime((runtime) => {
  print({ stats: silenceStats(runtime.db), recent: listSilences(runtime.db, { limit: 20 }) }, true);
});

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
      ...(config.tailscaleUsers.length === 0 ? ["TAILSCALE_USERS is empty: use local operator sign-in"] : []),
      ...(config.tailscaleUsers.length > 0 && !trustsServeHeaders(config) && loopback
        ? ["TAILSCALE_SERVE_SOCKET is unset: use a private Serve socket for HTTPS sign-in"] : []),
      ...(!config.tailscaleHostname ? ["set TAILSCALE_HOSTNAME=auto so the tailnet name passes the Host check"] : []),
    ],
  };
}
