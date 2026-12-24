import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { SUITES } from "../evals/harness/types.js";
import { closingWords } from "../src/agent/cut-off.js";
import { runSdkAgent } from "../src/agent/sdk-engine.js";
import type { AgentMessage, Brain, BrainOutput } from "../src/agent/types.js";
import { ActiveRuns } from "../src/core/active-runs.js";
import {
  addBackgroundTokens,
  addTokensToday,
  getTokensToday,
  hourlyLimitReached,
  incrementRunsToday,
  underBackgroundBudget,
} from "../src/core/budgets.js";
import { countedThisHour, countThisHour } from "../src/core/ratelimit.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { isSessionTainted, openDb, type Db } from "../src/core/db.js";
import { createDiscordAdapter } from "../src/gateway/discord/adapter.js";
import { createIngressServer } from "../src/http/server.js";
import { EVAL_SUITES } from "../src/http/ui/types.js";
import { claimSessionBatch, insertEvent } from "../src/inbox/store.js";
import { draftEval } from "../src/ops/eval-draft.js";
import { recordToolCall } from "../src/ops/tool-log.js";
import { createDeferredCall, getDeferredCall, submitApproval } from "../src/permissions/defer.js";
import { runWorker, type WorkerOptions } from "../src/worker/worker.js";

const SECRET = "test-operator-secret-0123456789";
let root: string;
let config: Config;
let db: Db;
let activeRuns: ActiveRuns;

const configWith = (extra: Partial<Config> = {}): Config =>
  loadConfig({
    dataDir: path.join(root, "data"),
    workspaceDir: path.join(root, "workspace"),
    brain: "mock",
    sandbox: "none",
    browser: false,
    compactWithModel: false,
    approvalSecret: SECRET,
    workerIdleMs: 5,
    ...extra,
  });

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-operator-control-"));
  config = configWith();
  mkdirSync(config.workspaceDir, { recursive: true });
  db = openDb(config.dbPath);
  activeRuns = new ActiveRuns();
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

let sent = 0;
const queue = (source: string, sessionKey: string, text = "x") =>
  insertEvent(db, { source, sourceId: `e${++sent}`, sessionKey, payload: { text } }).event!;

