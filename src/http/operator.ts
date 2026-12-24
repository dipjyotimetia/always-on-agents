import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import { login, revoke, session, SESSION_SECONDS, verifier } from "../operator/sessions.js";
import { recordAudit } from "../ops/audit.js";
import { log } from "../ops/log.js";
import { countIncident } from "../ops/telemetry/metrics.js";
import { tailnetOperator, type Operator } from "./auth.js";
import { secretsEqual } from "../util/secrets-equal.js";
import { HttpError } from "./errors.js";
import { checkRateLimit, rateLimitExhausted } from "../core/ratelimit.js";
import { isLoopbackAddress, isTailnetAddress } from "../ops/tailscale.js";
import { fromTrustedProxy, proxiedClient, viaPublicOrigin } from "./proxy-trust.js";
import type { HandlerDeps } from "./deps.js";
import * as z from "zod/mini";
import { authRoutes } from "./ui/contract.js";
import type { AuthStatusResponse, LoginResponse } from "./ui/types.js";

const cookieName = "nightporter_session";

function credential(req: IncomingMessage) {
  const header = req.headers.authorization;
  if (header !== undefined) return { cli: true, token: /^Bearer ([a-f0-9]{64})$/i.exec(header)?.[1] };
  const token = /(?:^|;\s*)nightporter_session=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie ?? "")?.[1];
  return { cli: false, token };
}

/**
 * The caller for rate limits. On the serve socket every connection comes from
 * tailscaled, so the address it forwards (and only a tailnet one) names the
 * device; elsewhere the socket peer does, or the address a trusted reverse
 * proxy forwards. Unix sockets have no peer address.
 */
export function clientKey(
  deps: Pick<HandlerDeps, "serveListener" | "config">,
  req: { headers: IncomingHttpHeaders; socket: { remoteAddress?: string | undefined } },
): string {
  if (deps.serveListener) {
    const forwarded = req.headers["x-forwarded-for"];
    const last =
      typeof forwarded === "string"
        ? forwarded
            .split(",")
            .map((item) => item.trim())
            .at(-1)
        : undefined;
    if (last && isTailnetAddress(last)) return `tailnet:${last}`;
    // Funnel callers are public addresses, still forwarded by tailscaled itself.
    return last && viaFunnel(req) && isIP(last) ? `funnel:${last}` : "serve";
  }
  const proxied = proxiedClient(deps.config, req);
  return proxied ? `proxied:${proxied}` : (req.socket.remoteAddress ?? "socket");
}

/** True when Tailscale Funnel (the public internet) proxied this request. */
export function viaFunnel(req: { headers: IncomingHttpHeaders }): boolean {
  return req.headers["tailscale-funnel-request"] !== undefined;
}

export function safeTransport(deps: Pick<HandlerDeps, "config" | "serveListener">, req: IncomingMessage): boolean {
  if (viaFunnel(req)) return false;
  if (deps.serveListener) return true;
  // The proxy ends TLS, and the cookie is marked Secure for it.
  if (viaPublicOrigin(deps.config, req)) return true;
  if (!deps.config.dockerLoopback && !isLoopbackAddress(req.socket.remoteAddress ?? "")) return false;
  // The supplied Docker profile publishes this listener only on host loopback.
  return /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(req.headers.host ?? "");
}

export function activeSession(deps: Pick<HandlerDeps, "db" | "config" | "serveListener">, req: IncomingMessage) {
  const { token, cli } = credential(req);
  return token && safeTransport(deps, req) ? session(deps.db, deps.config, token, cli) : undefined;
}

/**
 * Who is operating this request, or undefined: a session, the operator secret or a
 * tailnet user. Throws 429 once a client has sent too many wrong secrets. From then on
 * its secret is not compared, so a right guess looks like a wrong one, while a session
 * or a tailnet identity still works.
 */
