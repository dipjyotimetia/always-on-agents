import type { IncomingHttpHeaders } from "node:http";
import { BlockList, isIP } from "node:net";
import type { Config } from "../core/config.js";

/**
 * Requests that a reverse proxy the operator runs (Caddy, nginx, cloudflared)
 * passes on. Nothing a proxy says is believed unless the connection comes from
 * an address in TRUSTED_PROXIES, and PUBLIC_ORIGIN names the one HTTPS origin
 * it serves.
 */
type ProxyConfig = Pick<Config, "trustedProxies" | "publicOrigin">;
type ProxiedRequest = { headers: IncomingHttpHeaders; socket: { remoteAddress?: string | undefined } };

/** Parse TRUSTED_PROXIES entries: addresses or CIDR ranges. Throws on anything else. */
export function proxyList(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = "", bits, ...rest] = entry.split("/");
    const version = isIP(address);
    const prefix = bits === undefined ? undefined : Number(bits);
    if (
      !version ||
      rest.length > 0 ||
      (prefix !== undefined && (!/^\d+$/.test(bits ?? "") || prefix < 1 || prefix > (version === 4 ? 32 : 128)))
    ) {
      throw new Error(`TRUSTED_PROXIES: ${entry} is not an IP address or CIDR range`);
    }
    const family = version === 4 ? "ipv4" : "ipv6";
    if (prefix === undefined) list.addAddress(address, family);
    else list.addSubnet(address, prefix, family);
  }
  return list;
}

const lists = new WeakMap<readonly string[], BlockList>();

/** The connection itself comes from a trusted proxy. */
export function fromTrustedProxy(config: ProxyConfig, req: ProxiedRequest): boolean {
  if (config.trustedProxies.length === 0) return false;
  const peer = String(req.socket.remoteAddress ?? "").replace(/^::ffff:/i, "");
  const version = isIP(peer);
  if (!version) return false;
  let list = lists.get(config.trustedProxies);
  if (!list) {
    list = proxyList(config.trustedProxies);
    lists.set(config.trustedProxies, list);
  }
  return list.check(peer, version === 4 ? "ipv4" : "ipv6");
}

export function publicHost(config: Pick<Config, "publicOrigin">): string | undefined {
  return config.publicOrigin ? new URL(config.publicOrigin).host.toLowerCase() : undefined;
}

/** The browser reached PUBLIC_ORIGIN over HTTPS, through a trusted proxy. */
export function viaPublicOrigin(config: ProxyConfig, req: ProxiedRequest): boolean {
  const host = publicHost(config);
  return (
    host !== undefined &&
    fromTrustedProxy(config, req) &&
    String(req.headers.host ?? "").toLowerCase() === host &&
    String(req.headers["x-forwarded-proto"] ?? "")
      .split(",")
      .at(-1)
      ?.trim()
      .toLowerCase() === "https"
  );
}

/** The caller a trusted proxy names: the address it appended itself, last in x-forwarded-for. */
export function proxiedClient(config: ProxyConfig, req: ProxiedRequest): string | undefined {
  if (!fromTrustedProxy(config, req)) return undefined;
  const { "x-forwarded-for": forwarded } = req.headers;
  const last = typeof forwarded === "string" ? forwarded.split(",").at(-1)?.trim() : undefined;
  return last && isIP(last) ? last : undefined;
}
