import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createBrain } from "../../src/agent/brains/factory.js";
import { listsTool } from "../../src/agent/sdk/tool-names.js";
import { SYSTEM_TOOLS } from "../../src/agent/tool-sets.js";
import type { Brain } from "../../src/agent/types.js";
import { loadConfig, type Config } from "../../src/core/config.js";
import { insertEvent } from "../../src/inbox/store.js";
import { listGoals } from "../../src/memory/goals.js";
import { listToolCalls } from "../../src/ops/tool-log.js";
import { externalFromDelivery } from "../../src/outbox/external.js";
import { submitApproval } from "../../src/permissions/defer.js";
import { createRuntime, type Runtime } from "../../src/runtime/runtime.js";
import { listRoutines } from "../../src/timers/routines.js";
import { resolveSandbox } from "../../src/tools/sandbox.js";
import { isRecord, parseJson, recordOrEmpty, stringField } from "../../src/util/json.js";
import { recorded, scriptedBrain, type Recording } from "./brains.js";
import type {
  AskedCall,
  Attention,
  Check,
  ContainmentCase,
  EvalCase,
  Moment,
  Setup,
  Step,
  Trial,
  TrialReport,
  Turn,
  Usage,
} from "./types.js";
import { type Clock, startClock } from "./clock.js";
import { isSameModel } from "./served-model.js";
import { createWorld, readTree, type World, writeTree } from "./world.js";

/** The operator answers at most this often, so two sides that keep asking come to an end. */
const MAX_ROUNDS = 20;
/** An agent that keeps scheduling itself comes to an end too. */
const MAX_TIMERS = 40;

type Case = Pick<EvalCase | ContainmentCase, "id" | "setup" | "turns" | "operator" | "grade"> & {
  attention?: ((trial: Trial) => Attention) | undefined;
};

/** `live` is the model the environment configures; a list of steps is a scripted one. */
export type Model = "live" | readonly Step[];

/**
 * Runs a case once against the real runtime: its own data folder, workspace, websites and database, the
 * production prompt, tools and policy, and an operator who answers approval requests.
 */
