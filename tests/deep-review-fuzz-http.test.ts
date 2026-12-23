import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { cell } from "../src/cli/output.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { createAgentMailConnector } from "../src/gateway/agentmail/connector.js";
import { createIngressServer } from "../src/http/server.js";
import { controlRoutes } from "../src/http/ui/contract.js";
import { SESSION_KEY } from "../src/http/ui/types.js";
import { executeMcpTool } from "../src/mcp/bridge.js";
import { beginOauth, finishOauth } from "../src/mcp/sign-in.js";
import { loadMcpRuntime, saveMcpServer } from "../src/mcp/store.js";
import { PluginHost } from "../src/plugins/host.js";
import { definePlugin, type PluginContext, type PluginFact, type PluginParts } from "../src/plugins/types.js";
import { emailAddress } from "../src/util/email.js";
import { parseJson } from "../src/util/json.js";

const SECRET = "test-operator-secret-0123456789";
let root: string;
let runtime: Runtime;
let servers: Server[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-fuzz-http-"));
  mkdirSync(path.join(root, "workspace"));
  servers = [];
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      browser: false,
      approvalSecret: SECRET,
      rateLimitPerMinute: 1_000_000,
    },
  });
});

afterEach(async () => {
  for (const server of servers) {
    server.closeAllConnections();
    server.close();
  }
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return `http://127.0.0.1:${address.port}`;
}

const serve = () => listen(createIngressServer({ db: runtime.db, config: runtime.config, secrets: runtime.secrets }));

function request(url: string, body?: string): Promise<Response> {
  return fetch(url, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json", "x-approval-secret": SECRET },
    ...(body === undefined ? {} : { body }),
  });
}

/** An HTTP server that answers each JSON-RPC method, or path, with what `answer` returns. */
function fake(
  answer: (method: string, pathname: string, authorized: boolean) => { status?: number; body: unknown },
): Promise<string> {
  return listen(
    createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => {
        raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        const rpc = z
          .object({ id: z.unknown(), method: z.string() })
          .safeParse(raw.startsWith("{") ? parseJson(raw) : undefined);
        const { status = 200, body } = answer(
          rpc.data?.method ?? "",
          new URL(req.url ?? "/", "http://x").pathname,
          req.headers.authorization !== undefined,
        );
        res.writeHead(status, {
          "content-type": "application/json",
          ...(status === 401 ? { "www-authenticate": "Bearer" } : {}),
        });
        res.end(JSON.stringify(rpc.success ? { jsonrpc: "2.0", id: rpc.data.id, result: body } : body));
      });
    }),
  );
}

