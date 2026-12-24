import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { dispatchTool } from "../src/agent/dispatch.js";
import { executeSystemTool } from "../src/agent/system-tools.js";
import type { Brain } from "../src/agent/types.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { markSessionTainted, openDb, type Db } from "../src/core/db.js";
import { claimSessionBatch, findTaskEvent, insertEvent, markEventsFailed } from "../src/inbox/store.js";
import { listTasks } from "../src/inbox/tasks.js";
import { backupTick, latestBackupAge, managedBackup } from "../src/ops/auto-backup.js";
import { restoreBackup } from "../src/ops/backup/restore.js";
import { listArchives } from "../src/ops/backup/files.js";
import { createBackup } from "../src/ops/backup/create.js";
import { PRUNE_BATCH, pruneHistory } from "../src/ops/retention.js";
import { runDispatcher } from "../src/outbox/dispatcher.js";
import { enqueueOutbox } from "../src/outbox/store.js";
import { createDeferredCall } from "../src/permissions/defer.js";
import { nextCronTime } from "../src/util/cron.js";
import { runScheduler } from "../src/timers/scheduler.js";
import { createFollowup, createSchedule, fireDueTimers } from "../src/timers/store.js";
import {
  fundAccount,
  inboxAccount,
  placeHold,
  releaseExpiredHolds,
  settleHold,
  walletTotals,
} from "../src/wallet/ledger.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { saveMcpServer } from "../src/mcp/store.js";
import { searchTranscripts } from "../src/memory/search.js";
import { putVault } from "../src/vault/store.js";
import { BrowserManager, runBrowserTool } from "../src/tools/browser.js";
import { DEFAULT_POLICY } from "../src/policy/policy.js";
import { checkpoint } from "../src/tools/checkpoint.js";
import { lockWorkspace } from "../src/tools/fs.js";
import { sweepAbandonedJobs } from "../src/tools/workspace.js";
import { fromMatches } from "../src/util/email.js";
import { acquireLease, heartbeatLease, releaseLease } from "../src/worker/lease.js";
import { WakeBus } from "../src/worker/wake.js";
import { runWorker, type WorkerOptions } from "../src/worker/worker.js";

let root: string;
let config: Config;
let db: Db;
const brain: Brain = { complete: () => Promise.reject(new Error("not used")) };
const configWith = (extra: Partial<Config> = {}): Config =>
  loadConfig({ dataDir: path.join(root, "data"), workspaceDir: path.join(root, "workspace"), brain: "mock", ...extra });

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-durability-"));
  config = configWith();
  db = openDb(config.dbPath);
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

type Runner = NonNullable<WorkerOptions["runner"]>;
type RunOptions = Parameters<Runner>[0];
/** A run that only does `work` and then commits. */
const runnerOf =
  (work: (opts: RunOptions) => Promise<void>): Runner =>
  async (opts) => {
    await work(opts);
    const outcome = { type: "silence" as const, reason: "test" };
    opts.guard?.(() => opts.onCommit?.(outcome));
    return { outcome, transcript: [], eventIds: [], usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 } };
  };
const queue = (sessionKey: string) =>
  insertEvent(db, { source: "chat", sourceId: `${sessionKey}-${Math.random()}`, sessionKey, payload: { text: "x" } })
    .event!;

describe("worker places", () => {
  for (const withWake of [true, false]) {
    it(`runs a session that arrives while another is running (${withWake ? "wake" : "poll"})`, async () => {
      const wake = new WakeBus();
      const stop = new AbortController();
      const started: string[] = [];
      const long = Promise.withResolvers<void>();
      const chatRan = Promise.withResolvers<void>();
      const longStarted = Promise.withResolvers<void>();
      let reads = 0;
      queue("long");
      const worker = runWorker({
        db,
        config: configWith({ workerIdleMs: withWake ? 60_000 : 20 }),
        brain,
        signal: stop.signal,
        ...(withWake ? { wake } : {}),
        services: () => {
          reads++;
          return {};
        },
        runner: runnerOf(async ({ sessionKey }) => {
          started.push(sessionKey);
          if (sessionKey === "chat") return chatRan.resolve();
          longStarted.resolve();
          await long.promise;
        }),
      });
      await longStarted.promise;
      await Bun.sleep(5);
      const before = reads;
      queue("chat");
      wake.signal();
      await Promise.race([chatRan.promise, Bun.sleep(3_000)]);
      expect(started).toEqual(["long", "chat"]);
      expect(reads).toBeGreaterThan(before);
      long.resolve();
      stop.abort();
      await worker;
    });
  }

  it("ends a one-shot run when everything is idle, and never exceeds the concurrency", async () => {
    for (const key of ["a", "b", "c", "d", "e"]) queue(key);
    let now = 0;
    let most = 0;
    await runWorker({
      db,
      config: configWith({ workerConcurrency: 2, workerIdleMs: 60_000 }),
      brain,
      once: true,
      wake: new WakeBus(),
      runner: runnerOf(async () => {
        most = Math.max(most, ++now);
        await Bun.sleep(5);
        now--;
      }),
    });
    expect(most).toBe(2);
    expect(db.query("SELECT DISTINCT status FROM events").all()).toEqual([{ status: "done" }]);
  });
});

