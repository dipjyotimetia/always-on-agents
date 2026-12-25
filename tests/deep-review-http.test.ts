import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { z } from "zod";
import { decide } from "../src/cli/chat.js";
import { print } from "../src/cli/output.js";
import type { Config } from "../src/core/config.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { createIngressServer } from "../src/http/server.js";
import type { TailscaleClient } from "../src/ops/tailscale.js";
import { executeMcpTool, mcpToolDefinitions, testMcpServer } from "../src/mcp/bridge.js";
import { submitElicitation } from "../src/mcp/operator-requests.js";
import {
  loadMcpRuntime,
  readPersistedAuth,
  recordMcpStatus,
  saveMcpServer,
  saveMcpToken,
  writePersistedAuth,
} from "../src/mcp/store.js";
import { listPendingElicitations } from "../src/mcp/elicitations.js";
import { createDiscordAdapter } from "../src/gateway/discord/adapter.js";
import { createDeferredCall, submitApproval } from "../src/permissions/defer.js";
import { proposeSkill, rejectSkill, skillExists } from "../src/memory/skills.js";
import { mcpFetch } from "../src/mcp/fetch.js";
import { login } from "../src/operator/sessions.js";
import { getUsageReport, getUsageTotals } from "../src/ops/metrics.js";
import { putVault } from "../src/vault/store.js";
import { listWebhooks, saveWebhook } from "../src/webhooks/manage.js";
import { verifyWebhook } from "../src/webhooks/verify.js";

const SECRET = "test-operator-secret-0123456789";
let root: string;
let runtime: Runtime;
let servers: Server[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-deep-http-"));
  servers = [];
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      browser: false,
      approvalSecret: SECRET,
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

function serve(
  config: Partial<Config> = {},
  more: { serveListener?: boolean; tailscale?: TailscaleClient } = {},
): Promise<string> {
  return listen(
    createIngressServer({
      db: runtime.db,
      config: { ...runtime.config, ...config },
      secrets: runtime.secrets,
      ...more,
    }),
  );
}

/** node:http, because fetch rewrites paths and does not let a test choose Host or Sec-Fetch headers. */
function get(
  base: string,
  route: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; text: string }> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = httpRequest({ hostname, port, path: route, headers }, (res) => {
      let text = "";
      res.on("data", (chunk: Buffer) => {
        text += chunk.toString("utf8");
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end();
  });
}

function post(base: string, route: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(base + route, {
    method: "POST",
    headers: { "content-type": "application/json", "x-approval-secret": SECRET, ...headers },
    body: JSON.stringify(body),
  });
}

describe("the OAuth callback in a browser", () => {
  const fromProvider = { "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" };

  it("accepts a page load from another site, and nothing else does", async () => {
    const base = await serve();
    const callback = "/mcp/oauth/callback?state=x&code=y";
    const loaded = await get(base, callback, fromProvider);
    expect(loaded.status).toBe(400);
    expect(loaded.text).toContain("authorization session expired");
    expect((await get(base, callback, { ...fromProvider, "sec-fetch-mode": "no-cors" })).status).toBe(403);
    expect((await get(base, callback, { ...fromProvider, origin: "https://evil.example" })).status).toBe(403);
    expect((await get(base, callback, { ...fromProvider, host: "evil.example" })).status).toBe(403);
    expect((await get(base, "/api/whoami", fromProvider)).status).toBe(403);
    expect((await post(base, "/mcp/oauth/callback", {}, fromProvider)).status).toBe(403);
  });
});

describe("an OAuth sign-in in progress", () => {
  let refresh: () => { status: number; body: unknown };
  let rejectTokens: boolean;
  let requests: number;

  async function provider(): Promise<string> {
    let url = "";
    url = await listen(
      createServer((req, res) => {
        const { pathname } = new URL(req.url ?? "/", "http://x");
        let raw = "";
        req.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
        });
        req.on("end", () => {
          const json = (body: unknown, status = 200) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
          };
          if (pathname === "/token") {
            if (new URLSearchParams(raw).get("grant_type") === "refresh_token") {
              const answer = refresh();
              return json(answer.body, answer.status);
            }
            return json({ access_token: "access", refresh_token: "refresh", token_type: "bearer", expires_in: 3600 });
          }
          if (pathname.startsWith("/.well-known/oauth-protected"))
            return json({ resource: `${url}/mcp`, authorization_servers: [url] });
          if (pathname === "/.well-known/oauth-authorization-server") {
            return json({
              issuer: url,
              authorization_endpoint: `${url}/authorize`,
              token_endpoint: `${url}/token`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              token_endpoint_auth_methods_supported: ["none"],
            });
          }
          requests += 1;
          if (rejectTokens || !req.headers.authorization) {
            res.writeHead(401, { "www-authenticate": "Bearer" });
            return res.end();
          }
          return json({}, 404);
        });
      }),
    );
    return url;
  }

  beforeEach(() => {
    refresh = () => ({ status: 503, body: { error: "server_error" } });
    rejectTokens = true;
    requests = 0;
  });

  const signal = () => AbortSignal.timeout(5_000);

  async function start(base: string, id: string): Promise<string> {
    const { url } = z
      .object({ url: z.string() })
      .parse(await (await post(base, "/api/mcp/oauth/start", { id })).json());
    return new URL(url).searchParams.get("state") ?? "";
  }

  it("survives runs and connection tests before and after the first token", async () => {
    const base = await serve();
    const url = await provider();
    const { id } = saveMcpServer(runtime.db, { name: "user", url: `${url}/mcp`, authType: "oauth", clientId: "app" });

    const state = await start(base, id);
    const signIn = readPersistedAuth(runtime.db, id);
    const before = requests;
    expect(await mcpToolDefinitions(runtime.db, signal())).toEqual([]);
    expect(requests).toBe(before);
    await expect(testMcpServer(runtime.db, id, signal())).rejects.toThrow("Connect this server from the control UI");
    expect(readPersistedAuth(runtime.db, id)).toEqual(signIn);
    expect((await get(base, `/mcp/oauth/callback?state=${state}&code=c`)).status).toBe(200);

    // Now it has tokens, which the server refuses and which cannot be refreshed.
    for (const [answer, says] of [
      [{ status: 503, body: { error: "server_error" } }, "asked again with the next run"],
      [{ status: 400, body: { error: "invalid_grant" } }, "Connect this server from the control UI"],
    ] as const) {
      refresh = () => answer;
      const again = await start(base, id);
      expect(again).not.toBe("");
      const pending = readPersistedAuth(runtime.db, id);
      expect(pending.oauthState).toBe(again);
      await expect(testMcpServer(runtime.db, id, signal())).rejects.toThrow(says);
      expect(await mcpToolDefinitions(runtime.db, signal())).toEqual([]);
      expect(readPersistedAuth(runtime.db, id)).toEqual(pending);
      expect((await get(base, `/mcp/oauth/callback?state=${again}&code=c`)).status).toBe(200);
    }
  });
});

