import path from "node:path";
import { loadConfig, type Config } from "../core/config.js";
import { OWN_SECRET_TYPES, type WebhookType } from "../http/ui/types.js";
import { sourceSeen } from "../timers/triggers.js";
import { loadWebhooks } from "../webhooks/config.js";
import { listWebhooks, removeWebhook, saveWebhook } from "../webhooks/manage.js";
import { openDb, type Db } from "../core/db.js";
import { ensureMemoryLayout } from "../memory/store.js";
import { bindSealing } from "../vault/seal.js";
import { print, printRows, when, type OutputOptions } from "./output.js";
import { insertEvent } from "../inbox/store.js";
import {
  deleteRoutine,
  findRoutine,
  listRoutineHistory,
  listRoutines,
  parseRoutineSchedule,
  setRoutinePaused,
  testRoutine,
  type Routine,
} from "../timers/routines.js";
import {
  approveSkill,
  listSkills,
  scanSkills,
  rejectSkill,
  skillExists,
  skillFromUntrusted,
  skillSchedule,
} from "../memory/skills.js";
import { HEARTBEAT_ROUTINE } from "../timers/heartbeat.js";
import { goalLine, listGoals, readGoalText, setGoalStatus } from "../memory/goals.js";
import { listOffers, outreachState, reopenTopic } from "../outbox/offers.js";
import { holdToReadable } from "../tools/read-command.js";
import { diffCheckpoint, listCheckpoints, rollback } from "../tools/checkpoint.js";
import { loadAgents } from "../agent/custom-agents.js";
import { errorMessage } from "../util/errors.js";
import { evaluatePolicy, loadPolicy, type Decision } from "../policy/policy.js";
import {
  addStandingRule,
  applyStandingRules,
  commandFolder,
  listStandingRules,
  removeStandingRule,
} from "../policy/rules.js";
import { listAudit, recordAudit } from "../ops/audit.js";
import { listToolCalls, verifyLogs } from "../ops/tool-log.js";
import { enableManagedRoutine } from "../timers/managed.js";
import { assertNotManaged, saveRequestedRoutine } from "../timers/routine-request.js";
import { getUsageReport } from "../ops/metrics.js";
import { pricingReport } from "../ops/pricing-report.js";
import { cancelTimer, createFollowup, createSchedule, listTimers } from "../timers/store.js";
import { listSilences, silenceStats } from "../ops/silence.js";
import { listSecretAccess } from "../secrets/broker.js";
import { listVault, putVault, retireVault, revealVault } from "../vault/store.js";
import { fundAccount, inboxAccount, parseUsd, transfer, walletView } from "../wallet/ledger.js";
import { parseJson, recordOrEmpty, stringField, textOf } from "../util/json.js";
import { realResolve, within } from "../util/paths.js";

/** What a command that only reads or writes DATA_DIR needs. */
type Store = { config: Config; db: Db };

/**
 * Run one command on DATA_DIR. The runtime (model providers, the browser, MCP,
 * chat adapters) is not loaded: that takes most of a second and none of these
 * commands use it. Commands that do are in runtime.ts.
 */
async function withStore(fn: (store: Store) => Promise<void> | void): Promise<void> {
  const config = loadConfig();
  ensureMemoryLayout(config.memoryDir);
  const db = openDb(config.dbPath);
  bindSealing(db, config);
  try {
    await fn({ config, db });
  } finally {
    db.close();
  }
}

export const ingest = (raw: string) =>
  withStore((store) => {
    const parsed = parseJson(raw);
    const { source, sourceId, id: eventId, sessionKey, payload } = recordOrEmpty(parsed);
    const result = insertEvent(store.db, {
      source: textOf(source ?? "cli"),
      sourceId: textOf(sourceId ?? eventId ?? `cli-${Date.now()}`),
      sessionKey: sessionKey ? textOf(sessionKey) : null,
      payload: payload ?? parsed,
    });
    print({ inserted: result.inserted, event: result.event });
  });

export const followup = (secs: number, note: string) =>
  withStore((store) => {
    const { minFollowupSeconds, maxActiveFollowups } = store.config;
    const timer = createFollowup(store.db, {
      dueAt: new Date(Date.now() + secs * 1000),
      note,
      minFollowupSeconds,
      maxActiveFollowups,
    });
    print(
      secs < minFollowupSeconds
        ? { ...timer, message: `raised from ${secs} to ${minFollowupSeconds} seconds, the shortest follow-up` }
        : timer,
    );
  });