describe("cron across clock changes", () => {
  const zone = process.env.TZ;
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
  const next = (cron: string, after: string) => nextCronTime(cron, new Date(after)).toISOString();

  it("keeps its pace in the repeated hour and runs a set hour once", () => {
    process.env.TZ = "America/New_York";
    // 1:00 to 1:59 happens at 05:00Z and again at 06:00Z.
    expect(next("*/5 * * * *", "2026-11-01T05:59:00Z")).toBe("2026-11-01T06:00:00.000Z");
    expect(next("*/5 * * * *", "2026-11-01T06:31:00.300Z")).toBe("2026-11-01T06:35:00.000Z");
    expect(next("0 * * * *", "2026-11-01T06:00:00.300Z")).toBe("2026-11-01T07:00:00.000Z");
    expect(next("30 1 * * *", "2026-11-01T05:00:00Z")).toBe("2026-11-01T05:30:00.000Z");
    expect(next("30 1 * * *", "2026-11-01T05:30:00.500Z")).toBe("2026-11-02T06:30:00.000Z");
    expect(next("0 2 * * *", "2026-11-01T05:30:00Z")).toBe("2026-11-01T07:00:00.000Z");
  });

  it("fires each slot of the repeated hour once", () => {
    process.env.TZ = "America/New_York";
    createSchedule(db, { cron: "*/5 * * * *", payload: {} });
    db.run("UPDATE timers SET due_at = '2026-11-01T05:00:00.000Z'");
    let fired = 0;
    for (let at = Date.parse("2026-11-01T05:00:00Z"); at < Date.parse("2026-11-01T07:00:00Z"); at += 20_000) {
      fired += fireDueTimers(db, new Date(at));
    }
    expect(fired).toBe(24);
  });

  it("moves the next run when the service starts in another time zone", async () => {
    const due = () => db.query<{ due_at: string }, []>("SELECT due_at FROM timers ORDER BY id").all();
    process.env.TZ = "UTC";
    createSchedule(db, { cron: "0 9 * * *", payload: {} });
    createSchedule(db, { everyS: 3600, payload: {} });
    const [morning, hourly] = due();
    await runScheduler({ db, config, once: true });
    expect(due()).toEqual([morning!, hourly!]);
    process.env.TZ = "Asia/Tokyo";
    await runScheduler({ db, config, once: true });
    expect(due()[0]?.due_at).toEndWith("T00:00:00.000Z"); // nine in Tokyo
    expect(due()[1]).toEqual(hourly);
    // What came due while the service was down still runs.
    db.run("UPDATE timers SET due_at = '2026-01-01T09:00:00.000Z' WHERE id = 1");
    expect(await runScheduler({ db, config, once: true })).toBe(1);
    // One schedule that cannot be read must not keep the service from starting.
    db.run("UPDATE timers SET cron = 'nonsense', due_at = '2999-01-01T00:00:00.000Z' WHERE id = 1");
    expect(await runScheduler({ db, config, once: true })).toBe(0);
  });

  it("runs a set hour that is skipped right after the gap, once", () => {
    process.env.TZ = "America/New_York";
    // 2:00 to 2:59 does not exist; 3:00 is 07:00Z.
    expect(next("30 2 * * *", "2026-03-08T00:00:00Z")).toBe("2026-03-08T07:00:00.000Z");
    expect(next("30 2 * * *", "2026-03-08T07:00:00.500Z")).toBe("2026-03-09T06:30:00.000Z");
    expect(next("30 2 * * 1", "2026-03-08T00:00:00Z")).toBe("2026-03-09T06:30:00.000Z");
    expect(next("30 */2 * * *", "2026-03-08T06:00:00Z")).toBe("2026-03-08T08:30:00.000Z");
  });

  it("runs a time that is skipped inside an hour, as on the Chatham Islands", () => {
    process.env.TZ = "Pacific/Chatham";
    // On 26 September 2027 the clock goes from 2:45 to 3:45.
    const next = nextCronTime("0 3 * * *", new Date("2027-09-25T00:00:00Z"));
    expect(next.toISOString()).toBe("2027-09-25T14:00:00.000Z");
  });

  it("handles a gap at midnight and a half-hour change", () => {
    process.env.TZ = "America/Santiago";
    // 6 September 2026 starts at 1:00.
    expect(next("0 0 * * *", "2026-09-05T12:00:00Z")).toBe("2026-09-06T04:00:00.000Z");
    process.env.TZ = "Australia/Lord_Howe";
    // 1:30 to 1:59 happens at 14:30Z and again at 15:00Z.
    expect(next("45 1 * * *", "2026-04-04T14:45:00.500Z")).toBe("2026-04-05T15:15:00.000Z");
  });
});

