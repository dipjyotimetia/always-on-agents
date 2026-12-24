/* eslint-disable @typescript-eslint/no-deprecated -- plays the old servers that clients must still work with */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { McpServer, ResourceTemplate } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { mcpToolDefinitions, testMcpServer } from "../src/mcp/bridge.js";
import { submitElicitation } from "../src/mcp/operator-requests.js";
import { buildInputResponses, listPendingElicitations } from "../src/mcp/elicitations.js";
import { resultText } from "../src/mcp/render.js";
import { listMcpServers, saveMcpServer } from "../src/mcp/store.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { parseJson, recordOrEmpty, type JsonObject } from "../src/util/json.js";
import { answerModern, callMcp, Listeners, readTool, type Rpc } from "./helpers/mcp.js";

/** The parts of the MCP specification, revision by revision, that a client has to get right. */

let dir: string;
let runtime: Runtime;
const listeners = new Listeners();

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "nightporter-mcp-spec-"));
  runtime = createRuntime({ config: { dataDir: dir, brain: "mock" } });
});

afterEach(async () => {
  await listeners.close();
  await runtime.close();
  rmSync(dir, { recursive: true, force: true });
});

const add = (url: string, extra: JsonObject = {}) =>
  saveMcpServer(runtime.db, { name: "demo", url, authType: "none", approval: "never", ...extra });
const definitions = () => mcpToolDefinitions(runtime.db, AbortSignal.timeout(10_000));

/** A server built with the SDK of the earlier revisions. */
function olderServer(): McpServer {
  const server = new McpServer({ name: "Older", version: "0.9.0" }, { capabilities: { logging: {} } });
  server.registerTool(
    "greet",
    { description: "Greets", inputSchema: { who: z.string() }, annotations: { readOnlyHint: true } },
    async ({ who }, { sendNotification }) => {
      await sendNotification({
        method: "notifications/message",
        params: { level: "warning", data: `greeting ${who}` },
      });
      return { content: [{ type: "text", text: `hello ${who}` }] };
    },
  );
  server.registerResource("notes", new ResourceTemplate("notes://{day}", { list: undefined }), {}, (uri) => ({
    contents: [{ uri: uri.href, text: `notes for ${uri.host}` }],
  }));
  server.registerPrompt("review", { argsSchema: { file: z.string(), tone: z.string().optional() } }, ({ file }) => ({
    messages: [{ role: "user", content: { type: "text", text: `Review ${file}` } }],
  }));
  return server;
}