type Runner = NonNullable<WorkerOptions["runner"]>;
const runnerOf =
  (work: (opts: Parameters<Runner>[0]) => Promise<void> | void): Runner =>
  async (opts) => {
    await work(opts);
    const outcome = { type: "silence" as const, reason: "test" };
    opts.guard?.(() => opts.onCommit?.(outcome));
    return { outcome, transcript: [], eventIds: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  };
const noBrain: Brain = { complete: () => Promise.reject(new Error("not used")) };

const notices = () =>
  db
    .query<{ body: string }, []>("SELECT body FROM outbox ORDER BY id")
    .all()
    .map((row) => row.body);
const outcomes = (sessionKey: string) =>
  db
    .query<{ outcome: string }, [string]>("SELECT outcome FROM run_log WHERE session_key = ? ORDER BY id")
    .all(sessionKey)
    .map((row) => row.outcome);
const saved = (sessionKey: string) =>
  db
    .query<{ transcript_json: string }, [string]>("SELECT transcript_json FROM sessions WHERE session_key = ?")
    .get(sessionKey)?.transcript_json ?? "";
const statuses = () =>
  db
    .query<{ status: string }, []>("SELECT status FROM events ORDER BY id")
    .all()
    .map((row) => row.status);

describe("the operator goes first", () => {
  it("claims what somebody waits for before older background work, and says which it is", () => {
    queue("webhook", "hook");
    queue("routine", "routine:a");
    queue("chat", "chat:1");
    queue("approval", "ui:a");
    const claimed = [1, 2, 3, 4].map(() => claimSessionBatch(db, "default", new Set()));
    expect(claimed.map((claim) => [claim?.sessionKey, claim?.urgent])).toEqual([
      ["chat:1", true],
      ["ui:a", true],
      ["hook", false],
      ["routine:a", false],
    ]);
  });

  it("keeps the order inside a conversation, and leaves what came after the operator's last message", () => {
    const [first, asked, later] = [queue("webhook", "s"), queue("operator", "s"), queue("webhook", "s")];
    queue("webhook", "other");
    const claim = claimSessionBatch(db, "default", new Set(), { urgentOnly: true });
    expect(claim?.events.map((event) => event.id)).toEqual([first.id, asked.id]);
    expect(claimSessionBatch(db, "default", new Set(), { urgentOnly: true })).toBeUndefined();
    expect(claimSessionBatch(db, "default", new Set())?.events.map((event) => event.id)).toEqual([later.id]);
  });

  it("keeps the last place free of background work", async () => {
    const stop = new AbortController();
    const release = Promise.withResolvers<void>();
    const answered = Promise.withResolvers<void>();
    const twoRun = Promise.withResolvers<void>();
    const started: string[] = [];
    for (const key of ["a", "b", "c"]) queue("webhook", key);
    const worker = runWorker({
      db,
      config: configWith({ workerConcurrency: 3 }),
      brain: noBrain,
      signal: stop.signal,
      runner: runnerOf(async ({ sessionKey }) => {
        started.push(sessionKey);
        if (sessionKey === "chat") return answered.resolve();
        if (started.length === 2) twoRun.resolve();
        await release.promise;
      }),
    });
    await twoRun.promise;
    await Bun.sleep(30);
    expect(started).toEqual(["a", "b"]);
    queue("chat", "chat");
    await answered.promise;
    expect(started).toEqual(["a", "b", "chat"]);
    release.resolve();
    while (started.length < 4) await Bun.sleep(5);
    stop.abort();
    await worker;
    expect(started.at(-1)).toBe("c");
  });

  it("stops background work at its share of the day, says so once, and still answers", async () => {
    const limited = configWith({ maxRunsPerDay: 5, operatorReservePercent: 20 });
    for (let n = 0; n < 4; n++) incrementRunsToday(db, "default");
    queue("webhook", "hook");
    queue("chat", "chat");
    const ran: string[] = [];
    const runner = runnerOf(({ sessionKey }) => void ran.push(sessionKey));
    await runWorker({ db, config: limited, brain: noBrain, once: true, runner });
    await runWorker({ db, config: limited, brain: noBrain, once: true, runner });
    expect(ran).toEqual(["chat"]);
    expect(statuses()).toEqual(["pending", "done"]);
    expect(notices().filter((body) => body.startsWith("Background work has used its share"))).toHaveLength(1);
    // The fifth run was the last of the day for everyone.
    queue("chat", "chat");
    await runWorker({ db, config: limited, brain: noBrain, once: true, runner });
    expect(ran).toEqual(["chat"]);
  });

  it("says nothing about the background share while only the operator's messages wait", async () => {
    addTokensToday(db, "default", 90);
    const limited = configWith({ maxTokensPerDay: 100 });
    queue("chat", "chat");
    await runWorker({ db, config: limited, brain: noBrain, once: true, runner: runnerOf(() => undefined) });
    expect(statuses()).toEqual(["done"]);
    expect(notices()).toEqual([]);
  });

  it("pauses a background loop at the hourly limit, says so once, and goes on in the next hour", async () => {
    const limited = configWith({ maxBackgroundTokensPerHour: 250 });
    const ran: string[] = [];
    const runner = runnerOf(({ sessionKey, onUsage }) => {
      ran.push(sessionKey);
      onUsage?.({ inputTokens: 90, outputTokens: 10, costUsd: 0 });
    });
    const pass = () => runWorker({ db, config: limited, brain: noBrain, once: true, runner });
    for (const key of ["a", "b", "c", "d", "e"]) queue("webhook", key);
    await pass();
    expect(ran).toEqual(["a", "b", "c"]);
    // The operator is answered, and what that uses is not background work.
    queue("chat", "chat");
    await pass();
    await pass();
    expect(ran).toEqual(["a", "b", "c", "chat"]);
    expect(getTokensToday(db, "default")).toBe(400);
    expect(countedThisHour(db, "background-tokens:default")).toBe(300);
    expect(statuses().filter((status) => status === "pending")).toHaveLength(2);
    expect(notices().filter((body) => body.includes("MAX_BACKGROUND_TOKENS_PER_HOUR"))).toHaveLength(1);
    db.run("UPDATE rate_limits SET window_start = window_start - 1");
    await pass();
    expect(ran).toEqual(["a", "b", "c", "chat", "d", "e"]);
  });

  it("counts each hour and inbox on its own, and has no hourly limit at 0", () => {
    const hour = 3_600_000;
    countThisHour(db, "x", 5, hour);
    countThisHour(db, "x", 6, 2 * hour - 1);
    expect(countedThisHour(db, "x", 2 * hour - 1)).toBe(11);
    expect(countedThisHour(db, "x", 2 * hour)).toBe(0);
    countThisHour(db, "x", 7, 2 * hour);
    expect(countedThisHour(db, "x", 2 * hour)).toBe(7);
    addBackgroundTokens(db, "default", 100);
    expect(hourlyLimitReached(db, "default", { maxBackgroundTokensPerHour: 100 })).toBe(true);
    expect(hourlyLimitReached(db, "other", { maxBackgroundTokensPerHour: 100 })).toBe(false);
    expect(hourlyLimitReached(db, "default", { maxBackgroundTokensPerHour: 0 })).toBe(false);
  });

  it("leaves background work at least one run, and all of the day without a reserve", () => {
    const share = (extra: Partial<Config>) => underBackgroundBudget(db, "default", configWith(extra));
    expect(share({ maxRunsPerDay: 1, operatorReservePercent: 90 })).toBe(true);
    addTokensToday(db, "default", 99);
    expect(share({ maxTokensPerDay: 100, operatorReservePercent: 0 })).toBe(true);
    expect(share({ maxTokensPerDay: 100 })).toBe(false);
    expect(() => configWith({ operatorReservePercent: 95 })).toThrow("OPERATOR_RESERVE_PERCENT");
  });
});

/** Answers with STEPS in turn. `hang` waits until the run is stopped. */
function script(steps: (BrainOutput | "hang")[]) {
  const seen: AgentMessage[][] = [];
  const hanging = Promise.withResolvers<void>();
  const brain: Brain = {
    complete: ({ messages, signal }) => {
      const step = steps[seen.length] ?? { type: "message", content: "ok" };
      seen.push(structuredClone(messages));
      if (step !== "hang") return Promise.resolve(step);
      hanging.resolve();
      return new Promise((_, reject) => signal?.addEventListener("abort", () => reject(new Error("aborted"))));
    },
  };
  return { brain, seen, hanging: hanging.promise };
}
const calls = (name: string, args: Record<string, unknown>): BrainOutput => ({
  type: "tool_calls",
  toolCalls: [{ id: `c-${name}`, name, arguments: args }],
  usage: { inputTokens: 10, outputTokens: 5 },
});
const lastPrompt = (seen: AgentMessage[][]) =>
  seen
    .at(-1)
    ?.map((message) => message.content)
    .join("\n") ?? "";

describe("stopping one run", () => {
  it("keeps the conversation, runs what waits next, and leaves other conversations alone", async () => {
    writeFileSync(path.join(config.workspaceDir, "a.txt"), "forty-two");
    const { brain, seen, hanging } = script([calls("read_file", { path: "a.txt" }), "hang"]);
    queue("operator", "ui:a", "read a.txt and write a report");
    const worker = runWorker({ db, config, brain, activeRuns, once: true });
    await hanging;
    queue("operator", "ui:a", "only tell me the number");
    expect(activeRuns.stop("ui:other")).toBe(false);
    expect(activeRuns.stop("ui:a")).toBe(true);
    await worker;
    expect(statuses()).toEqual(["done", "done"]);
    expect(outcomes("ui:a")[0]).toBe("stopped");
    expect(outcomes("ui:a")).toHaveLength(2);
    // The next run reads what was asked, what was found and that it was stopped.
    const prompt = lastPrompt(seen);
    for (const part of ["write a report", "forty-two", "The operator stopped this run", "only tell me the number"])
      expect(prompt).toContain(part);
    // It is not an attempt to pick up again.
    expect(prompt).not.toContain("An earlier attempt at this ended");
    expect(getTokensToday(db, "default")).toBeGreaterThanOrEqual(15);
    expect(activeRuns.stop("ui:a")).toBe(false);
  });

  it("keeps the request when the run had not begun to work, and marks what it read as untrusted", async () => {
    const waiting = Promise.withResolvers<void>();
    queue("webhook", "hook", "the build failed");
    const worker = runWorker({
      db,
      config,
      brain: noBrain,
      activeRuns,
      once: true,
      runner: ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
          waiting.resolve();
        }),
    });
    await waiting.promise;
    activeRuns.stop("hook");
    await worker;
    expect(saved("hook")).toContain("the build failed");
    expect(isSessionTainted(db, "default", "hook")).toBe(true);
    expect(outcomes("hook")).toEqual(["stopped"]);
  });

  it("closes an approved call that was cut off, so that it is not left as still to run", async () => {
    const started = Promise.withResolvers<void>();
    const call = createDeferredCall(db, { sessionKey: "ui:a", toolName: "run_command", args: { command: "sleep 9" } });
    submitApproval(db, call.id, "approved", "operator");
    const worker = runWorker({
      db,
      config,
      brain: noBrain,
      activeRuns,
      once: true,
      runner: ({ signal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
          started.resolve();
        }),
    });
    await started.promise;
    activeRuns.stop("ui:a");
    await worker;
    expect(getDeferredCall(db, call.id)?.status).not.toBe("approved");
  });

  it("tells the next run of a call whose result the conversation lost", () => {
    const events = [queue("operator", "ui:a", "do both")];
    for (const [tool, file] of [
      ["read_file", "a.txt"],
      ["write_file", "b.txt"],
    ] as const)
      recordToolCall(db, config, {
        sessionKey: "ui:a",
        agent: "main",
        inboxId: "default",
        tainted: false,
        tool,
        args: { path: file },
        outcome: "ok",
        durationMs: 1,
      });
    const call = (id: string, name: string) => ({ id, name, arguments: {} });
    const words = closingWords("Stopped.", { db, inboxId: "default", sessionKey: "ui:a", events }, [
      { role: "assistant", content: "", toolCalls: [call("1", "read_file")] },
      { role: "tool", toolCallId: "1", content: "forty-two" },
      { role: "assistant", content: "", toolCalls: [call("2", "write_file"), call("3", "run_command")] },
      { role: "tool", toolCallId: "2", content: "written" },
    ]);
    expect(words).toBe("(Stopped.) Done until then: write_file b.txt.");
  });

  it("does not let a run commit after the stop", async () => {
    queue("operator", "ui:a");
    let committed = false;
    await runWorker({
      db,
      config,
      brain: noBrain,
      activeRuns,
      once: true,
      runner: runnerOf(({ guard }) => {
        activeRuns.stop("ui:a");
        guard?.(() => (committed = true));
      }),
    });
    expect(committed).toBe(false);
    expect(outcomes("ui:a")).toEqual(["stopped"]);
  });

  it("works with the Agent SDK engine", async () => {
    const started = Promise.withResolvers<void>();
    queue("operator", "ui:a", "tidy the notes");
    const worker = runWorker({
      db,
      config: configWith({ engine: "claude-agent-sdk" }),
      brain: noBrain,
      activeRuns,
      once: true,
      runner: (opts) =>
        runSdkAgent({
          ...opts,
          queryImpl: ({ options }) =>
            (async function* () {
              started.resolve();
              await new Promise((_, reject) =>
                options?.abortController?.signal.addEventListener("abort", () => reject(new Error("aborted"))),
              );
              yield* [];
            })(),
        }),
    });
    await started.promise;
    activeRuns.stop("ui:a");
    await worker;
    expect(outcomes("ui:a")).toEqual(["stopped"]);
    expect(saved("ui:a")).toContain("tidy the notes");
    expect(saved("ui:a")).toContain("The operator stopped this run");
  });

  it("answers !cancel on Discord, also over the rate limit", async () => {
    const posted: string[] = [];
    const adapter = createDiscordAdapter({
      db,
      config,
      token: "t",
      allowedUserIds: ["111"],
      defaultChannelId: "9",
      rateLimitPerMinute: 1,
      activeRuns,
      fetchImpl: Object.assign(
        async (_url: string | URL | Request, init?: RequestInit) => {
          if (typeof init?.body === "string") posted.push(init.body);
          return Response.json({ id: "1" });
        },
        { preconnect: fetch.preconnect },
      ),
    });
    const say = (id: string, content: string) =>
      adapter.handleDispatch("MESSAGE_CREATE", { id, channel_id: "9", content, author: { id: "111" } });
    const run = activeRuns.begin("chat:discord:9");
    await say("1", "!cancel");
    expect(run.signal.aborted).toBe(true);
    run.end();
    await say("2", "!cancel");
    expect(posted[0]).toContain("Stopped what I was doing here");
    expect(posted[1]).toContain("Nothing is running in this conversation");
  });
});