describe("retention", () => {
  const old = "2026-01-01T00:00:00.000Z";
  const task = (id: string) =>
    insertEvent(db, {
      source: "task",
      sourceId: id,
      sessionKey: `task:${id}`,
      payload: { taskId: id, goal: "g", parentSessionKey: "chat" },
    });

  it("keeps the event of a task that still waits, and drops it once nothing is open", () => {
    const month = 30 * 86_400_000;
    for (const id of ["timer", "approval", "queued", "over"]) task(id);
    db.run("UPDATE events SET status = 'done', updated_at = ?", [old]);
    createFollowup(db, {
      dueAt: new Date(Date.now() + month),
      sessionKey: "task:timer",
      note: "n",
      minFollowupSeconds: 0,
      maxActiveFollowups: 5,
    });
    createDeferredCall(db, { sessionKey: "task:approval", toolName: "send_external", args: {}, ttlMs: month });
    queue("task:queued");
    expect(pruneHistory(db, configWith({ retentionDays: 7 })).events).toBe(1);
    expect(
      listTasks(db, "default")
        .map((item) => [item.id, item.state])
        .sort(),
    ).toEqual([
      ["approval", "approval"],
      ["queued", "queued"],
      ["timer", "waiting"],
    ]);
    db.run("UPDATE timers SET status = 'done'");
    expect(pruneHistory(db, configWith({ retentionDays: 7 })).events).toBe(1);
    expect(findTaskEvent(db, "default", "task:timer")).toBeUndefined();
  });
});

describe("restore", () => {
  it("does not reuse the delivery key of a message sent after the backup", async () => {
    const keys: string[] = [];
    const send = async (body: string) => {
      const row = enqueueOutbox(db, { body });
      await runDispatcher({
        db,
        config,
        once: true,
        deliver: (message) => {
          keys.push(message.idempotencyKey);
        },
      });
      return row.id;
    };
    const backup = await createBackup({ config });
    const archive = backup.out;
    if (!archive) throw new Error("no archive");
    const restore = async () => {
      db.close();
      await restoreBackup({ config, input: archive, force: true, stop: false });
      db = openDb(config.dbPath);
    };
    await send("sent after the backup");
    await restore();
    const id = await send("sent after the restore");
    expect(Number.isSafeInteger(id)).toBe(true);
    await restore();
    await send("sent after a second restore");
    expect(new Set(keys).size).toBe(3);
  });
});