export async function requestOperator(deps: HandlerDeps, req: IncomingMessage): Promise<Operator | undefined> {
  // An expired CLI credential must never silently fall back to ambient identity.
  if (req.headers.authorization !== undefined) return activeSession(deps, req);
  const signedIn = activeSession(deps, req);
  if (signedIn) return signedIn;
  const { "x-approval-secret": secret } = req.headers;
  let refused = false;
  if (secret !== undefined) {
    // Its own bucket: requests without a secret, such as a signed-out tab's, must not use it up.
    const bucket = `secret:${clientKey(deps, req)}`;
    refused = rateLimitExhausted(deps.db, bucket, deps.config.rateLimitPerMinute);
    if (!refused) {
      if (secretsEqual(String(secret), deps.config.approvalSecret)) return { via: "secret" };
      checkRateLimit(deps.db, bucket, deps.config.rateLimitPerMinute);
    }
  }
  // Behind a proxy the peer is the proxy, so its tailnet identity says nothing about the caller.
  const tailscale = fromTrustedProxy(deps.config, req) ? undefined : deps.tailscale;
  const operator = await tailnetOperator(deps.config, req, tailscale, deps.serveListener);
  if (!operator && refused) {
    countIncident("nightporter.http.rate_limited", { route: "operator" });
    throw new HttpError(429, "too many failed sign-ins");
  }
  return operator;
}

let verifying = 0;
export async function authRoute(
  deps: HandlerDeps,
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  body: () => Promise<Record<string, unknown>>,
  reply: (status: number, payload: unknown) => void,
): Promise<void> {
  const { db, config } = deps;
  if (req.method === "GET" && path === "/api/auth/status") {
    const status: AuthStatusResponse = {
      passwordConfigured: Boolean(verifier(config)),
      tailscale: config.tailscaleUsers.length > 0,
    };
    return reply(200, status);
  }
  if (req.method !== "POST" || !["/api/auth/login", "/api/auth/logout"].includes(path)) {
    return reply(404, { error: "not found" });
  }
  if (!safeTransport(deps, req)) return reply(403, { error: "Use localhost, Tailscale Serve or PUBLIC_ORIGIN." });
  if (req.headers["x-nightporter-csrf"] !== "1") return reply(403, { error: "missing x-nightporter-csrf header" });
  const cookie = (value: string, age: number) =>
    res.setHeader(
      "Set-Cookie",
      `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${deps.serveListener || viaPublicOrigin(config, req) ? "; Secure" : ""}`,
    );
  if (path === "/api/auth/logout") {
    const { token, cli } = credential(req);
    if (token) {
      revoke(db, token);
      log.info("operator_logout");
    }
    if (!cli) cookie("", 0);
    return reply(200, { ok: true });
  }
  const client = clientKey(deps, req);
  if (
    !checkRateLimit(db, `login:${client}`, Math.min(10, config.rateLimitPerMinute)).allowed ||
    !checkRateLimit(db, "login-global", 60).allowed ||
    verifying >= 2
  ) {
    return reply(429, { error: "Too many sign-in attempts. Try again in a minute." });
  }
  let input: Record<string, unknown>;
  try {
    input = await body();
  } catch (error) {
    if (error instanceof HttpError) throw error;
    return reply(400, { error: "Invalid login request." });
  }
  const parsed = z.safeParse(authRoutes.login.body, input);
  if (!parsed.success) return reply(400, { error: "Invalid login request." });
  const { password } = parsed.data;
  const cli = parsed.data.client === "cli";
  if (verifying >= 2) return reply(429, { error: "Login busy. Try again shortly." });
  verifying++;
  try {
    const result = await login(db, config, password, cli);
    log.info("operator_login", { cli, success: Boolean(result) });
    if (!result) return reply(401, { error: "Sign-in failed." });
    recordAudit(db, {
      actor: "operator-password",
      action: "operator.sign_in",
      detail: cli ? "command line" : "browser",
    });
    if (!cli) cookie(result.token, SESSION_SECONDS);
    const response: LoginResponse = cli ? result : { expiresAt: result.expiresAt };
    return reply(200, response);
  } finally {
    verifying--;
  }
}