export const schedule = (every: number) =>
  withStore((store) => {
    print(
      createSchedule(store.db, {
        dueAt: new Date(Date.now() + every * 1000),
        everyS: every,
        payload: { note: "cli schedule" },
      }),
    );
  });

export const timerList = (options: OutputOptions) =>
  withStore((store) => {
    printRows(
      listTimers(store.db),
      [
        { header: "ID", value: (row) => row.id, right: true },
        { header: "KIND", value: (row) => row.kind },
        { header: "NEXT", value: (row) => when(row.due_at) },
        { header: "REPEATS", value: (row) => (row.kind === "schedule" ? repeats(row) : "") },
        { header: "SESSION", value: (row) => row.session_key },
        { header: "NOTE", value: (row) => stringField(recordOrEmpty(parseJson(row.payload)), "note"), fill: true },
      ],
      { ...options, empty: "no timers; for routines see nightporter routine list" },
    );
  });

export const timerCancel = (id: number) =>
  withStore((store) => {
    cancelTimer(store.db, id);
    audit(store, "timer.cancel", `timer ${id}`);
    print({ cancelled: id });
  });

/** "cron 0 9 * * *" or "every 3600s". */
const repeats = (timer: { cron?: string | null; every_s: number | null }): string =>
  timer.cron ? `cron ${timer.cron}` : `every ${timer.every_s ?? "?"}s`;

/** When a routine starts: as `repeats` says, or "on email events". */
function startsOn(routine: Routine): string {
  if (routine.trigger_json)
    return `on ${stringField(recordOrEmpty(parseJson(routine.trigger_json)), "source") ?? "event"} events`;
  return repeats(routine);
}

export const routineList = (options: OutputOptions) =>
  withStore((store) => {
    const routines = listRoutines(store.db);
    printRows(
      routines,
      [
        { header: "NAME", value: (row) => row.name },
        { header: "STATUS", value: (row) => (row.status === "active" ? "active" : "paused") },
        { header: "STARTS", value: startsOn },
        { header: "NEXT", value: (row) => (row.status === "active" ? when(row.due_at) : "") },
        { header: "INSTRUCTION", value: (row) => (row.skill ? `skill ${row.skill}` : row.instruction), fill: true },
      ],
      { ...options, empty: "no routines", full: { agent: store.config.agentName, routines } },
    );
  });