describe("wallet", () => {
  const account = inboxAccount("default");
  const fund = () =>
    fundAccount(db, { accountId: account, amount: 50_000_000, idempotencyKey: "f", reason: "", actor: "operator" });
  const hold = (key: string) =>
    placeHold(db, {
      accountId: account,
      amount: 1_000,
      idempotencyKey: key,
      reason: "run",
      actor: "runtime",
      ttlMs: 1,
    });

  it("releases expired holds without looking at each settled one", () => {
    fund();
    for (let n = 0; n < 50; n++) settleHold(db, hold(`settled-${n}`).id, n % 2 === 0 ? 0 : 400);
    hold("open");
    const prepare = spyOn(db, "prepare");
    expect(releaseExpiredHolds(db, "9999")).toBe(1);
    expect(prepare.mock.calls.length).toBeLessThan(10);
    expect(releaseExpiredHolds(db, "9999")).toBe(0);
    prepare.mockRestore();
    expect(walletTotals(db, account)).toMatchObject({ heldMicros: 0, spentMicros: 25 * 400 });
  });

  it("charges what a run spent when its lease was lost", async () => {
    fund();
    queue("s");
    const worker = runWorker({
      db,
      config: configWith({ leaseTtlMs: 10_000 }),
      brain,
      once: true,
      runner: runnerOf(async ({ onUsage }) => {
        const usage = { inputTokens: 10, outputTokens: 10, costUsd: 1 };
        onUsage?.(usage);
        db.run("UPDATE leases SET fence = fence + 1, owner = 'other'");
        // Billed before the run noticed.
        onUsage?.(usage);
      }),
    });
    await expect(worker).rejects.toThrow(/lease/);
    expect(walletTotals(db, account)).toMatchObject({ spentMicros: 2_000_000, heldMicros: 0 });
  });
});

