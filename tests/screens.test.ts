import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { createIngressServer } from "../src/http/server.js";
import type {
  AuditResponse,
  CheckpointDetail,
  CheckpointRestoredResponse,
  CheckpointsResponse,
  DashboardSnapshot,
  LocalMcpStartResponse,
  OutboxResponse,
  SchedulesResponse,
  SessionsResponse,
  WebhookSavedResponse,
  WebhooksResponse,
} from "../src/http/ui/types.js";
import { insertEvent } from "../src/inbox/store.js";
import { Health } from "../src/ops/health.js";
import { ChangeWatcher } from "../src/ops/changes.js";
import { findRoutine, saveRoutine } from "../src/timers/routines.js";
import { createFollowup } from "../src/timers/store.js";
import { checkpoint, diffPatch } from "../src/tools/checkpoint.js";

/** The control API behind the webhooks, checkpoints and schedules screens. */

const SECRET = "test-operator-secret-0123456789";
let root: string;
let runtime: Runtime;
let base: string;
let stop: () => Promise<void>;
const health = new Health();

async function start(extra: { heartbeatCron?: string; engine?: "claude-agent-sdk" } = {}, mcp?: object): Promise<void> {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-screens-"));
  if (mcp) {
    mkdirSync(path.join(root, "data"));
    writeFileSync(path.join(root, "data", "mcp.json"), JSON.stringify(mcp));
  }
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      browser: false,
      approvalSecret: SECRET,
      ...extra,
    },
  });
  const server = createIngressServer({
    db: runtime.db,
    config: runtime.config,
    secrets: runtime.secrets,
    plugins: runtime.plugins,
    ...(runtime.mcp ? { localMcp: runtime.mcp } : {}),
    health,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
  stop = async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await runtime.close();
    rmSync(root, { recursive: true, force: true });
  };
}

beforeEach(() => start());
afterEach(() => stop());

const headers = { "x-approval-secret": SECRET, "content-type": "application/json" };
async function get<T>(route: string): Promise<T> {
  const res = await fetch(base + route, { headers });
  if (!res.ok) throw new Error(`${route}: ${res.status} ${await res.text()}`);
  const body: T = JSON.parse(await res.text());
  return body;
}
async function post<T>(route: string, body: unknown = {}): Promise<{ status: number; body: T & { error?: string } }> {
  const res = await fetch(base + route, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, body: JSON.parse(await res.text()) };
}
const put = (file: string, text: string) => writeFileSync(path.join(runtime.config.workspaceDir, file), text);
const read = (file: string) => readFileSync(path.join(runtime.config.workspaceDir, file), "utf8");
const actions = async () =>
  (await get<AuditResponse>("/api/audit")).entries.map((entry) =>
    `${entry.action} ${entry.target} ${entry.detail}`.trim(),
  );

describe("webhooks", () => {
  it("are added, changed and removed, and the secret is shown once", async () => {
    const watcher = new ChangeWatcher(runtime.db, runtime.config);
    watcher.subscribe(() => undefined);
    const added = await post<WebhookSavedResponse>("/api/webhooks", {
      name: "github",
      type: "github",
      events: ["issues"],
      create: true,
    });
    expect(added.status).toBe(200);
    expect(added.body.webhook).toMatchObject({
      name: "github",
      events: ["issues"],
      enabled: true,
      secretProblem: null,
    });
    const secret = added.body.secret ?? "";
    expect(secret).toHaveLength(64);
    expect(watcher.check()).toContain("webhooks");
    watcher.close();

    expect((await post("/api/webhooks", { name: "github", type: "github", create: true })).status).toBe(409);
    expect((await post("/api/webhooks", { name: "Not A Name", type: "github" })).status).toBe(400);
    const edited = await post<WebhookSavedResponse>("/api/webhooks", {
      name: "github",
      type: "github",
      events: [],
      enabled: false,
    });
    expect(edited.body).toMatchObject({ secret: null, webhook: { enabled: false, events: [] } });

    insertEvent(runtime.db, {
      source: "github",
      sourceId: "1",
      payload: { type: "webhook", webhook: "github", event: "push", data: {} },
    });
    const list = await get<WebhooksResponse>("/api/webhooks");
    expect(list.webhooks[0]?.lastEventAt).toBeTruthy();
    expect(list.funnel).toBe(false);
    expect((await get<SchedulesResponse>("/api/schedules")).eventSources).toContain("github");
    expect((await post("/api/webhooks/github/remove")).status).toBe(200);
    expect((await post("/api/webhooks/github/remove")).status).toBe(404);
    expect(await actions()).toEqual([
      "webhook.remove github",
      "webhook.save github github, off",
      "webhook.save github github",
    ]);
    // Neither the audit log nor the list may hold it.
    expect(JSON.stringify([list, await actions()])).not.toContain(secret);
  });

  it("shows up on the overview when an entry has a mistake", async () => {
    writeFileSync(
      runtime.config.webhooksConfigPath,
      JSON.stringify({ webhooks: { shop: { type: "hmac", secret: "plain" } } }),
    );
    const pending = path.join(runtime.config.skillsPendingDir, "tidy");
    mkdirSync(pending, { recursive: true });
    writeFileSync(path.join(pending, "SKILL.md"), "---\nname: tidy\ndescription: Tidies.\n---\n");
    const snapshot = await get<DashboardSnapshot>("/api/dashboard");
    expect(snapshot.webhookProblems[0]).toMatch(/^shop: /);
    expect(snapshot.pendingSkills).toBe(1);
    expect(snapshot.plugins).toEqual([]);
    expect(snapshot.policyProblem).toBeNull();
    writeFileSync(runtime.config.policyPath, '{"rules":[{"tool":"run_command","decision":"maybe"}]}');
    expect((await get<DashboardSnapshot>("/api/dashboard")).policyProblem).toContain("policy.json: rules.0.decision");
  });
});

