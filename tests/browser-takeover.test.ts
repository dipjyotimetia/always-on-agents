import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { AgentMessage, Brain, BrainOutput, ToolCall } from "../src/agent/types.js";
import { subagentToolDefs } from "../src/agent/tool-sets.js";
import { GENERAL_AGENT } from "../src/agent/custom-agents.js";
import { createPermissionGate } from "../src/agent/sdk/gate.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { insertEvent } from "../src/inbox/store.js";
import { pendingHandovers, submitApproval } from "../src/permissions/defer.js";
import { DEFAULT_POLICY, evaluatePolicy } from "../src/policy/policy.js";
import { runBrowserTool } from "../src/tools/browser.js";
import { parseJsonObject } from "../src/util/json.js";
import { addPoint, isDrag, pagePoint, pageSize } from "../ui/src/lib/screen.js";
import { chromiumPath } from "./helpers/chromium.js";

const SECRET = "test-operator-secret-0123456789";
/** A sign-in page with a box only a person may tick. Everything sits at fixed places. */
const PAGE = `<!doctype html><title>Sign in</title><style>*{margin:0}input,button{position:absolute;left:20px;width:200px;height:40px}</style>
<input id="code" style="top:20px" aria-label="Code"><button style="top:80px" onclick="document.body.innerHTML='<h1>Welcome '+code.value+'</h1><p>'+innerWidth+' wide</p>'">Continue</button>`;

let root: string;
let runtime: Runtime;
let site: string;
let api: (method: string, route: string, body?: unknown) => Promise<{ status: number; body: Record<string, unknown> }>;
const cleanups: Array<() => unknown> = [];

