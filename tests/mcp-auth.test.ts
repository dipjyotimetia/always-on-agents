import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { createIngressServer } from "../src/http/server.js";
import { testMcpServer } from "../src/mcp/bridge.js";
import { beginOauth, finishOauth } from "../src/mcp/sign-in.js";
import { listMcpServers, loadMcpRuntime, saveMcpServer } from "../src/mcp/store.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { parseJsonObject, type JsonObject } from "../src/util/json.js";
import { answerModern, callMcp, Listeners, readTool, rpcOf, sendJson, type Exchange } from "./helpers/mcp.js";

/** Every way to authorize that the MCP specification and its authorization extensions describe. */

let dir: string;
let runtime: Runtime;
const listeners = new Listeners();
const REDIRECT = "http://localhost:8787/mcp/oauth/callback";

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "nightporter-mcp-auth-"));
  runtime = createRuntime({ config: { dataDir: dir, brain: "mock", enableUi: true } });
});

afterEach(async () => {
  await listeners.close();
  await runtime.close();
  rmSync(dir, { recursive: true, force: true });
});

const soon = () => AbortSignal.timeout(10_000);
const begin = async (id: string, redirect = REDIRECT) =>
  new URL((await beginOauth(runtime.db, id, redirect, soon())).url);
const add = (url: string, extra: JsonObject) =>
  saveMcpServer(runtime.db, { name: "demo", url, approval: "never", ...extra });

type TokenRequest = { form: Record<string, string>; authorization: string | undefined };
type Service = {
  url: string;
  registrations: JsonObject[];
  tokens: TokenRequest[];
  /** Tokens it gave, and the scope of each. */
  given: Map<string, string>;
};

/** An MCP server that is its own authorization server. `metadata` adds to, or with undefined removes from, what it publishes. */
async function protectedServer(
  options: {
    metadata?: JsonObject;
    resourceMetadata?: boolean;
    refuseRegistration?: boolean;
    scopeFor?: string;
    challenge?: string;
    /** Gives refresh tokens, and answers one with this status; its access tokens are refused from then on. */
    renewal?: () => number;
  } = {},
): Promise<Service> {
  const {
    metadata = {},
    resourceMetadata = true,
    refuseRegistration = false,
    scopeFor,
    challenge = "",
    renewal,
  } = options;
  const service: Service = { url: "", registrations: [], tokens: [], given: new Map() };
  const mcp = (exchange: Exchange) => {
    const token = exchange.req.headers.authorization?.replace("Bearer ", "") ?? "";
    const scope = service.given.get(token);
    if (scope === undefined) {
      const about = resourceMetadata
        ? ` resource_metadata="${service.url}/.well-known/oauth-protected-resource/mcp"`
        : "";
      return sendJson(
        exchange.res,
        401,
        {},
        { "www-authenticate": `Bearer${about}${about && challenge ? "," : ""}${challenge}` },
      );
    }
    if (rpcOf(exchange).method === "tools/call" && scopeFor && !scope.split(" ").includes(scopeFor)) {
      const headers = { "www-authenticate": `Bearer error="insufficient_scope", scope="${scopeFor}"` };
      return sendJson(exchange.res, 403, {}, headers);
    }
    return answerModern(
      exchange,
      { tools: {} },
      {
        "tools/list": { tools: [readTool("ping")] },
        "tools/call": { content: [{ type: "text", text: "pong" }] },
      },
    );
  };
  service.url = await listeners.listen((exchange) => {
    const { req, res, url, raw } = exchange;
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource") && resourceMetadata)
      return sendJson(res, 200, { resource: `${service.url}/mcp`, authorization_servers: [service.url] });
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return sendJson(res, 200, {
        issuer: service.url,
        authorization_endpoint: `${service.url}/authorize`,
        token_endpoint: `${service.url}/token`,
        registration_endpoint: `${service.url}/register`,
        response_types_supported: ["code"],
        code_challenge_methods_supported: ["S256"],
        ...metadata,
      });
    }
    if (url.pathname === "/register") {
      if (refuseRegistration) return sendJson(res, 400, { error: "invalid_redirect_uri" });
      const wanted = parseJsonObject(raw);
      service.registrations.push(wanted);
      return sendJson(res, 201, { ...wanted, client_id: `client-${service.registrations.length}` });
    }
    if (url.pathname === "/token") {
      const form = Object.fromEntries(new URLSearchParams(raw));
      service.tokens.push({ form, authorization: req.headers.authorization });
      const status = form["grant_type"] === "refresh_token" ? (renewal?.() ?? 200) : 200;
      if (status !== 200) return sendJson(res, status, status < 500 ? { error: "invalid_grant" } : {});
      const token = `token-${service.tokens.length}`;
      const scope = /scope=([^&]*)/.exec(form["code"] ?? "")?.[1] ?? form["scope"] ?? "";
      service.given.set(token, scope);
      return sendJson(res, 200, {
        access_token: token,
        token_type: "Bearer",
        expires_in: 3600,
        scope,
        ...(renewal ? { refresh_token: "refresh" } : {}),
      });
    }
    if (url.pathname === "/mcp") return mcp(exchange);
    return sendJson(res, 404, {});
  });
  return service;
}

