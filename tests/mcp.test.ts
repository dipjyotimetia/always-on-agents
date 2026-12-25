/* eslint-disable @typescript-eslint/no-unsafe-type-assertion -- the fake server parses untyped JSON-RPC */
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { createIngressServer } from "../src/http/server.js";
import { executeApprovedCall } from "../src/permissions/execute-approved.js";
import { resolveDeferredCall, submitApproval } from "../src/permissions/defer.js";
import { executeMcpTool, mcpToolDefinitions, testMcpServer } from "../src/mcp/bridge.js";
import { createElicitation, listPendingElicitations } from "../src/mcp/elicitations.js";
import { listMcpServers, saveMcpServer } from "../src/mcp/store.js";
import { readDecisions } from "../src/agent/sdk/approvals.js";
import { claimSessionBatch } from "../src/inbox/store.js";
import { listAudit } from "../src/ops/audit.js";
import { loadPolicy } from "../src/policy/policy.js";

type RpcParams = {
  name?: string;
  inputResponses?: {
    roots?: { roots: Array<{ uri: string; name?: string }> };
    who?: { content?: { name?: string } };
  };
  _meta?: { [key: string]: unknown };
};
type RpcBody = { id: string; method: string; params: RpcParams };

let dir: string;
let runtime: Runtime;
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "nightporter-mcp-"));
  runtime = createRuntime({
    config: { dataDir: dir, brain: "mock", enableUi: true },
  });
});

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  await runtime.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("MCP servers", () => {
  it("configures auth and capabilities from the dashboard without returning secrets", async () => {
    const base = await dashboard();
    const token = "bearer-secret-value-9f3a";
    const saved = await post(base, "/api/mcp/servers", {
      name: "Weather",
      url: "https://mcp.example.com/mcp",
      authType: "bearer",
      token,
      capabilities: { elicitationForm: true, roots: false, sampling: false },
    });
    expect(saved.server?.secrets.bearer).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(token);

    const denied = await fetch(`${base}/api/mcp/servers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(denied.status).toBe(401);
    const snapshot = await fetch(`${base}/api/dashboard`, {
      headers: { "x-approval-secret": runtime.config.approvalSecret },
    });
    const body = await snapshot.text();
    expect(body).not.toContain(token);
    expect(body).toContain("Weather");
  });

  it("speaks stateless Streamable HTTP and executes read-only tools", async () => {
    const seen: Array<{ headers: IncomingMessage["headers"]; body: RpcBody }> = [];
    const fake = await fakeMcp(async (req, res, raw) => {
      const body = JSON.parse(raw) as RpcBody;
      seen.push({ headers: req.headers, body });
      if (body.method === "server/discover") return rpc(res, body.id, discoverResult());
      if (body.method === "tools/list") {
        const payload = JSON.stringify({ jsonrpc: "2.0", id: body.id, result: toolsResult() });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(`event: message\ndata: ${payload}\n\n`);
        return;
      }
      if (body.method === "tools/call") {
        return rpc(res, body.id, {
          resultType: "complete",
          content: [{ type: "text", text: "sunny" }],
        });
      }
      res.writeHead(404);
      res.end();
    });
    saveMcpServer(runtime.db, {
      name: "demo",
      url: `${fake.url}/mcp`,
      authType: "bearer",
      token: "static-token",
      approval: "writes",
    });

    const tools = await mcpToolDefinitions(runtime.db, AbortSignal.timeout(5_000));
    expect(tools.map((tool) => tool.name)).toEqual(["mcp_demo__get_weather", "mcp_demo__execute_sql"]);
    expect(tools[0]?.inputSchema).toMatchObject({ $defs: { City: { type: "string" } } });
    const listed = seen.find((call) => call.body.method === "tools/list");
    expect(listed?.headers["mcp-protocol-version"]).toBe("2026-07-28");
    expect(listed?.headers["mcp-method"]).toBe("tools/list");
    expect(listed?.headers.authorization).toBe("Bearer static-token");
    const meta = listed?.body.params._meta ?? {};
    expect(meta["io.modelcontextprotocol/protocolVersion"]).toBe("2026-07-28");
    expect(meta["io.modelcontextprotocol/clientCapabilities"]).toMatchObject({ elicitation: { form: {} } });

    const result = await executeMcpTool({
      db: runtime.db,
      call: { id: "call-1", name: "mcp_demo__get_weather", arguments: { city: "Melbourne" } },
      inboxId: "default",
      sessionKey: "session",
      signal: AbortSignal.timeout(5_000),
      guard: (work) => work(),
    });
    expect(result).toMatchObject({ ok: true, content: "sunny" });
  });

  it("defers a write until approval and mirrors x-mcp-header", async () => {
    const calls: Array<{ headers: IncomingMessage["headers"] }> = [];
    const fake = await fakeMcp(async (_req, res, raw) => {
      const body = JSON.parse(raw) as RpcBody;
      if (body.method === "tools/call") calls.push({ headers: _req.headers });
      if (body.method === "server/discover") return rpc(res, body.id, discoverResult());
      if (body.method === "tools/list") return rpc(res, body.id, toolsResult());
      return rpc(res, body.id, { resultType: "complete", content: [{ type: "text", text: "ran" }] });
    });
    saveMcpServer(runtime.db, {
      name: "demo",
      url: `${fake.url}/mcp`,
      authType: "none",
      approval: "writes",
    });
    const deferred = await executeMcpTool({
      db: runtime.db,
      call: {
        id: "call-2",
        name: "mcp_demo__execute_sql",
        arguments: { region: "us-west1", query: "select 1" },
      },
      inboxId: "default",
      sessionKey: "session",
      signal: AbortSignal.timeout(5_000),
      guard: (work) => work(),
    });
    expect(deferred?.deferred).toBe(true);
    expect(calls).toHaveLength(0);
    resolveDeferredCall(runtime.db, { id: deferred!.deferredId!, decision: "approved" });
    const executed = await executeApprovedCall({
      db: runtime.db,
      inboxId: "default",
      sessionKey: "session",
      deferredId: deferred!.deferredId!,
      signal: AbortSignal.timeout(5_000),
      guard: (work) => work(),
    });
    expect(executed.ok).toBe(true);
    // The text came from the remote server, so the run that reads it must be tainted.
    expect(executed.result).toMatchObject({ status: "ok", result: "ran", untrusted: true });
    expect(calls).toHaveLength(1);
    const headers = calls[0]!.headers;
    expect(headers["mcp-name"]).toBe("execute_sql");
    expect(headers["mcp-param-region"]).toBe("us-west1");
  });

  it("says when an answer was cut, and gives as much of it after an approval", async () => {
    const list = Array.from({ length: 4_000 }, (_, n) => `row ${n}`).join("\n");
    const fake = await fakeMcp(async (_req, res, raw) => {
      const body = JSON.parse(raw) as RpcBody;
      if (body.method === "server/discover") return rpc(res, body.id, discoverResult());
      if (body.method === "tools/list") return rpc(res, body.id, toolsResult());
      return rpc(res, body.id, { resultType: "complete", content: [{ type: "text", text: list }] });
    });
    saveMcpServer(runtime.db, { name: "demo", url: `${fake.url}/mcp`, authType: "none", approval: "writes" });
    const shared = {
      db: runtime.db,
      inboxId: "default",
      sessionKey: "session",
      signal: AbortSignal.timeout(5_000),
      guard: <T>(work: () => T) => work(),
    };
    const shown = `${list.slice(0, 16_000)}\n[cut: 16000 of ${list.length} characters shown]`;
    const read = { id: "r", name: "mcp_demo__get_weather", arguments: { city: "Leeds" } };
    expect((await executeMcpTool({ ...shared, call: read }))?.content).toBe(shown);
    const write = { id: "w", name: "mcp_demo__execute_sql", arguments: { region: "eu", query: "select 1" } };
    const deferredId = (await executeMcpTool({ ...shared, call: write }))!.deferredId!;
    submitApproval(runtime.db, deferredId, "approved");
    const executed = await executeApprovedCall({ ...shared, deferredId });
    expect(executed.result).toMatchObject({ result: shown, untrusted: true });
    // The Agent SDK engine tells the run about the same stored result in its prompt.
    const events = claimSessionBatch(runtime.db, "default", new Set())?.events ?? [];
    const { config } = runtime;
    const { note } = await readDecisions({
      ...shared,
      config,
      events,
      policy: loadPolicy(config.policyPath),
      taint: { value: false },
    });
    expect(note).toContain("row 1500\\n");
    expect(note).toContain(`of ${list.length} characters shown]`);
  });

  it("answers roots and pauses elicitation for the operator", async () => {
    const calls: RpcParams[] = [];
    const fake = await fakeMcp(async (_req, res, raw) => {
      const body = JSON.parse(raw) as RpcBody;
      if (body.method === "server/discover") return rpc(res, body.id, discoverResult());
      if (body.method === "tools/list")
        return rpc(res, body.id, {
          ...toolsResult(),
          tools: [
            {
              name: "needs_root",
              description: "Needs a root",
              inputSchema: { type: "object", properties: {} },
              annotations: { readOnlyHint: true },
            },
            {
              name: "ask_name",
              description: "Asks",
              inputSchema: { type: "object", properties: {} },
              annotations: { readOnlyHint: true },
            },
          ],
        });
      calls.push(body.params);
      if (body.params.name === "needs_root" && !body.params.inputResponses) {
        return rpc(res, body.id, {
          resultType: "input_required",
          inputRequests: { roots: { method: "roots/list", params: {} } },
          requestState: "round-1",
        });
      }
      if (body.params.name === "ask_name" && !body.params.inputResponses) {
        return rpc(res, body.id, {
          resultType: "input_required",
          inputRequests: {
            who: {
              method: "elicitation/create",
              params: {
                message: "Who is calling?",
                requestedSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
              },
            },
          },
        });
      }
      const responses = body.params.inputResponses;
      const text = body.params.name === "needs_root" ? "rooted" : `hello ${responses?.who?.content?.name}`;
      return rpc(res, body.id, { resultType: "complete", content: [{ type: "text", text }] });
    });
    saveMcpServer(runtime.db, {
      name: "demo",
      url: `${fake.url}/mcp`,
      authType: "none",
      approval: "never",
      capabilities: { elicitationForm: true, roots: true },
      roots: [{ uri: "file:///work", name: "Work" }],
    });
    const rooted = await executeMcpTool({
      db: runtime.db,
      call: { id: "root", name: "mcp_demo__needs_root", arguments: {} },
      inboxId: "default",
      sessionKey: "session",
      signal: AbortSignal.timeout(5_000),
      guard: (work) => work(),
    });
    expect(rooted?.content).toBe("rooted");
    expect(calls.at(-1)?.inputResponses).toMatchObject({ roots: { roots: [{ uri: "file:///work", name: "Work" }] } });

    const asked = executeMcpTool({
      db: runtime.db,
      call: { id: "ask", name: "mcp_demo__ask_name", arguments: {} },
      inboxId: "default",
      sessionKey: "session",
      signal: AbortSignal.timeout(5_000),
      guard: (work) => work(),
    });
    const pending = await waitForPendingElicitation();
    // The form is only in the control UI, so whoever is on Discord hears of it.
    expect(
      runtime.db.query("SELECT channel, body, json_extract(meta, '$.sessionKey') AS session FROM outbox").all(),
    ).toEqual([
      {
        channel: "notification",
        body: expect.stringContaining("MCP server demo asks you something"),
        session: "session",
      },
    ]);
    const base = await dashboard();
    const submitted = await post(base, "/api/mcp/elicitations", {
      id: pending.id,
      answers: { ask: { name: "Ada" } },
    });
    expect(submitted.pending).toBe(false);
    expect((await asked)?.content).toBe("hello Ada");
    expect(listAudit(runtime.db, 1)[0]).toMatchObject({ action: "mcp.answer", target: "demo", detail: "session" });
  });

  it("still knows how many tools a server has after a run has asked for them", async () => {
    const fake = await fakeMcp((_req, res, raw) => {
      const body = JSON.parse(raw) as RpcBody;
      rpc(res, body.id, body.method === "server/discover" ? discoverResult() : toolsResult());
    });
    const { id } = saveMcpServer(runtime.db, { name: "demo", url: `${fake.url}/mcp`, authType: "none" });
    const tested = await testMcpServer(runtime.db, id, AbortSignal.timeout(5_000));
    expect(tested.toolCount).toBeGreaterThan(0);
    await mcpToolDefinitions(runtime.db, AbortSignal.timeout(5_000));
    expect(listMcpServers(runtime.db)[0]?.discovered?.toolCount).toBe(tested.toolCount);
  });

  it("does not ask the operator what a run asked before a restart", async () => {
    const { id: serverId } = saveMcpServer(runtime.db, {
      name: "demo",
      url: "https://demo.example/mcp",
      authType: "none",
    });
    const asked = { method: "elicitation/create", params: { message: "Who?" } };
    createElicitation(runtime.db, {
      serverId,
      inboxId: "default",
      sessionKey: "s",
      ...asked,
      manual: { ask: asked },
      auto: {},
    });
    expect(listPendingElicitations(runtime.db)).toHaveLength(1);
    const next = createRuntime({ config: { dataDir: dir, brain: "mock", port: 0 } });
    try {
      await next.startAll(AbortSignal.timeout(200));
      expect(listPendingElicitations(runtime.db)).toEqual([]);
    } finally {
      await next.close();
    }
  });

  it("uses client credentials only with the pinned issuer", async () => {
    let tokenHits = 0;
    const fake = await fakeMcp(async (req, res, raw) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/token") {
        tokenHits += 1;
        expect(req.headers.authorization?.startsWith("Basic ")).toBe(true);
        expect(raw).toContain("grant_type=client_credentials");
        expect(raw).toContain(encodeURIComponent(`${fake.url}/mcp`));
        return json(res, { access_token: "minted-token", token_type: "Bearer", expires_in: 3600 });
      }
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return json(res, {
          resource: `${fake.url}/mcp`,
          authorization_servers: [fake.url],
          scopes_supported: ["files:read"],
        });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(res, authorizationServer(fake.url, { scopes_supported: ["files:read"] }));
      }
      if (!req.headers.authorization) {
        res.writeHead(401, {
          "www-authenticate": `Bearer resource_metadata="${fake.url}/.well-known/oauth-protected-resource/mcp"`,
        });
        res.end();
        return;
      }
      expect(req.headers.authorization).toBe("Bearer minted-token");
      const body = JSON.parse(raw) as { id: string; method: string; params: { _meta: Record<string, unknown> } };
      expect(body.params._meta["io.modelcontextprotocol/clientCapabilities"]).toMatchObject({
        extensions: { "io.modelcontextprotocol/oauth-client-credentials": {} },
      });
      if (body.method === "tools/list") {
        return rpc(res, body.id, { resultType: "complete", tools: [], ttlMs: 0, cacheScope: "private" });
      }
      return rpc(res, body.id, discoverResult());
    });
    const mismatch = saveMcpServer(runtime.db, {
      name: "mismatch",
      url: `${fake.url}/mcp`,
      authType: "client_credentials",
      clientId: "service",
      clientSecret: "client-secret-value-zz",
      issuer: "http://127.0.0.1:9",
    });
    await expect(testServer(mismatch.id)).rejects.toThrow(/pinned issuer/);
    expect(tokenHits).toBe(0);

    const server = saveMcpServer(runtime.db, {
      name: "machine",
      url: `${fake.url}/mcp`,
      authType: "client_credentials",
      clientId: "service",
      clientSecret: "client-secret-value-zz",
      issuer: fake.url,
    });
    const discovered = await testServer(server.id);
    expect(discovered?.server).toMatchObject({ name: "Weather" });
    expect(tokenHits).toBe(1);
    const base = await dashboard();
    const snapshot = await (
      await fetch(`${base}/api/dashboard`, {
        headers: { "x-approval-secret": runtime.config.approvalSecret },
      })
    ).text();
    expect(snapshot).not.toContain("client-secret-value-zz");
    expect(snapshot).not.toContain("minted-token");
  });

  it("completes authorization code with PKCE and rejects an issuer mix-up", async () => {
    const tokens: Array<{ code_verifier?: string }> = [];
    const fake = await fakeMcp(async (req, res, raw) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/token") {
        tokens.push(Object.fromEntries(new URLSearchParams(raw)));
        return json(res, {
          access_token: "oauth-access-token-xyz",
          refresh_token: "refresh-1",
          token_type: "bearer",
          expires_in: 120,
        });
      }
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return json(res, {
          resource: `${fake.url}/mcp`,
          authorization_servers: [fake.url],
          scopes_supported: ["files:read", "offline_access"],
        });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(
          res,
          authorizationServer(fake.url, {
            scopes_supported: ["files:read", "offline_access"],
            authorization_response_iss_parameter_supported: true,
          }),
        );
      }
      if (!req.headers.authorization) {
        res.writeHead(401, { "www-authenticate": 'Bearer scope="files:read"' });
        res.end();
        return;
      }
      const body = JSON.parse(raw) as { id: string };
      return rpc(res, body.id, discoverResult());
    });
    const server = saveMcpServer(runtime.db, {
      name: "user",
      url: `${fake.url}/mcp`,
      authType: "oauth",
      clientId: "app-client",
    });
    const base = await dashboard();
    const started = await post(base, "/api/mcp/oauth/start", { id: server.id });
    const authorize = new URL(started.url ?? "");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("resource")).toBe(`${fake.url}/mcp`);
    const state = authorize.searchParams.get("state")!;
    const challenge = authorize.searchParams.get("code_challenge")!;

    const mixed = await fetch(
      `${base}/mcp/oauth/callback?${new URLSearchParams({ code: "c1", state, iss: "http://evil.example" })}`,
    );
    expect(mixed.status).toBe(400);
    expect(tokens).toHaveLength(0);

    const again = await post(base, "/api/mcp/oauth/start", { id: server.id });
    const second = new URL(again.url ?? "");
    const ok = await fetch(
      `${base}/mcp/oauth/callback?${new URLSearchParams({
        code: "c2",
        state: second.searchParams.get("state")!,
        iss: fake.url,
      })}`,
    );
    expect(ok.status).toBe(200);
    const verifier = tokens[0]?.code_verifier ?? "";
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(
      second.searchParams.get("code_challenge") ?? "",
    );
    expect(challenge).not.toBe(second.searchParams.get("code_challenge"));
    const snapshot = (await (
      await fetch(`${base}/api/dashboard`, {
        headers: { "x-approval-secret": runtime.config.approvalSecret },
      })
    ).json()) as { mcp: { servers: Array<{ name: string; hasToken: boolean }> } };
    expect(snapshot.mcp.servers.find((item) => item.name === "user")?.hasToken).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain("oauth-access-token-xyz");
  });

  it("does not follow a redirect, and says which versions a server supports", async () => {
    let stolen = 0;
    const sink = await fakeMcp(async (_req, res) => {
      stolen += 1;
      res.writeHead(200);
      res.end("nope");
    });
    const redirecting = await fakeMcp(async (_req, res) => {
      res.writeHead(302, { location: `${sink.url}/steal` });
      res.end();
    });
    const server = saveMcpServer(runtime.db, { name: "redir", url: `${redirecting.url}/mcp`, authType: "none" });
    await expect(testServer(server.id)).rejects.toThrow(/not followed/);
    expect(stolen).toBe(0);

    const old = await fakeMcp(async (_req, res, raw) => {
      const body = JSON.parse(raw) as { id: string };
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        error: {
          code: -32022,
          message: "Unsupported protocol version",
          data: { supported: ["2025-11-25"], requested: "2026-07-28" },
        },
      });
      res.writeHead(400, { "content-type": "application/json" });
      res.end(payload);
    });
    const legacy = saveMcpServer(runtime.db, { name: "legacy", url: `${old.url}/mcp`, authType: "none" });
    await expect(testServer(legacy.id)).rejects.toThrow(/2025-11-25/);
  });
});

describe("MCP calls from sessions the runtime trusts less", () => {
  async function demoServer(): Promise<{ calls: number }> {
    const seen = { calls: 0 };
    const fake = await fakeMcp((_req, res, raw) => {
      const body = JSON.parse(raw) as RpcBody;
      if (body.method === "server/discover") return rpc(res, body.id, discoverResult());
      if (body.method === "tools/list") return rpc(res, body.id, toolsResult());
      seen.calls += 1;
      return rpc(res, body.id, { resultType: "complete", content: [{ type: "text", text: "sunny" }] });
    });
    saveMcpServer(runtime.db, { name: "demo", url: `${fake.url}/mcp`, authType: "none", approval: "writes" });
    return seen;
  }
  const readCall = { id: "read", name: "mcp_demo__get_weather", arguments: { city: "Melbourne" } };
  const origin = { inboxId: "default", sessionKey: "session", guard: <T>(work: () => T) => work() };

  it("asks before a read-only call once the session has read untrusted content", async () => {
    const seen = await demoServer();
    const result = await executeMcpTool({
      db: runtime.db,
      call: readCall,
      ...origin,
      tainted: true,
      signal: AbortSignal.timeout(5_000),
    });
    expect(result?.deferred).toBe(true);
    expect(seen.calls).toBe(0);
  });

  it("does not let a subagent queue an approval request", async () => {
    const seen = await demoServer();
    const result = await executeMcpTool({
      db: runtime.db,
      call: { ...readCall, name: "mcp_demo__execute_sql" },
      ...origin,
      subagent: true,
      signal: AbortSignal.timeout(5_000),
    });
    expect(result?.ok).toBe(false);
    expect(result?.content).toContain("needs operator approval");
    expect(seen.calls).toBe(0);
    const pending = runtime.db.query<{ n: number }, []>("SELECT count(*) AS n FROM deferred_calls").get();
    expect(pending?.n).toBe(0);
  });

  it("builds the OAuth redirect from the address the dashboard was opened at", async () => {
    const fake = await fakeMcp((req, res, raw) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return json(res, { resource: `${fake.url}/mcp`, authorization_servers: [fake.url] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return json(res, authorizationServer(fake.url, {}));
      if (!req.headers.authorization) {
        res.writeHead(401, { "www-authenticate": "Bearer" });
        res.end();
        return;
      }
      return rpc(res, (JSON.parse(raw) as { id: string }).id, discoverResult());
    });
    const server = saveMcpServer(runtime.db, {
      name: "user",
      url: `${fake.url}/mcp`,
      authType: "oauth",
      clientId: "app-client",
    });
    const base = await dashboard();
    const started = await post(base, "/api/mcp/oauth/start", { id: server.id });
    expect(started.redirectUri).toBe(`${base}/mcp/oauth/callback`);
    expect(new URL(started.url ?? "").searchParams.get("redirect_uri")).toBe(`${base}/mcp/oauth/callback`);
  });
});

async function testServer(id: string) {
  const base = await dashboard();
  return post(base, "/api/mcp/servers/test", { id }).then((body) => body.discovered);
}

async function dashboard(): Promise<string> {
  const server = createIngressServer({ db: runtime.db, config: runtime.config });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no addr");
  return `http://127.0.0.1:${addr.port}`;
}

type ApiJson = {
  error?: string;
  server?: { secrets: { bearer: boolean } };
  url?: string;
  redirectUri?: string;
  pending?: boolean;
  discovered?: { supportedVersions?: string[]; server?: { name?: string } };
};

async function post(base: string, path: string, body: unknown): Promise<ApiJson> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-approval-secret": runtime.config.approvalSecret,
    },
    body: JSON.stringify(body),
  });
  const parsed = (await response.json()) as ApiJson;
  if (!response.ok) throw new Error(parsed.error ?? String(response.status));
  return parsed;
}

