import type { IncomingMessage } from "node:http";
import type { Config } from "../core/config.js";
import { isLoopbackAddress } from "../ops/tailscale.js";
import type { HandlerDeps } from "./deps.js";
import { HttpError } from "./errors.js";
import { fromTrustedProxy, publicHost, viaPublicOrigin } from "./proxy-trust.js";

export function allowedHostValues(config: Config, port: number | undefined = config.port): Set<string> {
  const hosts = new Set<string>(["localhost", "127.0.0.1", "[::1]"].flatMap((host) => [host, `${host}:${port}`]));
  for (const host of config.allowedHosts) hosts.add(host.toLowerCase());
  const proxied = publicHost(config);
  if (proxied) hosts.add(proxied);
  const tailnetName = config.tailscaleHostname?.toLowerCase();
  if (tailnetName && tailnetName !== "auto") {
    hosts.add(tailnetName);
    hosts.add(`${tailnetName}:${port}`);
  }
  return hosts;
}

/**
 * This server's origin as the caller's browser sees it, taken from a Host header
 * on the allow-list. `tailscale serve` terminates TLS in front of the serve
 * socket, and a trusted proxy in front of PUBLIC_ORIGIN; every other listener is plain HTTP.
 */
export function requestOrigin(deps: Pick<HandlerDeps, "config" | "serveListener">, req: IncomingMessage): string {
  const host = requestHost(deps, req);
  if (!hostAllowed(deps, req, host)) {
    throw new HttpError(400, "open the dashboard by a host name this server allows (ALLOWED_HOSTS) and try again");
  }
  const https = deps.serveListener === true || viaPublicOrigin(deps.config, req);
  return `${https ? "https" : "http"}://${host}`;
}

/**
 * The host the caller asked for. For a `unix:` target `tailscale serve` sends
 * `Host: localhost` and puts the real one in X-Forwarded-Host, replacing whatever the
 * client sent. That header is believed only on the serve socket, where only tailscaled connects.
 */
function requestHost(deps: Pick<HandlerDeps, "serveListener">, req: IncomingMessage): string {
  const { "x-forwarded-host": forwarded } = req.headers;
  return (deps.serveListener && typeof forwarded === "string" ? forwarded : (req.headers.host ?? "")).toLowerCase();
}

function hostAllowed(deps: Pick<HandlerDeps, "config" | "serveListener">, req: IncomingMessage, host: string): boolean {
  const { config } = deps;
  if (allowedHostValues(config, req.socket.localPort ?? config.port).has(host)) return true;
  // A container or sandbox publishes this port on one it picks. A loopback name is what
  // guards against DNS rebinding; the port adds nothing, and Origin must still equal Host.
  if (!deps.serveListener && /^(localhost|127\.0\.0\.1|\[::1\]):\d{1,5}$/.test(host)) return true;
  // Serve and Funnel can publish on another port, such as 8443.
  return (
    deps.serveListener === true &&
    Boolean(config.tailscaleHostname) &&
    host.replace(/:\d{1,5}$/, "") === config.tailscaleHostname?.toLowerCase()
  );
}

/**
 * Returns a reason to refuse the request, or undefined when its Host and Origin are
 * acceptable. An authorization server sends the operator's browser to the OAuth callback
 * from its own site, so there a cross-site page load is expected; the one-time `state` guards it.
 */
export function checkRequestOrigin(
  deps: Pick<HandlerDeps, "config" | "serveListener">,
  req: IncomingMessage,
  oauthCallback: boolean,
): string | undefined {
  const host = requestHost(deps, req);
  if ((deps.serveListener || !deps.config.socketPath) && !hostAllowed(deps, req, host)) return "unexpected Host header";
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let originHost: string;
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      return "invalid Origin header";
    }
    if (originHost !== host || !hostAllowed(deps, req, originHost)) return "cross-origin requests are not allowed";
  }
  const { "sec-fetch-site": site, "sec-fetch-mode": mode } = req.headers;
  if (oauthCallback && (mode === undefined || mode === "navigate")) return undefined;
  if (site !== undefined && site !== "same-origin" && site !== "none") return "cross-site requests are not allowed";
  return undefined;
}

/**
 * A caller on this machine over the main listener: TCP loopback, our own unix
 * socket, or the Docker bridge in the loopback-published profile. Never the
 * serve socket, whose callers are tailnet devices.
 */
export function localCaller(deps: Pick<HandlerDeps, "config" | "serveListener">, req: IncomingMessage): boolean {
  if (deps.serveListener) return false;
  // A proxy on this machine connects from loopback on behalf of someone else.
  if (req.headers["x-forwarded-for"] !== undefined || fromTrustedProxy(deps.config, req)) return false;
  if (deps.config.socketPath || deps.config.dockerLoopback) return true;
  return isLoopbackAddress(req.socket.remoteAddress ?? "");
}
