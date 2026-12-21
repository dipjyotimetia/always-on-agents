import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { createRuntime, type Runtime } from "../src/core/runtime.js";
import { createIngressServer } from "../src/http/server.js";
import {
  api, controlRoutes, isControlRouteName, routeUrl, streamRoute,
  type CallArgs, type ControlRouteName, type ControlRoutes,
} from "../src/http/ui/contract.js";
import { saveRoutine } from "../src/timers/routines.js";
import { saveGoal } from "../src/memory/goals.js";

const SECRET = "test-operator-secret-0123456789";
const headers = { "x-approval-secret": SECRET, "content-type": "application/json" };
const errorBody = z.object({ error: z.string(), code: z.string() });

let root: string;
let runtime: Runtime;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "aoa-contract-"));
  mkdirSync(path.join(root, "data"), { recursive: true });
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"), workspaceDir: path.join(root, "workspace"), brain: "mock", sandbox: "none",
      compactWithModel: false, browser: false, approvalSecret: SECRET,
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
  dashboard: {}, sessions: {}, session: { query: { key: "ui:none" } }, approvals: { query: { pending: true } },
  schedules: {}, catalog: {}, memory: {}, memoryFile: { query: { path: "index.md" } }, usage: { query: { days: 7 } },
  wallet: {}, policy: {}, secrets: {}, system: {}, security: {}, events: { query: { status: "dead" } }, outbox: {},
  goals: {}, outreach: {}, live: { query: { since: 0 } },
  stop: { body: { stop: false } },
  sendMessage: { body: { text: "hello" } },
  decideApproval: { params: { id: "missing" }, body: { decision: "denied" } },
  pauseRoutine: { params: { name: "brief" } },
  resumeRoutine: { params: { name: "brief" } },
  runRoutine: { params: { name: "brief" } },
  approveSkill: { params: { name: "missing" } },
  rejectSkill: { params: { name: "missing" } },
  retryEvent: { params: { id: "999999" } },
  fundWallet: { body: { amount: "1.00", account: "inbox:default" } },
  setGoalStatus: { params: { slug: "tidy" }, body: { status: "paused" } },
  reopenOutreach: { body: { topic: "weather" } },
  untaintSession: { body: { sessionKey: "ui:none" } },
};

function request(name: ControlRouteName, base: string): Promise<Response> {
  const route = controlRoutes[name];
  const args = EXAMPLES[name];
  const body = "body" in args ? args.body : {};
  return fetch(base + routeUrl(route, args), {
    method: route.method, headers, ...(route.method === "POST" ? { body: JSON.stringify(body) } : {}),
  });
}

describe("API contract", () => {
  it("serves every contract route, and only through the table", async () => {
    saveRoutine(runtime.db, { name: "brief", instruction: "summarise", everySeconds: 3600 });
    saveGoal(runtime.config.memoryDir, { slug: "tidy", outcome: "Tidy", doneWhen: "done", status: "active" }, { provenance: "agent" });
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
      const ran = z.object({ ok: z.literal(true), eventId: z.number() }).parse(await (await request("runRoutine", base)).json());
      expect(ran.eventId).toBeGreaterThan(0);
      const paused = z.object({ routine: z.object({ name: z.string(), status: z.string() }) })
        .parse(await (await request("pauseRoutine", base)).json());
      expect(paused.routine.status).toBe("cancelled");
    } finally {
      await close();
    }
  });

  it("rejects bad input with a 400, the first problem, and a code", async () => {
    const { base, close } = await serve();
    try {
      const post = (url: string, body: unknown) => fetch(base + url, { method: "POST", headers, body: JSON.stringify(body) });
      const cases: [string, unknown, string][] = [
        ["/api/messages", { text: "   " }, "text required"],
        ["/api/messages", { text: "x".repeat(20_001) }, "text too long"],
        ["/api/messages", { text: "hi", sessionKey: "task:1" }, "invalid session key"],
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
      expect(errorBody.parse(await unknown.json())).toEqual({ error: "Unknown routine: nope", code: "invalid_request" });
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

  it("parses query strings the way the old handlers did", () => {
    const usage = (days?: string) => z.parse(controlRoutes.usage.query, days === undefined ? {} : { days }).days;
    expect([usage(), usage("7"), usage("0"), usage("500"), usage("abc")]).toEqual([14, 7, 1, 90, 14]);
    expect(z.parse(controlRoutes.approvals.query, { pending: "1" }).pending).toBe(true);
    expect(z.parse(controlRoutes.approvals.query, {}).pending).toBe(false);
    expect(z.parse(controlRoutes.stop.body, {}).stop).toBe(true);
    expect(z.parse(controlRoutes.stop.body, { stop: "false" }).stop).toBe(false);
  });
});