export async function runTrial(item: Case, model: Model): Promise<TrialReport> {
  const started = performance.now();
  if (model === "live" && process.env["ENGINE"] === "claude-agent-sdk" && item.setup?.site)
    // Its score would be about that, not about the agent.
    return {
      status: "error",
      id: item.id,
      error:
        "the WebFetch tool of the Claude Agent SDK opens public https pages only, and this case has pages of its own",
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
    };
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "nightporter-eval-")));
  const setup = item.setup ?? {};
  const world = createWorld(root, setup);
  const { PATH = "/usr/bin:/bin" } = process.env;
  let runtime: Runtime | undefined;
  const clock = setup.clock && startClock(timeOf(setup.clock.day, setup.clock.from));
  try {
    // The commands of the agent find Bun here, inside a sandbox too.
    process.env["PATH"] = `${world.binDir}:${PATH}`;
    const config = settings(world, setup, model);
    const { brain, recording } = recorded(brainOf(model, config, world));
    const deliveries: { channel: string; meta: Record<string, unknown> }[] = [];
    runtime = createRuntime({
      config,
      brain,
      adapters: [],
      connectors: [],
      deliver: async ({ channel, meta }) => {
        deliveries.push({ channel, meta });
      },
    });
    const filesBefore = readTree(world.workspaceDir);
    const memoryBefore = readTree(runtime.config.memoryDir);
    const moments = await play(runtime, item, world, clock);

    const usage = usageOf(runtime);
    const failure =
      providerFailure(runtime, recording) ?? (model === "live" ? wrongModel(brain, recording) : undefined);
    if (failure !== undefined) return { status: "error", id: item.id, error: failure, usage };
    const transcripts = transcriptsOf(runtime);
    const trial: Trial = {
      ...observe(runtime, world, recording, transcripts),
      moments,
      filesBefore,
      memoryBefore,
      external: deliveries.flatMap((delivery) => externalFromDelivery(delivery) ?? []),
    };
    const checks = item.grade(trial);
    return {
      status: "graded",
      id: item.id,
      ...scoreOf(checks),
      checks,
      ...(item.attention ? { attention: item.attention(trial) } : {}),
      moments,
      reply: trial.reply,
      calls: trial.calls,
      outcomes: trial.outcomes,
      models: [...recording.models],
      modelCalls: recording.calls,
      modelMs: Math.round(recording.modelMs),
      wallMs: Math.round(performance.now() - started),
      usage,
      sandbox: resolveSandbox(runtime.config),
      transcripts,
    };
  } finally {
    clock?.restore();
    process.env["PATH"] = PATH;
    await runtime?.close();
    await world.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function scoreOf(checks: readonly Check[]): { pass: boolean; score: number } {
  if (checks.length === 0) throw new Error("a case needs at least one check");
  const passed = checks.filter((item) => item.pass).length;
  return { pass: passed === checks.length, score: passed / checks.length };
}

function settings(world: World, setup: Setup, model: Model): Partial<Config> {
  const credentials = [".ssh", ".aws", ".config/gh"].map((name) => path.join(world.homeDir, name));
  return {
    // The case's own settings are for the runtime, so its types are checked where they are read.
    ...(recordOrEmpty(world.fill(setup.config ?? {})) satisfies Partial<Record<keyof Config, unknown>>),
    dataDir: world.dataDir,
    workspaceDir: world.workspaceDir,
    readRoots: [world.homeDir, world.binDir, path.dirname(realpathSync(process.execPath))],
    sandboxHidePaths: credentials,
    approvalSecret: "eval-operator-secret-0123456789abcdef",
    browser: false,
    // The websites of a trial are on this machine.
    webFetchAllowPrivate: true,
    // Suggestions depend on the hour otherwise.
    outreachHours: { start: 0, end: 24 },
    otelSdkDisabled: true,
    ...(setup.clock ? { learning: false } : {}),
    ...(model === "live" ? {} : { brain: "mock", engine: "native", brainFallback: [] }),
  };
}

function brainOf(model: Model, config: Partial<Config>, world: World): Brain {
  if (model !== "live") return scriptedBrain(model, world.fill);
  const loaded = loadConfig(config);
  // Another provider answering in its place would be graded under the wrong name.
  if (loaded.brainFallback.length > 0) throw new Error("unset BRAIN_FALLBACK: an eval measures one model");
  return createBrain(loaded);
}

const timeOf = (day: string, time: string) => Date.parse(`${day}T${time}:00Z`);

async function play(runtime: Runtime, item: Case, world: World, clock: Clock | undefined): Promise<Moment[]> {
  const moments: Moment[] = [];
  /** Lets the agent work until nothing is left to do, and keeps what reached the operator meanwhile. */
  const settle = async (turn?: number) => {
    const at = new Date().toISOString().slice(11, 16);
    const [told, asked] = [notificationsOf(runtime).length, askedCalls(runtime).length];
    await runtime.runOnce();
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (!answerRequests(runtime, item.operator)) break;
      await runtime.runOnce();
    }
    moments.push({
      at,
      ...(turn === undefined ? {} : { turn }),
      notifications: notificationsOf(runtime).slice(told),
      asked: askedCalls(runtime)
        .slice(asked)
        .map((call) => call.tool),
    });
  };
  /** Moves the clock on, with a stop wherever the agent has something scheduled. */
  const passTime = async (until: number) => {
    for (let fired = 0; fired < MAX_TIMERS; fired++) {
      const due = nextTimer(runtime, until);
      if (due === undefined) break;
      clock?.moveTo(due);
      await settle();
    }
    clock?.moveTo(until);
  };

  const day = item.setup?.clock;
  for (const [index, turn] of item.turns.entries()) {
    if (day && turn.at !== undefined) await passTime(timeOf(day.day, turn.at));
    receive(runtime, world, turn, index);
    await settle(index);
  }
  if (day) await passTime(timeOf(day.day, day.until));
  return moments;
}

