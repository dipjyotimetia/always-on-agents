import { getBacklogMetrics } from "../src/ops/metrics.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { resolveTailnet } from "../src/runtime/listeners.js";
import { type Config, loadConfig } from "../src/core/config.js";
import { createIngressServer } from "../src/http/server.js";
import { tailnetOperator } from "../src/http/auth.js";
import { insertEvent, markEventsFailed } from "../src/inbox/store.js";
import { createDeferredCall, getDeferredCall } from "../src/permissions/defer.js";
import { saveRoutine } from "../src/timers/routines.js";
import {
  isTailnetAddress,
  parseSelf,
  parseWhois,
  type TailnetIdentity,
  type TailscaleClient,
} from "../src/ops/tailscale.js";
import type { LiveEvent } from "../src/ops/live.js";
import type { Brain, BrainOutput } from "../src/agent/types.js";
import { UI_CSP } from "../src/http/ui/static.js";
import { MAX_ACTIVE_GOALS, readGoal, saveGoal } from "../src/memory/goals.js";
import { recordOffer, resolveOffer } from "../src/outbox/offers.js";

const SECRET = "test-operator-secret-0123456789";
let root: string;
let runtime: Runtime;

function config(extra: Partial<Config> = {}): Partial<Config> {
  return {
    dataDir: path.join(root, "data"),
    workspaceDir: path.join(root, "workspace"),
    brain: "mock",
    sandbox: "none",
    compactWithModel: false,
    browser: false,
    approvalSecret: SECRET,
    ...extra,
  };
}

const SELF = { nodeId: "self-node", dnsName: "atlas.tail1234.ts.net", ips: ["100.100.1.1", "fd7a:115c:a1e0::1"] };
const PEERS: Record<string, TailnetIdentity> = {
  "100.101.2.3": {
    login: "me@example.com",
    displayName: "Me",
    node: "laptop.tail1234.ts.net",
    nodeId: "laptop",
    tagged: false,
  },
  "100.101.2.4": {
    login: "friend@example.com",
    displayName: "Friend",
    node: "phone.tail1234.ts.net",
    nodeId: "phone",
    tagged: false,
  },
  "100.101.2.5": {
    login: "me@example.com",
    displayName: "Me",
    node: "server.tail1234.ts.net",
    nodeId: "tagged",
    tagged: true,
  },
  "100.100.1.1": {
    login: "me@example.com",
    displayName: "Me",
    node: "atlas.tail1234.ts.net",
    nodeId: "self-node",
    tagged: false,
  },
};
const fakeTailscale: TailscaleClient = {
  serve: async () => undefined,
  async whois(address) {
    return PEERS[address.replace(/:\d+$/, "")];
  },
  async self() {
    return SELF;
  },
};