/** Record a change made from this command line in the audit log. */
function audit(store: Store, action: string, target?: string, detail?: string): void {
  recordAudit(store.db, { actor: "cli", action, target, detail });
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
export const routineSave = (name: string, rest: string[], options: RoutineSaveOptions) =>
  withStore((store) => {
    const { agent, skill, on, where, maxPerHour } = options;
    if (on === undefined && (where || maxPerHour !== undefined))
      throw new Error("--where and --max-per-hour go with --on");
    const [startsAt, ...words] = rest;
    if (on === undefined && startsAt === undefined)
      throw new Error("give a schedule (seconds, cron:EXPR or @daily), or --on <source>");
    const start =
      on === undefined
        ? parseRoutineSchedule(startsAt ?? "")
        : {
            trigger: {
              source: on,
              where: (where ?? []).map(condition),
              ...(maxPerHour === undefined ? {} : { maxPerHour }),
            },
          };
    const routine = saveRequestedRoutine(store.db, store.config, {
      name,
      ...start,
      instruction: (on === undefined ? words : rest).join(" "),
      ...(agent ? { agent } : {}),
      ...(skill ? { skill } : {}),
    });
    audit(store, "routine.save", name, on === undefined ? startsAt : `starts on ${on} events`);
    print(routine);
    if (on !== undefined) unknownSourceNote(store, on);
  });

/** A misspelt source starts nothing, and nothing else would say so. */
function unknownSourceNote({ db, config }: Store, source: string): void {
  const hooks = [...loadWebhooks(config.webhooksConfigPath).webhooks.keys()];
  if ([...hooks, "email", "plugin"].includes(source) || sourceSeen(db, source)) return;
  console.error(
    `No event from the source "${source}" has ever arrived, so check the name. ` +
      (hooks.length ? `Your webhooks: ${hooks.join(", ")}.` : "A webhook's events have its name as their source."),
  );
}

export const routineDelete = (name: string) =>
  withStore((store) => {
    assertNotManaged(name);
    deleteRoutine(store.db, name);
    audit(store, "routine.delete", name);
    print({ deleted: name });
  });

export const routinePause = (name: string, paused: boolean) =>
  withStore((store) => {
    const routine = setRoutinePaused(store.db, name, paused);
    audit(store, paused ? "routine.pause" : "routine.resume", name);
    print(routine);
  });
export const routineTest = (name: string) =>
  withStore((store) => {
    const event = testRoutine(store.db, name);
    audit(store, "routine.run", name);
    print(event);
  });
export const routineHistory = (name: string, options: OutputOptions) =>
  withStore((store) => {
    printRows(
      listRoutineHistory(store.db, name),
      [
        { header: "WHEN", value: (row) => when(row.created_at) },
        { header: "EVENT", value: (row) => row.event_id, right: true },
        { header: "STATUS", value: (row) => row.status },
        { header: "OUTCOME", value: (row) => row.outcome },
        { header: "ERROR", value: (row) => row.last_error, fill: true },
      ],
      { ...options, empty: "no runs yet" },
    );
  });

const enableManaged = (name: string, cron: string) =>
  withStore((store) => {
    const routine = enableManagedRoutine(store.db, store.config, name, cron);
    print(routine);
    audit(store, "routine.save", name, routine.cron ?? undefined);
  });
export const learnEnable = (cron: string) => enableManaged("learn", cron);
export const dreamEnable = (cron: string) => enableManaged("dream", cron);
export const heartbeatEnable = (cron: string) => enableManaged(HEARTBEAT_ROUTINE, cron);

export const heartbeatDisable = () =>
  withStore((store) => {
    if (!findRoutine(store.db, HEARTBEAT_ROUTINE)) throw new Error("the heartbeat routine does not exist");
    print(setRoutinePaused(store.db, HEARTBEAT_ROUTINE, true));
    audit(store, "routine.pause", HEARTBEAT_ROUTINE);
  });

export const goalList = () =>
  withStore((store) => {
    console.log(listGoals(store.config.memoryDir).map(goalLine).join("\n") || "no goals");
  });

export const goalShow = (slug: string) =>
  withStore((store) => {
    // Not process.stdout.write: that ends in a crash report when the reader, such as head, has gone.
    console.log(readGoalText(store.config.memoryDir, slug).trimEnd());
  });

const GOAL_STATUS = { pause: "paused", resume: "active", abandon: "abandoned", complete: "completed" } as const;
export type GoalAction = keyof typeof GOAL_STATUS;

export const goalSet = (action: GoalAction, slug: string) =>
  withStore((store) => {
    const status = GOAL_STATUS[action];
    console.log(goalLine(setGoalStatus(store.config.memoryDir, slug, status)));
    audit(store, "goal.status", slug, status);
  });

export const offers = () =>
  withStore((store) => {
    print({ now: outreachState(store.db, store.config), offers: listOffers(store.db, 20) }, true);
  });

export const offersReopen = (topic: string) =>
  withStore((store) => {
    print({ topic, reopened: reopenTopic(store.db, topic) });
    audit(store, "outreach.reopen", topic);
  });

export const agents = (options: OutputOptions) =>
  withStore((store) => {
    const found = loadAgents(store.config.agentsDir, (file, error) => {
      console.error(`${file} is not in use: ${errorMessage(error)}`);
    });
    printRows(
      [...found.values()],
      [
        { header: "NAME", value: (row) => row.name },
        { header: "MODEL", value: (row) => row.model ?? "default" },
        { header: "DESCRIPTION", value: (row) => row.description, fill: true },
      ],
      { ...options, empty: `no custom agents in ${store.config.agentsDir}` },
    );
  });

export const skillList = (options: OutputOptions) =>
  withStore((store) => {
    const { skills, problems } = scanSkills(store.config.skillsDir);
    for (const { name, problem } of problems) process.stderr.write(`skill ${name} is not used: ${problem}\n`);
    printRows(
      skills,
      [
        { header: "NAME", value: (row) => row.name },
        { header: "DESCRIPTION", value: (row) => row.description, fill: true },
      ],
      { ...options, empty: "no approved skills" },
    );
  });

export const skillPending = (options: OutputOptions) =>
  withStore((store) => {
    const { skillsDir, skillsPendingDir } = store.config;
    printRows(
      listSkills(skillsPendingDir).map((skill) => ({
        ...skill,
        untrusted: skillFromUntrusted(skill.dir),
        replaces: skillExists(skillsDir, skill.name),
      })),
      [
        { header: "NAME", value: (row) => row.name },
        {
          header: "NOTE",
          value: (row) =>
            [row.untrusted && "from untrusted content", row.replaces && "replaces an approved skill"]
              .filter(Boolean)
              .join(", "),
        },
        { header: "DESCRIPTION", value: (row) => row.description, fill: true },
      ],
      { ...options, empty: "no skills wait for approval" },
    );
  });

export const skillApprove = (name: string) =>
  withStore((store) => {
    approveSkill(store.config.skillsDir, store.config.skillsPendingDir, name);
    audit(store, "skill.approve", name);
    print({ approved: name });
  });

export const skillReject = (name: string) =>
  withStore((store) => {
    rejectSkill(store.config.skillsPendingDir, name);
    audit(store, "skill.reject", name);
    print({ rejected: name });
  });

export const skillScheduleRoutine = (name: string, given: string) =>
  withStore((store) => {
    const cron = given.replace(/^cron:/, "").trim() || skillSchedule(store.config.skillsDir, name);
    if (!cron) throw new Error(`give a cron expression, or add schedule: to the frontmatter of skill ${name}`);
    print(saveRequestedRoutine(store.db, store.config, { name, cron, skill: name, instruction: "" }));
    audit(store, "routine.save", name, cron);
  });

export const checkpointList = (options: OutputOptions) =>
  withStore(async (store) => {
    printRows(
      await listCheckpoints(store.config),
      [
        { header: "ID", value: (row) => row.id },
        { header: "WHEN", value: (row) => when(row.at) },
        { header: "BEFORE", value: (row) => row.label, fill: true },
      ],
      { ...options, empty: "no checkpoints yet" },
    );
  });
export const checkpointDiff = (id: string) =>
  withStore(async (store) => console.log(await diffCheckpoint(store.config, id)));
export const checkpointRollback = (id: string, file: string | undefined) =>
  withStore(async (store) => {
    // Someone in a folder of the workspace names a file as every other program there would.
    const inside = file !== undefined && within(process.cwd(), realResolve(store.config.workspaceDir));
    const { savedAs } = await rollback(store.config, id, inside ? path.resolve(file) : file);
    console.log(`restored ${file ?? "workspace"} to ${id}${savedAs ? ` (previous state saved as ${savedAs})` : ""}`);
    audit(store, "checkpoint.rollback", id, file);
  });

export const policyCheck = (tool: string, json: string | undefined) =>
  withStore((store) => {
    const policy = loadPolicy(store.config.policyPath);
    const parsed = json ? recordOrEmpty(parseJson(json)) : {};
    const check = (tainted: boolean) => {
      const cwd = commandFolder(store.config.workspaceDir, stringField(parsed, "cwd"));
      const input = { tool, args: parsed, tainted, cwd };
      const decided = evaluatePolicy(policy, input);
      return applyStandingRules(store.db, holdToReadable({ ...store, policy }, decided, parsed, cwd), input);
    };
    print({ untainted: check(false), tainted: check(true) }, true);
  });

export const ruleList = (options: OutputOptions) =>
  withStore((store) => {
    printRows(
      listStandingRules(store.db),
      [
        { header: "ID", value: (row) => row.id, right: true },
        { header: "DECISION", value: (row) => row.decision },
        { header: "TOOL", value: (row) => row.tool },
        { header: "ENDS", value: (row) => (row.expires_at ? when(row.expires_at) : "never") },
        { header: "USED", value: (row) => row.uses, right: true },
        {
          header: "ONLY FOR",
          value: (row) =>
            [row.command, row.cwd && `in ${row.cwd}`, row.path && `files ${row.path}`, row.host && `host ${row.host}`]
              .filter(Boolean)
              .join(", ") || "any use",
          fill: true,
        },
      ],
      { ...options, empty: "no rules" },
    );
  });

export const ruleAdd = (
  decision: Decision,
  tool: string,
  options: { command?: string; cwd?: string; path?: string; host?: string; note?: string; days?: number },
) =>
  withStore((store) => {
    print(
      addStandingRule(
        store.db,
        { ...options, tool, decision },
        { workspaceDir: store.config.workspaceDir, actor: "cli" },
      ),
      true,
    );
  });

export const ruleRemove = (id: number) => withStore((store) => print(removeStandingRule(store.db, id, "cli"), true));

export const auditList = (limit: number, options: OutputOptions) =>
  withStore((store) => {
    printRows(
      listAudit(store.db, Math.min(limit, 1000)),
      [
        { header: "WHEN", value: (row) => when(row.at) },
        { header: "WHO", value: (row) => row.actor },
        { header: "ACTION", value: (row) => row.action },
        { header: "ABOUT", value: (row) => [row.target, row.detail].filter(Boolean).join(" · "), fill: true },
      ],
      { ...options, empty: "nothing recorded yet" },
    );
  });

export const auditCalls = (limit: number, options: OutputOptions & { flagged?: boolean; session?: string }) =>
  withStore((store) => {
    printRows(
      listToolCalls(store.db, Math.min(limit, 1000), undefined, {
        show: options.flagged ? "flagged" : undefined,
        sessionKey: options.session,
      }),
      [
        { header: "WHEN", value: (row) => when(row.at) },
        { header: "SESSION", value: (row) => row.session_key },
        { header: "TOOL", value: (row) => row.tool },
        { header: "OUTCOME", value: (row) => row.outcome },
        { header: "FLAGS", value: (row) => row.flags },
        { header: "ABOUT", value: (row) => [row.target, row.reason].filter(Boolean).join(" · "), fill: true },
      ],
      { ...options, empty: "no tool calls" },
    );
  });

export const auditVerify = (options: { head?: string }) =>
  withStore((store) => {
    const result = verifyLogs(store.db, options.head);
    print(result, true);
    if (!result.ok || !result.toolCalls.ok) process.exitCode = 1;
  });

export const secretsAudit = (limit: number) =>
  withStore((store) => {
    print(listSecretAccess(store.db, Math.min(limit, 1000)), true);
  });

export const vaultList = (options: OutputOptions) =>
  withStore((store) => {
    printRows(
      listVault(store.db),
      [
        { header: "NAME", value: (row) => row.name },
        { header: "KIND", value: (row) => row.kind },
        { header: "STATUS", value: (row) => row.status },
        { header: "VERSION", value: (row) => row.version, right: true },
        { header: "LABEL", value: (row) => row.label, fill: true },
      ],
      { ...options, empty: "the vault is empty" },
    );
  });
export const vaultRetire = (name: string) =>
  withStore((store) => {
    print(retireVault(store.db, name));
    audit(store, "vault.retire", name);
  });
export const vaultReveal = (name: string) =>
  withStore((store) => {
    const value = revealVault(store.db, store.config, name);
    audit(store, "vault.reveal", name);
    console.log(value);
  });

export const vaultPut = (name: string, kind: string, label: string) =>
  withStore(async (store) => {
    const secret = await readSecretStdin();
    print(putVault(store.db, store.config, { name, kind, label, secret }));
    audit(store, "vault.put", name);
  });

export type WebhookAddOptions = {
  type: WebhookType;
  events?: string;
  secret?: string;
  secretStdin?: boolean;
  header?: string;
  prefix?: string;
  encoding?: "hex" | "base64";
};

export const webhookAdd = (name: string, options: WebhookAddOptions) =>
  withStore(async (store) => {
    const { type, header, prefix, encoding } = options;
    if (options.secret && options.secretStdin) throw new Error("use --secret or --secret-stdin, not both");
    const before = (await listWebhooks(store)).webhooks.find((row) => row.name === name);
    const given = options.secret !== undefined || options.secretStdin === true;
    // The service goes on signing with the secret it has, so changing the events must not replace it.
    const kept = !given && before?.type === type && !before.secretProblem;
    if (!given && !kept && !OWN_SECRET_TYPES.has(type)) {
      throw new Error(
        `${type} shows you the signing secret when you add the webhook there: pass it with --secret-stdin`,
      );
    }
    const { secret } = saveWebhook(store, {
      name,
      type,
      events: options.events?.split(",") ?? [],
      header,
      prefix,
      encoding,
      ...(options.secretStdin
        ? { secret: await readSecretStdin() }
        : options.secret
          ? { secretRef: options.secret }
          : { newSecret: !kept }),
    });
    audit(store, "webhook.save", name, type);
    const saved = (await listWebhooks(store)).webhooks.find((row) => row.name === name);
    print(
      {
        webhook: name,
        type,
        url: saved?.url,
        ...(saved?.events.length ? { events: saved.events } : {}),
        ...(secret
          ? {
              secret,
              note: `Give the service this secret now: it is sealed in the vault and not shown again.${before ? " The one it has no longer works." : ""}`,
            }
          : {}),
        ...(kept
          ? { note: "The secret stays as it was. For a new one, remove the webhook first and add it again." }
          : {}),
        ...(store.config.allowFunnelEvents
          ? {}
          : {
              reachable:
                "Only from this machine and your tailnet. For services on the internet see docs/setup/webhooks.md.",
            }),
      },
      true,
    );
  });

export const webhookList = (options: OutputOptions) =>
  withStore(async (store) => {
    const { webhooks, problems } = await listWebhooks(store);
    printRows(
      webhooks,
      [
        { header: "NAME", value: (row) => row.name },
        { header: "TYPE", value: (row) => (row.enabled ? row.type : `${row.type} (off)`) },
        { header: "EVENTS", value: (row) => row.events.join(", ") || "all" },
        { header: "ADDRESS", value: (row) => row.url, fill: true },
      ],
      { ...options, empty: "no webhooks yet; add one with `nightporter webhook add`" },
    );
    const broken = webhooks.flatMap(({ name, enabled, secretProblem }) =>
      enabled && secretProblem ? [`${name}: ${secretProblem}`] : [],
    );
    for (const problem of [...problems, ...broken]) console.error(`Not in use: ${problem}`);
    if (problems.length + broken.length > 0) process.exitCode = 1;
  });

export const webhookRemove = (name: string) =>
  withStore((store) => {
    removeWebhook(store, name);
    audit(store, "webhook.remove", name);
    print({ removed: name });
  });

export const walletShow = (account: string | undefined) =>
  withStore((store) => {
    print(walletView(store.db, account ?? inboxAccount("default")), true);
  });

export const walletFund = (account: string, usd: string, key: string, note: string) =>
  withStore((store) => {
    const entry = fundAccount(store.db, {
      accountId: account,
      amount: parseUsd(usd),
      idempotencyKey: key,
      reason: note,
      actor: "operator",
    });
    audit(store, "wallet.fund", account, `${usd} USD`);
    print({ id: entry.id, account: entry.account_id, wallet: walletView(store.db, account) });
  });

export const walletTransfer = (from: string, to: string, usd: string, key: string, note: string) =>
  withStore((store) => {
    const moved = transfer(store.db, {
      from,
      to,
      amount: parseUsd(usd),
      idempotencyKey: key,
      reason: note,
      actor: "operator",
    });
    audit(store, "wallet.transfer", `${from} to ${to}`, `${usd} USD`);
    print({ from: walletView(store.db, from), to: walletView(store.db, to), outId: moved.out.id, inId: moved.in.id });
  });

export const usage = (days: number, options: OutputOptions) =>
  withStore((store) => {
    printRows(
      getUsageReport(store.db, days),
      [
        { header: "DAY", value: (row) => row.day },
        { header: "AGENT", value: (row) => row.agent, fill: true },
        { header: "RUNS", value: (row) => row.runs, right: true },
        { header: "TOKENS IN", value: (row) => row.tokensIn.toLocaleString("en-US"), right: true },
        { header: "TOKENS OUT", value: (row) => row.tokensOut.toLocaleString("en-US"), right: true },
        { header: "COST", value: (row) => `$${row.costUsd.toFixed(4)}`, right: true },
      ],
      { ...options, empty: `no runs in the last ${days} days` },
    );
  });

export const pricing = () => withStore((store) => print(pricingReport(store.config), true));
export const silences = () =>
  withStore((store) => {
    print({ stats: silenceStats(store.db), recent: listSilences(store.db, { limit: 20 }) }, true);
  });

/** One secret from stdin. A trailing newline is stripped; the value is never taken from argv. */
async function readSecretStdin(): Promise<string> {
  if (process.stdin.isTTY) throw new Error("pass the secret on stdin, for example from a file or a password manager");
  let text = await Bun.stdin.text();
  if (text.endsWith("\n")) text = text.slice(0, -1);
  return text;
}
