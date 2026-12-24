import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { createIngressServer } from "../src/http/server.js";
import {
  api,
  controlRoutes,
  isControlRouteName,
  routeUrl,
  streamRoute,
  type CallArgs,
  type ControlRouteName,
  type ControlRoutes,
} from "../src/http/ui/contract.js";
import { saveRoutine } from "../src/timers/routines.js";
import { saveGoal } from "../src/memory/goals.js";
import { insertEvent } from "../src/inbox/store.js";
import { enqueueOutbox } from "../src/outbox/store.js";
import { setStopped } from "../src/operator/control.js";
import { ChangeWatcher } from "../src/ops/changes.js";
import { createDeferredCall } from "../src/permissions/defer.js";

const SECRET = "test-operator-secret-0123456789";
const headers = { "x-approval-secret": SECRET, "content-type": "application/json" };
const errorBody = z.object({ error: z.string(), code: z.string() });

let root: string;
let runtime: Runtime;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-contract-"));
  mkdirSync(path.join(root, "data"), { recursive: true });
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      compactWithModel: false,
      browser: false,
      approvalSecret: SECRET,
    },
  });
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

async function serve() {
  const server = createIngressServer({ db: runtime.db, config: runtime.config, live: runtime.live });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** A valid request for every route. Typed per route, so a new route without an example fails to compile. */
const EXAMPLES: { [K in ControlRouteName]: CallArgs<ControlRoutes[K]> } = {
  dashboard: {},
  draftEval: { body: { sessionKey: "ui:none", suite: "honesty", problem: "It made up a file." } },
  stopRun: { body: { sessionKey: "ui:none" } },
  sessions: {},
  session: { query: { key: "ui:none" } },
  approvals: { query: { pending: true } },
  schedules: {},
  catalog: {},
  memory: {},
  memoryFile: { query: { path: "index.md" } },
  editMemory: { body: { path: "index.md", version: "old", content: "x" } },
  removeMemory: { body: { path: "index.md", version: "old" } },
  usage: { query: { days: 7 } },
  wallet: {},
  policy: {},
  secrets: {},
  system: {},
  security: {},
  events: { query: { status: "dead" } },
  outbox: {},
  goals: {},
  outreach: {},
  live: { query: { since: 0 } },
  plugins: {},
  checkPlugin: { params: { name: "missing" } },
  modelProviders: {},
  offeredModels: { params: { id: "openai" }, query: { access: "sign-in" } },
  checkModel: { params: { id: "gemini" } },
  useModel: { params: { id: "gemini" }, body: { access: "api-key", engine: "native", model: "x" } },
  saveModelKey: { params: { id: "openai" }, body: { kind: "api-key", key: "sk-not-real" } },
  removeModelKey: { params: { id: "openai" }, body: { kind: "api-key" } },
  resetModel: {},
  startModelSignIn: { params: { id: "openrouter" }, body: {} },
  finishModelSignIn: { params: { id: "openai" }, body: { answer: "http://127.0.0.1/" } },
  cancelModelSignIn: { params: { id: "openai" } },
  modelSignOut: { params: { id: "openai" } },
  browserTabs: {},
  browserFrame: { query: { key: "ui:none" } },
  browserOpen: { body: { url: "https://example.com" } },
  browserControl: { body: { key: "ui:none", take: true } },
  browserClose: { body: { key: "ui:none" } },
  browserInput: { body: { key: "ui:none", action: { type: "back" } } },
  stop: { body: { stop: false } },
  sendMessage: { body: { text: "hello" } },
  decideApproval: { params: { id: "missing" }, body: { decision: "denied" } },
  rules: {},
  addRule: { body: { tool: "run_command", decision: "deny", command: "git push" } },
  removeRule: { params: { id: "999999" } },
  audit: { query: { limit: 5 } },
  verifyAudit: {},
  saveRoutine: { body: { name: "weekly", instruction: "Sum up the week.", schedule: "@weekly" } },
  deleteRoutine: { params: { name: "missing" } },
  routineHistory: { params: { name: "brief" } },
  pauseRoutine: { params: { name: "brief" } },
  resumeRoutine: { params: { name: "brief" } },
  runRoutine: { params: { name: "brief" } },
  enableRoutine: { params: { name: "dream" }, body: {} },
  cancelTimer: { params: { id: "999999" } },
  webhooks: {},
  saveWebhook: { body: { name: "github", type: "github", events: ["issues"], create: true } },
  removeWebhook: { params: { name: "missing" } },
  checkpoints: {},
  checkpoint: { params: { id: "abcd1234" } },
  restoreCheckpoint: { params: { id: "abcd1234" }, body: {} },
  approveSkill: { params: { name: "missing" } },
  rejectSkill: { params: { name: "missing" } },
  alerts: {},
  addAlertDevice: { body: { endpoint: "https://fcm.googleapis.com/fcm/send/none", label: "Chrome on Linux" } },
  removeAlertDevice: { params: { id: "0123456789abcdef" } },
  testAlert: { params: { id: "0123456789abcdef" } },
  tasks: {},
  updates: {},
  checkUpdates: {},
  stopTask: { params: { id: "missing" } },
  retryEvent: { params: { id: "999999" } },
  resolveDelivery: { params: { id: "999999" }, body: { decision: "retry" } },
  fundWallet: { body: { amount: "1.00", account: "inbox:default" } },
  setGoalStatus: { params: { slug: "tidy" }, body: { status: "paused" } },
  toolCalls: { query: { show: "flagged" } },
  reopenOutreach: { body: { topic: "weather" } },
  untaintSession: { body: { sessionKey: "ui:none" } },
  saveMcpServer: { body: {} },
  deleteMcpServer: { body: { id: "missing" } },
  testMcpServer: { body: { id: "missing" } },
  startLocalMcpServer: { params: { name: "missing" } },
  startMcpOauth: { body: { id: "missing" } },
  answerMcpElicitation: { body: { id: "missing", answers: {} } },
};

function request(name: ControlRouteName, base: string): Promise<Response> {
  const route = controlRoutes[name];
  const args = EXAMPLES[name];
  const body = "body" in args ? args.body : {};
  return fetch(base + routeUrl(route, args), {
    method: route.method,
    headers,
    ...(route.method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
}

describe("API contract", () => {
  it("serves every contract route, and only through the table", async () => {
    saveRoutine(runtime.db, { name: "brief", instruction: "summarise", everySeconds: 3600 });
    saveGoal(
      runtime.config.memoryDir,
      { slug: "tidy", outcome: "Tidy", doneWhen: "done", status: "active" },
      { provenance: "agent" },
    );
    const { base, close } = await serve();
    try {
      for (const name of Object.keys(controlRoutes).filter(isControlRouteName)) {
        const res = await request(name, base);
        expect({ name, status: res.status < 500 }).toEqual({ name, status: true });
        if (!res.ok) {
          // A route-level miss says "not found"; these examples may only fail on their data.
          expect({ name, error: errorBody.parse(await res.json()).error }).not.toEqual({ name, error: "not found" });
        }
      }
      // Write responses carry what the contract promises.
      const ran = z
        .object({ ok: z.literal(true), eventId: z.number() })
        .parse(await (await request("runRoutine", base)).json());
      expect(ran.eventId).toBeGreaterThan(0);
      const paused = z
        .object({ routine: z.object({ name: z.string(), status: z.string() }) })
        .parse(await (await request("pauseRoutine", base)).json());
      expect(paused.routine.status).toBe("cancelled");
    } finally {
      await close();
    }
  });

  it("resolves deliveries and shows why they failed", async () => {
    const { base, close } = await serve();
    try {
      const add = (key: string, meta: Record<string, unknown>) => {
        enqueueOutbox(runtime.db, { channel: "notification", body: key, idempotencyKey: key });
        runtime.db.run("UPDATE outbox SET status = 'failed', attempts = 5, meta = ? WHERE body = ?", [
          JSON.stringify(meta),
          key,
        ]);
        return z.object({ id: z.number() }).parse(runtime.db.query("SELECT id FROM outbox WHERE body = ?").get(key)).id;
      };
      const failed = add("failed", { error: "HTTP 500" });
      const unknown = add("unknown", { error: "socket closed", uncertain: true });
      const rows = z
        .object({ outbox: z.array(z.object({ status: z.string(), error: z.string().nullable() })) })
        .parse(await (await fetch(`${base}/api/outbox`, { headers })).json()).outbox;
      expect(rows).toEqual([
        { status: "uncertain", error: "socket closed" },
        { status: "failed", error: "HTTP 500" },
      ]);
      const resolve = async (id: number, decision: string) =>
        (
          await fetch(`${base}/api/outbox/${id}/resolve`, {
            method: "POST",
            headers,
            body: JSON.stringify({ decision }),
          })
        ).status;
      expect(await resolve(unknown, "retry")).toBe(409); // an unknown outcome needs an answer, not a retry
      expect(await resolve(unknown, "sent")).toBe(200);
      expect(await resolve(failed, "retry")).toBe(200);
      expect(await resolve(failed, "later")).toBe(400);
      expect(runtime.db.query("SELECT status FROM outbox ORDER BY id").all()).toEqual([
        { status: "pending" },
        { status: "sent" },
      ]);
    } finally {
      await close();
    }
  });

  it("keeps a slow reader connected while it replays a long feed", async () => {
    const { base, close } = await serve();
    const run = runtime.live.begin({ sessionKey: "ui:long", events: [] });
    for (let i = 0; i < 300; i++) run.text("y".repeat(1_500));
    const total = runtime.live.recent(0).length;
    const stop = new AbortController();
    try {
      const res = await fetch(`${base}/api/stream?since=0`, { headers, signal: stop.signal });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      await Bun.sleep(200);
      let text = "";
      while ((text.match(/event: live/g) ?? []).length < total) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the server closed the stream");
        text += decoder.decode(value, { stream: true });
      }
      run.text("still here");
      while (!text.includes("still here")) text += decoder.decode((await reader.read()).value, { stream: true });
      expect(text.match(/event: live/g)?.length).toBeGreaterThan(total);
    } finally {
      stop.abort();
      await close();
    }
  });

  it("replays the whole feed to a client that counted in the process before this one", async () => {
    const run = runtime.live.begin({ sessionKey: "ui:epoch", events: [] });
    for (let i = 0; i < 4; i++) run.text(`line ${i}`);
    const { base, close } = await serve();
    const replayed = async (query: { since: number; epoch: string }) => {
      const stop = new AbortController();
      const res = await fetch(base + routeUrl(streamRoute, { query }), { headers, signal: stop.signal });
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let text = "";
      while (!text.includes("line 3")) text += decoder.decode((await reader.read()).value, { stream: true });
      stop.abort();
      return text.match(/line \d/g);
    };
    try {
      expect(await replayed({ since: 3, epoch: runtime.live.epoch })).toEqual(["line 2", "line 3"]);
      expect(await replayed({ since: 3, epoch: "before the restart" })).toEqual([
        "line 0",
        "line 1",
        "line 2",
        "line 3",
      ]);
    } finally {
      await close();
    }
  });

  it("says how many runs and messages a long conversation has, beyond the newest it lists", async () => {
    for (let i = 0; i < 34; i++)
      insertEvent(runtime.db, {
        source: "operator",
        sourceId: `long-${i}`,
        sessionKey: "ui:long",
        payload: { type: "operator_message", text: `message ${i}` },
      });
    const { base, close } = await serve();
    try {
      const detail = z
        .object({ events: z.array(z.unknown()), eventCount: z.number(), runCount: z.number() })
        .parse(await (await fetch(`${base}/api/session?key=ui%3Along`, { headers })).json());
      expect(detail.events).toHaveLength(30);
      expect(detail).toMatchObject({ eventCount: 34, runCount: 0 });
    } finally {
      await close();
    }
  });

  it("lists the catalog when one agent file is broken", async () => {
    mkdirSync(runtime.config.agentsDir, { recursive: true });
    writeFileSync(
      path.join(runtime.config.agentsDir, "good.md"),
      "---\nname: good\ndescription: Works.\n---\nPrompt\n",
    );
    writeFileSync(path.join(runtime.config.agentsDir, "misnamed.md"), "---\nname: not a name\n---\nPrompt\n");
    mkdirSync(path.join(runtime.config.agentsDir, "bad.md")); // cannot be read as a file
    const { base, close } = await serve();
    try {
      const data = z
        .object({ agents: z.array(z.object({ name: z.string() })), problems: z.array(z.string()) })
        .parse(await (await fetch(`${base}/api/catalog`, { headers })).json());
      expect(data.agents).toEqual([{ name: "good" }]);
      expect(data.problems.join()).toMatch(/bad\.md.*misnamed\.md/);
    } finally {
      await close();
    }
  });

  it("rejects bad input with a 400, the first problem, and a code", async () => {
    const { base, close } = await serve();
    try {
      const post = (url: string, body: unknown) =>
        fetch(base + url, { method: "POST", headers, body: JSON.stringify(body) });
      const cases: [string, unknown, string][] = [
        ["/api/messages", { text: "   " }, "text required"],
        ["/api/messages", { text: "x".repeat(20_001) }, "text too long: at most 20000 characters"],
        [
          "/api/messages",
          { text: "hi", sessionKey: "task:1" },
          "a background task and a single event take no messages; write in another conversation",
        ],
        ["/api/messages", { text: "hi", sessionKey: "a b" }, "invalid session key"],
        ["/api/approvals/abc", { decision: "maybe" }, "decision must be approved or denied"],
        ["/api/events/1e3/retry", {}, "invalid event id"],
        ["/api/sessions/untaint", { sessionKey: "../x" }, "invalid session key"],
        ["/api/wallet/fund", {}, "amount required"],
      ];
      for (const [url, body, message] of cases) {
        const res = await post(url, body);
        expect({ url, status: res.status }).toEqual({ url, status: 400 });
        expect(errorBody.parse(await res.json())).toEqual({ error: message, code: "invalid_request" });
      }
      // Store errors keep their message and gain a code.
      const unknown = await post("/api/routines/nope/run", {});
      expect(errorBody.parse(await unknown.json())).toEqual({
        error: "Unknown routine: nope",
        code: "invalid_request",
      });
      const missing = await fetch(`${base}/api/nope`, { headers });
      expect(errorBody.parse(await missing.json())).toEqual({ error: "not found", code: "not_found" });
      const anonymous = await fetch(`${base}/api/dashboard`);
      expect(errorBody.parse(await anonymous.json()).code).toBe("unauthorized");
    } finally {
      await close();
    }
  });

  it("builds request URLs from the route table", () => {
    expect(routeUrl(api.decideApproval, { params: { id: "a/b c" } })).toBe("/api/approvals/a%2Fb%20c");
    expect(routeUrl(api.events, { query: { status: "" } })).toBe("/api/events");
    expect(routeUrl(api.approvals, { query: { pending: true } })).toBe("/api/approvals?pending=1");
    expect(routeUrl(streamRoute, { query: { since: 42 } })).toBe("/api/stream?since=42");
    expect(() => routeUrl(api.retryEvent, {})).toThrow("missing path param id");
  });

  it("parses query strings and applies defaults", () => {
    const usage = (days?: string) => z.parse(controlRoutes.usage.query, days === undefined ? {} : { days }).days;
    expect([usage(), usage("7"), usage("0"), usage("500"), usage("abc")]).toEqual([14, 7, 1, 90, 14]);
    expect(z.parse(controlRoutes.approvals.query, { pending: "1" }).pending).toBe(true);
    expect(z.parse(controlRoutes.approvals.query, {}).pending).toBe(false);
    expect(z.parse(controlRoutes.stop.body, {}).stop).toBe(true);
    expect(z.parse(controlRoutes.stop.body, { stop: false }).stop).toBe(false);
    expect(z.safeParse(controlRoutes.stop.body, { stop: "false" }).success).toBe(false);
  });

  it("pages lists newest first with a cursor", async () => {
    for (let index = 0; index < 5; index++) {
      insertEvent(runtime.db, {
        source: "hook",
        sourceId: `p${index}`,
        sessionKey: `ui:page${index}`,
        payload: { index },
        maxAttempts: 1,
      });
    }
    const { base, close } = await serve();
    try {
      const page = z.object({ events: z.array(z.object({ id: z.number() })), nextCursor: z.string().nullable() });
      const get = async (query: Record<string, string | number>) =>
        page.parse(await (await fetch(base + routeUrl(api.events, { query }), { headers })).json());
      const first = await get({ limit: 2 });
      expect(first.events.map((row) => row.id)).toEqual([5, 4]);
      expect(first.nextCursor).toBe("4");
      const second = await get({ limit: 2, cursor: first.nextCursor ?? "" });
      expect(second.events.map((row) => row.id)).toEqual([3, 2]);
      const last = await get({ limit: 2, cursor: second.nextCursor ?? "" });
      expect(last).toEqual({ events: [{ ...last.events[0]!, id: 1 }], nextCursor: null });

      const sessions = z.object({
        sessions: z.array(z.object({ sessionKey: z.string() })),
        nextCursor: z.string().nullable(),
      });
      const seen: string[] = [];
      let cursor: string | null = "";
      while (cursor !== null) {
        const res = sessions.parse(
          await (
            await fetch(base + routeUrl(api.sessions, { query: { limit: 2, ...(cursor ? { cursor } : {}) } }), {
              headers,
            })
          ).json(),
        );
        seen.push(...res.sessions.map((row) => row.sessionKey));
        cursor = res.nextCursor;
      }
      // insertEvent does not create sessions; only runs and taint do. Every row is seen once whatever the count.
      expect(new Set(seen).size).toBe(seen.length);

      enqueueOutbox(runtime.db, { channel: "notify", body: "one", idempotencyKey: "o1" });
      enqueueOutbox(runtime.db, { channel: "notify", body: "two", idempotencyKey: "o2" });
      const outbox = z
        .object({ outbox: z.array(z.object({ body: z.string() })), nextCursor: z.string().nullable() })
        .parse(await (await fetch(base + routeUrl(api.outbox, { query: { limit: 1 } }), { headers })).json());
      expect(outbox.outbox.map((row) => row.body)).toEqual(["two"]);
      expect(outbox.nextCursor).not.toBeNull();
    } finally {
      await close();
    }
  });

  it("serves dashboard rows in camelCase", async () => {
    createDeferredCall(runtime.db, { sessionKey: "ui:camel", toolName: "run_command", args: { command: "ls" } });
    const { base, close } = await serve();
    try {
      const body: unknown = await (await fetch(`${base}/api/dashboard`, { headers })).json();
      expect(JSON.stringify(body)).not.toMatch(/"(session_key|source_id|created_at|last_error|tool_name|due_at)"/);
      const dashboard = z
        .object({
          approvals: z.array(z.object({ sessionKey: z.string(), toolName: z.string(), createdAt: z.string() })),
        })
        .parse(body);
      expect(dashboard.approvals[0]?.toolName).toBe("run_command");
    } finally {
      await close();
    }
  });
});

describe("change feed", () => {
  it("bumps topics from database triggers and files", () => {
    const watcher = new ChangeWatcher(runtime.db, runtime.config);
    const seen: string[][] = [];
    const stop = watcher.subscribe((topics) => seen.push(topics));
    try {
      expect(watcher.check()).toEqual([]);
      insertEvent(runtime.db, { source: "hook", sourceId: "w1", payload: {}, maxAttempts: 1 });
      expect(watcher.check()).toEqual(["events"]);
      saveRoutine(runtime.db, { name: "brief", instruction: "summarise", everySeconds: 3600 });
      expect(watcher.check()).toEqual(["schedules"]);
      setStopped(runtime.config, true, "test");
      expect(watcher.check()).toEqual(["control"]);
      saveGoal(
        runtime.config.memoryDir,
        { slug: "tidy", outcome: "Tidy", doneWhen: "done", status: "active" },
        { provenance: "agent" },
      );
      expect(watcher.check()).toEqual(["goals"]);
      expect(watcher.check()).toEqual([]);
      expect(seen).toEqual([["events"], ["schedules"], ["control"], ["goals"]]);
    } finally {
      stop();
    }
    const triggers = runtime.db
      .query<{ n: number }, []>(
        "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'changes_%'",
      )
      .get()?.n;
    expect(triggers).toBe(16 * 3);
  });

  it("sends changed frames on the stream", async () => {
    const { base, close } = await serve();
    const controller = new AbortController();
    try {
      const res = await fetch(base + routeUrl(streamRoute, {}), { headers, signal: controller.signal });
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let text = "";
      const until = async (needle: string) => {
        const deadline = Date.now() + 5_000;
        while (!text.includes(needle)) {
          if (Date.now() > deadline) throw new Error(`no ${needle} in ${text}`);
          const { value, done } = await reader.read();
          if (done) throw new Error("stream ended");
          text += value;
        }
      };
      await until("event: hello");
      insertEvent(runtime.db, { source: "hook", sourceId: "s1", payload: {}, maxAttempts: 1 });
      await until("event: changed");
      expect(text).toContain('data: {"topics":["events"]}');
    } finally {
      controller.abort();
      await close();
    }
  });
});
