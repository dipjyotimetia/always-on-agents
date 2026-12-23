import { request } from "node:http";
import { isIP } from "node:net";
import { parseJson, recordOrEmpty, stringField, textOf } from "../util/json.js";
import { asError } from "../util/errors.js";

/** Who is on the other end of a tailnet connection, as tailscaled reports it. */
export type TailnetIdentity = {
  login: string;
  displayName: string;
  node: string;
  nodeId: string;
  tagged: boolean;
};

export type TailnetSelf = {
  nodeId: string;
  dnsName: string;
  ips: string[];
};

/** What `tailscale serve` and `tailscale funnel` publish on this machine. */
export type TailnetServe = {
  /** host:port pairs that Funnel exposes to the internet. */
  funnel: string[];
  /** host:port pairs served on the tailnet. */
  web: string[];
  /** Proxy targets, e.g. http://127.0.0.1:8787 or unix:/run/nightporter/serve.sock. */
  targets: string[];
};

/** The parts of the tailscaled LocalAPI this runtime uses. Tests pass a fake. */
export interface TailscaleClient {
  whois(address: string): Promise<TailnetIdentity | undefined>;
  self(): Promise<TailnetSelf | undefined>;
  serve(): Promise<TailnetServe | undefined>;
}

/** True for addresses tailscale hands out: 100.64.0.0/10 and fd7a:115c:a1e0::/48. */
export function isTailnetAddress(address: string): boolean {
  const value = address.toLowerCase().replace(/^::ffff:/, "");
  if (isIP(value) === 4) {
    const [a, b] = value.split(".").map(Number);
    return a === 100 && b !== undefined && b >= 64 && b <= 127;
  }
  if (isIP(value) === 6) return value.startsWith("fd7a:115c:a1e0:");
  return false;
}

export function isLoopbackAddress(address: string): boolean {
  const value = address.toLowerCase().replace(/^::ffff:/, "");
  return value === "::1" || value.startsWith("127.");
}

/**
 * Talks to tailscaled over its unix socket. Read-only calls (status, whois) need
 * no operator rights. Answers are cached briefly so a page load costs one lookup.
 */
export function createTailscaleClient(socketPath: string, ttlMs = 30_000): TailscaleClient {
  const whoisCache = ttlCache<TailnetIdentity | undefined>(ttlMs);
  const selfCache = ttlCache<TailnetSelf | undefined>(ttlMs);
  const serveCache = ttlCache<TailnetServe | undefined>(ttlMs);
  const get = (pathname: string) => localApi(socketPath, pathname);
  return {
    whois(address) {
      const ip = address.replace(/^::ffff:/, "");
      return whoisCache(`whois:${ip}`, async () => {
        const body = await get(`/localapi/v0/whois?addr=${encodeURIComponent(ip)}`);
        return body ? parseWhois(body) : undefined;
      });
    },
    self() {
      return selfCache("self", async () => {
        const body = await get("/localapi/v0/status?peers=false");
        return body ? parseSelf(body) : undefined;
      });
    },
    serve() {
      return serveCache("serve", async () => {
        const body = await get("/localapi/v0/serve-config");
        return body ? parseServeConfig(body) : undefined;
      });
    },
  };
}

/** A key-value cache whose entries expire after ttlMs; a failed load is not kept. */
function ttlCache<T>(ttlMs: number): (key: string, load: () => Promise<T>) => Promise<T> {
  const cache = new Map<string, { at: number; value: Promise<T> }>();
  return (key, load) => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
    const value = load().catch((error: unknown) => {
      cache.delete(key);
      throw error;
    });
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 512) {
      const oldest = cache.keys().next();
      if (!oldest.done) cache.delete(oldest.value);
    }
    return value;
  };
}

/** Read the WhoIsResponse fields this runtime uses: Node and UserProfile. */
export function parseWhois(body: unknown): TailnetIdentity | undefined {
  const { Node: rawNode, UserProfile: rawProfile } = recordOrEmpty(body);
  const node = recordOrEmpty(rawNode);
  const profile = recordOrEmpty(rawProfile);
  const login = stringField(profile, "LoginName");
  if (!login) return undefined;
  const { Tags: tags } = node;
  return {
    login: login.toLowerCase(),
    displayName: stringField(profile, "DisplayName") ?? login,
    node: stringField(node, "Name")?.replace(/\.$/, "") ?? "",
    // Status.Self.ID is a StableNodeID; Node.ID here is a different (numeric) id.
    nodeId: stringField(node, "StableID") ?? "",
    tagged: Array.isArray(tags) && tags.length > 0,
  };
}

/** Read the Status.Self fields this runtime uses. */
export function parseSelf(body: unknown): TailnetSelf | undefined {
  const { Self: self } = recordOrEmpty(body);
  if (!self) return undefined;
  const fields = recordOrEmpty(self);
  const { ID: id, TailscaleIPs: ips } = fields;
  return {
    nodeId: textOf(id),
    dnsName: stringField(fields, "DNSName")?.replace(/\.$/, "").toLowerCase() ?? "",
    ips: Array.isArray(ips) ? ips.filter((ip): ip is string => typeof ip === "string") : [],
  };
}

/**
 * Read an ipn.ServeConfig: AllowFunnel maps host:port to true, Web maps host:port to
 * handlers whose Proxy field is the target, and TCP ports may forward straight to one.
 * Commands run without --bg keep their part under Foreground, and Tailscale Services
 * under Services; both are as reachable as the rest.
 */
export function parseServeConfig(body: unknown): TailnetServe {
  const funnel = new Set<string>();
  const web = new Set<string>();
  const targets = new Set<string>();
  const read = (value: unknown): void => {
    const {
      AllowFunnel: rawFunnel,
      Web: rawWeb,
      TCP: rawTcp,
      Foreground: foreground,
      Services: services,
    } = recordOrEmpty(value);
    for (const [hostPort, on] of Object.entries(recordOrEmpty(rawFunnel))) if (on === true) funnel.add(hostPort);
    for (const [hostPort, site] of Object.entries(recordOrEmpty(rawWeb))) {
      web.add(hostPort);
      const { Handlers: handlers } = recordOrEmpty(site);
      for (const handler of Object.values(recordOrEmpty(handlers))) {
        const proxy = stringField(recordOrEmpty(handler), "Proxy");
        if (proxy) targets.add(proxy);
      }
    }
    for (const port of Object.values(recordOrEmpty(rawTcp))) {
      const forward = stringField(recordOrEmpty(port), "TCPForward");
      if (forward) targets.add(forward);
    }
    for (const nested of [foreground, services]) Object.values(recordOrEmpty(nested)).forEach(read);
  };
  read(body);
  return { funnel: [...funnel].sort(), web: [...web].sort(), targets: [...targets].sort() };
}

function localApi(socketPath: string, pathname: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // The LocalAPI refuses requests with any other Host, and any Origin or Referer.
    const req = request(
      { socketPath, path: pathname, method: "GET", headers: { host: "local-tailscaled.sock" }, timeout: 3_000 },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        // tailscaled restarted halfway through its answer: there is no "end" then.
        res.on("error", reject);
        res.on("close", () => reject(new Error("tailscaled closed the connection")));
        res.on("end", () => {
          if (res.statusCode === 404) return resolve(undefined);
          if (res.statusCode !== 200) return reject(new Error(`tailscaled answered ${res.statusCode}`));
          try {
            resolve(parseJson(Buffer.concat(chunks).toString("utf8")));
          } catch (error) {
            reject(asError(error));
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("tailscaled timed out")));
    req.on("error", reject);
    req.end();
  });
}