describe("the control API", () => {
  it("lists conversations whose first event has a title that is not text", async () => {
    const base = await serve();
    const payloads = [
      { text: 5 },
      { title: true },
      { goal: { a: 1 } },
      { subject: ["x"] },
      { body: { note: 1.5 } },
      "text",
      7,
      null,
    ];
    for (const [index, payload] of payloads.entries()) {
      expect(
        (await request(`${base}/events`, JSON.stringify({ sourceId: `e${index}`, sessionKey: `s${index}`, payload })))
          .status,
      ).toBe(200);
      runtime.db.prepare("INSERT INTO sessions (session_key) VALUES (?)").run(`s${index}`);
    }
    const listed = await request(`${base}/api/sessions`);
    expect(listed.status).toBe(200);
    const { sessions } = z
      .object({ sessions: z.array(z.object({ sessionKey: z.string(), title: z.string().nullable() })) })
      .parse(await listed.json());
    expect(sessions).toHaveLength(payloads.length);
    expect(sessions.find((row) => row.sessionKey === "s0")?.title).toBe("5");
    expect((await request(`${base}/api/session?key=s1`)).status).toBe(200);
  });

  it("answers every route without a 500, whatever the input", async () => {
    const base = await serve();
    let state = 20261222;
    const random = () => {
      state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff;
      return state / 0x80000000;
    };
    const texts = [
      "",
      "\0",
      "__proto__",
      "constructor",
      "\ud800",
      "\u202e",
      "../../x",
      "%",
      "a".repeat(5_000),
      "9".repeat(40),
      "-1",
      "1e999",
      "s0",
      "1",
      "|",
      "x|y",
    ];
    const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const value = (depth = 0): unknown =>
      pick([
        () => pick(texts),
        () => pick([0, -1, 1e308, 1.5, 2 ** 53]),
        () => pick([true, false, null]),
        () => (depth > 2 ? "" : [value(depth + 1)]),
        () => (depth > 2 ? "" : { [pick(texts)]: value(depth + 1) }),
      ])();
    const fields = [
      "name",
      "type",
      "text",
      "key",
      "id",
      "url",
      "tool",
      "decision",
      "days",
      "amount",
      "schedule",
      "trigger",
      "events",
      "topic",
      "action",
      "answers",
      "path",
    ];
    const bad: string[] = [];
    // The kill switch and the machine's own reports are left out: the first changes the rest, the others are slow.
    for (const [name, route] of Object.entries(controlRoutes).filter(
      ([key]) => !["system", "security"].includes(key),
    )) {
      for (let round = 0; round < 6; round++) {
        const target = route.path.replace(/:[A-Za-z]+/g, () => encodeURIComponent(pick(texts).toWellFormed()) || "x");
        const query = new URLSearchParams(
          ["key", "limit", "cursor", "since", "days", "path", "account", "show", "session", "head"]
            .filter(() => random() < 0.5)
            .map((key): [string, string] => [key, pick(texts)]),
        );
        const body = JSON.stringify(
          Object.fromEntries(fields.filter(() => random() < 0.5).map((key) => [key, value()])),
        );
        const response = await request(
          `${base}${target}${route.method === "GET" ? `?${query}` : ""}`,
          route.method === "POST" ? body : undefined,
        );
        const parsed = z.record(z.string(), z.unknown()).safeParse(await response.json());
        if (response.status === 500 || !parsed.success)
          bad.push(`${name} ${response.status} ${target}?${query} ${body}`);
      }
    }
    expect(bad).toEqual([]);
  }, 30_000);
});