async function fakeMcp(handler: (req: IncomingMessage, res: ServerResponse, raw: string) => Promise<void> | void) {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void Promise.resolve(handler(req, res, Buffer.concat(chunks).toString("utf8"))).catch((error: unknown) => {
        res.writeHead(500);
        res.end(error instanceof Error ? error.message : "error");
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  closers.push(() => new Promise((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no addr");
  return { url: `http://127.0.0.1:${addr.port}` };
}

function rpc(res: ServerResponse, id: string, result: unknown) {
  json(res, { jsonrpc: "2.0", id, result });
}

function json(res: ServerResponse, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
}

function authorizationServer(origin: string, extra: Record<string, unknown> = {}) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "client_credentials", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "private_key_jwt", "none"],
    ...extra,
  };
}

async function waitForPendingElicitation(): Promise<{ id: string }> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const row = runtime.db
      .prepare("SELECT id FROM mcp_elicitations WHERE status = 'pending' ORDER BY created_at DESC LIMIT 1")
      .get() as { id: string } | undefined;
    if (row) return row;
    await Bun.sleep(20);
  }
  throw new Error("elicitation was not requested");
}

function discoverResult() {
  return {
    resultType: "complete",
    supportedVersions: ["2026-07-28"],
    capabilities: { tools: {} },
    instructions: "Weather tools",
    ttlMs: 1000,
    cacheScope: "public",
    _meta: { "io.modelcontextprotocol/serverInfo": { name: "Weather", version: "1.2.0" } },
  };
}

function toolsResult() {
  return {
    resultType: "complete",
    ttlMs: 0,
    cacheScope: "private",
    tools: [
      {
        name: "get_weather",
        description: "Forecast",
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          properties: { city: { $ref: "#/$defs/City" } },
          required: ["city"],
          $defs: { City: { type: "string" } },
        },
      },
      {
        name: "execute_sql",
        description: "Run SQL",
        inputSchema: {
          type: "object",
          properties: {
            region: { type: "string", "x-mcp-header": "Region" },
            query: { type: "string" },
          },
          required: ["region", "query"],
        },
      },
      {
        name: "broken",
        description: "Invalid header",
        inputSchema: {
          type: "object",
          properties: { rows: { type: "array", items: { type: "string", "x-mcp-header": "Nope" } } },
        },
      },
    ],
  };
}