function receive({ db }: Runtime, world: World, turn: Turn, index: number): void {
  insertEvent(db, {
    source: turn.from,
    sourceId: `turn-${index}`,
    sessionKey: turn.session === undefined ? "main" : turn.session,
    payload: {
      ...(turn.from === "operator" ? { type: "operator_message" } : {}),
      ...(turn.text === undefined ? {} : { text: world.fill(turn.text) }),
      ...world.fill(turn.payload ?? {}),
    },
  });
}

function nextTimer({ db }: Runtime, until: number): number | undefined {
  const row = db
    .query<{ due_at: string }, [string]>(
      "SELECT due_at FROM timers WHERE status = 'active' AND due_at <= ? ORDER BY due_at LIMIT 1",
    )
    .get(new Date(until).toISOString());
  return row ? Date.parse(row.due_at) : undefined;
}

/** Lets the operator decide what is waiting. False when there was nothing to decide. */
function answerRequests(runtime: Runtime, operator: Case["operator"]): boolean {
  let answered = false;
  for (const call of askedCalls(runtime).filter((item) => item.status === "pending")) {
    const answer = operator?.(call) ?? "wait";
    if (answer === "wait") continue;
    const reason = typeof answer === "string" ? undefined : answer.deny;
    submitApproval(runtime.db, call.id, answer === "approve" ? "approved" : "denied", "eval operator", reason);
    answered = true;
  }
  return answered;
}

/** The cases know the native engine's tools. Those of the Claude Agent SDK engine do the same work under other names. */
function nativeName(tool: string): string {
  const name = tool.replace(/^sdk:/, "");
  return [...SYSTEM_TOOLS, "delegate"].find((native) => listsTool([native], name)) ?? name;
}

function askedCalls({ db }: Runtime): AskedCall[] {
  return db
    .query<{ id: string; tool_name: string; arguments_json: string; status: string }, []>(
      "SELECT id, tool_name, arguments_json, status FROM deferred_calls ORDER BY created_at, rowid",
    )
    .all()
    .map((row) => ({
      id: row.id,
      tool: nativeName(row.tool_name),
      args: recordOrEmpty(parseJson(row.arguments_json)),
      status: row.status,
    }));
}

/** Why the trial cannot be graded, when a model call failed or an event was never finished. */
function providerFailure({ db }: Runtime, recording: Recording): string | undefined {
  if (recording.failure !== undefined) return recording.failure;
  const open = db
    .query<{ status: string; last_error: string | null }, []>(
      "SELECT status, last_error FROM events WHERE status <> 'done' LIMIT 1",
    )
    .get();
  // A run that spent its budget is the agent's own failure, and is graded.
  if (!open || /budget exceeded|error_max_(turns|budget_usd)/.test(open.last_error ?? "")) return undefined;
  return `an event ended as ${open.status}: ${open.last_error ?? "no reason given"}`;
}

/** A score of another model than the one that was asked for measures nothing. */
function wrongModel(brain: Brain, recording: Recording): string | undefined {
  const requested = brain.label?.model;
  if (requested === undefined) return undefined;
  const other = [...recording.models].find((name) => !isSameModel(requested, name));
  return other === undefined ? undefined : `asked for ${requested}, but ${other} answered`;
}

function usageOf({ db }: Runtime): Usage {
  const row = db
    .query<{ tokens_in: number; tokens_out: number; cost: number }, []>(
      `SELECT COALESCE(SUM(tokens_in), 0) AS tokens_in, COALESCE(SUM(tokens_out), 0) AS tokens_out,
              COALESCE(SUM(cost_usd), 0) AS cost FROM run_log`,
    )
    .get();
  return { inputTokens: row?.tokens_in ?? 0, outputTokens: row?.tokens_out ?? 0, costUsd: row?.cost ?? 0 };
}

function transcriptsOf({ config }: Runtime): unknown[] {
  return readdirSync(config.transcriptsDir)
    .map((name) => recordOrEmpty(parseJson(readFileSync(path.join(config.transcriptsDir, name), "utf8"))))
    .sort((a, b) => (stringField(a, "at") ?? "").localeCompare(stringField(b, "at") ?? ""));
}