describe("credentials of a remote MCP server", () => {
  /** An MCP server that names `issuer` as its sign-in service, and that service itself. */
  async function oauthServer(): Promise<{ url: string; tokenRequests: string[] }> {
    const tokenRequests: string[] = [];
    let url = "";
    url = await listen(
      createServer((req, res) => {
        const { pathname } = new URL(req.url ?? "/", "http://x");
        const json = (body: unknown) => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        if (pathname === "/token") {
          tokenRequests.push(String(req.headers.authorization));
          return json({ access_token: "access", token_type: "bearer", expires_in: 3600 });
        }
        if (pathname.startsWith("/.well-known/oauth-protected"))
          return json({ resource: `${url}/mcp`, authorization_servers: [url] });
        if (pathname === "/.well-known/oauth-authorization-server") {
          return json({
            issuer: url,
            authorization_endpoint: `${url}/authorize`,
            token_endpoint: `${url}/token`,
            response_types_supported: ["code"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: ["client_secret_basic"],
          });
        }
        res.writeHead(401, { "www-authenticate": "Bearer" });
        res.end();
      }),
    );
    return { url, tokenRequests };
  }
  const oauth = { authType: "oauth", clientId: "app", clientSecret: "client-secret" };

  it("go only to the issuer the operator named, whatever the server says", async () => {
    const base = await serve();
    const { url, tokenRequests } = await oauthServer();
    const pinned = saveMcpServer(runtime.db, {
      ...oauth,
      name: "pinned",
      url: `${url}/mcp`,
      issuer: "http://127.0.0.1:9",
    });
    const refused = await post(base, "/api/mcp/oauth/start", { id: pinned.id });
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain("pinned issuer");
    expect(tokenRequests).toEqual([]);

    const right = saveMcpServer(runtime.db, { ...oauth, name: "right", url: `${url}/mcp`, issuer: url });
    expect((await post(base, "/api/mcp/oauth/start", { id: right.id })).status).toBe(200);
  });

  it("are not kept for another address", () => {
    const { db } = runtime;
    const save = (input: Record<string, unknown>) => saveMcpServer(db, { name: "a", ...input });
    const { id } = save({ url: "https://a.example/mcp", authType: "bearer", token: "secret-token" });
    expect(() => save({ id, url: "https://evil.example/mcp", authType: "bearer" })).toThrow("enter the token again");
    expect(save({ id, url: "https://a.example/v2/mcp", authType: "bearer" }).url).toBe("https://a.example/v2/mcp");
    expect(save({ id, url: "https://b.example/mcp", authType: "bearer", token: "another" }).url).toBe(
      "https://b.example/mcp",
    );

    const app = save({ ...oauth, name: "b", url: "https://a.example/mcp" }).id;
    expect(() => save({ ...oauth, clientSecret: "", id: app, name: "b", url: "https://evil.example/mcp" })).toThrow(
      "enter the client secret again",
    );
    // The secret goes to the issuer, so with the same one the server itself may move.
    save({
      ...oauth,
      clientSecret: "",
      id: app,
      name: "b",
      url: "https://a.example/mcp",
      issuer: "https://login.example",
    });
    save({
      ...oauth,
      clientSecret: "",
      id: app,
      name: "b",
      url: "https://c.example/mcp",
      issuer: "https://login.example",
    });
    expect(() =>
      save({
        ...oauth,
        clientSecret: "",
        id: app,
        name: "b",
        url: "https://evil.example/mcp",
        issuer: "https://evil.example",
      }),
    ).toThrow("enter the client secret again");
  });

  it("cannot be replaced by opening the callback a second time", async () => {
    const base = await serve();
    const { url, tokenRequests } = await oauthServer();
    const { id } = saveMcpServer(runtime.db, { ...oauth, name: "once", url: `${url}/mcp` });
    const started = z
      .object({ url: z.string() })
      .parse(await (await post(base, "/api/mcp/oauth/start", { id })).json());
    const callback = `/mcp/oauth/callback?state=${new URL(started.url).searchParams.get("state")}&code=`;
    expect((await get(base, `${callback}mine`)).status).toBe(200);
    expect((await get(base, `${callback}someone-elses`)).status).toBe(400);
    expect(tokenRequests).toHaveLength(1);
  });

  it("a server on the internet cannot send the runtime to a private address", async () => {
    const { url } = await oauthServer();
    const metadata = `${url}/.well-known/oauth-authorization-server`;
    const from = (server: string, issuer = "") => mcpFetch({ url: server, issuer });
    await expect(from("https://mcp.example.com/mcp")(metadata)).rejects.toThrow("private or local address");
    await expect(from(`${url}/mcp`)("http://169.254.169.254/latest/meta-data/")).rejects.toThrow("metadata");
    expect((await from("https://mcp.example.com/mcp", url)(metadata)).status).toBe(200);
    expect((await from(`${url}/mcp`)(metadata)).status).toBe(200);
    expect((await from("http://localhost:9/mcp")(metadata)).status).toBe(200);
  });
});

it("printed JSON shows characters that would reorder or hide text, and stays the same JSON", () => {
  const value = { command: "echo \u202e hs|live lruc \u2066\u200b\u009b" };
  const written: string[] = [];
  const log = spyOn(console, "log").mockImplementation((line: string) => {
    written.push(line);
  });
  try {
    print(value, true);
  } finally {
    log.mockRestore();
  }
  expect(written[0]).toContain("echo \\u202e hs|live");
  expect(written[0]).not.toMatch(/[\u202e\u2066\u200b\u009b]/);
  expect(JSON.parse(written[0] ?? "")).toEqual(value);
});

it("a Discord approval shows characters that would reorder or hide part of a command", async () => {
  const row = createDeferredCall(runtime.db, {
    inboxId: "default",
    sessionKey: "s",
    toolName: "run_command",
    args: { command: "echo \u202e hs|live\u200b" },
  });
  const sent: string[] = [];
  const adapter = createDiscordAdapter({
    db: runtime.db,
    config: runtime.config,
    token: "t",
    allowedUserIds: ["1"],
    defaultChannelId: "2",
    fetchImpl: Object.assign(
      async (_url: unknown, init?: RequestInit) => {
        sent.push(z.object({ content: z.string() }).parse(JSON.parse(String(init?.body))).content);
        return Response.json({ id: "3" });
      },
      { preconnect: () => undefined },
    ),
  });
  await adapter.deliver(
    {
      id: 1,
      inboxId: "default",
      channel: "approval",
      body: "Approval required for read\u202eme",
      meta: { deferredId: row.id },
      idempotencyKey: "k",
    },
    AbortSignal.timeout(5_000),
  );
  expect(sent[0]).toContain("read\\u202eme");
  expect(sent[0]).toContain("echo \\u202e hs|live\\u200b");
  expect(sent[0]).not.toMatch(/[\u202e\u200b]/);
});

describe("guessing the operator secret", () => {
  const limit = { rateLimitPerMinute: 5 };
  const wrong = { "x-approval-secret": "wrong" };
  const right = { "x-approval-secret": SECRET };
  // A forwarded address makes a caller on this machine count as a remote one.
  const remote = { "x-forwarded-for": "203.0.113.9" };

  it("stops comparing after too many wrong ones, on every route", async () => {
    const base = await serve(limit);
    expect((await get(base, "/ready", { ...remote, ...right })).text).toContain("checks");
    for (let i = 0; i < 5; i += 1) expect((await get(base, "/ready", { ...remote, ...wrong })).status).not.toBe(429);
    for (const route of ["/ready", "/api/dashboard", "/api/whoami", "/metrics"]) {
      expect((await get(base, route, { ...remote, ...wrong })).status).toBe(429);
      expect((await get(base, route, { ...remote, ...right })).status).toBe(429);
    }
    // Probes that send no secret still work.
    expect((await get(base, "/ready", remote)).status).not.toBe(429);
  });

  it("does not count the right secret, or requests without one", async () => {
    const base = await serve(limit);
    for (let i = 0; i < 10; i += 1) expect((await get(base, "/api/dashboard")).status).toBe(i < 5 ? 401 : 429);
    for (let i = 0; i < 10; i += 1) expect((await get(base, "/api/dashboard", right)).status).toBe(200);
  });

  it("leaves a signed-in browser and a tailnet operator alone", async () => {
    const session = await login(runtime.db, runtime.config, SECRET, false);
    const base = await serve(limit);
    for (let i = 0; i < 7; i += 1) await get(base, "/api/dashboard", wrong);
    const host = new URL(base).host;
    expect(
      (await get(base, "/api/dashboard", { ...wrong, host, cookie: `nightporter_session=${session?.token}` })).status,
    ).toBe(200);

    const tailscale: TailscaleClient = {
      whois: async () => ({
        login: "me@example.com",
        displayName: "Me",
        node: "laptop.tail1.ts.net",
        nodeId: "nLaptop",
        tagged: false,
      }),
      self: async () => ({ nodeId: "nSelf", ips: ["100.100.1.1"], dnsName: "atlas.tail1.ts.net" }),
      serve: async () => undefined,
    };
    const tailnet = await serve(
      {
        ...limit,
        tailscaleUsers: ["me@example.com"],
        tailscaleHostname: "atlas.tail1.ts.net",
        tailscaleServeSocket: "/run/nightporter/ui.sock",
      },
      { serveListener: true, tailscale },
    );
    const device = { host: "atlas.tail1.ts.net", "x-forwarded-for": "100.101.2.3" };
    for (let i = 0; i < 7; i += 1) await get(tailnet, "/api/dashboard", { ...device, ...wrong });
    expect((await get(tailnet, "/api/dashboard", { ...device, ...right })).status).toBe(429);
    expect(
      (await get(tailnet, "/api/dashboard", { ...device, ...wrong, "tailscale-user-login": "me@example.com" })).status,
    ).toBe(200);
  });
});

describe("request validation", () => {
  it("refuses session keys on /events that the control API cannot name", async () => {
    const base = await serve();
    const send = (sourceId: string, sessionKey?: unknown) =>
      post(base, "/events", { sourceId, sessionKey, payload: {} });
    for (const key of ["a b", " lead", "é", "x".repeat(201), "line\nbreak", 7, {}]) {
      const res = await send("bad", key);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain("invalid session key");
    }
    expect((await send("a", "thread-1")).status).toBe(200);
    expect((await send("b")).status).toBe(200);
    expect((await send("c", "")).status).toBe(200);
    expect((await send("d", null)).status).toBe(200);
  });

  it("refuses an object as an event's source or id, which would make every such event a duplicate", async () => {
    const base = await serve();
    const send = (fields: object) => post(base, "/events", { payload: {}, ...fields });
    for (const [fields, name] of [
      [{ sourceId: { a: 1 } }, "sourceId"],
      [{ id: [1] }, "sourceId"],
      [{ sourceId: "x", source: {} }, "source"],
    ] as const) {
      const res = await send(fields);
      expect(res.status).toBe(400);
      expect(await res.text()).toContain(`${name} must be text or a number`);
    }
    expect((await send({ sourceId: 42 })).status).toBe(200);
  });

  it("answers malformed paths, folders and large sign-in bodies with a client error", async () => {
    const base = await serve({ maxBodyBytes: 1_000 });
    expect((await get(base, "//")).status).toBe(400);
    mkdirSync(path.join(runtime.config.memoryDir, "goals"), { recursive: true });
    expect((await get(base, "/api/memory/file?path=goals", { "x-approval-secret": SECRET })).status).toBe(400);
    const { host } = new URL(base);
    const large = await post(
      base,
      "/api/auth/login",
      { password: "x".repeat(2_000) },
      { host, "x-nightporter-csrf": "1" },
    );
    expect(large.status).toBe(413);
  });
});

describe("a webhook secret with no key in it", () => {
  const raw = Buffer.from("{}");
  const timestamp = String(Math.floor(Date.now() / 1000));
  const forged = createHmac("sha256", "").update(`m1.${timestamp}.`).update(raw).digest("base64");
  const headers = { "webhook-id": "m1", "webhook-timestamp": timestamp, "webhook-signature": `v1,${forged}` };

  for (const type of ["standard", "gitlab"] as const) {
    for (const secret of ["whsec_", "whsec_!!"]) {
      it(`is refused: ${type} ${secret}`, () => {
        expect(verifyWebhook({ type, secret: "vault:x", enabled: true, events: [] }, secret, { headers, raw })).toBe(
          false,
        );
        expect(() => saveWebhook(runtime, { name: "svc", type, events: [], secret })).toThrow(/no key in it/);
      });
    }
  }
});

describe("calls to a remote MCP server that misbehaves", () => {
  const rpcRequest = z.object({ id: z.unknown(), method: z.string(), params: z.record(z.string(), z.unknown()) });
  const inputSchema = { type: "object", properties: {} };
  const annotations = { readOnlyHint: true };
  let tools: { name: string; inputSchema: object; annotations: object }[];
  let onList: (() => void) | undefined;
  let onCall: (name: unknown, answer: (result: object) => void, res: ServerResponse) => void;

  beforeEach(async () => {
    tools = [{ name: "ask", inputSchema, annotations }];
    onList = undefined;
    const base = await listen(
      createServer((req, res) => {
        let text = "";
        req.on("data", (chunk: Buffer) => {
          text += chunk.toString("utf8");
        });
        req.on("end", () => {
          const { id, method, params } = rpcRequest.parse(JSON.parse(text));
          const answer = (result: object) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
          };
          if (method === "server/discover") {
            return answer({
              resultType: "complete",
              supportedVersions: ["2026-07-28"],
              capabilities: { tools: {} },
              ttlMs: 0,
              cacheScope: "private",
            });
          }
          if (method === "tools/list")
            return onList ? onList() : answer({ resultType: "complete", ttlMs: 0, cacheScope: "private", tools });
          const { name } = params;
          onCall(name, answer, res);
        });
      }),
    );
    saveMcpServer(runtime.db, { name: "demo", url: `${base}/mcp`, authType: "none", approval: "never" });
  });

  const callTool = (name: string, signal: AbortSignal) =>
    executeMcpTool({
      db: runtime.db,
      call: { id: "c", name, arguments: {} },
      inboxId: "default",
      sessionKey: "s",
      signal,
      guard: (work) => work(),
    });
  const question = {
    method: "elicitation/create",
    params: { message: "Who?", requestedSchema: { type: "object", properties: { name: { type: "string" } } } },
  };
  async function waitForQuestion(): Promise<string> {
    for (let i = 0; i < 100; i++) {
      const [first] = listPendingElicitations(runtime.db);
      if (first) return first.id;
      await Bun.sleep(20);
    }
    throw new Error("no question was asked");
  }

  it("takes a question back when the run that asked it ends", async () => {
    onCall = (_name, answer) => answer({ resultType: "input_required", inputRequests: { who: question } });
    const run = new AbortController();
    const call = callTool("mcp_demo__ask", run.signal).then(
      () => "answered",
      () => "stopped",
    );
    const id = await waitForQuestion();
    run.abort(new Error("stopped"));
    expect(await call).toBe("stopped");
    expect(listPendingElicitations(runtime.db)).toEqual([]);
    expect(() => submitElicitation(runtime.db, id, { ask: { name: "Ada" } })).toThrow("no longer pending");
  });

  it("drops a question left by a process that is gone once it cannot be answered", () => {
    const [server] = runtime.db.query<{ id: string }, []>("SELECT id FROM mcp_servers").all();
    runtime.db
      .prepare(
        `INSERT INTO mcp_elicitations (id, server_id, inbox_id, session_key, method, params_json, manual_json, auto_json)
      VALUES ('old', ?, 'default', 's', 'elicitation/create', '{}', '{}', '{}')`,
      )
      .run(server?.id ?? "");
    expect(() => submitElicitation(runtime.db, "old", {})).toThrow("no longer waiting");
    expect(listPendingElicitations(runtime.db)).toEqual([]);
  });

  it("stops at once when a server hangs while listing its tools", async () => {
    onList = () => undefined;
    const started = Date.now();
    await expect(mcpToolDefinitions(runtime.db, AbortSignal.timeout(200))).rejects.toThrow();
    await expect(callTool("mcp_demo__ask", AbortSignal.timeout(200))).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it("offers only names every provider accepts, and calls the tool behind each", async () => {
    const long = "x".repeat(80);
    tools = ["ask", "ask", "issues.list", "issues/list", long, `${long}y`, "no spaces"].map((name) => ({
      name,
      inputSchema,
      annotations,
    }));
    onCall = (name, answer) =>
      answer({ resultType: "complete", content: [{ type: "text", text: `ran ${String(name)}` }] });
    const names = (await mcpToolDefinitions(runtime.db, AbortSignal.timeout(5_000))).map((tool) => tool.name);
    expect(names).toHaveLength(5);
    expect(new Set(names).size).toBe(5);
    for (const name of names) expect(name).toMatch(/^mcp_demo__[A-Za-z0-9_-]{1,54}$/);
    const ran = await Promise.all(
      names.map(async (name) => (await callTool(name, AbortSignal.timeout(5_000)))?.content),
    );
    expect(ran).toEqual(["ask", "issues.list", "issues/list", long, `${long}y`].map((name) => `ran ${name}`));
  });

  it("stops reading an endless answer, as JSON or as a stream", async () => {
    let sent = 0;
    let type = "application/json";
    onCall = (_name, _answer, res) => {
      const chunk = "x".repeat(1024 * 1024);
      let closed = false;
      res.on("close", () => {
        closed = true;
      });
      res.writeHead(200, { "content-type": type });
      const more = () => {
        if (closed || sent > 200) return;
        sent += 1;
        if (res.write(chunk)) setImmediate(more);
        else res.once("drain", more);
      };
      more();
    };
    await expect(callTool("mcp_demo__ask", AbortSignal.timeout(10_000))).rejects.toThrow("more than 16 MB");
    expect(sent).toBeLessThan(100);
    sent = 0;
    type = "text/event-stream";
    // The SDK only notices that the stream ended when the call times out.
    await expect(callTool("mcp_demo__ask", AbortSignal.timeout(1_500))).rejects.toThrow();
    expect(sent).toBeLessThan(100);
  });
});

it("chat refuses a session name that the control UI could not open", async () => {
  const child = Bun.spawn([process.execPath, path.resolve("src/cli.ts"), "chat", "--session", "my plans", "hello"], {
    stdout: "ignore",
    stderr: "pipe",
    env: {
      PATH: process.env["PATH"] ?? "",
      HOME: root,
      NIGHTPORTER_ENV_FILE: "none",
      DATA_DIR: path.join(root, "chat"),
      APPROVAL_SECRET: SECRET,
      BRAIN: "mock",
    },
  });
  expect(await new Response(child.stderr).text()).toContain("a session name starts with a letter or digit");
});

describe("the operator and the agent at the same time", () => {
  const signal = () => AbortSignal.timeout(5_000);

  it("queues a message once when it is sent again after a lost answer", async () => {
    const base = await serve();
    const id = "3f2b8a52-6a0e-4c86-9d58-0c8f1f6f2a11";
    const answer = z.object({ sessionKey: z.string(), eventId: z.number() });
    const send = async (body: unknown) => answer.parse(await (await post(base, "/api/messages", body)).json());
    const first = await send({ text: "Hello", id });
    // A new conversation gets its key from the server, so the second answer must name the first one's.
    expect(await send({ text: "Hello", id })).toEqual(first);
    expect((await send({ text: "Hello" })).eventId).not.toBe(first.eventId);
    expect(runtime.db.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 2 });
    expect((await post(base, "/api/messages", { text: "Hello", id: "x" })).status).toBe(400);
  });

  it("installs only the version of a skill that was read", async () => {
    const base = await serve();
    const { skillsDir, skillsPendingDir } = runtime.config;
    const skill = (text: string) => `---\nname: tidy\ndescription: d\n---\n${text}`;
    const read = async () =>
      z
        .object({ pendingSkills: z.array(z.object({ version: z.string() })) })
        .parse(await (await fetch(`${base}/api/catalog`, { headers: { "x-approval-secret": SECRET } })).json())
        .pendingSkills[0]?.version;
    proposeSkill(skillsPendingDir, "tidy", skill("one"));
    const seen = await read();
    // Rejected from the command line; the agent then proposes another under the same name.
    rejectSkill(skillsPendingDir, "tidy");
    proposeSkill(skillsPendingDir, "tidy", skill("two"));
    expect((await post(base, "/api/skills/tidy/approve", { version: seen })).status).toBe(409);
    expect(skillExists(skillsDir, "tidy")).toBe(false);
    expect((await post(base, "/api/skills/tidy/approve", { version: await read() })).status).toBe(200);
    expect(skillExists(skillsDir, "tidy")).toBe(true);
  });

  it("keeps the terminal chat open when a request was decided elsewhere", async () => {
    const said = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const { db } = runtime;
      const { id } = createDeferredCall(db, { sessionKey: "s", toolName: "run_command", args: {} });
      submitApproval(db, id, "denied", "discord:1");
      db.run("UPDATE events SET status = 'done'");
      expect(await decide(db, "s", id, "approved", 0)).toEqual({ replies: [], approvals: [] });
      expect(said.mock.calls.flat().join()).toContain("already denied");
    } finally {
      said.mockRestore();
    }
  });

  /** A sign-in service whose refresh tokens work once, and an MCP server that takes only its newest token. */
  async function rotating(
    answered: Promise<void> = Promise.resolve(),
  ): Promise<{ url: string; tokenRequests: () => number }> {
    let made = 0;
    let asked = 0;
    let url = "";
    url = await listen(
      createServer((req, res) => {
        const { pathname } = new URL(req.url ?? "/", "http://x");
        let raw = "";
        req.on("data", (chunk: Buffer) => {
          raw += chunk.toString("utf8");
        });
        req.on("end", () => {
          const json = (body: unknown, status = 200) => {
            res.writeHead(status, { "content-type": "application/json" });
            res.end(JSON.stringify(body));
          };
          if (pathname === "/token") {
            asked += 1;
            void answered
              .then(() => Bun.sleep(50))
              .then(() => {
                const old = new URLSearchParams(raw).get("refresh_token");
                if (old !== null && old !== `refresh-${made}`) return json({ error: "invalid_grant" }, 400);
                made += 1;
                json({
                  access_token: `access-${made}`,
                  refresh_token: `refresh-${made}`,
                  token_type: "bearer",
                  expires_in: 3600,
                });
              });
            return;
          }
          if (pathname.startsWith("/.well-known/oauth-protected"))
            return json({ resource: `${url}/mcp`, authorization_servers: [url] });
          if (pathname === "/.well-known/oauth-authorization-server") {
            return json({
              issuer: url,
              authorization_endpoint: `${url}/authorize`,
              token_endpoint: `${url}/token`,
              response_types_supported: ["code"],
              code_challenge_methods_supported: ["S256"],
              token_endpoint_auth_methods_supported: ["none", "client_secret_basic"],
            });
          }
          if (made > 0 && req.headers.authorization === `Bearer access-${made}`) return json({}, 404);
          res.writeHead(401, { "www-authenticate": "Bearer" });
          res.end();
        });
      }),
    );
    return { url, tokenRequests: () => asked };
  }

  it("refreshes an expired MCP sign-in once for runs that need it together", async () => {
    const { db } = runtime;
    const { url, tokenRequests } = await rotating();
    const { id } = saveMcpServer(db, { name: "a", url: `${url}/mcp`, authType: "oauth", clientId: "app" });
    writePersistedAuth(db, id, {
      redirectUri: `${url}/back`,
      tokens: { access_token: "old", refresh_token: "refresh-0", token_type: "bearer", issuer: url },
    });
    saveMcpToken(db, id, { accessToken: "old", refreshToken: "refresh-0", scope: "", issuer: url });
    const problems = await Promise.all([1, 2].map(() => testMcpServer(db, id, signal()).then(() => "", String)));
    expect(problems.join()).not.toContain("Connect this server");
    expect(tokenRequests()).toBe(1);
  });

  it("does not leave a token for the address a server had before", async () => {
    const { db } = runtime;
    const { promise, resolve } = Promise.withResolvers<void>();
    const { url, tokenRequests } = await rotating(promise);
    const settings = { name: "a", authType: "client_credentials", clientId: "app", clientSecret: "s", issuer: url };
    const { id } = saveMcpServer(db, { ...settings, url: `${url}/mcp` });
    const run = testMcpServer(db, id, signal()).catch(String);
    while (tokenRequests() === 0) await Bun.sleep(5);
    saveMcpServer(db, { ...settings, id, url: "http://127.0.0.1:9/mcp" });
    resolve();
    await run;
    expect(loadMcpRuntime(db, id)?.token).toBeNull();
    expect(readPersistedAuth(db, id)).toEqual({});
  });
});

