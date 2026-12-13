import { request } from "node:http";
import { isIP } from "node:net";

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

/** The parts of the tailscaled LocalAPI this runtime uses. Tests pass a fake. */
export type TailscaleClient = {
  whois(address: string): Promise<TailnetIdentity | undefined>;
  self(): Promise<TailnetSelf | undefined>;
};

/** True for addresses tailscale hands out: 100.64.0.0/10 and fd7a:115c:a1e0::/48. */
export function isTailnetAddress(address: string): boolean {
  const value = address.toLowerCase().replace(/^::ffff:/, "");
  if (isIP(value) === 4) {
    const [a, b] = value.split(".").map(Number);
    return a === 100 && b! >= 64 && b! <= 127;
  }
  if (isIP(value) === 6) return /^fd7a:115c:a1e0:/.test(value);
  return false;
}

export function isLoopbackAddress(address: string): boolean {
  const value = address.toLowerCase().replace(/^::ffff:/, "");
  return value === "::1" || /^127\./.test(value);
}

/**
 * Talks to tailscaled over its unix socket. Read-only calls (status, whois) need
 * no operator rights. Answers are cached briefly so a page load costs one lookup.
 */
export function createTailscaleClient(socketPath: string, ttlMs = 30_000): TailscaleClient {
  const cache = new Map<string, { at: number; value: Promise<unknown> }>();
  const cached = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value as Promise<T>;
    const value = load().catch((error: unknown) => {
      cache.delete(key);
      throw error;
    });
    cache.set(key, { at: Date.now(), value });
    if (cache.size > 512) cache.delete(cache.keys().next().value!);
    return value;
  };
  const get = (pathname: string) => localApi(socketPath, pathname);
  return {
    whois(address) {
      const ip = address.replace(/^::ffff:/, "");
      return cached(`whois:${ip}`, async () => {
        const body = await get(`/localapi/v0/whois?addr=${encodeURIComponent(ip)}`);
        return body ? parseWhois(body) : undefined;
      });
    },
    self() {
      return cached("self", async () => {
        const body = await get("/localapi/v0/status?peers=false");
        return body ? parseSelf(body) : undefined;
      });
    },
  };
}

export function parseWhois(body: unknown): TailnetIdentity | undefined {
  const record = body as {
    Node?: { ID?: unknown; StableID?: unknown; Name?: unknown; Tags?: unknown };
    UserProfile?: { LoginName?: unknown; DisplayName?: unknown };
  };
  const login = record.UserProfile?.LoginName;
  if (typeof login !== "string" || !login) return undefined;
  const tags = Array.isArray(record.Node?.Tags) ? record.Node.Tags : [];
  return {
    login: login.toLowerCase(),
    displayName: typeof record.UserProfile?.DisplayName === "string" ? record.UserProfile.DisplayName : login,
    node: typeof record.Node?.Name === "string" ? record.Node.Name.replace(/\.$/, "") : "",
    // Status.Self.ID is a StableNodeID; Node.ID here is a different (numeric) id.
    nodeId: typeof record.Node?.StableID === "string" ? record.Node.StableID : "",
    tagged: tags.length > 0,
  };
}

export function parseSelf(body: unknown): TailnetSelf | undefined {
  const self = (body as { Self?: { ID?: unknown; DNSName?: unknown; TailscaleIPs?: unknown } }).Self;
  if (!self) return undefined;
  return {
    nodeId: String(self.ID ?? ""),
    dnsName: typeof self.DNSName === "string" ? self.DNSName.replace(/\.$/, "").toLowerCase() : "",
    ips: Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs.filter((ip): ip is string => typeof ip === "string") : [],
  };
}

function localApi(socketPath: string, pathname: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    // The LocalAPI refuses requests with any other Host, and any Origin or Referer.
    const req = request({ socketPath, path: pathname, method: "GET", headers: { host: "local-tailscaled.sock" }, timeout: 3_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        if (res.statusCode === 404) return resolve(undefined);
        if (res.statusCode !== 200) return reject(new Error(`tailscaled answered ${res.statusCode}`));
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (error) {
          reject(error);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("tailscaled timed out")));
    req.on("error", reject);
    req.end();
  });
}
