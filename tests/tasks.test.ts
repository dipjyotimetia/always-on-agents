import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Brain, ToolCall } from "../src/agent/types.js";
import { executeTool } from "../src/agent/tool-registry.js";
import type { ToolContext } from "../src/agent/catalog/define.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { insertEvent } from "../src/inbox/store.js";
import { isTaskStopped, listTasks, stopTask } from "../src/inbox/tasks.js";
import { createDeferredCall, getDeferredCall, submitApproval } from "../src/permissions/defer.js";
import { createFollowup, fireDueTimers } from "../src/timers/store.js";

let root: string;
let runtime: Runtime;

const config = () => ({
  dataDir: path.join(root, "data"),
  workspaceDir: path.join(root, "workspace"),
  brain: "mock" as const,
  sandbox: "none" as const,
  compactWithModel: false,
  browser: false,
});

async function restart(brain?: Brain): Promise<void> {
  await runtime?.close();
  runtime = createRuntime({ config: config(), ...(brain ? { brain } : {}) });
}

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-tasks-"));
  runtime = createRuntime({ config: config() });
});
afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

function addTask(id: string, parentSessionKey = "main"): string {
  insertEvent(runtime.db, {
    source: "task",
    sourceId: id,
    sessionKey: `task:${id}`,
    payload: { type: "task", taskId: id, goal: `goal ${id}`, context: "", parentSessionKey, tainted: false },
  });
  return `task:${id}`;
}
const finish = (id: string) =>
  runtime.db.run("UPDATE events SET status = 'done' WHERE source = 'task' AND source_id = ?", [id]);
const state = (id: string) => listTasks(runtime.db, "default").find((task) => task.id === id)?.state;
const operatorStops = (taskId: string) => stopTask(runtime.db, { inboxId: "default", taskId, by: "the operator" });
const eventRows = (sessionKey: string) =>
  runtime.db
    .query<{ source: string; status: string; payload: string }, [string]>(
      "SELECT source, status, payload FROM events WHERE session_key = ? ORDER BY id",
    )
    .all(sessionKey);