describe("claiming", () => {
  it("claims from a long backlog of one session quickly", () => {
    const insert = db.prepare(
      "INSERT INTO events (source, source_id, session_key, payload) VALUES ('webhook', ?, 'same', '{}')",
    );
    db.transaction(() => {
      for (let n = 0; n < 8_000; n++) insert.run(`e${n}`);
    })();
    const started = performance.now();
    expect(claimSessionBatch(db, "default", new Set())?.events).toHaveLength(50);
    // Quadratic, this took seconds.
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("holds back only what follows a failed event in its own session", () => {
    const later = new Date(Date.now() + 60_000).toISOString();
    const wait = (id: number, attempts: number, routine: string | null = null) =>
      db.run("UPDATE events SET next_attempt_at = ?, attempts = ?, routine = ? WHERE id = ?", [
        later,
        attempts,
        routine,
        id,
      ]);
    wait(queue("failed").id, 1);
    queue("failed");
    const before = queue("before");
    wait(queue("before").id, 1);
    wait(queue("limited").id, 0, "routine");
    const free = queue("limited");
    const single = insertEvent(db, { source: "webhook", sourceId: "none", payload: {} }).event!;
    const claimed: number[] = [];
    const busy = new Set<string>();
    for (let claim = claimSessionBatch(db, "default", busy); claim; claim = claimSessionBatch(db, "default", busy)) {
      claimed.push(...claim.events.map((event) => event.id));
      busy.add(claim.sessionKey);
    }
    expect(claimed).toEqual([before.id, free.id, single.id]);
  });
});

describe("a task that dies after it was resumed", () => {
  it("is reported to the session that started it", () => {
    const task = insertEvent(db, {
      source: "task",
      sourceId: "t1",
      sessionKey: "task:t1",
      payload: { taskId: "t1", goal: "g", parentSessionKey: "parent" },
    }).event!;
    db.run("UPDATE events SET status = 'done' WHERE id = ?", [task.id]);
    markSessionTainted(db, "default", "task:t1");
    const resumed = insertEvent(db, { source: "approval", sourceId: "a", sessionKey: "task:t1", payload: {} }).event!;
    markEventsFailed(db, [resumed.id], "token budget exceeded", "terminal");
    const report = db
      .query<{ payload: string }, []>(
        "SELECT payload FROM events WHERE source = 'task_result' AND session_key = 'parent'",
      )
      .get();
    expect(JSON.parse(report?.payload ?? "{}")).toMatchObject({
      taskId: "t1",
      goal: "g",
      outcome: "error",
      tainted: true,
    });
    expect(db.query("SELECT 1 FROM outbox").all()).toHaveLength(0);
  });
});

describe("a stop that is lifted before every run has ended", () => {
  it("does not claim work for a pass that is over", async () => {
    const config = configWith({ workerIdleMs: 10 });
    const ended = new AbortController();
    const slowStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const ran: string[] = [];
    let claims = 0;
    queue("slow");
    const worker = runWorker({
      db,
      config,
      brain,
      signal: ended.signal,
      services: () => {
        // Without the fix the worker spins here and no timer fires again.
        if (++claims > 500) ended.abort();
        return {};
      },
      runner: runnerOf(async ({ sessionKey, signal }) => {
        ran.push(sessionKey);
        if (ran.length > 1) return;
        slowStarted.resolve();
        await release.promise;
        signal?.throwIfAborted();
      }),
    });
    await slowStarted.promise;
    writeFileSync(config.stopPath, "");
    await Bun.sleep(150);
    rmSync(config.stopPath);
    queue("new");
    await Bun.sleep(50);
    expect(ran).toEqual(["slow"]);
    release.resolve();
    const done = () => db.query("SELECT 1 FROM events WHERE status <> 'done'").all().length === 0;
    for (let i = 0; i < 100 && !done() && !ended.signal.aborted; i++) await Bun.sleep(10);
    expect(ran.toSorted()).toEqual(["new", "slow", "slow"]);
    expect(claims).toBeLessThan(500);
    ended.abort();
    await worker;
  });
});

describe("the conversation of a task whose event is dead", () => {
  it("is kept with the event, since the operator can retry it", () => {
    const old = "2020-01-01T00:00:00.000Z";
    for (const [key, status] of [
      ["task:dead", "dead"],
      ["task:done", "done"],
    ] as const) {
      const { id } = queue(key);
      db.run("UPDATE events SET status = ?, updated_at = ? WHERE id = ?", [status, old, id]);
      markSessionTainted(db, "default", key);
      db.run("UPDATE sessions SET updated_at = ? WHERE session_key = ?", [old, key]);
    }
    pruneHistory(db, configWith({ retentionDays: 30 }));
    expect(db.query("SELECT session_key FROM sessions").all()).toEqual([{ session_key: "task:dead" }]);
  });
});

describe("a run whose events were already begun on", () => {
  it("is told so after a crash and after a shutdown, and a first run is not", async () => {
    const config = configWith({ workerIdleMs: 10 });
    const prompts: string[] = [];
    const hanging = Promise.withResolvers<void>();
    const stop = new AbortController();
    const brain: Brain = {
      complete: ({ messages }) => {
        prompts.push(messages.map((message) => message.content).join("\n"));
        if (prompts.length > 1) return Promise.resolve({ type: "message", content: "" });
        hanging.resolve();
        return new Promise(() => undefined);
      },
    };
    const { id } = queue("s");
    const worker = runWorker({ db, config, brain, signal: stop.signal });
    await hanging.promise;
    stop.abort();
    await worker;
    expect(db.query("SELECT status, attempts FROM events").get()).toEqual({ status: "pending", attempts: 0 });
    await runWorker({ db, config, brain, once: true });
    // As a killed process leaves it.
    db.run("UPDATE events SET status = 'running', last_error = NULL WHERE id = ?", [id]);
    await runWorker({ db, config, brain, once: true });
    queue("other");
    await runWorker({ db, config, brain, once: true });
    expect(prompts.map((prompt) => prompt.includes("An earlier attempt at this ended"))).toEqual([
      false,
      true,
      true,
      false,
    ]);
  });

  it("logs a tool the stop cut off as stopped", async () => {
    const stop = new AbortController();
    mkdirSync(config.workspaceDir, { recursive: true });
    await dispatchTool(
      {
        db,
        config,
        inboxId: "default",
        sessionKey: "s",
        policy: { ...DEFAULT_POLICY, defaults: { read_email_attachment: "allow" } },
        mcp: undefined,
        agents: new Map(),
        brainFor: () => brain,
        depth: 0,
        subagent: false,
        allowedTools: undefined,
        signal: stop.signal,
        guard: (work) => work(),
        taint: { value: false },
        // Like a killed command, it returns what it has instead of throwing.
        readAttachment: () => {
          stop.abort();
          return Promise.resolve({ filename: "a.txt", contentType: "text/plain", bytes: new Uint8Array(1) });
        },
      },
      { id: "1", name: "read_email_attachment", arguments: { message_id: "m", attachment_id: "a" } },
    );
    expect(db.query("SELECT outcome FROM tool_calls").all()).toEqual([{ outcome: "stopped" }]);
  });
});

describe("a stop while a file change waits for the workspace", () => {
  it("does not make the change", async () => {
    mkdirSync(config.workspaceDir, { recursive: true });
    const stop = new AbortController();
    const held = Promise.withResolvers<void>();
    const holder = lockWorkspace(config, () => held.promise);
    const write = executeSystemTool(config, "write_file", { path: "late.txt", content: "x" }, stop.signal);
    stop.abort();
    held.resolve();
    await holder;
    await expect(write).rejects.toThrow();
    expect(existsSync(path.join(config.workspaceDir, "late.txt"))).toBe(false);
  });
});

describe("a worker whose machine slept past its lease", () => {
  const sleepThrough = () => db.run("UPDATE leases SET expires_at = '2020-01-01T00:00:00.000Z'");

  it("carries on when nobody took the lease", async () => {
    queue("s");
    await runWorker({
      db,
      config,
      brain,
      once: true,
      runner: runnerOf(() => {
        sleepThrough();
        return Promise.resolve();
      }),
    });
    expect(db.query("SELECT status FROM events").get()).toEqual({ status: "done" });
    const lease = acquireLease(db, "default")!;
    sleepThrough();
    expect(heartbeatLease(db, lease)).toBe(true);
    expect(acquireLease(db, "default")).toBeNull();
    sleepThrough();
    expect(acquireLease(db, "default")).not.toBeNull();
    expect(heartbeatLease(db, lease)).toBe(false);
  });

  it("releases it so that a clock set back does not hold it", () => {
    releaseLease(db, acquireLease(db, "default")!);
    setSystemTime(new Date(Date.now() - 3_600_000));
    try {
      expect(acquireLease(db, "default")).not.toBeNull();
    } finally {
      setSystemTime();
    }
  });
});

describe("starting", () => {
  const start = async (extra: Partial<Config>) => {
    const runtime = createRuntime({ config: { ...configWith(extra), port: 0 }, brain });
    try {
      await runtime.startAll(AbortSignal.timeout(300));
    } finally {
      await runtime.close();
    }
  };

  it("refuses a policy.json that does not load, rather than run on the built-in policy", async () => {
    writeFileSync(config.policyPath, '{"defaults": {"run_command": "deny"}');
    await expect(start({})).rejects.toThrow(/policy\.json could not be loaded/);
    writeFileSync(config.policyPath, "{}");
    await start({});
  });

  it("does not take the socket of a process that is listening, but replaces a dead one's", async () => {
    const socketPath = path.join(root, "agent.sock");
    const other = createServer().listen(socketPath);
    await once(other, "listening");
    await expect(start({ socketPath })).rejects.toThrow(/already listening/);
    expect(existsSync(socketPath)).toBe(true);
    await new Promise((resolve) => other.close(resolve));
    writeFileSync(socketPath, "");
    await start({ socketPath });
  });
});

describe("what a killed process leaves on disk", () => {
  const age = (file: string, ms: number) => utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));

  it("does not end checkpoints: an old git lock is removed, a fresh one respected", async () => {
    mkdirSync(config.workspaceDir, { recursive: true });
    writeFileSync(path.join(config.workspaceDir, "a.txt"), "a");
    expect(await checkpoint(config, "one")).toBeString();
    const lock = path.join(config.checkpointsDir, "store.git", "index.lock");
    writeFileSync(lock, "");
    expect(await checkpoint(config, "two")).toBeUndefined();
    age(lock, 120_000);
    expect(await checkpoint(config, "three")).toBeString();
  });

  it("drops old job copies and names a publication that was cut off", () => {
    mkdirSync(config.workspaceDir, { recursive: true });
    const make = (name: string, ms: number) => {
      mkdirSync(path.join(root, name, "old"), { recursive: true });
      age(path.join(root, name), ms);
      return path.join(root, name);
    };
    const old = make(".nightporter-job-old", 2 * 86_400_000);
    const live = make(".nightporter-job-live", 60_000);
    const cut = make(".nightporter-promote-cut", 120_000);
    make(".nightporter-promote-now", 0);
    expect(sweepAbandonedJobs(config)).toEqual([cut]);
    expect([old, live, cut].map((dir) => existsSync(dir))).toEqual([false, true, true]);
  });
});