describe("checkpoints", () => {
  it("show what changed and restore one file or all of them", async () => {
    expect((await get<CheckpointsResponse>("/api/checkpoints")).checkpoints).toEqual([]);
    put("kept.md", "same\n");
    put("*.md", "a name git would read as a pattern\n");
    put("notes é.md", "one\ntwo\n");
    put("gone.md", "text\n");
    const id = await checkpoint(runtime.config, "before write_file notes");
    if (!id) throw new Error("no checkpoint");
    put("*.md", "changed\n");
    put("notes é.md", "one\nthree\n");
    put("new.md", "new\n");
    rmSync(path.join(runtime.config.workspaceDir, "gone.md"));

    const list = await get<CheckpointsResponse>("/api/checkpoints");
    expect(list).toMatchObject({
      enabled: true,
      problem: null,
      checkpoints: [{ id, label: "before write_file notes" }],
    });
    const detail = await get<CheckpointDetail>(`/api/checkpoints/${id}`);
    expect(detail.files).toEqual([
      { path: "*.md", change: "changed", added: 1, removed: 1 },
      { path: "gone.md", change: "deleted", added: 0, removed: 1 },
      { path: "new.md", change: "added", added: 1, removed: 0 },
      { path: "notes é.md", change: "changed", added: 1, removed: 1 },
    ]);
    expect(detail.patch).toContain("diff --git a/notes é.md b/notes é.md");

    // The file named *.md, not every file that ends in .md.
    const one = await post<CheckpointRestoredResponse>(`/api/checkpoints/${id}/restore`, { file: "*.md" });
    expect(one.status).toBe(200);
    expect(read("*.md")).toContain("pattern");
    expect(read("notes é.md")).toBe("one\nthree\n");
    expect((await post(`/api/checkpoints/${id}/restore`)).status).toBe(200);
    expect([read("notes é.md"), read("gone.md"), read("new.md")]).toEqual(["one\ntwo\n", "text\n", "new\n"]);

    // What was there before the first restore can be brought back.
    expect((await post(`/api/checkpoints/${one.body.savedAs}/restore`, { file: "*.md" })).status).toBe(200);
    expect(read("*.md")).toBe("changed\n");
    expect((await actions())[0]).toBe(`checkpoint.rollback ${one.body.savedAs} *.md`);
    expect((await post(`/api/checkpoints/${id}/restore`, { file: "../data/agent.db" })).status).toBe(409);
    expect((await post("/api/checkpoints/abcd1234/restore")).status).toBe(404);
    expect((await fetch(`${base}/api/checkpoints/--help`, { headers })).status).toBe(400);
  });

  it("wait for each other, so comparing never costs the agent a checkpoint", async () => {
    put("a.md", "1");
    const first = await checkpoint(runtime.config, "first");
    put("a.md", "2");
    const results = await Promise.all([
      get<CheckpointDetail>(`/api/checkpoints/${first}`),
      checkpoint(runtime.config, "second"),
      diffPatch(runtime.config, first ?? ""),
      checkpoint(runtime.config, "third"),
      get<CheckpointDetail>(`/api/checkpoints/${first}`),
    ]);
    expect(results.every((result) => result !== undefined)).toBe(true);
    // The second holds the same files as the third, so it is not listed. It can still be opened.
    expect((await get<CheckpointsResponse>("/api/checkpoints")).checkpoints.map((row) => row.label)).toEqual([
      "third",
      "first",
    ]);
    expect((await get<CheckpointDetail>(`/api/checkpoints/${String(results[1])}`)).label).toBe("second");
  });
});

