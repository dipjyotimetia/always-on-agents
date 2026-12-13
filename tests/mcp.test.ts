import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRuntime, type Runtime } from "../src/runtime.js";
import { createIngressServer } from "../src/http/handler.js";
import { executeApprovedCall } from "../src/permissions/execute-approved.js";
import { resolveDeferredCall } from "../src/permissions/defer.js";
import { createCredentialStore } from "../src/permissions/proxy.js";
import { renderDashboardPage } from "../src/ui/page.js";
import {
  clearMcpCache,
  executeMcpTool,
  mcpToolDefinitions,
} from "../src/mcp/bridge.js";
import { signClientAssertion } from "../src/mcp/auth.js";
import { encodeHeaderValue, headerBindings } from "../src/mcp/protocol.js";
import { saveMcpServer } from "../src/mcp/store.js";

let dir: string;
let runtime: Runtime;
const closers: Array<() => Promise<void>> = [];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "aoa-mcp-"));
  clearMcpCache();
  runtime = createRuntime({
    config: { dataDir: dir, brain: "mock", enableUi: true },
  });
});

afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
  runtime.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("MCP protocol helpers", () => {
  it("encodes unsafe header values and rejects misplaced header annotations", () => {
    expect(encodeHeaderValue("us-west1")).toBe("us-west1");
    expect(encodeHeaderValue("Hello, 世界")).toBe("=?base64?SGVsbG8sIOS4lueVjA==?=");
    expect(encodeHeaderValue("=?base64?literal?=")).toBe("=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=");

    const valid = headerBindings({
      type: "object",
      properties: {
        region: { type: "string", "x-mcp-header": "Region" },
        nested: { type: "object", properties: { zone: { type: "integer", "x-mcp-header": "Zone" } } },
      },
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) expect(valid.bindings.map((binding) => binding.name)).toEqual(["Region", "Zone"]);

    const invalid = headerBindings({
      type: "object",
      properties: {
        rows: { type: "array", items: { type: "string", "x-mcp-header": "Nope" } },
      },
    });
    expect(invalid.ok).toBe(false);
  });

  it("signs a client assertion for the pinned issuer", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const token = signClientAssertion({
      clientId: "service",
      audience: "https://auth.example.com",
      privateKeyPem: pem,
      algorithm: "ES256",
      now: 1_700_000_000,
    });
    const [header, payload, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toMatchObject({ alg: "ES256" });
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toMatchObject({
      iss: "service",
      sub: "service",
      aud: "https://auth.example.com",
    });
    expect(verify(
      "sha256",
      Buffer.from(`${header}.${payload}`),
      { key: publicKey, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature!, "base64url"),
    )).toBe(true);
  });
});

describe("MCP servers", () => {
  it("configures auth and capabilities from the dashboard without returning secrets", async () => {
    const page = renderDashboardPage();
    expect(page).toContain("2026-07-28");
    expect(page).toContain("OAuth client credentials");
    expect(page).toContain("private_key_jwt");

    const base = await dashboard();
    const token = "bearer-secret-value-9f3a";
    const saved = await post(base, "/api/mcp/servers", {
      name: "Weather",
      url: "https://mcp.example.com/mcp",
      authType: "bearer",
      token,
      capabilities: { elicitationForm: true, roots: false, sampling: false },
    });
    expect(saved.server.secrets.bearer).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(token);

    const denied = await fetch(`${base}/api/mcp/servers`, { method: "POST", body: "{}" });
    expect(denied.status).toBe(401);
    const snapshot = await fetch(`${base}/api/dashboard`, {
      headers: { "x-approval-secret": runtime.config.approvalSecret },
    });
    const body = await snapshot.text();
    expect(body).not.toContain(token);
    expect(body).toContain("Weather");
  });

  it("speaks stateless Streamable HTTP and executes read-only tools", async () => {
    const seen: Array<{ headers: IncomingMessage["headers"]; body: Record<string, unknown> }> = [];
    const fake = await fakeMcp(async (req, res, raw) => {
      const body = JSON.parse(raw) as { id: string; method: string; params: Record<string, unknown> };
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
    const listed = seen.find((call) => call.body.method === "tools/list");
    expect(listed?.headers["mcp-protocol-version"]).toBe("2026-07-28");
    expect(listed?.headers["mcp-method"]).toBe("tools/list");
    expect(listed?.headers.authorization).toBe("Bearer static-token");
    const meta = (listed?.body.params as { _meta: Record<string, unknown> })._meta;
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
    const calls: Array<Record<string, unknown>> = [];
    const fake = await fakeMcp(async (_req, res, raw) => {
      const body = JSON.parse(raw) as { id: string; method: string; params: Record<string, unknown> };
      if (body.method === "tools/call") calls.push({ headers: _req.headers, params: body.params });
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
      credentials: createCredentialStore(),
      inboxId: "default",
      sessionKey: "session",
      deferredId: deferred!.deferredId!,
      signal: AbortSignal.timeout(5_000),
      guard: (work) => work(),
    });
    expect(executed.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const headers = calls[0]!.headers as IncomingMessage["headers"];
    expect(headers["mcp-name"]).toBe("execute_sql");
    expect(headers["mcp-param-region"]).toBe("us-west1");
  });

  it("answers roots and pauses elicitation for the operator", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const fake = await fakeMcp(async (_req, res, raw) => {
      const body = JSON.parse(raw) as { id: string; method: string; params: Record<string, unknown> };
      if (body.method === "server/discover") return rpc(res, body.id, discoverResult());
      if (body.method === "tools/list") return rpc(res, body.id, {
        ...toolsResult(),
        tools: [
          { name: "needs_root", description: "Needs a root", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
          { name: "ask_name", description: "Asks", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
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
      const responses = body.params.inputResponses as Record<string, { content?: { name?: string }; roots?: unknown }>;
      const text = body.params.name === "needs_root" ? "rooted" : `hello ${responses.who?.content?.name}`;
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

    const asked = await executeMcpTool({
      db: runtime.db,
      call: { id: "ask", name: "mcp_demo__ask_name", arguments: {} },
      inboxId: "default",
      sessionKey: "session",
      signal: AbortSignal.timeout(5_000),
      guard: (work) => work(),
    });
    expect(asked?.content).toContain("elicitation:");
    const base = await dashboard();
    const submitted = await post(base, "/api/mcp/elicitations", {
      id: asked!.deferredId,
      answers: { who: { name: "Ada" } },
    });
    expect(submitted.pending).toBe(false);
    const event = runtime.db.prepare("SELECT payload FROM events WHERE source = 'mcp'").get() as { payload: string };
    expect(event.payload).toContain("hello Ada");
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
        return json(res, { resource: `${fake.url}/mcp`, authorization_servers: [fake.url], scopes_supported: ["files:read"] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(res, {
          issuer: fake.url,
          token_endpoint: `${fake.url}/token`,
          authorization_endpoint: `${fake.url}/authorize`,
          scopes_supported: ["files:read"],
        });
      }
      if (!req.headers.authorization) {
        res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${fake.url}/.well-known/oauth-protected-resource/mcp"` });
        res.end();
        return;
      }
      expect(req.headers.authorization).toBe("Bearer minted-token");
      const body = JSON.parse(raw) as { id: string; params: { _meta: Record<string, unknown> } };
      expect(body.params._meta["io.modelcontextprotocol/clientCapabilities"]).toMatchObject({
        extensions: { "io.modelcontextprotocol/oauth-client-credentials": {} },
      });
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
    expect(discovered.server).toMatchObject({ name: "Weather" });
    expect(tokenHits).toBe(1);
    const base = await dashboard();
    const snapshot = await (await fetch(`${base}/api/dashboard`, {
      headers: { "x-approval-secret": runtime.config.approvalSecret },
    })).text();
    expect(snapshot).not.toContain("client-secret-value-zz");
    expect(snapshot).not.toContain("minted-token");
  });

  it("completes authorization code with PKCE and rejects an issuer mix-up", async () => {
    const tokens: Array<Record<string, string>> = [];
    const fake = await fakeMcp(async (req, res, raw) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/token") {
        tokens.push(Object.fromEntries(new URLSearchParams(raw)));
        return json(res, { access_token: "oauth-access-token-xyz", refresh_token: "refresh-1", token_type: "bearer", expires_in: 120 });
      }
      if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        return json(res, { resource: `${fake.url}/mcp`, authorization_servers: [fake.url], scopes_supported: ["files:read", "offline_access"] });
      }
      if (url.pathname === "/.well-known/oauth-authorization-server") {
        return json(res, {
          issuer: fake.url,
          token_endpoint: `${fake.url}/token`,
          authorization_endpoint: `${fake.url}/authorize`,
          scopes_supported: ["files:read", "offline_access"],
          authorization_response_iss_parameter_supported: true,
        });
      }
      if (!req.headers.authorization) {
        res.writeHead(401, { "www-authenticate": "Bearer scope=\"files:read\"" });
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
    const authorize = new URL(started.url);
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorize.searchParams.get("resource")).toBe(`${fake.url}/mcp`);
    expect(authorize.searchParams.get("scope")).toContain("offline_access");
    const state = authorize.searchParams.get("state")!;
    const challenge = authorize.searchParams.get("code_challenge")!;

    const mixed = await fetch(`${base}/mcp/oauth/callback?${new URLSearchParams({ code: "c1", state, iss: "http://evil.example" })}`);
    expect(mixed.status).toBe(400);
    expect(tokens).toHaveLength(0);

    const again = await post(base, "/api/mcp/oauth/start", { id: server.id });
    const second = new URL(again.url);
    const ok = await fetch(`${base}/mcp/oauth/callback?${new URLSearchParams({
      code: "c2",
      state: second.searchParams.get("state")!,
      iss: fake.url,
    })}`);
    expect(ok.status).toBe(200);
    const verifier = tokens[0]?.code_verifier ?? "";
    expect(createHash("sha256").update(verifier).digest("base64url")).toBe(second.searchParams.get("code_challenge") ?? "");
    expect(challenge).not.toBe(second.searchParams.get("code_challenge"));
    const snapshot = await (await fetch(`${base}/api/dashboard`, {
      headers: { "x-approval-secret": runtime.config.approvalSecret },
    })).json() as { mcp: { servers: Array<{ name: string; hasToken: boolean }> } };
    expect(snapshot.mcp.servers.find((item) => item.name === "user")?.hasToken).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain("oauth-access-token-xyz");
  });

  it("does not follow a redirect or hide an unsupported protocol version", async () => {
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
    await expect(testServer(server.id)).rejects.toThrow(/redirect/);
    expect(stolen).toBe(0);

    const old = await fakeMcp(async (_req, res, raw) => {
      const body = JSON.parse(raw) as { id: string };
      const payload = JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        error: { code: -32022, message: "Unsupported protocol version", data: { supported: ["2025-11-25"], requested: "2026-07-28" } },
      });
      res.writeHead(400, { "content-type": "application/json" });
      res.end(payload);
    });
    const legacy = saveMcpServer(runtime.db, { name: "legacy", url: `${old.url}/mcp`, authType: "none" });
    await expect(testServer(legacy.id)).rejects.toThrow(/2025-11-25/);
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

async function post(base: string, path: string, body: unknown): Promise<Record<string, any>> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-approval-secret": runtime.config.approvalSecret,
    },
    body: JSON.stringify(body),
  });
  const parsed = await response.json() as Record<string, any>;
  if (!response.ok) throw new Error(String(parsed.error ?? response.status));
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
        inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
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
