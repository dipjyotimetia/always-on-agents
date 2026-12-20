import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Config } from "../core/config.js";
import { isTailnetAddress, type TailnetIdentity, type TailscaleClient } from "./tailscale.js";

import type { Operator } from "./ui/types.js";

export type { Operator };

/**
 * Compare two secrets in constant time. Both sides are hashed first, so the
 * comparison takes the same time whatever their lengths and never throws.
 */
export function secretsEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(a), digest(b));
}

/**
 * Identity headers from `tailscale serve` are believed only on the private serve
 * socket. Any local process can reach TCP loopback, including MCP servers and
 * commands the agent runs, so headers there are ignored.
 */
export function trustsServeHeaders(config: Config): boolean {
  return config.tailscaleUsers.length > 0 && Boolean(config.tailscaleServeSocket);
}

/**
 * Who is operating this request, or undefined. The operator secret always works.
 * With TAILSCALE_USERS set, a listed tailnet user is also accepted when:
 * - they connect straight to a tailnet address and tailscaled names them, or
 * - `tailscale serve` proxied them in through the serve socket (`viaServe`), and
 *   tailscaled agrees about the forwarded address.
 * Tagged devices and this machine itself never count, so the agent cannot
 * approve its own actions by calling the API from here.
 */
export async function authenticateOperator(
  config: Config, req: IncomingMessage, tailscale: TailscaleClient | undefined, viaServe = false,
): Promise<Operator | undefined> {
  const secret = req.headers["x-approval-secret"];
  if (typeof secret === "string" && secretsEqual(secret, config.approvalSecret)) return { via: "secret" };
  if (!tailscale || config.tailscaleUsers.length === 0) return undefined;

  const peer = String(req.socket.remoteAddress ?? "").replace(/^::ffff:/i, "");
  try {
    if (!viaServe) {
      return isTailnetAddress(peer) ? accept(config, peer, await tailscale.whois(peer), tailscale) : undefined;
    }
    if (!trustsServeHeaders(config)) return undefined;
    if (req.headers["tailscale-funnel-request"] !== undefined) return undefined;
    const claimed = header(req, "tailscale-user-login")?.toLowerCase();
    if (!claimed || claimed.startsWith("=?")) return undefined;
    const forwarded = header(req, "x-forwarded-for")?.split(",").map((item) => item.trim()).at(-1);
    if (!forwarded || !isTailnetAddress(forwarded)) return undefined;
    const identity = await tailscale.whois(forwarded);
    if (!identity || identity.login !== claimed) return undefined;
    return accept(config, forwarded, identity, tailscale);
  } catch {
    return undefined;
  }
}

async function accept(
  config: Config, address: string, identity: TailnetIdentity | undefined, tailscale: TailscaleClient,
): Promise<Operator | undefined> {
  if (!identity || identity.tagged || !config.tailscaleUsers.includes(identity.login)) return undefined;
  if (!nodeAllowed(config, identity)) return undefined;
  // Requests from this machine (the agent, its tools, MCP servers) carry the owner's login.
  const self = await tailscale.self();
  if (!self?.nodeId || !identity.nodeId || identity.nodeId === self.nodeId) return undefined;
  const bare = address.toLowerCase().replace(/^::ffff:/, "");
  if (self.ips.some((ip) => ip.toLowerCase() === bare)) return undefined;
  return { via: "tailscale", login: identity.login, name: identity.displayName, node: identity.node };
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * TAILSCALE_NODES, when set, narrows operator access to named devices: a full
 * MagicDNS name, its first label, or a stable node id.
 */
export function nodeAllowed(config: Pick<Config, "tailscaleNodes">, identity: Pick<TailnetIdentity, "node" | "nodeId">): boolean {
  if (config.tailscaleNodes.length === 0) return true;
  const full = identity.node.toLowerCase();
  const short = full.split(".")[0] ?? "";
  const id = identity.nodeId.toLowerCase();
  return config.tailscaleNodes.some((entry) =>
    entry !== "" && ((full !== "" && entry === full) || (short !== "" && entry === short) || (id !== "" && entry === id)));
}