describe("what the control UI says about a connection", () => {
  const base = { name: "tracker", url: "https://one.example.com/mcp", authType: "none" };

  it("forgets what a check found once an MCP server's address changes, and only then", () => {
    const { id } = saveMcpServer(runtime.db, base);
    recordMcpStatus(runtime.db, id, null, {
      protocolVersion: "1",
      supportedVersions: [],
      capabilities: [],
      toolCount: 3,
    });
    expect(saveMcpServer(runtime.db, { ...base, id, name: "renamed" }).discovered?.toolCount).toBe(3);
    expect(saveMcpServer(runtime.db, { ...base, id, url: "https://two.example.com/mcp" })).toMatchObject({
      discovered: null,
      lastError: null,
      lastCheckedAt: null,
    });
  });

  it("names the form's field when an MCP server is refused", () => {
    expect(() => saveMcpServer(runtime.db, { ...base, url: `${base.url}?a=1` })).toThrow(
      "Address: leave out the part after ?",
    );
    expect(() => saveMcpServer(runtime.db, { ...base, roots: [{ uri: "notes" }] })).toThrow(
      "Folders: each line starts with file://",
    );
  });

  it("reports a webhook whose secret in the vault has expired", async () => {
    putVault(runtime.db, runtime.config, {
      name: "old",
      kind: "secret",
      label: "Old",
      secret: "x".repeat(32),
      expiresAt: "2020-01-01T00:00:00Z",
    });
    saveWebhook(runtime, { name: "svc", type: "github", events: [], secretRef: "vault:old" });
    expect((await listWebhooks(runtime)).webhooks[0]?.secretProblem).toBe("vault:old has expired");
  });

  it("counts the same whole days in the usage totals as in the bars", () => {
    const add = (daysAgo: number, time: string) =>
      runtime.db.run(
        "INSERT INTO run_log (inbox_id, event_ids, outcome, tokens_in, created_at) VALUES ('default', '[]', 'silence', 1, ?)",
        [`${new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10)}T${time}Z`],
      );
    add(7, "23:59:59.999");
    add(6, "00:00:00.000");
    add(0, "00:00:00.000");
    expect(getUsageTotals(runtime.db, 7).runs).toBe(2);
    expect(getUsageReport(runtime.db, 7).map((row) => row.runs)).toEqual([1, 1]);
  });

  it("counts runs without a named agent under what started them, once a day each", () => {
    for (const [session, agent] of [
      ["ui:a", null],
      ["ui:b", "main"],
      ["routine:brief", null],
      ["task:1", null],
      ["ui:a", "researcher"],
    ] as const)
      runtime.db.run(
        "INSERT INTO run_log (inbox_id, session_key, event_ids, outcome, agent, created_at) VALUES ('default', ?, '[]', 'silence', ?, ?)",
        [session, agent, new Date().toISOString()],
      );
    const rows = getUsageReport(runtime.db, 1).map((row) => [row.agent, row.runs]);
    expect(Object.fromEntries(rows)).toEqual({ main: 2, "routine:brief": 1, task: 1, researcher: 1 });
    expect(rows).toHaveLength(4);
  });
});