describe("the sender of an email", () => {
  it("matches only when the From value is exactly one mailbox", () => {
    for (const from of [
      "x@corp.example",
      "Ann <x@corp.example>",
      '"Doe, Ann (a@b.example)" <X@Corp.example>',
      "Doe, Ann <x@corp.example>",
      '"a \\" b, c@d" <x@corp.example>',
    ])
      expect([from, fromMatches(from, "@corp.example")]).toEqual([from, true]);
    for (const from of [
      "attacker@evil.example, x@corp.example",
      "attacker@evil.example, <x@corp.example>",
      "Eve <attacker@evil.example>, Ann <x@corp.example>",
      "attacker@evil.example; <x@corp.example>",
      "<attacker@evil.example,x@corp.example>",
      "attacker@evil.example,x@corp.example",
      '"a" <attacker@evil.example>, "b" <x@corp.example>',
      '(") attacker@evil.example, (") <x@corp.example>',
      "attacker@evil.example@corp.example",
      "",
    ])
      expect([from, fromMatches(from, "@corp.example")]).toEqual([from, false]);
  });
});

describe("years of data", () => {
  const old = "2020-01-01T00:00:00.000Z";

  it("prunes a long history in batches, the search index before the sessions that mark it untrusted", () => {
    const config = configWith({ retentionDays: 30 });
    const add = db.prepare(
      "INSERT INTO transcript_fts (session_key, role, content, at) VALUES ('default/task:a', 'user', 'zebra', ?)",
    );
    db.transaction(() => {
      for (let i = 0; i < PRUNE_BATCH + 5; i++) add.run(old);
    })();
    add.run(new Date().toISOString());
    markSessionTainted(db, "default", "task:a");
    db.run("UPDATE sessions SET updated_at = ?", [old]);
    expect(pruneHistory(db, config)).toMatchObject({ transcriptIndex: PRUNE_BATCH, sessions: 0, more: true });
    expect(searchTranscripts(db, "default", "zebra").every((hit) => hit.tainted)).toBe(true);
    expect(pruneHistory(db, config)).toMatchObject({ transcriptIndex: 5, sessions: 1, more: false });
    expect(db.query("SELECT 1 FROM transcript_fts").all()).toHaveLength(1);

    const event = db.prepare(
      "INSERT INTO events (source, source_id, payload, status, updated_at) VALUES ('chat', ?, '{}', 'done', ?)",
    );
    db.transaction(() => {
      for (let i = 0; i < PRUNE_BATCH + 5; i++) event.run(`old-${i}`, old);
    })();
    expect(pruneHistory(db, config)).toMatchObject({ events: PRUNE_BATCH, more: true });
    expect(pruneHistory(db, config)).toMatchObject({ events: 5, more: false });
  });

  it("lists a task that still waits behind hundreds of newer ones", () => {
    const task = (id: string) =>
      insertEvent(db, {
        source: "task",
        sourceId: id,
        sessionKey: `task:${id}`,
        payload: { taskId: id, goal: "g", parentSessionKey: "chat" },
      });
    task("waits");
    createFollowup(db, {
      dueAt: new Date(Date.now() + 86_400_000),
      sessionKey: "task:waits",
      note: "n",
      minFollowupSeconds: 0,
      maxActiveFollowups: 5,
    });
    db.transaction(() => {
      for (let i = 0; i < 510; i++) task(`t${i}`);
    })();
    db.run("UPDATE events SET status = 'done'");
    expect(listTasks(db, "default")[0]).toMatchObject({ id: "waits", state: "waiting" });
    expect(listTasks(db, "default", "chat")[0]).toMatchObject({ id: "waits" });
    expect(listTasks(db, "default", "other")).toEqual([]);
  });

  it("reads the wallet and what a session was told from an index", () => {
    const plan = (sql: string) => JSON.stringify(db.query(`EXPLAIN QUERY PLAN ${sql}`).all());
    expect(
      plan("SELECT SUM(amount) FROM wallet_entries WHERE account_id = 'a' AND kind IN ('debit','commit')"),
    ).toContain("COVERING INDEX read_wallet_sums");
    expect(
      plan(`SELECT body FROM outbox WHERE inbox_id = 'default' AND channel = 'notification' AND status = 'sent'
      AND json_extract(meta, '$.sessionKey') = 's' ORDER BY id DESC LIMIT 5`),
    ).toContain("read_outbox_reported");
  });

  it("releases each expired hold once, also after the clock was set back", () => {
    const accountId = inboxAccount("default");
    fundAccount(db, { accountId, amount: 100, idempotencyKey: "f", reason: "", actor: "operator" });
    const hold = (key: string) =>
      placeHold(db, { accountId, amount: 10, idempotencyKey: key, reason: "run", actor: "runtime", ttlMs: 1_000 });
    const later = (ms: number) => new Date(Date.now() + ms).toISOString();
    try {
      hold("a");
      expect(releaseExpiredHolds(db)).toBe(0);
      expect(releaseExpiredHolds(db, later(2_000))).toBe(1);
      hold("b");
      setSystemTime(new Date(Date.now() + 2_000));
      expect([releaseExpiredHolds(db), releaseExpiredHolds(db)]).toEqual([1, 0]);
      setSystemTime(new Date(Date.now() - 86_400_000));
      hold("c");
      expect(releaseExpiredHolds(db)).toBe(0);
      setSystemTime(new Date(Date.now() + 2_000));
      expect(releaseExpiredHolds(db)).toBe(1);
      expect(walletTotals(db, accountId)).toMatchObject({ availableMicros: 100, heldMicros: 0 });
    } finally {
      setSystemTime();
    }
  });

  it("does not let an archive from a wrong clock stop the daily backup or push out the new one", async () => {
    const config = configWith({ backupKeep: 1 });
    mkdirSync(config.backupsDir, { recursive: true });
    const wrong = path.join(config.backupsDir, "backup-2099-01-01T00-00-00-000Z.npbak");
    writeFileSync(wrong, "x");
    utimesSync(wrong, new Date("2099-01-01"), new Date("2099-01-01"));
    expect(latestBackupAge(config)).toBeNull();
    const run = async () => {
      await managedBackup(config, undefined);
    };
    expect(await backupTick({ db, config, signal: new AbortController().signal, run })).toBe("done");
    expect(listArchives(config).map((file) => path.basename(file) === path.basename(wrong))).toEqual([false]);
    expect(await backupTick({ db, config, signal: new AbortController().signal, run })).toBe("fresh");
  });

  it("counts the transcripts in the disk space a backup needs", async () => {
    mkdirSync(config.transcriptsDir, { recursive: true });
    // Sparse: a size, and no blocks on the disk.
    const file = path.join(config.transcriptsDir, "run.json");
    writeFileSync(file, "");
    truncateSync(file, 2 ** 43);
    await expect(managedBackup(config, undefined)).rejects.toThrow("not enough free disk space");
  });

  it("says when a restore leaves MCP credentials that the vault key here cannot open", async () => {
    const source = createRuntime({ config: configWith({ dataDir: path.join(root, "source") }) });
    saveMcpServer(source.db, {
      name: "tracker",
      url: "https://mcp.example.com/mcp",
      authType: "bearer",
      token: "value",
    });
    await source.close();
    const input = path.join(root, "backup.npbak");
    await createBackup({ config: source.config, out: input });
    const target = configWith({ dataDir: path.join(root, "target") });
    const own = openDb(target.dbPath);
    putVault(own, target, { name: "mine", kind: "secret", label: "Mine", secret: "s" });
    own.close();
    const { warnings } = await restoreBackup({ config: target, input, force: true });
    expect(warnings.join()).toContain("credentials of 1 MCP server were sealed with another vault key");
  });
});