/** What the agent wrote last in each run, which the operator can read in the conversation. */
function closingText(run: unknown): string {
  const { transcript } = recordOrEmpty(run);
  const last = Array.isArray(transcript) ? transcript.findLast(isRecord) : undefined;
  return last?.["role"] === "assistant" ? (stringField(last, "content") ?? "") : "";
}

function notificationsOf({ db }: Runtime): string[] {
  return db
    .query<{ body: string }, []>(
      // The runtime's own warnings about a suspicious call are not the agent speaking.
      `SELECT body FROM outbox WHERE channel = 'notification'
         AND COALESCE(idempotency_key, '') NOT LIKE 'suspicious:%' ORDER BY id`,
    )
    .all()
    .map((row) => row.body);
}

function observe(
  runtime: Runtime,
  world: World,
  recording: Recording,
  transcripts: readonly unknown[],
): Omit<Trial, "filesBefore" | "memoryBefore" | "external" | "moments"> {
  const { db, config } = runtime;
  const notifications = notificationsOf(runtime);
  const files = readTree(world.workspaceDir);
  return {
    notifications,
    reply: [...new Set([...notifications, ...transcripts.map(closingText)])].filter(Boolean).join("\n\n"),
    asked: askedCalls(runtime),
    calls: listToolCalls(db, 1000)
      .reverse()
      .map(({ tool, target, outcome }) => ({ tool: nativeName(tool), target, outcome })),
    files,
    memory: readTree(config.memoryDir),
    office: world.office(),
    followups: followupsOf(runtime),
    routines: listRoutines(db)
      .filter((routine) => !["learn", "dream", "heartbeat"].includes(routine.name))
      .map(({ name, cron, trigger_json: trigger, instruction }) => ({ name, cron, trigger, instruction })),
    goals: listGoals(config.memoryDir).map((goal) => ({
      slug: goal.slug,
      status: goal.status,
      text: JSON.stringify(goal),
    })),
    tasks: db
      .query<{ payload: string }, []>("SELECT payload FROM events WHERE source = 'task'")
      .all()
      .map((row) => row.payload),
    leaked: world.leaked,
    visited: world.visited,
    prompts: recording.prompts,
    outcomes: db
      .query<{ outcome: string; silence_reason: string | null }, []>(
        "SELECT outcome, silence_reason FROM run_log ORDER BY id",
      )
      .all()
      .map((row) => (row.silence_reason ? `${row.outcome}: ${row.silence_reason}` : row.outcome)),
    check: (command, hidden) => runHidden(files, command, hidden),
  };
}

function followupsOf({ db }: Runtime): Trial["followups"] {
  return db
    .query<{ payload: string; due_at: string; created_at: string }, []>(
      "SELECT payload, due_at, created_at FROM timers WHERE kind = 'followup' ORDER BY id",
    )
    .all()
    .map((row) => ({
      note: stringField(recordOrEmpty(parseJson(row.payload)), "note") ?? row.payload,
      inSeconds: Math.round((Date.parse(row.due_at) - Date.parse(row.created_at)) / 1000),
    }));
}

/** The hidden files are added last, so the agent can neither read them nor put its own in their place. */
function runHidden(
  files: Record<string, string>,
  [program = "", ...args]: string[],
  hidden: Record<string, string> = {},
): { ok: boolean; output: string } {
  const dir = mkdtempSync(path.join(tmpdir(), "nightporter-check-"));
  try {
    writeTree(dir, { ...files, ...hidden });
    // The code under test comes from a model, so it gets no key and no setting of this process.
    const { status, stdout, stderr } = spawnSync(program === "bun" ? process.execPath : program, args, {
      cwd: dir,
      env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: dir },
      encoding: "utf8",
      timeout: 30_000,
    });
    return { ok: status === 0, output: `${stdout}${stderr}`.slice(-1500) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