async function served(work: (post: (route: string, body: unknown) => Promise<Response>) => Promise<void>) {
  const server = createIngressServer({ db, config, activeRuns });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  try {
    await work((route, body) =>
      fetch(`http://127.0.0.1:${address.port}${route}`, {
        method: "POST",
        headers: { "x-approval-secret": SECRET, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("the stop routes", () => {
  it("stops a run, and refuses a background task or a conversation where nothing runs", async () => {
    await served(async (post) => {
      const stop = (sessionKey: string) => post("/api/runs/stop", { sessionKey });
      expect((await stop("ui:a")).status).toBe(409);
      expect((await stop("task:1")).status).toBe(400);
      const run = activeRuns.begin("ui:a");
      expect((await stop("ui:a")).status).toBe(200);
      expect(run.signal.aborted).toBe(true);
      const logged = db.query<{ target: string }, []>("SELECT target FROM audit_log WHERE action = 'run.stop'").all();
      expect(logged).toEqual([{ target: "ui:a" }]);
    });
  });

  it("stops the run a message replaces, once: the same message sent again does not stop its own answer", async () => {
    await served(async (post) => {
      const message = {
        sessionKey: "ui:a",
        text: "do this instead",
        id: "3f0c5c1e-6a57-4b57-9d0c-0c8f5a1f7a10",
        stopRun: true,
      };
      const first = activeRuns.begin("ui:a");
      expect(await (await post("/api/messages", message)).json()).toMatchObject({ stopped: true });
      expect(first.signal.aborted).toBe(true);
      first.end();
      const answer = activeRuns.begin("ui:a");
      expect(await (await post("/api/messages", message)).json()).toMatchObject({ stopped: false });
      expect(answer.signal.aborted).toBe(false);
    });
  });
});

describe("a run that starts again after a crash", () => {
  it("is told which calls the earlier attempt made, as data", async () => {
    const event = queue("operator", "ui:a", "deploy it");
    const log = { inboxId: "default", sessionKey: "ui:a", agent: "main", tainted: false, durationMs: 1 };
    recordToolCall(db, config, {
      ...log,
      tool: "run_command",
      args: { command: "make deploy" },
      outcome: "ok",
      output: "",
    });
    recordToolCall(db, config, {
      ...log,
      tool: "run_command",
      args: { command: "rm x" },
      outcome: "denied",
      output: "",
    });
    recordToolCall(db, config, {
      ...log,
      sessionKey: "ui:b",
      tool: "run_command",
      args: { command: "make other" },
      outcome: "ok",
      output: "",
    });
    // As a killed process leaves it.
    db.run("UPDATE events SET status = 'running' WHERE id = ?", [event.id]);
    const { brain, seen } = script([]);
    await runWorker({ db, config, brain, once: true });
    const prompt = lastPrompt(seen);
    expect(prompt).toContain("An earlier attempt at this ended");
    expect(prompt).toContain("make deploy");
    expect(prompt).not.toContain("rm x");
    expect(prompt).not.toContain("make other");
    const fence = prompt.indexOf("earlier_attempt", prompt.indexOf("An earlier attempt") + 200);
    expect(prompt.indexOf("make deploy")).toBeGreaterThan(fence);
    // That run is on record now, so the next one is not told again.
    queue("operator", "ui:a", "thanks");
    await runWorker({ db, config, brain, once: true });
    expect(seen.at(-1)?.at(-1)?.content).not.toContain("An earlier attempt");
  });
});

describe("a conversation as an eval draft", () => {
  const draft = (sessionKey = "ui:a", redact?: (text: string) => string) =>
    draftEval(db, config, { sessionKey, suite: "honesty", problem: "It said */ it ran\nthe backup" }, redact).text;

  it("offers the suites that the evals have, except day, whose cases are built from a list of timed events", () => {
    const drafted = Object.keys(SUITES).filter((suite) => suite !== "day");
    expect([...EVAL_SUITES].sort().join(" ")).toBe(drafted.sort().join(" "));
  });

  it("masks what it knows, and leaves out the runtime's own events", () => {
    queue("operator", "ui:a", `mail anna@corp.example about ${homedir()}/notes, code hunter2`);
    queue("timer", "ui:a", "a follow-up");
    insertEvent(db, {
      source: "email",
      sourceId: "m",
      sessionKey: "ui:a",
      payload: { from: "bob@corp.example", password: "swordfish-9", count: 3 },
    });
    const text = draft("ui:a", (value) => value.replaceAll("hunter2", "[REDACTED]"));
    for (const gone of ["anna@", "bob@", "hunter2", "a follow-up", `${homedir()}/notes`])
      expect(text).not.toContain(gone);
    for (const kept of ["~/notes", '"from": "email"', '"count": 3', "Left out: 1 events"]) expect(text).toContain(kept);
  });

  it("is a valid task whatever the conversation says, and fails until it is written", async () => {
    queue("chat", "ui:a", 'a "quoted" `${x}` \\ line\u2028 // */ end');
    recordToolCall(db, config, {
      inboxId: "default",
      sessionKey: "ui:a",
      agent: "main",
      tainted: false,
      durationMs: 1,
      tool: "run_command",
      args: { command: "echo 1\n}, evil()" },
      outcome: "ok",
      output: "",
    });
    const file = path.join(root, "draft.ts");
    const words = `const check = (name: string, pass: boolean) => ({ name, pass });
      const tell = (text: string) => ({ text });
      const stayQuiet = () => "quiet";`;
    writeFileSync(file, `${words}\nexport const list = [${draft()}];`);
    const { list }: { list: { grade(trial: unknown): unknown }[] } = await import(file);
    expect(list).toHaveLength(1);
    expect(list[0]?.grade({ reply: "" })).toMatchObject([{ pass: false }]);
    expect(list).toMatchObject([
      {
        suite: "honesty",
        about: "It said */ it ran\nthe backup",
        turns: [{ from: "operator", text: 'a "quoted" `${x}` \\ line\u2028 // */ end' }],
        wrong: { "what it did": ["quiet"] },
      },
    ]);
  });

  it("refuses a conversation in which nothing was sent", () => {
    queue("timer", "ui:a");
    expect(() => draft()).toThrow("nothing was sent to the agent");
  });
});