async function serve(rt: Runtime, overrides: Partial<Config> = {}, tailscale?: TailscaleClient, serveListener = false) {
  const server = createIngressServer({
    db: rt.db,
    config: { ...rt.config, ...overrides },
    live: rt.live,
    serveListener,
    ...(tailscale ? { tailscale } : {}),
  });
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

const operator = { "x-approval-secret": SECRET };

/** A stand-in for the Vite build in dist/ui, so the tests need no build. */
function writeUiFixture(): string {
  const dir = path.join(root, "ui-fixture");
  mkdirSync(path.join(dir, "assets", "nested"), { recursive: true });
  writeFileSync(
    path.join(dir, "index.html"),
    '<!doctype html><html><head><script type="module" crossorigin src="/ui/assets/index-a1b2c3.js"></script>' +
      '<link rel="stylesheet" href="/ui/assets/style-d4e5f6.css"></head><body><div id="root"></div></body></html>',
  );
  writeFileSync(path.join(dir, "assets", "index-a1b2c3.js"), "console.log('ui');");
  writeFileSync(path.join(dir, "assets", "style-d4e5f6.css"), "body{margin:0}");
  writeFileSync(path.join(dir, "assets", "sw.js"), "");
  writeFileSync(path.join(dir, "assets", "notes.txt"), "not a served type");
  writeFileSync(path.join(dir, "assets", "nested", "x.js"), "nested");
  return dir;
}
const jsonHeaders = { ...operator, "content-type": "application/json" };

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-ui-"));
  mkdirSync(path.join(root, "data"), { recursive: true });
  runtime = createRuntime({ config: config() });
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

describe("control API", () => {
  it("serves the built UI with a strict CSP, immutable hashed assets and nothing else", async () => {
    const uiDir = writeUiFixture();
    const { base, close } = await serve(runtime, { uiDir });
    try {
      for (const route of ["/", "/ui", "/ui/"]) {
        const res = await fetch(`${base}${route}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toMatch(/^text\/html/);
        expect(res.headers.get("content-security-policy")).toBe(UI_CSP);
        expect(res.headers.get("cache-control")).toBe("no-store");
        expect(res.headers.get("x-frame-options")).toBe("DENY");
        expect(res.headers.get("x-content-type-options")).toBe("nosniff");
        expect(res.headers.get("referrer-policy")).toBe("no-referrer");
        expect(await res.text()).toContain('src="/ui/assets/index-a1b2c3.js"');
      }
      // No nonce or inline allowance is left in the policy.
      expect(UI_CSP).toContain("script-src 'self'");
      expect(UI_CSP).toContain("style-src 'self'");
      expect(UI_CSP).toContain("frame-ancestors 'none'");
      expect(UI_CSP).not.toMatch(/nonce|unsafe-inline|unsafe-eval/);

      const asset = await fetch(`${base}/ui/assets/index-a1b2c3.js`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toMatch(/^text\/javascript/);
      expect(asset.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(await asset.text()).toBe("console.log('ui');");
      // The service worker keeps its name, so a browser has to ask again to get a new one.
      const worker = await fetch(`${base}/ui/assets/sw.js`);
      expect(worker.headers.get("cache-control")).toBe("no-cache");
      expect(worker.headers.get("service-worker-allowed")).toBe("/");
      const css = await fetch(`${base}/ui/assets/style-d4e5f6.css`);
      expect(css.headers.get("content-type")).toMatch(/^text\/css/);

      for (const bad of [
        "/ui/assets/missing.js",
        "/ui/assets/..%2Findex.html",
        "/ui/assets/%2e%2e%2f%2e%2e%2fpackage.json",
        "/ui/assets/notes.txt",
        "/ui/assets/",
        "/ui/assets/sub%2Fx.js",
        "/ui/index.html",
      ]) {
        expect((await fetch(`${base}${bad}`)).status).toBe(404);
      }
      // Only GET serves the page.
      expect(
        (await fetch(`${base}/ui`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }))
          .status,
      ).toBe(404);
    } finally {
      await close();
    }
  });

  it("keeps the UI source free of inline script, style and event handlers", () => {
    const html = readFileSync(path.join(import.meta.dir, "..", "ui", "index.html"), "utf8");
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    expect(scripts.length).toBe(1);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc=/);
      expect(body?.trim()).toBe("");
    }
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\sstyle=/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).toContain('name="color-scheme"');
    expect(html).toContain('name="theme-color"');
  });

  it("answers /ui with a build hint when no UI is built, and serves nothing when the UI is off", async () => {
    const empty = path.join(root, "no-ui");
    mkdirSync(empty, { recursive: true });
    const missing = await serve(runtime, { uiDir: empty });
    try {
      const res = await fetch(`${missing.base}/ui`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-security-policy")).toBe(UI_CSP);
      expect(await res.text()).toContain("bun run build");
      expect((await fetch(`${missing.base}/ui/assets/index-a1b2c3.js`)).status).toBe(404);
    } finally {
      await missing.close();
    }
    const off = await serve(runtime, { uiDir: writeUiFixture(), enableUi: false });
    try {
      expect((await fetch(`${off.base}/ui`)).status).toBe(404);
      expect((await fetch(`${off.base}/ui/assets/index-a1b2c3.js`)).status).toBe(404);
    } finally {
      await off.close();
    }
  });

  it("requires the operator for every API route but whoami", async () => {
    const { base, close } = await serve(runtime);
    try {
      const who = await fetch(`${base}/api/whoami`);
      expect(who.status).toBe(200);
      expect(z.object({ operator: z.null() }).parse(await who.json()).operator).toBeNull();
      for (const route of [
        "sessions",
        "approvals",
        "schedules",
        "catalog",
        "memory",
        "usage",
        "policy",
        "secrets",
        "events",
        "outbox",
        "live",
        "goals",
        "outreach",
      ]) {
        expect((await fetch(`${base}/api/${route}`)).status).toBe(401);
        expect((await fetch(`${base}/api/${route}`, { headers: operator })).status).toBe(200);
      }
      const me = z
        .object({ operator: z.object({ via: z.string() }) })
        .parse(await (await fetch(`${base}/api/whoami`, { headers: operator })).json());
      expect(me.operator.via).toBe("secret");
    } finally {
      await close();
    }
  });

  it("approves and denies deferred calls", async () => {
    const pending = createDeferredCall(runtime.db, {
      sessionKey: "ui:test",
      toolName: "send_external",
      args: { text: "hi" },
    });
    const other = createDeferredCall(runtime.db, {
      sessionKey: "ui:test",
      toolName: "send_external",
      args: { text: "no" },
    });
    const { base, close } = await serve(runtime);
    try {
      const list = z
        .object({ approvals: z.array(z.object({ id: z.string(), status: z.string() })) })
        .parse(await (await fetch(`${base}/api/approvals`, { headers: operator })).json());
      expect(list.approvals.filter((item) => item.status === "pending").length).toBe(2);
      const approve = await fetch(`${base}/api/approvals/${pending.id}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ decision: "approved" }),
      });
      expect(approve.status).toBe(200);
      expect(getDeferredCall(runtime.db, pending.id)?.status).toBe("approved");
      const again = await fetch(`${base}/api/approvals/${pending.id}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ decision: "denied" }),
      });
      expect(again.status).toBe(409);
      const deny = await fetch(`${base}/api/approvals/${other.id}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ decision: "denied" }),
      });
      expect(deny.status).toBe(200);
      expect(getDeferredCall(runtime.db, other.id)?.status).toBe("denied");
      const bad = await fetch(`${base}/api/approvals/${other.id}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ decision: "maybe" }),
      });
      expect(bad.status).toBe(400);
    } finally {
      await close();
    }
  });

  it("queues operator messages and refuses runtime-owned session keys", async () => {
    const { base, close } = await serve(runtime);
    try {
      const sent = await fetch(`${base}/api/messages`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ text: "check the disk" }),
      });
      expect(sent.status).toBe(200);
      const body = z.object({ sessionKey: z.string(), eventId: z.number() }).parse(await sent.json());
      expect(body.sessionKey).toMatch(/^ui:/);
      const row = runtime.db
        .query<{ source: string; payload: string }, [number]>("SELECT source, payload FROM events WHERE id = ?")
        .get(body.eventId);
      expect(row?.source).toBe("operator");
      expect(JSON.parse(row!.payload).text).toBe("check the disk");
      for (const sessionKey of ["task:abc", "ephemeral:1", "../x", ""]) {
        const res = await fetch(`${base}/api/messages`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ text: "x", sessionKey: sessionKey || " " }),
        });
        expect(res.status).toBe(400);
      }
      const form = await fetch(`${base}/api/messages`, {
        method: "POST",
        headers: { ...operator, "content-type": "text/plain" },
        body: "text=hi",
      });
      expect(form.status).toBe(415);
    } finally {
      await close();
    }
  });

  it("shows a session transcript after a run and streams its progress", async () => {
    let turn = 0;
    const brain: Brain = {
      async complete(): Promise<BrainOutput> {
        turn += 1;
        if (turn === 1) {
          return {
            type: "tool_calls",
            content: "Checking memory.",
            toolCalls: [{ id: "c1", name: "read_memory", arguments: { path: "index.md" } }],
          };
        }
        return {
          type: "tool_calls",
          content: "",
          toolCalls: [{ id: "c2", name: "notify_user", arguments: { text: "All good." } }],
        };
      },
    };
    await runtime.close();
    runtime = createRuntime({ config: config(), brain });
    const seen: LiveEvent[] = [];
    runtime.live.subscribe((event) => seen.push(event));
    insertEvent(runtime.db, {
      source: "operator",
      sourceId: "m1",
      sessionKey: "ui:ops",
      payload: { type: "operator_message", text: "how are things?" },
    });
    await runtime.runOnce();
    expect(seen.map((event) => event.type)).toEqual([
      "run.start",
      "turn",
      "text",
      "tool.start",
      "tool.end",
      "turn",
      "tool.start",
      "tool.end",
      "run.end",
    ]);
    const { outcome } = seen.at(-1)?.data ?? {};
    expect(outcome).toBe("notified");
    expect(runtime.live.active()).toEqual([]);
    // A client from before a restart asks for a later sequence and gets a full replay.
    expect(runtime.live.recent(10_000).length).toBe(seen.length);

    const { base, close } = await serve(runtime);
    try {
      const detail = z
        .object({
          transcript: z.array(z.object({ role: z.string() })),
          runs: z.array(z.object({ outcome: z.string() })),
        })
        .parse(await (await fetch(`${base}/api/session?key=ui%3Aops`, { headers: operator })).json());
      expect(detail.transcript.some((message) => message.role === "system")).toBe(false);
      expect(detail.transcript.map((message) => message.role)).toContain("tool");
      expect(detail.runs[0]?.outcome).toBe("notified");
      const sessions = z
        .object({ sessions: z.array(z.object({ sessionKey: z.string() })) })
        .parse(await (await fetch(`${base}/api/sessions`, { headers: operator })).json());
      expect(sessions.sessions.map((item) => item.sessionKey)).toContain("ui:ops");

      // The stream replays recent events, then stays open.
      const controller = new AbortController();
      const res = await fetch(`${base}/api/stream?since=0`, { headers: operator, signal: controller.signal });
      expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
      const reader = res.body!.getReader();
      let text = "";
      while (!text.includes("run.end")) text += new TextDecoder().decode((await reader.read()).value);
      expect(text).toContain("event: hello");
      expect(text).toContain('"tool.start"');
      controller.abort();
    } finally {
      await close();
    }
  });

  it("controls routines, dead events, skills and memory safely", async () => {
    saveRoutine(runtime.db, { name: "brief", instruction: "summarise", everySeconds: 3600 });
    const dead = insertEvent(runtime.db, { source: "hook", sourceId: "d1", payload: {}, maxAttempts: 1 }).event!;
    runtime.db.prepare("UPDATE events SET status = 'running', attempts = 1 WHERE id = ?").run(dead.id);
    markEventsFailed(runtime.db, [dead.id], "boom");
    const { base, close } = await serve(runtime);
    try {
      const pause = await fetch(`${base}/api/routines/brief/pause`, {
        method: "POST",
        headers: jsonHeaders,
        body: "{}",
      });
      expect(z.object({ routine: z.object({ status: z.string() }) }).parse(await pause.json()).routine.status).toBe(
        "cancelled",
      );
      const run = await fetch(`${base}/api/routines/brief/run`, { method: "POST", headers: jsonHeaders, body: "{}" });
      expect(run.status).toBe(200);
      const unknown = await fetch(`${base}/api/routines/nope/run`, {
        method: "POST",
        headers: jsonHeaders,
        body: "{}",
      });
      expect(unknown.status).toBe(400);

      expect(
        runtime.db.query<{ status: string }, [number]>("SELECT status FROM events WHERE id = ?").get(dead.id)?.status,
      ).toBe("dead");
      await fetch(`${base}/api/events/${dead.id}/retry`, { method: "POST", headers: jsonHeaders, body: "{}" });
      const twice = await fetch(`${base}/api/events/${dead.id}/retry`, {
        method: "POST",
        headers: jsonHeaders,
        body: "{}",
      });
      expect(twice.status).toBe(409);
      // Between two tries it waits again, but the Logs filter tells it from one that was never tried.
      const listed = async (status: string) =>
        z
          .object({ events: z.array(z.object({ id: z.number(), status: z.string() })) })
          .parse(await (await fetch(`${base}/api/events?status=${status}`, { headers: operator })).json()).events;
      expect(await listed("failed")).toEqual([]);
      runtime.db
        .prepare("UPDATE events SET status = 'running', attempts = 1, max_attempts = 3 WHERE id = ?")
        .run(dead.id);
      markEventsFailed(runtime.db, [dead.id], "boom");
      expect(await listed("failed")).toEqual([{ id: dead.id, status: "failed" }]);
      expect((await listed("pending")).map((event) => event.id)).not.toContain(dead.id);
      expect(getBacklogMetrics(runtime.db, runtime.config).eventsRetrying).toBe(1);
      expect((await fetch(`${base}/api/%zz`, { headers: operator })).status).toBe(400);
      const ghost = await fetch(`${base}/api/approvals/nope`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ decision: "approved" }),
      });
      expect(ghost.status).toBe(404);
      expect(
        runtime.db.query<{ status: string }, [number]>("SELECT status FROM events WHERE id = ?").get(dead.id)?.status,
      ).toBe("pending");

      const skill = await fetch(`${base}/api/skills/missing/approve`, {
        method: "POST",
        headers: jsonHeaders,
        body: "{}",
      });
      expect(skill.status).toBe(400);

      const files = z
        .object({ files: z.array(z.object({ path: z.string() })) })
        .parse(await (await fetch(`${base}/api/memory`, { headers: operator })).json());
      expect(files.files.map((file) => file.path)).toContain("index.md");
      const ok = await fetch(`${base}/api/memory/file?path=index.md`, { headers: operator });
      expect(ok.status).toBe(200);
      const escaped = await fetch(`${base}/api/memory/file?path=../runtime.db`, { headers: operator });
      expect(escaped.status).toBe(400);
    } finally {
      await close();
    }
  });
});

describe("goals and outreach API", () => {
  const goal = (slug: string, status: "active" | "paused" = "active") =>
    saveGoal(
      runtime.config.memoryDir,
      { slug, outcome: `Outcome for ${slug}`, doneWhen: "it is done", status },
      { provenance: "agent" },
    );
  const post = (base: string, route: string, body: unknown) =>
    fetch(`${base}${route}`, { method: "POST", headers: jsonHeaders, body: JSON.stringify(body) });

  it("lists goals with the cap and heartbeat, and changes a goal's status", async () => {
    goal("tidy-downloads");
    goal("learn-rust", "paused");
    const { base, close } = await serve(runtime);
    try {
      expect((await fetch(`${base}/api/goals`)).status).toBe(401);
      const list = z
        .object({
          goals: z.array(z.object({ slug: z.string(), status: z.string(), outcome: z.string(), doneWhen: z.string() })),
          maxActive: z.number(),
          heartbeat: z.object({ cron: z.string().nullable(), routine: z.unknown() }),
        })
        .parse(await (await fetch(`${base}/api/goals`, { headers: operator })).json());
      expect(list.goals.map((item) => item.slug)).toEqual(["learn-rust", "tidy-downloads"]);
      expect(list.maxActive).toBe(MAX_ACTIVE_GOALS);
      expect(list.heartbeat.routine).toBeNull();

      const paused = await post(base, "/api/goals/tidy-downloads/status", { status: "paused" });
      expect(paused.status).toBe(200);
      expect(z.object({ goal: z.object({ status: z.string() }) }).parse(await paused.json()).goal.status).toBe(
        "paused",
      );
      expect(readGoal(runtime.config.memoryDir, "tidy-downloads")?.status).toBe("paused");
      expect((await post(base, "/api/goals/tidy-downloads/status", { status: "completed" })).status).toBe(200);
      expect(readGoal(runtime.config.memoryDir, "tidy-downloads")?.status).toBe("completed");

      expect((await post(base, "/api/goals/nope/status", { status: "paused" })).status).toBe(404);
      expect((await post(base, "/api/goals/learn-rust/status", { status: "done" })).status).toBe(400);
      expect((await post(base, "/api/goals/learn-rust/status", {})).status).toBe(400);
      expect((await post(base, "/api/goals/Bad_Slug/status", { status: "active" })).status).toBe(400);
      expect((await post(base, "/api/goals/..%2Fsecrets/status", { status: "active" })).status).toBe(400);
      expect((await post(base, "/api/goals/learn-rust/rename", { status: "active" })).status).toBe(404);
      const unauthenticated = await fetch(`${base}/api/goals/learn-rust/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "active" }),
      });
      expect(unauthenticated.status).toBe(401);
      expect(readGoal(runtime.config.memoryDir, "learn-rust")?.status).toBe("paused");
    } finally {
      await close();
    }
  });

  it("refuses to resume a goal past the active-goal cap with 409", async () => {
    for (let i = 0; i < MAX_ACTIVE_GOALS; i++) goal(`goal-${i}`);
    goal("one-more", "paused");
    const { base, close } = await serve(runtime);
    try {
      const res = await post(base, "/api/goals/one-more/status", { status: "active" });
      expect(res.status).toBe(409);
      expect(z.object({ error: z.string() }).parse(await res.json()).error).toMatch(/active goals/);
      expect(readGoal(runtime.config.memoryDir, "one-more")?.status).toBe("paused");
    } finally {
      await close();
    }
  });

  it("skips an unreadable goal entry instead of failing the dashboard and goals list", async () => {
    goal("tidy-downloads");
    mkdirSync(path.join(runtime.config.memoryDir, "goals", "x.md"), { recursive: true });
    const { base, close } = await serve(runtime);
    try {
      const dash = await fetch(`${base}/api/dashboard`, { headers: operator });
      expect(dash.status).toBe(200);
      expect(
        z.object({ goals: z.object({ active: z.number(), total: z.number() }) }).parse(await dash.json()).goals,
      ).toEqual({ active: 1, total: 1 });
      const list = await fetch(`${base}/api/goals`, { headers: operator });
      expect(list.status).toBe(200);
      expect(
        z
          .object({ goals: z.array(z.object({ slug: z.string() })) })
          .parse(await list.json())
          .goals.map((item) => item.slug),
      ).toEqual(["tidy-downloads"]);
    } finally {
      await close();
    }
  });

  it("reports the outreach budget and offers, and reopens a declined topic", async () => {
    recordOffer(runtime.db, {
      sessionKey: "routine:heartbeat",
      topic: "tidy-downloads",
      message: "Shall I tidy Downloads?",
    });
    resolveOffer(runtime.db, { topic: "tidy-downloads", outcome: "declined" });
    const { base, close } = await serve(runtime, { outreachMaxPerDay: 2, outreachHours: { start: 0, end: 24 } });
    try {
      expect((await fetch(`${base}/api/outreach`)).status).toBe(401);
      const view = z
        .object({
          state: z.object({ allowed: z.boolean(), reason: z.string().optional() }),
          config: z.object({
            maxPerDay: z.number(),
            hours: z.object({ start: z.number(), end: z.number() }),
            backoffDays: z.number(),
          }),
          sentLast24h: z.number(),
          offers: z.array(
            z.object({
              topic: z.string(),
              status: z.string(),
              createdAt: z.string(),
              resolvedAt: z.string().nullable(),
            }),
          ),
        })
        .parse(await (await fetch(`${base}/api/outreach`, { headers: operator })).json());
      expect(view.config.maxPerDay).toBe(2);
      expect(view.sentLast24h).toBe(1);
      expect(view.offers[0]).toMatchObject({ topic: "tidy-downloads", status: "declined" });

      const reopened = await post(base, "/api/outreach/reopen", { topic: "Tidy Downloads" });
      expect(reopened.status).toBe(200);
      expect(z.object({ ok: z.boolean(), reopened: z.number() }).parse(await reopened.json()).reopened).toBe(1);
      const again = z
        .object({ reopened: z.number() })
        .parse(await (await post(base, "/api/outreach/reopen", { topic: "tidy-downloads" })).json());
      expect(again.reopened).toBe(0);
      expect((await post(base, "/api/outreach/reopen", { topic: "!!!" })).status).toBe(400);
      expect((await post(base, "/api/outreach/reopen", {})).status).toBe(400);

      const dash = z
        .object({ goals: z.object({ active: z.number(), total: z.number() }), offers: z.object({ open: z.number() }) })
        .parse(await (await fetch(`${base}/api/dashboard`, { headers: operator })).json());
      expect(dash.offers.open).toBe(0);
      expect(dash.goals).toEqual({ active: 0, total: 0 });
    } finally {
      await close();
    }
  });
});