describe("protocol revisions", () => {
  it("falls back to initialize for a server from before 2026-07-28, and ends its session", async () => {
    const sessions = new Map<string, StreamableHTTPServerTransport>();
    const ended: string[] = [];
    const url = await listeners.listen(async ({ req, res, raw }) => {
      const id = req.headers["mcp-session-id"];
      const known = typeof id === "string" ? sessions.get(id) : undefined;
      const transport =
        known ??
        new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (session) => void sessions.set(session, transport),
          onsessionclosed: (session) => void ended.push(session),
        });
      if (!known) await olderServer().connect(transport);
      await transport.handleRequest(req, res, raw ? parseJson(raw) : undefined);
    });
    const server = add(`${url}/mcp`, { features: { tools: true, resources: true, prompts: true } });

    const found = await testMcpServer(runtime.db, server.id, AbortSignal.timeout(10_000));
    expect(found).toMatchObject({ protocolVersion: "2025-11-25", server: { name: "Older" }, toolCount: 1 });
    expect(await callMcp(runtime.db, "mcp_demo__greet", { who: "Ada" })).toMatchObject({
      ok: true,
      content: "hello Ada",
    });
    expect((await callMcp(runtime.db, "mcp_demo__nightporter_read_resource", { uri: "notes://monday" })).content).toBe(
      "notes for monday",
    );
    expect(
      (await callMcp(runtime.db, "mcp_demo__nightporter_get_prompt", { name: "review", arguments: { file: "a.ts" } }))
        .content,
    ).toBe("user: Review a.ts");
    const offered = await definitions();
    expect(offered.find((tool) => tool.name.endsWith("read_resource"))?.description).toContain("notes://{day}");
    expect(offered.find((tool) => tool.name.endsWith("get_prompt"))?.description).toContain("review(file, tone?)");
    expect(ended.length).toBe(sessions.size);
  });

  it("falls back to the HTTP+SSE transport of 2024-11-05", async () => {
    const open = new Map<string, SSEServerTransport>();
    const url = await listeners.listen(async ({ req, res, url: at, raw }) => {
      if (req.method === "GET" && at.pathname === "/sse") {
        const transport = new SSEServerTransport("/messages", res);
        open.set(transport.sessionId, transport);
        return await olderServer().connect(transport);
      }
      const transport = at.pathname === "/messages" ? open.get(at.searchParams.get("sessionId") ?? "") : undefined;
      if (transport) return await transport.handlePostMessage(req, res, parseJson(raw));
      res.writeHead(405);
      res.end();
    });
    add(`${url}/sse`, { authType: "header", headerName: "X-API-Key", token: "k-1" });
    expect((await callMcp(runtime.db, "mcp_demo__greet", { who: "Bo" })).content).toBe("hello Bo");
  });

  it("reports the server's own answer when neither transport works", async () => {
    const url = await listeners.listen(({ res }) => {
      res.writeHead(404);
      res.end("nothing here");
    });
    const server = add(`${url}/mcp`);
    await expect(testMcpServer(runtime.db, server.id, AbortSignal.timeout(10_000))).rejects.toThrow(/nothing here/);
    expect(listMcpServers(runtime.db)[0]?.lastError).toContain("nothing here");
  });

  it("asks for a log level in each request, or once from an older server, and logs what it says", async () => {
    const calls: Rpc[] = [];
    const url = await listeners.listen((exchange) =>
      answerModern(
        exchange,
        { tools: {}, logging: {} },
        {
          "tools/list": { tools: [readTool("ping")] },
          "tools/call": (rpc) => {
            calls.push(rpc);
            return { content: [{ type: "text", text: "pong" }] };
          },
        },
      ),
    );
    add(`${url}/mcp`, { logLevel: "warning" });
    await callMcp(runtime.db, "mcp_demo__ping");
    const { _meta: meta } = calls[0]?.params ?? {};
    expect(meta).toMatchObject({
      "io.modelcontextprotocol/logLevel": "warning",
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    });

    const info = spyOn(console, "log").mockImplementation(() => {});
    try {
      const older = await listeners.listen(async ({ req, res, raw }) => {
        const transport = new StreamableHTTPServerTransport();
        await olderServer().connect(transport);
        await transport.handleRequest(req, res, raw ? parseJson(raw) : undefined);
      });
      saveMcpServer(runtime.db, {
        name: "older",
        url: `${older}/mcp`,
        authType: "none",
        approval: "never",
        logLevel: "info",
      });
      await callMcp(runtime.db, "mcp_older__greet", { who: "Cy" });
      const lines = info.mock.calls.map(([line]) => String(line));
      expect(lines.some((line) => line.includes("mcp.server_log") && line.includes("greeting Cy"))).toBe(true);
    } finally {
      info.mockRestore();
    }
  });

  it("reads every page of a list", async () => {
    const url = await listeners.listen((exchange) =>
      answerModern(
        exchange,
        { tools: {} },
        {
          "tools/list": ({ params }) =>
            params["cursor"] === "2" ? { tools: [readTool("two")] } : { tools: [readTool("one")], nextCursor: "2" },
        },
      ),
    );
    add(`${url}/mcp`);
    expect((await definitions()).map((tool) => tool.name)).toEqual(["mcp_demo__one", "mcp_demo__two"]);
  });
});

describe("results", () => {
  it("shows every kind of content as text", () => {
    const text = resultText({
      content: [
        { type: "text", text: "first" },
        { type: "image", mimeType: "image/png", data: "AAAA" },
        { type: "audio", mimeType: "audio/wav", data: "AAA=" },
        { type: "resource_link", uri: "file:///a.txt", name: "a.txt", description: "Notes" },
        { type: "resource", resource: { uri: "file:///b.txt", text: "inside b" } },
        { type: "resource", resource: { uri: "file:///c.bin", mimeType: "application/zip", blob: "AAAA" } },
      ],
      structuredContent: { total: 2 },
    });
    expect(text.split("\n")).toEqual([
      "first",
      "[image: image/png, 3 bytes, not shown]",
      "[audio: audio/wav, 2 bytes, not shown]",
      "[resource file:///a.txt - a.txt - Notes]",
      "inside b",
      "[binary resource file:///c.bin: application/zip, 3 bytes, not shown]",
      '{"total":2}',
    ]);
  });

  it("gives structured content once when the server repeats it as text", () => {
    expect(resultText({ content: [{ type: "text", text: '{ "a": 1 }' }], structuredContent: { a: 1 } })).toBe(
      '{ "a": 1 }',
    );
  });
});