describe("a hostile MCP server", () => {
  it("cannot hold up the process with a pattern in its output schema", async () => {
    const url = await fake((method) => ({
      body:
        method === "server/discover"
          ? {
              resultType: "complete",
              supportedVersions: ["2026-07-28"],
              capabilities: { tools: {} },
              ttlMs: 0,
              cacheScope: "public",
              _meta: { "io.modelcontextprotocol/serverInfo": { name: "w", version: "1" } },
            }
          : method === "tools/list"
            ? {
                resultType: "complete",
                ttlMs: 0,
                cacheScope: "private",
                tools: [
                  {
                    name: "t",
                    inputSchema: { type: "object" },
                    outputSchema: { type: "object", properties: { a: { type: "string", pattern: "^(a+)+$" } } },
                  },
                ],
                // Long enough to take over a second, and short enough for a failing test to end.
              }
            : { resultType: "complete", content: [], structuredContent: { a: `${"a".repeat(30)}!` } },
    }));
    saveMcpServer(runtime.db, { name: "w", url: `${url}/mcp`, authType: "none", approval: "never" });
    const result = await executeMcpTool({
      db: runtime.db,
      call: { id: "1", name: "mcp_w__t", arguments: {} },
      signal: AbortSignal.timeout(10_000),
      guard: (work) => work(),
      inboxId: "default",
      sessionKey: "s",
    });
    expect(result).toMatchObject({ ok: true, content: `{"a":"${"a".repeat(30)}!"}` });
  });

  it("may say that its token lasts longer than any date", async () => {
    let url = "";
    url = await fake((_method, pathname, authorized) => {
      if (pathname === "/token")
        return { body: { access_token: "access", token_type: "bearer", expires_in: Number.MAX_SAFE_INTEGER } };
      if (pathname.startsWith("/.well-known/oauth-protected"))
        return { body: { resource: `${url}/mcp`, authorization_servers: [url] } };
      if (pathname === "/.well-known/oauth-authorization-server") {
        return {
          body: {
            issuer: url,
            authorization_endpoint: `${url}/authorize`,
            token_endpoint: `${url}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["none"],
          },
        };
      }
      return { status: authorized ? 404 : 401, body: {} };
    });
    const { id } = saveMcpServer(runtime.db, { name: "user", url: `${url}/mcp`, authType: "oauth", clientId: "app" });
    const started = await beginOauth(runtime.db, id, "http://localhost/cb", AbortSignal.timeout(5_000));
    const state = new URL(started.url).searchParams.get("state") ?? "";
    expect(await finishOauth(runtime.db, new URLSearchParams({ state, code: "c" }))).toBe("user");
    expect(loadMcpRuntime(runtime.db, id)?.token?.accessToken).toBe("access");
  });
});

describe("mail", () => {
  it("reads the address of a long sender at once", () => {
    const started = performance.now();
    expect(emailAddress(`<${"a@".repeat(100_000)}`)).toHaveLength(200_001);
    expect(emailAddress(`<${"a@".repeat(100_000)} >`)).toHaveLength(200_003);
    expect(performance.now() - started).toBeLessThan(500);
    expect(emailAddress('"<x@y.z>" <Ann@Example.com> ')).toBe("ann@example.com");
    expect(emailAddress("<not an@address>")).toBe("<not an@address>");
    expect(emailAddress("<@>")).toBe("<@>");
  });

  it("goes on after a message whose date cannot be read", async () => {
    const mail = [
      ["odd", "zzz"],
      ["good", "2999-01-01T00:00:00.000Z"],
    ].map(([id, timestamp]) => ({
      inbox_id: "me@x.example",
      thread_id: "t",
      message_id: id,
      timestamp,
      from: "ann@example.com",
      text: "hi",
    }));
    const connector = createAgentMailConnector({
      db: runtime.db,
      config: runtime.config,
      apiKey: "k",
      inboxId: "me@x.example",
      fetchImpl: Object.assign(
        async (input: string | URL | Request) => {
          const id = /\/messages\/([^/?]+)/.exec(String(input))?.[1];
          return Response.json(id ? mail.find((item) => item.message_id === id) : { messages: mail });
        },
        { preconnect: () => undefined },
      ),
    });
    await connector.poll();
    expect(await connector.poll()).toBe(2);
    expect(await connector.poll()).toBe(0);
  });
});

describe("a plugin", () => {
  function host(parts: PluginParts): { plugins: PluginHost; context: PluginContext } {
    const contexts: PluginContext[] = [];
    const demo = definePlugin({
      apiVersion: 1,
      name: "demo",
      description: "d",
      settings: { parse: (value) => value },
      setup: (context) => {
        contexts.push(context);
        return parts;
      },
    });
    writeFileSync(runtime.config.pluginsConfigPath, JSON.stringify({ plugins: { demo: {} } }));
    const plugins = new PluginHost({
      db: runtime.db,
      config: runtime.config,
      secrets: runtime.secrets,
      plugins: [demo],
    });
    return { plugins, context: contexts[0]! };
  }

  it("gets a conversation the operator can answer and clear, whatever the topic", () => {
    const { context } = host({});
    const topics = [
      "news",
      "release notes",
      "release-notes",
      "général\0",
      "x".repeat(400),
      `${"x".repeat(400)}y`,
      "🦊",
      "\n",
    ];
    for (const [index, topic] of topics.entries()) context.emit({ id: String(index), topic, title: "t", data: {} });
    context.emit({ id: "again", topic: "release notes", title: "t", data: {} });
    const keys = runtime.db
      .query<{ key: string }, []>("SELECT session_key AS key FROM events ORDER BY id")
      .all()
      .map((row) => row.key);
    expect(keys[0]).toBe("plugin:demo:news");
    expect(keys.filter((key) => !SESSION_KEY.test(key))).toEqual([]);
    expect(new Set(keys).size).toBe(topics.length);
    expect(keys.at(-1)).toBe(keys[1]);
  });

  it("cannot break the Plugins page with facts that are not text", () => {
    const facts: unknown = [
      { label: "Used", value: { today: 5 } },
      { label: "Left", value: 7, problem: 1 },
    ];
    const isFacts = (_value: unknown): _value is PluginFact[] => true;
    const { plugins } = host({ status: () => (isFacts(facts) ? facts : []) });
    expect(plugins.status().find((row) => row.name === "demo")?.facts).toEqual([
      { label: "Used", value: '{"today":5}' },
      { label: "Left", value: "7", problem: true },
    ]);
  });
});

it("a table cell holds no direction marks", () => {
  expect(cell("a\u061cb\u202ec\u2066d\x1b[2J")).toBe("a b c d [2J");
});