/** Asks for a handover on the page, then stays silent. Keeps what the tools returned. */
const brain: Brain & { results: string[]; prompt: string } = {
  results: [],
  async complete({ messages }): Promise<BrainOutput> {
    const done = messages.filter((message: AgentMessage) => message.role === "tool").map((message) => message.content);
    brain.results = done;
    brain.prompt = messages.at(-1)?.content ?? "";
    const steps: ToolCall[] = [
      { id: "1", name: "browser_navigate", arguments: { url: `${site}/` } },
      { id: "2", name: "browser_handover", arguments: { reason: "Type the code from your phone and press Continue." } },
    ];
    return {
      type: "tool_calls",
      toolCalls: [steps[done.length] ?? { id: "3", name: "record_silence", arguments: { reason: "done" } }],
    };
  },
  prompt: "",
};

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-takeover-"));
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(PAGE, { headers: { "content-type": "text/html" } }),
  });
  site = `http://127.0.0.1:${server.port}`;
  runtime = createRuntime({
    brain,
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      compactWithModel: false,
      approvalSecret: SECRET,
      webFetchAllowPrivate: true,
      ...(chromiumPath ? { browserExecutable: chromiumPath } : {}),
    },
  });
  const http = runtime.startHttp();
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  const port = typeof address === "object" ? address?.port : 0;
  api = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${port}${route}`, {
      method,
      headers: { "x-approval-secret": SECRET, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: parseJsonObject(await response.text()) };
  };
  cleanups.push(
    () => server.stop(true),
    () => {
      http.closeAllConnections();
      http.close();
    },
  );
});

afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!chromiumPath)("taking over the agent's browser", () => {
  it("lets the operator finish a step, and the agent carries on from the page they left", async () => {
    insertEvent(runtime.db, { source: "cli", sourceId: "1", sessionKey: "shop", payload: { text: "sign in" } });
    await runtime.runOnce();
    const { body: list } = await api("GET", "/api/browser");
    expect(list["tabs"]).toMatchObject([
      { key: "shop", held: false, handover: { reason: "Type the code from your phone and press Continue." } },
    ]);
    const [request] = pendingHandovers(runtime.db);
    const input = (action: unknown) => api("POST", "/api/browser/input", { key: "shop", action });
    expect((await input({ type: "click", x: 60, y: 40 })).status).toBe(409);

    const taken = await api("POST", "/api/browser/control", { key: "shop", take: true, width: 390, height: 700 });
    expect(taken.body).toMatchObject({ held: true, width: 390, height: 700, title: "Sign in" });
    expect(Buffer.from(String(taken.body["image"]), "base64").subarray(0, 2).toString("hex")).toBe("ffd8");
    await input({ type: "click", x: 60, y: 40 });
    await input({ type: "text", text: "731 904" });
    await input({ type: "click", x: 60, y: 100 });

    submitApproval(runtime.db, request?.id ?? "", "approved", "test");
    await runtime.runOnce();
    expect(brain.prompt).toContain("Welcome 731 904");
    expect(brain.prompt).toContain("390 wide");
    expect(brain.prompt).toContain("UNTRUSTED");
    const after = await api("GET", "/api/browser/frame?key=shop");
    expect(after.body).toMatchObject({ held: false, width: 1280, height: 900 });
    expect((await api("POST", "/api/browser/close", { key: "shop" })).status).toBe(200);
    expect((await api("GET", "/api/browser/frame?key=shop")).status).toBe(404);
  }, 60_000);

  it("gets past a slider, a press and hold, an embedded check and a sign-in window", async () => {
    const html = (body: string) =>
      new Response(`<!doctype html><style>*{margin:0}</style>${body}`, { headers: { "content-type": "text/html" } });
    const box = (id: string, top: number) =>
      `<div id="${id}" style="position:absolute;left:0;top:${top}px;width:60px;height:40px"></div>`;
    // The embedded check is on another site, as real ones are.
    const other = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        html(`<button style="width:100px;height:50px" onclick="parent.postMessage('check','*')">I am human</button>`),
    });
    const challenge = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) =>
        new URL(request.url).pathname === "/login"
          ? html(
              `<title>Login window</title><button style="width:100px;height:50px" onmousedown="opener.postMessage('window','*');window.close()">Allow</button>`,
            )
          : html(`${box("slider", 0)}${box("hold", 60)}
          <iframe src="http://127.0.0.1:${other.port}" style="position:absolute;top:120px;left:0;width:200px;height:60px;border:0"></iframe>
          <button style="position:absolute;top:200px;left:0;width:100px;height:50px" onclick="window.open('/login')">Sign in</button>
          <script>
            const passed = (name) => { document.title += ' ' + name; };
            let moves = 0, from = null;
            slider.onmousedown = (e) => { from = e.clientX; };
            onmousemove = () => { if (from !== null) moves++; };
            onmouseup = (e) => { if (from !== null && e.clientX - from >= 200 && moves > 5) passed('slider'); from = null; };
            let since = 0;
            hold.onmousedown = () => { since = Date.now(); };
            hold.onmouseup = () => { if (Date.now() - since >= 700) passed('hold'); };
            onmessage = (e) => passed(e.data);
          </script>`),
    });
    cleanups.push(
      () => other.stop(true),
      () => challenge.stop(true),
    );
    await api("POST", "/api/browser/open", { url: `http://127.0.0.1:${challenge.port}/`, width: 400, height: 600 });
    const input = async (action: unknown) =>
      (await api("POST", "/api/browser/input", { key: "ui:browser", action })).body;
    const slide = Array.from({ length: 12 }, (_, at) => ({ x: 20 + at * 20, y: 20, at: at * 25 }));
    expect((await input({ type: "drag", points: slide }))["title"]).toBe("slider");
    expect(
      (
        await input({
          type: "drag",
          points: [
            { x: 20, y: 80, at: 0 },
            { x: 20, y: 80, at: 800 },
          ],
        })
      )["title"],
    ).toBe("slider hold");
    expect((await input({ type: "click", x: 30, y: 140 }))["title"]).toBe("slider hold check");
    expect(await input({ type: "click", x: 30, y: 220 })).toMatchObject({
      title: "Login window",
      width: 400,
      pages: [{}, { active: true }],
    });
    // The window closes itself, and the operator is back on the page that opened it.
    expect(await input({ type: "click", x: 30, y: 20 })).toMatchObject({
      title: "slider hold check window",
      held: true,
      pages: [{}],
    });
    expect(
      (
        await api("POST", "/api/browser/input", {
          key: "ui:browser",
          action: { type: "drag", points: [{ x: 1, y: 1, at: 999_999 }] },
        })
      ).status,
    ).toBe(400);
  }, 60_000);

  it("keeps the agent out while the operator has the tab, and refuses unsafe addresses", async () => {
    const opened = await api("POST", "/api/browser/open", { url: site, width: 5000, height: 10 });
    expect(opened.body).toMatchObject({ key: "ui:browser", held: true, width: 1600, height: 400 });
    // The same browser the runtime's agent uses, reached through its services.
    const { browser } = runtime.services();
    if (!browser) throw new Error("no browser");
    const agent = (name: string, args: Record<string, unknown> = {}) =>
      runBrowserTool(runtime.config, browser, "ui:browser", name, args);
    await expect(agent("browser_snapshot")).rejects.toThrow("operator is using this tab");
    await expect(agent("browser_navigate", { url: site })).rejects.toThrow("operator is using this tab");
    await api("POST", "/api/browser/control", { key: "ui:browser", take: false });
    expect((await agent("browser_snapshot")).content).toContain("Continue");
    // A tab the operator forgot goes back on its own.
    await browser.takeOver("ui:browser", { width: 400, height: 600 });
    const held = browser.openSessions()[0]?.[1].held;
    if (held) held.at = Date.now() - 11 * 60_000;
    expect(browser.isHeld("ui:browser")).toBe(false);
    for (const url of ["file:///etc/passwd", "http://169.254.169.254/latest", "not a url"]) {
      expect((await api("POST", "/api/browser/open", { url })).status).toBe(400);
    }
    expect(
      (await api("POST", "/api/browser/input", { key: "ui:browser", action: { type: "key", key: "Control+L" } }))
        .status,
    ).toBe(400);
  }, 60_000);

  it("keeps the page open for as long as the agent waits for the operator", async () => {
    insertEvent(runtime.db, { source: "cli", sourceId: "1", sessionKey: "shop", payload: { text: "sign in" } });
    await runtime.runOnce();
    const { browser } = runtime.services();
    const later = Date.now() + 2 * 3_600_000;
    expect(await browser?.closeIdle(later)).toBe(0);
    runtime.db.run("UPDATE deferred_calls SET status = 'denied'");
    expect(await browser?.closeIdle(later)).toBe(1);
  }, 60_000);

  it("works the same way under the Agent SDK engine", async () => {
    const { browser } = runtime.services();
    if (!browser) throw new Error("no browser");
    await runBrowserTool(runtime.config, browser, "s", "browser_navigate", { url: site });
    const gate = createPermissionGate({
      db: runtime.db,
      config: runtime.config,
      policy: DEFAULT_POLICY,
      inboxId: "default",
      sessionKey: "s",
      taint: { value: false },
      browser,
      guard: (work) => work(),
      grants: new Map(),
      onDeferred: () => undefined,
    });
    const answer = await gate(
      "mcp__runtime__browser_handover",
      { reason: "Tick the box" },
      {
        signal: new AbortController().signal,
        toolUseID: "1",
        requestId: "r",
        mcpServer: { name: "runtime", source: "sdk" },
      },
    );
    expect(answer?.behavior).toBe("deny");
    const { body } = await api("GET", "/api/browser");
    expect(body["tabs"]).toMatchObject([{ key: "s", handover: { reason: "Tick the box" } }]);
  }, 60_000);
});