describe("schedules", () => {
  const followup = (sessionKey?: string) =>
    createFollowup(runtime.db, {
      dueAt: new Date(Date.now() + 3_600_000),
      note: "look again",
      minFollowupSeconds: 1,
      maxActiveFollowups: 9,
      ...(sessionKey ? { sessionKey } : {}),
    }).id;

  it("cancel a timer, but not one that belongs to a routine or a task", async () => {
    const id = followup();
    const routine = saveRoutine(runtime.db, { name: "brief", instruction: "x", everySeconds: 60 });
    expect((await post(`/api/timers/${id}/cancel`)).status).toBe(200);
    expect((await get<SchedulesResponse>("/api/schedules")).timers).toEqual([]);
    const refused = await Promise.all(
      [id, routine.timer_id, followup("task:1")].map(
        async (timer) => (await post(`/api/timers/${timer}/cancel`)).body.error,
      ),
    );
    expect(refused).toEqual([
      expect.stringMatching(/already/),
      expect.stringMatching(/routine/),
      expect.stringMatching(/stop the task/),
    ]);
    expect((await post("/api/timers/999/cancel")).status).toBe(404);
  });

  it("turn on the routines the agent brings", async () => {
    expect((await get<SchedulesResponse>("/api/schedules")).managed.map((item) => [item.name, item.setBy])).toEqual([
      ["heartbeat", null],
      ["learn", null],
      ["dream", null],
    ]);
    expect((await post("/api/routines/heartbeat/enable")).status).toBe(200);
    expect(findRoutine(runtime.db, "heartbeat")).toMatchObject({ cron: "0 * * * *", status: "active" });
    await post("/api/routines/heartbeat/pause");
    expect((await post("/api/routines/heartbeat/enable", { cron: "0 8 * * *" })).status).toBe(200);
    expect(findRoutine(runtime.db, "heartbeat")).toMatchObject({ cron: "0 8 * * *", status: "active" });
    expect((await post("/api/routines/heartbeat/enable", { cron: "soon" })).status).toBe(400);
    expect((await post("/api/routines/other/enable")).status).toBe(404);
  });

  it("leave times to the environment variable that sets them", async () => {
    await stop();
    await start({ heartbeatCron: "0 7 * * *" });
    expect((await get<SchedulesResponse>("/api/schedules")).managed[0]?.setBy).toBe("HEARTBEAT_CRON");
    const refused = await post("/api/routines/heartbeat/enable", { cron: "0 8 * * *" });
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining("HEARTBEAT_CRON")]);
    expect((await post("/api/routines/heartbeat/enable")).status).toBe(200);
  });
});

describe("lists", () => {
  it("title a conversation with what started it", async () => {
    const session = (key: string) => runtime.db.run("INSERT INTO sessions (session_key) VALUES (?)", [key]);
    const event = insertEvent(runtime.db, {
      source: "github",
      sourceId: "1",
      payload: { type: "webhook", webhook: "github", event: "push", data: {} },
    }).event;
    insertEvent(runtime.db, {
      source: "operator",
      sourceId: "2",
      sessionKey: "ui:a",
      payload: { type: "operator_message", text: "  What is\nnew? " },
    });
    insertEvent(runtime.db, {
      source: "operator",
      sourceId: "3",
      sessionKey: "ui:a",
      payload: { type: "operator_message", text: "And now?" },
    });
    insertEvent(runtime.db, {
      source: "routine",
      sourceId: "4",
      sessionKey: "routine:brief",
      payload: { name: "brief", instruction: "x" },
    });
    for (const key of ["ui:a", "routine:brief", "ui:empty", `ephemeral:${event?.id}`]) session(key);
    const { sessions } = await get<SessionsResponse>("/api/sessions");
    expect(Object.fromEntries(sessions.map((row) => [row.sessionKey, row.title]))).toEqual({
      "ui:a": "What is new?",
      "routine:brief": null,
      "ui:empty": null,
      [`ephemeral:${event?.id}`]: "github push",
    });
  });

  it("say when nothing delivers messages", async () => {
    expect((await get<OutboxResponse>("/api/outbox")).receiver).toBe(true);
    health.markIdle("dispatcher", "no delivery receiver configured");
    expect((await get<OutboxResponse>("/api/outbox")).receiver).toBe(false);
  });
});

describe("servers of mcp.json", () => {
  const servers = {
    broken: { command: process.execPath, args: ["-e", "console.error('Error: no licence'); process.exit(1)"] },
  };
  const local = async () => (await get<DashboardSnapshot>("/api/dashboard")).mcp.local;

  it("are shown with why they do not run, and tried again on request", async () => {
    expect((await local()).servers).toEqual([]);
    await stop();
    await start({}, { servers });
    expect(await local()).toEqual({
      configPath: runtime.config.mcpConfigPath,
      servers: [{ name: "broken", command: process.execPath, state: "idle", toolCount: null, problem: null }],
    });
    const watcher = new ChangeWatcher(runtime.db, runtime.config, () => runtime.mcp?.revision ?? 0);
    watcher.subscribe(() => undefined);
    const tried = await post<LocalMcpStartResponse>("/api/mcp/local/broken/start");
    expect(tried).toMatchObject({ status: 200, body: { server: { state: "failed" } } });
    expect((await local()).servers[0]?.problem).toEndWith("It wrote: Error: no licence");
    expect(watcher.check()).toContain("mcp");
    watcher.close();
    expect((await post("/api/mcp/local/other/start")).status).toBe(404);
    expect(await actions()).toEqual(["mcp.start broken"]);
  });

  it("are left to the Claude Agent SDK when that runs the agent", async () => {
    await stop();
    await start({ engine: "claude-agent-sdk" }, { servers });
    expect((await post("/api/mcp/local/broken/start")).body.error).toContain("starts these servers itself");
    expect((await local()).servers).toMatchObject([{ state: "idle", problem: null }]);
  });
});