/** The operator approves in the browser: the service sends them back with a code. */
async function approve(authorize: URL, issuer: string): Promise<void> {
  const scope = authorize.searchParams.get("scope") ?? "";
  await finishOauth(
    runtime.db,
    new URLSearchParams({
      code: `code scope=${scope}`,
      state: authorize.searchParams.get("state") ?? "",
      iss: issuer,
    }),
  );
}

describe("client registration", () => {
  it("registers itself when it has no client ID, once for each redirect address", async () => {
    const service = await protectedServer();
    const server = add(`${service.url}/mcp`, { authType: "oauth" });
    const first = await begin(server.id);
    expect(service.registrations[0]).toMatchObject({
      client_name: "nightporter",
      redirect_uris: [REDIRECT],
      application_type: "native",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
    });
    expect(first.searchParams.get("client_id")).toBe("client-1");
    expect((await begin(server.id)).searchParams.get("client_id")).toBe("client-1");

    const elsewhere = await begin(server.id, "https://box.example/mcp/oauth/callback");
    expect(elsewhere.searchParams.get("client_id")).toBe("client-2");
    expect(service.registrations[1]).toMatchObject({ application_type: "web" });
    await approve(elsewhere, service.url);
    expect(service.tokens[0]?.form).toMatchObject({ client_id: "client-2", resource: `${service.url}/mcp` });
    expect((await callMcp(runtime.db, "mcp_demo__ping")).content).toBe("pong");
  });

  it("registers again when a sign-in with an old registration did not finish: the service may have forgotten it", async () => {
    const service = await protectedServer();
    const server = add(`${service.url}/mcp`, { authType: "oauth" });
    const clientOf = async () => (await begin(server.id)).searchParams.get("client_id");
    await approve(await begin(server.id), service.url);
    const start = Date.now();
    try {
      setSystemTime(start + 30 * 86_400_000);
      expect(await clientOf()).toBe("client-1");
      // The service showed an error instead of coming back.
      expect(await clientOf()).toBe("client-2");
      expect(await clientOf()).toBe("client-2");
    } finally {
      setSystemTime();
    }
  });

  it("keeps a sign-in that works while a new one with a new registration is not finished", async () => {
    const service = await protectedServer({ renewal: () => 200 });
    const server = add(`${service.url}/mcp`, { authType: "oauth" });
    await approve(await begin(server.id), service.url);
    const start = Date.now();
    const renewedAs = async () => {
      service.given.clear();
      expect((await callMcp(runtime.db, "mcp_demo__ping")).content).toBe("pong");
      return service.tokens.at(-1)?.form["client_id"];
    };
    try {
      setSystemTime(start + 86_400_000);
      await begin(server.id);
      const again = await begin(server.id);
      expect(again.searchParams.get("client_id")).toBe("client-2");
      expect(await renewedAs()).toBe("client-1");
      await approve(again, service.url);
      expect(service.tokens.at(-1)?.form["client_id"]).toBe("client-2");
      expect(await renewedAs()).toBe("client-2");
    } finally {
      setSystemTime();
    }
  });

  it("prefers a metadata document as its client ID where the service reads them", async () => {
    const document = "https://agent.example/oauth/client.json";
    const reads = await protectedServer({ metadata: { client_id_metadata_document_supported: true } });
    const server = add(`${reads.url}/mcp`, { authType: "oauth", clientId: document });
    const authorize = await begin(server.id);
    expect(authorize.searchParams.get("client_id")).toBe(document);
    expect(reads.registrations).toHaveLength(0);
    await approve(authorize, reads.url);
    expect(reads.tokens[0]?.form["client_id"]).toBe(document);

    const doesNot = await protectedServer();
    const other = saveMcpServer(runtime.db, {
      name: "other",
      url: `${doesNot.url}/mcp`,
      authType: "oauth",
      clientId: document,
    });
    expect((await begin(other.id)).searchParams.get("client_id")).toBe("client-1");
  });

  it("serves a metadata document that names its own address", async () => {
    const server = createIngressServer({ db: runtime.db, config: runtime.config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = server.address();
      const base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
      const response = await fetch(`${base}/mcp/oauth/client.json`);
      expect(response.headers.get("content-type")).toBe("application/json");
      expect(await response.json()).toEqual({
        client_id: `${base}/mcp/oauth/client.json`,
        client_name: "nightporter",
        redirect_uris: [`${base}/mcp/oauth/callback`],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("says what to do when the service refuses to register it", async () => {
    const service = await protectedServer({ refuseRegistration: true });
    const server = add(`${service.url}/mcp`, { authType: "oauth" });
    await expect(begin(server.id)).rejects.toThrow(/enter its client ID/);
  });

  it("never registers with, or sends a client to, another issuer than the operator named", async () => {
    const service = await protectedServer();
    for (const clientId of ["", "app"]) {
      const settings = { name: `pinned${clientId}`, authType: "oauth", clientId, issuer: "https://auth.example" };
      const server = add(`${service.url}/mcp`, settings);
      await expect(begin(server.id)).rejects.toThrow(/pinned issuer/);
    }
    expect(service.registrations).toHaveLength(0);
  });

  it("does not start a sign-in from a run", async () => {
    const service = await protectedServer();
    const server = add(`${service.url}/mcp`, { authType: "oauth" });
    expect(await callMcp(runtime.db, "mcp_demo__ping")).toMatchObject({ ok: false });
    await approve(await begin(server.id), service.url);
    service.given.clear();
    const refused = await callMcp(runtime.db, "mcp_demo__ping");
    expect(refused).toMatchObject({ ok: false, content: "Connect this server from the control UI" });
    expect(service.registrations).toHaveLength(1);
  });
});

describe("authorization code flow", () => {
  it("refuses a service that does not say it supports PKCE", async () => {
    const service = await protectedServer({ metadata: { code_challenge_methods_supported: undefined } });
    const server = add(`${service.url}/mcp`, { authType: "oauth" });
    await expect(begin(server.id)).rejects.toThrow(/PKCE/);
    expect(service.registrations).toHaveLength(0);
  });

  it("names the MCP server as the resource even when it publishes no resource metadata", async () => {
    const service = await protectedServer({ resourceMetadata: false });
    const server = add(`${service.url}/mcp`, { authType: "oauth" });
    const authorize = await begin(server.id);
    expect(authorize.searchParams.get("resource")).toBe(`${service.url}/mcp`);
    await approve(authorize, service.url);
    expect(service.tokens[0]?.form["resource"]).toBe(`${service.url}/mcp`);
  });

  it("asks for the scopes in the settings, else those the server's challenge names", async () => {
    const service = await protectedServer({ challenge: ' scope="files:read"' });
    const server = add(`${service.url}/mcp`, { authType: "oauth" });
    expect((await begin(server.id)).searchParams.get("scope")).toBe("files:read");
    add(`${service.url}/mcp`, { id: server.id, authType: "oauth", scopes: "files:all" });
    expect((await begin(server.id)).searchParams.get("scope")).toBe("files:all");
  });

  it("asks for a new sign-in only when the service refuses to renew, not when it is down for a moment", async () => {
    let status = 502;
    const service = await protectedServer({ renewal: () => status });
    const server = add(`${service.url}/mcp`, { authType: "oauth" });
    await approve(await begin(server.id), service.url);
    service.given.clear();
    const call = () => callMcp(runtime.db, "mcp_demo__ping");
    expect((await call()).content).toContain("It is asked again with the next run");
    status = 400;
    expect((await call()).content).toContain("Connect this server from the control UI");
    status = 200;
    expect((await call()).content).toBe("pong");
  });

  it("asks for more access after a call was refused for its scope, and keeps what it had", async () => {
    const service = await protectedServer({ scopeFor: "files:write" });
    const server = add(`${service.url}/mcp`, { authType: "oauth", scopes: "files:read" });
    await approve(await begin(server.id), service.url);
    const refused = await callMcp(runtime.db, "mcp_demo__ping");
    expect(refused).toMatchObject({ ok: false });
    expect(refused.content).toContain("needs more permission");
    expect(service.tokens).toHaveLength(1);

    const wider = await begin(server.id);
    expect(wider.searchParams.get("scope")?.split(" ").sort()).toEqual(["files:read", "files:write"]);
    await approve(wider, service.url);
    expect((await callMcp(runtime.db, "mcp_demo__ping")).content).toBe("pong");
    expect((await begin(server.id)).searchParams.get("scope")).toBe("files:read");
  });
});

describe("a key in a header", () => {
  it("sends it under the name the server wants, and never shows it", async () => {
    const seen: Array<string | string[] | undefined> = [];
    const url = await listeners.listen((exchange) => {
      seen.push(exchange.req.headers["x-api-key"]);
      answerModern(exchange, { tools: {} }, { "tools/list": { tools: [] } });
    });
    const server = add(`${url}/mcp`, { authType: "header", headerName: "X-API-Key", token: "key-value-123" });
    await testMcpServer(runtime.db, server.id, soon());
    expect(new Set(seen)).toEqual(new Set(["key-value-123"]));
    expect(server).toMatchObject({ headerName: "X-API-Key", secrets: { bearer: true } });
    expect(JSON.stringify(listMcpServers(runtime.db))).not.toContain("key-value-123");
  });

  it.each(["Host", "Mcp-Session-Id", "content-type", "bad name", "X:Y", ""])("refuses the name %p", (headerName) => {
    expect(() => add("https://a.example/mcp", { authType: "header", headerName, token: "k" })).toThrow();
  });

  it("refuses a value that would end the header", () => {
    expect(() => add("https://a.example/mcp", { authType: "header", headerName: "X-Key", token: "a\r\nb: c" })).toThrow(
      /invalid/,
    );
  });
});

describe("machine sign-in", () => {
  it.each(["RS384", "PS512", "ES256", "ES512"] as const)("signs a client assertion with %s", async (algorithm) => {
    const curves: Record<string, string> = { ES256: "P-256", ES512: "P-521" };
    const curve = curves[algorithm];
    const { privateKey, publicKey } = curve
      ? generateKeyPairSync("ec", { namedCurve: curve })
      : generateKeyPairSync("rsa", { modulusLength: 2048 });
    const service = await protectedServer({
      metadata: { token_endpoint_auth_methods_supported: ["private_key_jwt"] },
    });
    const server = add(`${service.url}/mcp`, {
      authType: "private_key_jwt",
      clientId: "robot",
      issuer: service.url,
      algorithm,
      privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
    });
    await testMcpServer(runtime.db, server.id, soon());
    const form = service.tokens[0]?.form ?? {};
    expect(form).toMatchObject({
      grant_type: "client_credentials",
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      resource: `${service.url}/mcp`,
    });
    const [header = "", payload = "", signature = ""] = (form["client_assertion"] ?? "").split(".");
    const decode = (part: string) => parseJsonObject(Buffer.from(part, "base64url").toString("utf8"));
    expect(decode(header)["alg"]).toBe(algorithm);
    expect(decode(payload)).toMatchObject({ iss: "robot", sub: "robot" });
    const key = algorithm.startsWith("PS")
      ? { key: publicKey, padding: 6, saltLength: 64 }
      : { key: publicKey, dsaEncoding: "ieee-p1363" as const };
    const hash = `sha${algorithm.slice(2)}`;
    expect(verify(hash, Buffer.from(`${header}.${payload}`), key, Buffer.from(signature, "base64url"))).toBe(true);
  });
});

describe("enterprise-managed authorization", () => {
  /** The company's identity provider. `idTokenTtl` is how long its ID tokens last, in seconds. */
  async function identityProvider(
    service: () => Service,
    options: { idTokenTtl?: number; nonce?: string; renewal?: number } = {},
  ) {
    const exchanges: Array<Record<string, string>> = [];
    let issued = 0;
    const idp = await listeners.listen(({ res, url, raw }) => {
      if (url.pathname.startsWith("/.well-known/")) {
        return sendJson(res, 200, {
          issuer: idp,
          authorization_endpoint: `${idp}/authorize`,
          token_endpoint: `${idp}/token`,
          response_types_supported: ["code"],
          scopes_supported: ["openid", "offline_access"],
          jwks_uri: `${idp}/keys`,
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
        });
      }
      const form = Object.fromEntries(new URLSearchParams(raw));
      exchanges.push(form);
      if (form["grant_type"] === "urn:ietf:params:oauth:grant-type:token-exchange") {
        return sendJson(res, 200, {
          access_token: `id-jag-for-${form["audience"]}`,
          issued_token_type: "urn:ietf:params:oauth:token-type:id-jag",
          token_type: "N_A",
          expires_in: 300,
        });
      }
      if (form["grant_type"] === "refresh_token" && options.renewal)
        return sendJson(res, options.renewal, options.renewal < 500 ? { error: "invalid_grant" } : {});
      issued += 1;
      const verifier = form["code_verifier"] ?? "";
      const claims = {
        iss: idp,
        aud: "nightporter-at-idp",
        sub: "ada",
        n: issued,
        exp: Math.floor(Date.now() / 1000) + (options.idTokenTtl ?? 3600),
        nonce: options.nonce ?? createHash("sha256").update(`nonce:${verifier}`).digest("base64url"),
      };
      const part = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
      return sendJson(res, 200, {
        access_token: "idp-access",
        token_type: "Bearer",
        refresh_token: "idp-refresh",
        id_token: `${part({ alg: "RS256" })}.${part(claims)}.sig`,
      });
    });
    const server = add(`${service().url}/mcp`, {
      authType: "enterprise",
      clientId: "nightporter-at-mcp",
      clientSecret: "mcp-client-secret",
      issuer: service().url,
      idpIssuer: idp,
      idpClientId: "nightporter-at-idp",
      idpClientSecret: "idp-client-secret",
      scopes: "files:read",
    });
    return { idp, server, exchanges };
  }

  it("turns one company sign-in into a token for the MCP server", async () => {
    const service = await protectedServer();
    const { idp, server, exchanges } = await identityProvider(() => service);
    expect(server.hasToken).toBe(false);
    const authorize = await begin(server.id);
    expect(authorize.origin).toBe(idp);
    expect(authorize.searchParams.get("scope")).toBe("openid offline_access");
    expect(authorize.searchParams.get("code_challenge_method")).toBe("S256");
    await approve(authorize, idp);
    expect(listMcpServers(runtime.db)[0]?.hasToken).toBe(true);

    expect((await callMcp(runtime.db, "mcp_demo__ping")).content).toBe("pong");
    expect(exchanges[1]).toMatchObject({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      requested_token_type: "urn:ietf:params:oauth:token-type:id-jag",
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
      audience: service.url,
      resource: `${service.url}/mcp`,
      scope: "files:read",
    });
    expect(service.tokens[0]?.form).toMatchObject({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `id-jag-for-${service.url}`,
    });
    const shown = JSON.stringify(listMcpServers(runtime.db));
    for (const secret of ["idp-client-secret", "mcp-client-secret", "idp-refresh"]) expect(shown).not.toContain(secret);
  });

  it("renews an ID token that is about to end", async () => {
    const service = await protectedServer();
    const { idp, server, exchanges } = await identityProvider(() => service, { idTokenTtl: 30 });
    await approve(await begin(server.id), idp);
    expect((await callMcp(runtime.db, "mcp_demo__ping")).content).toBe("pong");
    expect(exchanges.map((form) => form["grant_type"])).toContain("refresh_token");
  });

  it.each([
    [503, "It is asked again with the next run"],
    [400, "sign in again from the control UI"],
  ])("tells a company sign-in that is down from one that has ended: HTTP %d", async (renewal, says) => {
    const service = await protectedServer();
    const { idp, server } = await identityProvider(() => service, { idTokenTtl: 30, renewal });
    await approve(await begin(server.id), idp);
    expect((await callMcp(runtime.db, "mcp_demo__ping")).content).toContain(says);
  });

  it("refuses an ID token made for another sign-in", async () => {
    const service = await protectedServer();
    const { idp, server } = await identityProvider(() => service, { nonce: "someone-else" });
    await expect(approve(await begin(server.id), idp)).rejects.toThrow(/no usable ID token/);
    expect(loadMcpRuntime(runtime.db, server.id)?.hasToken).toBe(false);
  });
});
