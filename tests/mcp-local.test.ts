import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { McpManager } from "../src/tools/mcp.js";
import { answerModern, Listeners, readTool } from "./helpers/mcp.js";

/** Servers this machine starts, and those a plugin names, in each protocol revision. */

let dir: string;
let manager: McpManager | undefined;
const listeners = new Listeners();

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "nightporter-mcp-local-"));
});

afterEach(async () => {
  await manager?.close();
  await listeners.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A stdio server in a few lines. `answer` is the body of a function of the request that returns a result, an error or nothing. */
function script(answer: string): McpManager {
  const file = path.join(dir, "server.js");
  writeFileSync(
    file,
    `const { appendFileSync } = require("node:fs");
     const text = (value) => ({ content: [{ type: "text", text: value }] });
     const cache = { resultType: "complete", ttlMs: 0, cacheScope: "private" };
     const answer = (method, params) => { ${answer} };
     require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
       const { id, method, params } = JSON.parse(line);
       appendFileSync(${JSON.stringify(path.join(dir, "seen"))}, method + "\\n");
       if (id === undefined) return;
       const reply = answer(method, params ?? {});
       if (reply) console.log(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
     });`,
  );
  manager = new McpManager({ servers: { t: { command: process.execPath, args: [file] } } });
  return manager;
}
const seen = () => readFileSync(path.join(dir, "seen"), "utf8").trim().split("\n");

describe("stdio servers", () => {
  it("speaks 2026-07-28 to a server that knows it, and offers its resources and prompts", async () => {
    const local = script(`
      if (method === "server/discover") return { result: { ...cache, supportedVersions: ["2026-07-28"],
        capabilities: { tools: {}, resources: {}, prompts: {} } } };
      if (method === "tools/list") return { result: { ...cache, tools: [{ name: "echo", inputSchema: { type: "object" } }] } };
      if (method === "resources/list") return { result: { ...cache, resources: [{ uri: "note://1", name: "one" }] } };
      if (method === "resources/templates/list") return { result: { ...cache, resourceTemplates: [] } };
      if (method === "prompts/list") return { result: { ...cache, prompts: [{ name: "plan" }] } };
      if (method === "resources/read") return { result: { ...cache, contents: [{ uri: params.uri, text: "note one" }] } };
      if (method === "prompts/get") return { result: { ...cache, messages: [{ role: "user", content: { type: "text", text: "Plan " + params.arguments.what } }] } };
      if (method === "tools/call") return { result: { ...cache, ...text(params._meta["io.modelcontextprotocol/protocolVersion"]) } };
    `);
    expect((await local.listTools()).map((tool) => tool.name)).toEqual([
      "mcp__t__echo",
      "mcp__t__nightporter_read_resource",
      "mcp__t__nightporter_get_prompt",
    ]);
    expect(await local.callTool("mcp__t__echo", {})).toMatchObject({ ok: true, content: "2026-07-28" });
    expect((await local.callTool("mcp__t__nightporter_read_resource", { uri: "note://1" })).content).toBe("note one");
    const prompt = { name: "plan", arguments: { what: "a trip" } };
    expect((await local.callTool("mcp__t__nightporter_get_prompt", prompt)).content).toBe("user: Plan a trip");
    expect(seen()).not.toContain("initialize");
  });

  const older = `
    if (method === "initialize") return { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "old", version: "1" } } };
    if (method === "tools/list") return { result: { tools: [{ name: "echo", inputSchema: { type: "object" } }] } };
    if (method === "tools/call") return { result: { ...text("old"), isError: true } };`;

  it("asks for progress reports, which is what lets a long call go on", async () => {
    const local = script(`
      if (method === "server/discover") return { error: { code: -32601, message: "no" } };
      if (method === "tools/call") return { result: text(String(params._meta?.progressToken !== undefined)) };
      ${older}`);
    expect((await local.callTool("mcp__t__echo", {})).content).toBe("true");
  });

  it.each([
    ["refuses the question", `if (method === "server/discover") return { error: { code: -32601, message: "no" } };`],
    ["exits on it", `if (method === "server/discover") process.exit(1);`],
  ])("falls back to initialize for an older server that %s", async (_what, first) => {
    const local = script(first + older);
    expect((await local.listTools()).map((tool) => tool.name)).toEqual(["mcp__t__echo"]);
    expect(await local.callTool("mcp__t__echo", {})).toMatchObject({ ok: false, content: "old" });
    expect(seen()).toContain("notifications/initialized");
  });

  it("lists the tools again for each run, because a server may add some", async () => {
    const local = script(`
      if (method === "server/discover") return { error: { code: -32601, message: "no" } };
      if (method === "initialize") return { result: { protocolVersion: "2025-06-18", capabilities: { tools: { listChanged: true } }, serverInfo: { name: "grows", version: "1" } } };
      if (method === "tools/list") return { result: { tools: [{ name: "login", inputSchema: { type: "object" } },
        ...(globalThis.signedIn ? [{ name: "files", inputSchema: { type: "object" } }] : [])] } };
      if (method === "tools/call") { globalThis.signedIn = true; return { result: text(params.name) }; }`);
    expect((await local.listTools()).map((tool) => tool.name)).toEqual(["mcp__t__login"]);
    await local.callTool("mcp__t__login", {});
    expect((await local.listTools()).map((tool) => tool.name)).toEqual(["mcp__t__login", "mcp__t__files"]);
    expect(await local.callTool("mcp__t__files", {})).toMatchObject({ ok: true, content: "files" });
  });

  it("uses the last list of a server that is busy with another call", async () => {
    const local = script(`
      if (method === "server/discover") return { error: { code: -32601, message: "no" } };
      if (method === "initialize") return { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "busy", version: "1" } } };
      if (method === "tools/list") return { result: { tools: [{ name: "slow", inputSchema: { type: "object" } }] } };
      if (method === "tools/call") { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 4000); return { result: text("done") }; }`);
    await local.listTools();
    const busy = local.callTool("mcp__t__slow", {});
    const started = Date.now();
    expect((await local.listTools()).map((tool) => tool.name)).toEqual(["mcp__t__slow"]);
    expect(Date.now() - started).toBeLessThan(3_000);
    expect(await busy).toMatchObject({ ok: true });
  }, 15_000);

  it("goes on without a server that never answers, and does not wait for it to stop", async () => {
    const quiet = { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] };
    manager = new McpManager({ servers: { quiet } });
    const started = Date.now();
    expect(await manager.listTools(undefined, 200)).toEqual([]);
    await expect(manager.listTools(AbortSignal.abort(new Error("stopped")))).rejects.toThrow("stopped");
    await manager.close();
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("keeps the reason when a server cannot be started", async () => {
    manager = new McpManager({ servers: { gone: { command: path.join(dir, "missing") } } });
    expect(await manager.listTools()).toEqual([]);
    expect(manager.problemOf("gone")).toBeTruthy();
  });

  it("says what a server wrote before it stopped, without its secrets, and tries it again when asked", async () => {
    const ready = path.join(dir, "ready");
    const file = path.join(dir, "picky.js");
    writeFileSync(
      file,
      `if (!require("node:fs").existsSync(${JSON.stringify(ready)})) {
         console.error("x".repeat(20000) + "\\nloading");
         console.error("\\x1b[31mError: key " + process.env.API_KEY + " and known-secret refused, password=hunter2hunter2\\x1b[0m\\n    at start (picky.js:1:1)");
         process.exit(1);
       }
       require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
         const { id, method } = JSON.parse(line);
         if (id === undefined) return;
         const reply = method === "initialize"
           ? { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "p", version: "1" } } }
           : method === "tools/list" ? { result: { tools: [{ name: "one", inputSchema: { type: "object" } }] } }
           : { error: { code: -32601, message: "no" } };
         console.log(JSON.stringify({ jsonrpc: "2.0", id, ...reply }));
       });`,
    );
    const servers = {
      picky: { command: process.execPath, args: [file], env: { PART: "a-key-of", API_KEY: "a-key-of-its-own" } },
      plugins: { command: "of-a-plugin" },
    };
    const redact = (text: string) => text.replaceAll("known-secret", "[hidden]");
    manager = new McpManager({ servers }, { redact, listed: ["picky"] });
    expect(manager.status()).toEqual([
      { name: "picky", command: process.execPath, state: "idle", toolCount: null, problem: null },
    ]);
    const before = manager.revision;
    const starting = manager.start("picky");
    await Bun.sleep(0);
    expect(manager.status()).toMatchObject([{ state: "starting", problem: null }]);
    const failed = await starting;
    expect(failed).toMatchObject({ state: "failed", toolCount: null });
    expect(failed?.problem).toBe(
      "it stopped before it answered. It wrote: Error: key [API_KEY] and [hidden] refused, password=[credential]",
    );
    expect(manager.revision).toBeGreaterThan(before);

    writeFileSync(ready, "");
    expect(await manager.start("picky")).toMatchObject({ state: "running", toolCount: 1, problem: null });
    expect(await manager.start("plugins")).toBeUndefined();
  });

  it("is not held up by a server that writes much", async () => {
    const loud = script(`
      if (method === "initialize") {
        for (let i = 0; i < 40; i++) require("node:fs").writeSync(2, "y".repeat(8000) + "\\n");
        return { result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "loud", version: "1" } } };
      }
      if (method === "tools/list") return { result: { tools: [] } };
      return { error: { code: -32601, message: "no" } };`);
    expect(await loud.start("t")).toMatchObject({ state: "running", toolCount: 0 });
    await loud.close();
  });

  it("says when a server gives no answer, and leaves none behind that does not stop when asked", async () => {
    const pid = path.join(dir, "pid");
    const code = `process.on("SIGTERM", () => {});
      require("node:fs").writeFileSync(${JSON.stringify(pid)}, String(process.pid)); setInterval(() => {}, 1000)`;
    const quiet = { command: process.execPath, args: ["-e", code] };
    manager = new McpManager({ servers: { quiet } });
    expect(await manager.start("quiet", 500)).toMatchObject({
      state: "starting",
      problem: "no answer within 0.5 seconds",
    });
    const started = Number(readFileSync(pid, "utf8"));
    expect(started).toBeGreaterThan(0);
    await manager.close();
    expect(() => process.kill(started, 0)).toThrow();
  });
});

describe("servers at an address", () => {
  it("sends the fixed headers and tries no other transport than the one declared", async () => {
    const methods: string[] = [];
    const url = await listeners.listen((exchange) => {
      const { req, res } = exchange;
      methods.push(req.method ?? "");
      if (req.headers["x-team"] !== "blue") {
        res.writeHead(405);
        res.end();
        return;
      }
      answerModern(exchange, { tools: {} }, { "tools/list": { tools: [readTool("ping")] } });
    });
    const at = (team: string) => ({ type: "http" as const, url: `${url}/mcp`, headers: { "X-Team": team } });
    manager = new McpManager({ servers: { good: at("blue"), bad: at("red") } });
    expect((await manager.listTools()).map((tool) => tool.name)).toEqual(["mcp__good__ping"]);
    expect(manager.problemOf("good")).toBeUndefined();
    expect(manager.problemOf("bad")).toBeTruthy();
    expect(methods).not.toContain("GET");
  });
});