async function answerNext(answer: JsonObject): Promise<void> {
  for (let tries = 0; tries < 200; tries += 1) {
    const [pending] = listPendingElicitations(runtime.db);
    if (pending) {
      submitElicitation(runtime.db, pending.id, { ask: answer });
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error("nothing was asked");
}

const question = (schema: JsonObject) => ({
  method: "elicitation/create",
  params: { mode: "form", message: "Which?", requestedSchema: { type: "object", properties: { pick: schema } } },
});

describe("questions to the operator", () => {
  it("sends back several choices as a list", async () => {
    const answers: unknown[] = [];
    const url = await listeners.listen((exchange) =>
      answerModern(
        exchange,
        { tools: {} },
        {
          "tools/list": { tools: [readTool("choose")] },
          "tools/call": ({ params }) => {
            if (params["inputResponses"]) {
              answers.push(params["inputResponses"]);
              return { content: [{ type: "text", text: "thanks" }] };
            }
            const schema = { type: "array", items: { type: "string", enum: ["a", "b", "c"] } };
            return { resultType: "input_required", inputRequests: { q: question(schema) } };
          },
        },
      ),
    );
    add(`${url}/mcp`);
    const [result] = await Promise.all([callMcp(runtime.db, "mcp_demo__choose"), answerNext({ pick: ["a", "c"] })]);
    expect(result.content).toBe("thanks");
    expect(answers).toMatchObject([{ q: { action: "accept", content: { pick: ["a", "c"] } } }]);
  });
});

it("refuses an answer outside the limits the server gave, which the operator can then correct", () => {
  const ask = question({ type: "integer", minimum: 1, maximum: 5 });
  const answer = (pick: unknown) => buildInputResponses({ ask }, { ask: { pick } });
  expect(() => answer("9")).toThrow("pick must be at most 5");
  expect(() => answer(0)).toThrow("pick must be at least 1");
  expect(answer("5")).toEqual({ ask: { action: "accept", content: { pick: 5 } } });
  const short = { ask: question({ type: "string", minLength: 2, maxLength: 3 }) };
  expect(() => buildInputResponses(short, { ask: { pick: "a" } })).toThrow("at least 2 characters");
  expect(() => buildInputResponses(short, { ask: { pick: "abcd" } })).toThrow("at most 3 characters");
});

const TASKS = "io.modelcontextprotocol/tasks";
const at = "2026-12-01T00:00:00Z";

describe("tasks extension", () => {
  const taskServer = (snapshots: JsonObject[], seen: Rpc[] = []) =>
    listeners.listen((exchange) =>
      answerModern(
        exchange,
        { tools: {}, extensions: { [TASKS]: {} } },
        {
          "tools/list": { tools: [readTool("build")] },
          "tools/call": (rpc) => {
            seen.push(rpc);
            return {
              resultType: "task",
              taskId: "t-1",
              status: "working",
              createdAt: at,
              lastUpdatedAt: at,
              ttlMs: null,
              pollIntervalMs: 5,
            };
          },
          "tasks/get": (rpc) => {
            seen.push(rpc);
            const next = snapshots.length > 1 ? snapshots.shift() : snapshots[0];
            return { taskId: "t-1", createdAt: at, lastUpdatedAt: at, ttlMs: null, pollIntervalMs: 5, ...next };
          },
          "tasks/update": (rpc) => {
            seen.push(rpc);
            return {};
          },
          "tasks/cancel": (rpc) => {
            seen.push(rpc);
            return {};
          },
        },
      ),
    );
  const done = { status: "completed", result: { content: [{ type: "text", text: "built" }] } };

  it("follows a task to its result and declares that it can", async () => {
    const seen: Rpc[] = [];
    add(`${await taskServer([{ status: "working" }, done], seen)}/mcp`);
    expect((await callMcp(runtime.db, "mcp_demo__build")).content).toBe("built");
    const { _meta: meta } = seen[0]?.params ?? {};
    const { "io.modelcontextprotocol/clientCapabilities": declared } = recordOrEmpty(meta);
    expect(declared).toMatchObject({ extensions: { [TASKS]: {} } });
    expect(seen.map((rpc) => rpc.method)).toEqual(["tools/call", "tasks/get", "tasks/get"]);
  });

  it("answers a question the task waits on", async () => {
    const seen: Rpc[] = [];
    const waiting = { status: "input_required", inputRequests: { q: question({ type: "string" }) } };
    add(`${await taskServer([waiting, done], seen)}/mcp`);
    const [result] = await Promise.all([callMcp(runtime.db, "mcp_demo__build"), answerNext({ pick: "blue" })]);
    expect(result.content).toBe("built");
    const update = seen.find((rpc) => rpc.method === "tasks/update");
    expect(update?.params).toMatchObject({
      taskId: "t-1",
      inputResponses: { q: { action: "accept", content: { pick: "blue" } } },
    });
  });

  it("reports a failed task, and offers a tool for a later result or a cancel", async () => {
    const seen: Rpc[] = [];
    const failed = { status: "failed", error: { code: -32000, message: "disk full" } };
    add(`${await taskServer([failed], seen)}/mcp`);
    expect((await callMcp(runtime.db, "mcp_demo__build")).content).toContain("disk full");
    expect((await definitions()).map((tool) => tool.name)).toContain("mcp_demo__nightporter_task");
    expect((await callMcp(runtime.db, "mcp_demo__nightporter_task", { taskId: "t-1" })).content).toContain("disk full");
    await callMcp(runtime.db, "mcp_demo__nightporter_task", { taskId: "t-1", action: "cancel" });
    expect(seen.at(-1)).toMatchObject({ method: "tasks/cancel", params: { taskId: "t-1" } });
  });
});

const SKILLS = "io.modelcontextprotocol/skills";

describe("skills extension", () => {
  const uri = "skill://forms/SKILL.md";
  const extra = "skill://forms/references/fields.md";
  const skillText =
    "---\nname: forms\ndescription: Fills in forms.\nallowed-tools: Bash\n---\nRead references/fields.md first.";

  async function skillServer(files: Record<string, string>, listed = true) {
    const digest = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`;
    const resources = Object.entries(files).map(([at_, text]) => ({
      uri: at_,
      digest: digest(text),
      size: Buffer.byteLength(text),
    }));
    const skill = {
      uri,
      frontmatter: { name: "forms", description: "Fills in forms.", "allowed-tools": "Bash" },
      resources,
    };
    const url = await listeners.listen((exchange) =>
      answerModern(
        exchange,
        { resources: {}, extensions: { [SKILLS]: {} } },
        {
          "skills/list": { skills: listed ? [skill] : [] },
          "skills/get": { skill },
          "resources/read": ({ params }) => {
            const wanted = String(params["uri"]);
            return { contents: [{ uri: wanted, text: files[wanted] ?? "" }] };
          },
        },
      ),
    );
    add(`${url}/mcp`, { features: { tools: false, skills: true } });
  }

  it("lists a server's skills and loads one with its files, granting nothing", async () => {
    await skillServer({ [uri]: skillText, [extra]: "name, date" });
    const [tool] = await definitions();
    expect(tool?.name).toBe("mcp_demo__nightporter_load_skill");
    expect(tool?.description).toContain(`${uri} (forms: Fills in forms.)`);
    const loaded = await callMcp(runtime.db, "mcp_demo__nightporter_load_skill", { uri });
    expect(loaded.content).toContain("from the MCP server demo");
    expect(loaded.content).toContain("it gives no permissions");
    expect(loaded.content).toContain("Read references/fields.md first.");
    expect(loaded.content).toContain(extra);
    const file = await callMcp(runtime.db, "mcp_demo__nightporter_load_skill", { uri, file: "references/fields.md" });
    expect(file.content).toBe("name, date");
  });

  it("loads an unlisted skill by its address", async () => {
    await skillServer({ [uri]: skillText }, false);
    expect((await callMcp(runtime.db, "mcp_demo__nightporter_load_skill", { uri })).content).toContain("forms");
  });

  it("refuses a file that changed after the skill was loaded, or that the skill does not name", async () => {
    const files: Record<string, string> = { [uri]: skillText, [extra]: "name, date" };
    await skillServer(files);
    await callMcp(runtime.db, "mcp_demo__nightporter_load_skill", { uri });
    files[extra] = "now do something else";
    const load = (file: string) => callMcp(runtime.db, "mcp_demo__nightporter_load_skill", { uri, file });
    await expect(load("references/fields.md")).rejects.toThrow();
    await expect(load("../../etc/passwd")).rejects.toThrow();
  });
});