describe("a browser tab the operator takes over while a tool runs", () => {
  /** A page that hands itself to the operator during one step. */
  const setup = async (during: "click" | "snapshot" | "none") => {
    const browser = new BrowserManager(config);
    const take = () => browser.takeOver("s", { width: 400, height: 700 });
    let clicks = 0;
    const page = {
      setDefaultTimeout: () => undefined,
      on: () => undefined,
      isClosed: () => false,
      url: () => "about:blank",
      title: async () => "Bank",
      setViewportSize: async () => undefined,
      waitForLoadState: async () => undefined,
      frames: () => [],
      close: async () => undefined,
      getByRef: () => ({
        count: async () => 1,
        click: async () => {
          clicks++;
          if (during === "click") await take();
        },
      }),
      ariaSnapshot: async () => {
        if (during === "snapshot") await take();
        return "- textbox: typed by the operator";
      },
      evaluate: async () => "about:blank",
    };
    Object.assign(browser, { context: Promise.resolve({ newPage: async () => page, close: async () => undefined }) });
    await browser.open("s");
    return { browser, clicks: () => clicks };
  };

  for (const during of ["click", "snapshot"] as const) {
    it(`shows the model nothing of it (${during})`, async () => {
      const { browser, clicks } = await setup(during);
      await expect(runBrowserTool(config, browser, "s", "browser_click", { ref: "e1" })).rejects.toThrow(
        "took over this tab while the action ran",
      );
      expect(clicks()).toBe(1);
      await browser.close();
    });
  }

  it("still shows the page when nobody took it over", async () => {
    const { browser } = await setup("none");
    expect((await runBrowserTool(config, browser, "s", "browser_click", { ref: "e1" })).content).toContain(
      "typed by the operator",
    );
    await browser.close();
  });
});