describe("handover rules", () => {
  it("always wait for the operator, and never come from a subagent", () => {
    const open = { ...DEFAULT_POLICY, defaults: { ...DEFAULT_POLICY.defaults, browser_handover: "allow" as const } };
    expect(evaluatePolicy(open, { tool: "browser_handover", args: {} }).decision).toBe("ask");
    const { browser } = runtime.services();
    const names = subagentToolDefs(
      { config: runtime.config, depth: 0, browser, readAttachment: undefined },
      { ...GENERAL_AGENT, tools: ["*"] },
      [],
    ).map((tool) => tool.name);
    expect(names).toContain("browser_click");
    expect(names).not.toContain("browser_handover");
  });
});

it("maps a tap on a scaled picture to the page", () => {
  expect(
    pagePoint({ x: 110, y: 220 }, { left: 10, top: 20, width: 200, height: 400 }, { width: 400, height: 800 }),
  ).toEqual({ x: 200, y: 400 });
  expect(
    pagePoint({ x: 999, y: 0 }, { left: 10, top: 20, width: 200, height: 400 }, { width: 400, height: 800 }),
  ).toEqual({ x: 399, y: 0 });
  expect(pageSize({ width: 343, height: 200 })).toEqual({ width: 343, height: 400 });
});

it("tells a drag and a hold from a click", () => {
  const at = (x: number, time: number) => ({ x, y: 0, at: time });
  expect(isDrag([at(0, 0), at(3, 120)])).toBe(false);
  expect(isDrag([at(0, 0), at(40, 120)])).toBe(true);
  expect(isDrag([at(0, 0), at(0, 900)])).toBe(true);
  // Crowded points are thinned, but where it ended is always kept.
  expect(addPoint([at(0, 0)], at(5, 10))).toEqual([at(0, 0)]);
  expect(addPoint([at(0, 0)], at(5, 10), true)).toEqual([at(0, 0), at(5, 10)]);
  expect(addPoint([at(0, 0)], at(5, 99_999), true).at(-1)?.at).toBe(20_000);
});
