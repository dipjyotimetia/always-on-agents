import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Config } from "../config.js";
import {
  isLoopbackAddress, isTailnetAddress, type TailnetIdentity, type TailscaleClient,
} from "../tailscale/client.js";

export type Operator =
  | { via: "secret" }
  | { via: "tailscale"; login: string; name: string; node: string };

export function secretsEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * Loopback callers may vouch for a tailnet user with the headers `tailscale serve`
 * adds, but only when nothing the agent drives can reach loopback: commands run
 * without host networking (or need approval when unsandboxed) and fetches
 * refuse private addresses.
 */
export function trustsServeHeaders(config: Config): boolean {
  return config.tailscaleUsers.length > 0 && !config.sandboxNetwork && !config.webFetchAllowPrivate;
}

/**
 * Who is operating this request, or undefined. The operator secret always works.
 * With TAILSCALE_USERS set, a listed tailnet user is also accepted when:
 * - they connect straight to a tailnet address and tailscaled names them, or
 * - `tailscale serve` proxied them in from loopback, and tailscaled agrees about
 *   the forwarded address.
 * Tagged devices and this machine itself never count, so the agent cannot
 * approve its own actions by calling the API from here.
 */
export async function authenticateOperator(
  config: Config, req: IncomingMessage, tailscale: TailscaleClient | undefined,
): Promise<Operator | undefined> {
  const secret = req.headers["x-approval-secret"];
  if (typeof secret === "string" && secretsEqual(secret, config.approvalSecret)) return { via: "secret" };
  if (!tailscale || config.tailscaleUsers.length === 0) return undefined;

  const peer = String(req.socket.remoteAddress ?? "").replace(/^::ffff:/i, "");
  try {
    if (isTailnetAddress(peer)) {
      return accept(config, await tailscale.whois(peer), tailscale);
    }
    if (!isLoopbackAddress(peer) || !trustsServeHeaders(config)) return undefined;
    if (req.headers["tailscale-funnel-request"] !== undefined) return undefined;
    const claimed = header(req, "tailscale-user-login")?.toLowerCase();
    if (!claimed || claimed.startsWith("=?")) return undefined;
    const forwarded = header(req, "x-forwarded-for")?.split(",").map((item) => item.trim()).at(-1);
    if (!forwarded || !isTailnetAddress(forwarded)) return undefined;
    const identity = await tailscale.whois(forwarded);
    if (!identity || identity.login !== claimed) return undefined;
    return accept(config, identity, tailscale);
  } catch {
    return undefined;
  }
}

async function accept(
  config: Config, identity: TailnetIdentity | undefined, tailscale: TailscaleClient,
): Promise<Operator | undefined> {
  if (!identity || identity.tagged || !config.tailscaleUsers.includes(identity.login)) return undefined;
  const self = await tailscale.self();
  if (!self || !self.nodeId || identity.nodeId === self.nodeId) return undefined;
  return { via: "tailscale", login: identity.login, name: identity.displayName, node: identity.node };
}

function header(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}