const tool = (name: string, args: Record<string, unknown> = {}, sessionKey = "main") => {
  const ctx: ToolContext = { db: runtime.db, config: runtime.config, inboxId: "default", sessionKey };
  const call: ToolCall = { id: "c", name, arguments: args };
  return executeTool(ctx, call);
};
function gate(): { opened: Promise<void>; open(): void } {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

describe("background task controls", () => {
  it("lists only the session's own tasks, with their state", () => {
    addTask("queued");
    const waiting = addTask("waiting");
    const asking = addTask("asking");
    addTask("over");
    for (const id of ["waiting", "asking", "over"]) finish(id);
    createFollowup(runtime.db, {
      dueAt: new Date(Date.now() + 3_600_000),
      sessionKey: waiting,
      note: "again",
      minFollowupSeconds: 1,
      maxActiveFollowups: 5,
    });
    createDeferredCall(runtime.db, { sessionKey: asking, toolName: "run_command", args: { command: "ls" } });
    addTask("foreign", "other");
    expect(["queued", "waiting", "asking", "over"].map(state)).toEqual(["queued", "waiting", "approval", "done"]);
    const listed = tool("list_tasks").content;
    expect(listed).toContain("asking (waiting for the operator's approval;");
    expect(listed).not.toContain("foreign");
    // Open tasks come before finished ones.
    expect(listed.trim().split("\n").at(-1)).toStartWith("over (done;");
    expect(tool("list_tasks", {}, "empty").content).toBe("no background tasks");
  });

  it("lets a session stop only what it started, once, without a report to itself", () => {
    addTask("mine");
    addTask("foreign", "other");
    expect(tool("cancel_task", { task_id: "foreign" })).toMatchObject({ ok: false, content: "unknown task" });
    expect(tool("cancel_task", { task_id: "mine" }).ok).toBe(true);
    expect(tool("cancel_task", { task_id: "mine" })).toMatchObject({
      ok: false,
      content: "this task is already over (stopped)",
    });
    expect(state("foreign")).toBe("queued");
    expect(eventRows("main")).toEqual([]);
  });

  it("drops follow-ups, approvals and the task's own tasks, and reports to the parent once", async () => {
    const session = addTask("parent");
    finish("parent");
    addTask("child", session);
    addTask("grandchild", "task:child");
    createFollowup(runtime.db, {
      dueAt: new Date(Date.now() + 1_000),
      sessionKey: session,
      note: "again",
      minFollowupSeconds: 0,
      maxActiveFollowups: 5,
    });
    const pending = createDeferredCall(runtime.db, {
      sessionKey: session,
      toolName: "run_command",
      args: { command: "ls" },
    });
    const approved = createDeferredCall(runtime.db, {
      sessionKey: session,
      toolName: "run_command",
      args: { command: "id" },
    });
    submitApproval(runtime.db, approved.id, "approved", "test");

    operatorStops("parent");
    expect(["parent", "child", "grandchild"].map(state)).toEqual(["stopped", "stopped", "stopped"]);
    expect(getDeferredCall(runtime.db, pending.id)?.status).toBe("expired");
    expect(getDeferredCall(runtime.db, approved.id)?.status).toBe("failed");
    expect(() => submitApproval(runtime.db, pending.id, "approved", "test")).toThrow(
      "this approval is no longer pending: it expired or was dropped",
    );
    expect(fireDueTimers(runtime.db, new Date(Date.now() + 60_000))).toBe(0);
    for (const key of [session, "task:child", "task:grandchild"]) {
      expect(eventRows(key).every((event) => event.status === "done")).toBe(true);
    }
    const reports = eventRows("main");
    expect(reports).toHaveLength(1);
    expect(JSON.parse(reports[0]!.payload)).toMatchObject({
      type: "task_result",
      taskId: "parent",
      outcome: "stopped",
    });
    expect(() => operatorStops("parent")).toThrow("already over");
  });

  it("cuts off a running task, keeps its commits out, and stays stopped after a restart", async () => {
    const started = gate();
    const release = gate();
    let calls = 0;
    let signal: AbortSignal | undefined;
    await restart({
      async complete(input) {
        calls++;
        signal = input.signal;
        started.open();
        await release.opened;
        return { type: "message", content: "finished anyway" };
      },
    });
    addTask("busy");
    const running = runtime.runOnce();
    await started.opened;
    expect(state("busy")).toBe("running");
    operatorStops("busy");
    // The parent's report is due now too; hold it back so the brain is only called for the task.
    runtime.db.run("UPDATE events SET status = 'done' WHERE source = 'task_result'");
    await running;
    expect(signal?.aborted).toBe(true);
    release.open();
    await restart({
      complete: () => {
        calls++;
        return Promise.resolve({ type: "message", content: "again" });
      },
    });
    await runtime.runOnce();
    expect(calls).toBe(1);
    expect(state("busy")).toBe("stopped");
    expect(eventRows("main")).toHaveLength(1);
    expect(runtime.db.query("SELECT 1 FROM run_log").all()).toEqual([]);
  });

  it("does not retry a run that fails right after the stop", async () => {
    await restart({
      complete() {
        operatorStops("racing");
        runtime.db.run("UPDATE events SET status = 'done' WHERE source = 'task_result'");
        return Promise.reject(new Error("provider failed"));
      },
    });
    addTask("racing");
    await runtime.runOnce();
    expect(state("racing")).toBe("stopped");
    expect(eventRows("task:racing").map((event) => event.status)).toEqual(["done"]);
  });

  it("drops an event that reaches a stopped task late instead of running it", async () => {
    let calls = 0;
    await restart({
      complete: () => {
        calls++;
        return Promise.resolve({ type: "message", content: "" });
      },
    });
    addTask("late");
    stopTask(runtime.db, { inboxId: "default", taskId: "late", by: "the agent", from: "main" });
    insertEvent(runtime.db, {
      source: "task_result",
      sourceId: "x",
      sessionKey: "task:late",
      payload: { type: "task_result", report: "hi" },
    });
    await runtime.runOnce();
    expect(calls).toBe(0);
    expect(isTaskStopped(runtime.db, "default", "task:late")).toBe(true);
    expect(eventRows("task:late").map((event) => event.status)).toEqual(["done", "done"]);
  });

  it("stops a task only for the operator over HTTP, and records who did", async () => {
    await runtime.close();
    const secret = "test-operator-secret-0123456789";
    runtime = createRuntime({ config: { ...config(), approvalSecret: secret } });
    addTask("web");
    const server = runtime.startHttp();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const stop = (id: string, headers: Record<string, string> = {}) =>
        fetch(`http://127.0.0.1:${address.port}/api/tasks/${id}/stop`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: "{}",
        }).then((res) => res.status);
      const operator = { "x-approval-secret": secret };
      expect(await stop("web")).toBe(401);
      expect(state("web")).toBe("queued");
      expect(await stop("missing", operator)).toBe(404);
      expect(await stop("web", operator)).toBe(200);
      expect(await stop("web", operator)).toBe(409);
      expect(runtime.db.query("SELECT action, target FROM audit_log WHERE action = 'task.stop'").all()).toEqual([
        { action: "task.stop", target: "web" },
      ]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
