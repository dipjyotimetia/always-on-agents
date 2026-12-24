import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";

/*
 * An MCP server made with the official SDK, behind its own sign-in service: clients register themselves, a code is
 * worth one use, access tokens end, and a refresh token works once.
 */
export type OauthMcp = {
  url: string;
  /** Every grant the token endpoint was asked for. */
  grants: string[];
  /** Access tokens end now; with `refresh` the refresh tokens do as well. */
  end(what?: { refresh: boolean }): void;
  /** What the token endpoint answers while set, instead of a token. */
  down: number | undefined;
  stop(): Promise<void>;
};

export function startOauthMcp(): OauthMcp {
  const clients = new Set<string>();
  const codes = new Map<string, string>();
  const access = new Set<string>();
  const refresh = new Set<string>();

  async function mcp(request: Request): Promise<Response> {
    // A new server for each request, as one without sessions is run.
    const server = new McpServer({ name: "shelf", version: "1.0.0" });
    server.registerTool("count_books", { description: "Count the books", annotations: { readOnlyHint: true } }, () => ({
      content: [{ type: "text", text: "There are 41 books." }],
    }));
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    return await transport.handleRequest(request);
  }

  async function token(request: Request): Promise<Response> {
    const form = new URLSearchParams(await request.text());
    const grant = form.get("grant_type") ?? "";
    oauth.grants.push(grant);
    if (oauth.down !== undefined) return new Response("<html>Bad gateway</html>", { status: oauth.down });
    const given = form.get(grant === "refresh_token" ? "refresh_token" : "code") ?? "";
    const challenge = codes.get(given);
    const verifier = new Bun.CryptoHasher("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
    const good = grant === "refresh_token" ? refresh.delete(given) : codes.delete(given) && challenge === verifier;
    if (!clients.has(form.get("client_id") ?? "")) return Response.json({ error: "invalid_client" }, { status: 401 });
    if (!good) return Response.json({ error: "invalid_grant" }, { status: 400 });
    const [next, renewal] = [randomUUID(), randomUUID()];
    access.add(next);
    refresh.add(renewal);
    return Response.json({ access_token: next, token_type: "bearer", expires_in: 3600, refresh_token: renewal });
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname, searchParams, origin } = new URL(request.url);
      const metadata = "/.well-known/oauth-protected-resource/mcp";
      if (pathname === metadata) return Response.json({ resource: `${origin}/mcp`, authorization_servers: [origin] });
      if (pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      if (pathname === "/register") {
        const id = randomUUID();
        clients.add(id);
        return Response.json({ ...Object(await request.json()), client_id: id }, { status: 201 });
      }
      if (pathname === "/authorize") {
        const code = randomUUID();
        codes.set(code, searchParams.get("code_challenge") ?? "");
        const back = new URL(searchParams.get("redirect_uri") ?? "");
        back.search = String(new URLSearchParams({ code, state: searchParams.get("state") ?? "" }));
        return Response.redirect(back.href);
      }
      if (pathname === "/token") return await token(request);
      if (pathname !== "/mcp") return new Response("not found", { status: 404 });
      if (access.has(request.headers.get("authorization")?.replace("Bearer ", "") ?? "")) return await mcp(request);
      const challenge = `Bearer resource_metadata="${origin}${metadata}"`;
      return new Response("", { status: 401, headers: { "www-authenticate": challenge } });
    },
  });

  const oauth: OauthMcp = {
    url: `http://127.0.0.1:${server.port}/mcp`,
    grants: [],
    down: undefined,
    end({ refresh: all } = { refresh: false }) {
      access.clear();
      if (all) refresh.clear();
    },
    stop: () => server.stop(true),
  };
  return oauth;
}