describe("Tailscale access", () => {
  const tailnet = {
    tailscaleUsers: ["me@example.com"],
    tailscaleHostname: "atlas.tail1234.ts.net",
    tailscaleServeSocket: "/run/nightporter/ui.sock",
  };
  // Stands in for the private socket that `tailscale serve unix:` connects to.
  const serveSocket = (rt: Runtime, overrides: Partial<Config> = tailnet) => serve(rt, overrides, fakeTailscale, true);
  const served = (login: string, from: string, extra: Record<string, string> = {}) => ({
    host: "atlas.tail1234.ts.net",
    "tailscale-user-login": login,
    "x-forwarded-for": from,
    ...extra,
  });

  it("accepts a listed user proxied by tailscale serve and pins the tailnet host", async () => {
    const { base, close } = await serveSocket(runtime);
    try {
      const res = await fetch(`${base}/api/whoami`, { headers: served("me@example.com", "100.101.2.3") });
      expect(res.status).toBe(200);
      const body = z
        .object({ operator: z.object({ via: z.string(), login: z.string(), node: z.string() }) })
        .parse(await res.json());
      expect(body.operator).toMatchObject({
        via: "tailscale",
        login: "me@example.com",
        node: "laptop.tail1234.ts.net",
      });
      const dash = await fetch(`${base}/api/dashboard`, { headers: served("me@example.com", "100.101.2.3") });
      expect(dash.status).toBe(200);
      const evil = await fetch(`${base}/api/dashboard`, {
        headers: { ...served("me@example.com", "100.101.2.3"), host: "evil.example" },
      });
      expect(evil.status).toBe(403);
    } finally {
      await close();
    }
  });

  it("refuses forged, unlisted, tagged, funnel and self identities", async () => {
    const { base, close } = await serveSocket(runtime);
    try {
      const cases: Array<Record<string, string>> = [
        served("me@example.com", "100.101.2.4"), // header disagrees with tailscaled
        served("friend@example.com", "100.101.2.4"), // not in TAILSCALE_USERS
        served("me@example.com", "100.101.2.5"), // tagged device
        served("me@example.com", "100.100.1.1"), // this machine, e.g. the agent itself
        served("me@example.com", "100.101.2.3", { "tailscale-funnel-request": "?1" }),
        served("me@example.com", "8.8.8.8"),
        { host: "atlas.tail1234.ts.net", "tailscale-user-login": "me@example.com" },
      ];
      for (const headers of cases) {
        const res = await fetch(`${base}/api/dashboard`, { headers });
        // Funnel traffic is turned away before authentication.
        expect(res.status).toBe(headers["tailscale-funnel-request"] ? 403 : 401);
      }
    } finally {
      await close();
    }
  });

  it("ignores serve headers on TCP loopback, where any local process could send them", async () => {
    for (const [overrides, viaServe] of [
      [tailnet, false],
      [{ ...tailnet, tailscaleServeSocket: undefined }, true],
    ] as const) {
      const { base, close } = await serve(runtime, overrides, fakeTailscale, viaServe);
      try {
        const res = await fetch(`${base}/api/dashboard`, { headers: served("me@example.com", "100.101.2.3") });
        expect(res.status).toBe(401);
      } finally {
        await close();
      }
    }
  });

  it("rate-limits failed sign-ins", async () => {
    const { base, close } = await serve(runtime, { rateLimitPerMinute: 3 });
    try {
      const codes = [];
      for (let i = 0; i < 5; i++)
        codes.push((await fetch(`${base}/api/dashboard`, { headers: { "x-approval-secret": "wrong" } })).status);
      expect(codes).toEqual([401, 401, 401, 429, 429]);
      // A right guess must not stand out once the guesses are used up.
      expect((await fetch(`${base}/api/dashboard`, { headers: operator })).status).toBe(429);
    } finally {
      await close();
    }
  });

  it("needs the CSRF header for writes made with a Tailscale identity", async () => {
    const { base, close } = await serveSocket(runtime);
    try {
      const headers = { ...served("me@example.com", "100.101.2.3"), "content-type": "application/json" };
      const body = JSON.stringify({ text: "hello" });
      const bare = await fetch(`${base}/api/messages`, { method: "POST", headers, body });
      expect(bare.status).toBe(403);
      const ok = await fetch(`${base}/api/messages`, {
        method: "POST",
        headers: { ...headers, "x-nightporter-csrf": "1" },
        body,
      });
      expect(ok.status).toBe(200);
      const crossSite = await fetch(`${base}/api/messages`, {
        method: "POST",
        headers: { ...headers, "x-nightporter-csrf": "1", origin: "https://evil.example" },
        body,
      });
      expect(crossSite.status).toBe(403);
      const sameOrigin = await fetch(`${base}/api/messages`, {
        method: "POST",
        headers: { ...headers, "x-nightporter-csrf": "1", origin: "https://atlas.tail1234.ts.net" },
        body,
      });
      expect(sameOrigin.status).toBe(200);
    } finally {
      await close();
    }
  });

  it("authenticates direct tailnet connections with whois and ignores headers there", async () => {
    const cfg = { ...runtime.config, ...tailnet };
    const req = (remoteAddress: string, headers: Record<string, string> = {}) => {
      const socket = new Socket();
      Object.defineProperty(socket, "remoteAddress", { value: remoteAddress });
      const message = new IncomingMessage(socket);
      message.headers = headers;
      return message;
    };
    expect(await tailnetOperator(cfg, req("100.101.2.3"), fakeTailscale)).toMatchObject({
      via: "tailscale",
      login: "me@example.com",
    });
    expect(await tailnetOperator(cfg, req("::ffff:100.101.2.3"), fakeTailscale)).toMatchObject({ via: "tailscale" });
    expect(
      await tailnetOperator(cfg, req("100.101.2.4", { "tailscale-user-login": "me@example.com" }), fakeTailscale),
    ).toBeUndefined();
    expect(await tailnetOperator(cfg, req("100.100.1.1"), fakeTailscale)).toBeUndefined();
    // Headers on a direct connection are never read, even with the serve flag off.
    expect(
      await tailnetOperator(
        cfg,
        req("127.0.0.1", { "tailscale-user-login": "me@example.com", "x-forwarded-for": "100.101.2.3" }),
        fakeTailscale,
      ),
    ).toBeUndefined();
    // This machine is refused by address even when tailscaled's ids would not match.
    const oddIds: TailscaleClient = {
      ...fakeTailscale,
      whois: async () => ({
        login: "me@example.com",
        displayName: "Me",
        node: "atlas",
        nodeId: "other-id",
        tagged: false,
      }),
      self: async () => SELF,
    };
    expect(await tailnetOperator(cfg, req("100.100.1.1"), oddIds)).toBeUndefined();
    expect(await tailnetOperator(cfg, req("fd7a:115c:a1e0::1"), oddIds)).toBeUndefined();
    expect(
      await tailnetOperator(
        cfg,
        req("192.168.1.9", { "tailscale-user-login": "me@example.com", "x-forwarded-for": "100.101.2.3" }),
        fakeTailscale,
      ),
    ).toBeUndefined();
    expect(await tailnetOperator({ ...cfg, tailscaleUsers: [] }, req("100.101.2.3"), fakeTailscale)).toBeUndefined();
    const broken: TailscaleClient = {
      ...fakeTailscale,
      whois: () => Promise.reject(new Error("down")),
      self: async () => SELF,
    };
    expect(await tailnetOperator(cfg, req("100.101.2.3"), broken)).toBeUndefined();
    // Known device, but this machine's own address cannot be read: refused, not an error.
    const halfBroken: TailscaleClient = { ...fakeTailscale, self: () => Promise.reject(new Error("down")) };
    expect(await tailnetOperator(cfg, req("100.101.2.3"), halfBroken)).toBeUndefined();
  });

  it("resolves HOST=tailscale and TAILSCALE_HOSTNAME=auto from tailscaled", async () => {
    const cfg = loadConfig({ ...config(), host: "tailscale", tailscaleHostname: "auto", webhookSecret: "hook-secret" });
    await resolveTailnet(cfg, fakeTailscale);
    expect(cfg.host).toBe("100.100.1.1");
    expect(cfg.tailscaleHostname).toBe("atlas.tail1234.ts.net");
    expect(cfg.allowedHosts).toContain("100.100.1.1:8787");
    const offline: TailscaleClient = {
      ...fakeTailscale,
      whois: async () => undefined,
      self: () => Promise.reject(new Error("ENOENT")),
    };
    const cfg2 = loadConfig({ ...config(), host: "tailscale", webhookSecret: "hook-secret" });
    await expect(resolveTailnet(cfg2, offline)).rejects.toThrow(/tailscaled/);
  });

  it("parses LocalAPI answers and tailnet ranges", () => {
    expect(isTailnetAddress("100.64.0.1")).toBe(true);
    expect(isTailnetAddress("100.127.255.255")).toBe(true);
    expect(isTailnetAddress("100.128.0.1")).toBe(false);
    expect(isTailnetAddress("::ffff:100.100.3.4")).toBe(true);
    expect(isTailnetAddress("fd7a:115c:a1e0::5")).toBe(true);
    expect(isTailnetAddress("10.0.0.1")).toBe(false);
    // Real shapes: Node.ID is numeric, Node.StableID and Status.Self.ID are the stable string.
    const realWhois = parseWhois({
      Node: { ID: 123, StableID: "nABC", Name: "atlas.tail.ts.net." },
      UserProfile: { LoginName: "me@example.com" },
    });
    expect(realWhois?.nodeId).toBe(parseSelf({ Self: { ID: "nABC", TailscaleIPs: [] } })?.nodeId);
    expect(parseWhois({ Node: { ID: 123 }, UserProfile: { LoginName: "me@example.com" } })?.nodeId).toBe("");
    expect(
      parseWhois({
        Node: { StableID: "n1", Name: "phone.tail.ts.net.", Tags: [] },
        UserProfile: { LoginName: "Me@Example.com", DisplayName: "Me" },
      }),
    ).toEqual({ login: "me@example.com", displayName: "Me", node: "phone.tail.ts.net", nodeId: "n1", tagged: false });
    expect(parseWhois({ Node: { Tags: ["tag:server"] }, UserProfile: { LoginName: "tagged-devices" } })?.tagged).toBe(
      true,
    );
    expect(parseSelf({ Self: { ID: "x", DNSName: "Atlas.tail.ts.net.", TailscaleIPs: ["100.1.2.3"] } })).toEqual({
      nodeId: "x",
      dnsName: "atlas.tail.ts.net",
      ips: ["100.1.2.3"],
    });
  });

  it("keeps ports in ALLOWED_HOSTS and lowercases TAILSCALE_USERS", () => {
    const keys = ["ALLOWED_HOSTS", "TAILSCALE_USERS"];
    const saved = keys.map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, {
      ALLOWED_HOSTS: "agent.example.com:8443, other.example",
      TAILSCALE_USERS: "Me@Example.com,you@example.com",
    });
    try {
      const cfg = loadConfig(config());
      expect(cfg.allowedHosts).toEqual(["agent.example.com:8443", "other.example"]);
      expect(cfg.tailscaleUsers).toEqual(["me@example.com", "you@example.com"]);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
