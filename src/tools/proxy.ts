import { isIP } from "node:net";

/**
 * The machine's own way out. Many sandboxes (Docker Sandboxes, corporate and CI
 * containers) have no direct route and no public DNS: everything goes through an
 * HTTP proxy named in the environment. Bun's `fetch` reads these variables by
 * itself; its WebSocket, node:http and child processes with a scrubbed
 * environment do not, so they ask here.
 */
const PROXY_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((name) => [name, name.toLowerCase()]);

/** Where the sandbox put the certificate of a proxy that inspects TLS. Paths, not secrets. */
const CA_ENV = [
  "NODE_EXTRA_CA_CERTS",
  "NODE_USE_SYSTEM_CA",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "CURL_CA_BUNDLE",
  "REQUESTS_CA_BUNDLE",
  "GIT_SSL_CAINFO",
];

const bare = (host: string) =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");

/** Whether NO_PROXY sends this address around the proxy: `*`, a name (and its subdomains), optionally with a port. */
function bypassesProxy(url: URL): boolean {
  const { NO_PROXY, no_proxy } = process.env;
  const host = bare(url.hostname);
  const port = url.port || (url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80");
  return (NO_PROXY || no_proxy || "")
    .split(/[\s,]+/)
    .filter(Boolean)
    .some((entry) => {
      if (entry === "*") return true;
      const withPort = isIP(bare(entry)) ? null : /^(.+):(\d+)$/.exec(entry);
      if (withPort && withPort[2] !== port) return false;
      const name = bare(withPort?.[1] ?? entry).replace(/^\*?\./, "");
      return host === name || (!isIP(host) && host.endsWith(`.${name}`));
    });
}

/** The HTTP proxy from the environment that carries this URL, if any; that proxy resolves the name. */
export function proxyFor(url: URL): URL | undefined {
  const { HTTPS_PROXY, https_proxy, HTTP_PROXY, http_proxy } = process.env;
  const secure = url.protocol === "https:" || url.protocol === "wss:";
  const raw = secure ? HTTPS_PROXY || https_proxy : HTTP_PROXY || http_proxy;
  return raw && !bypassesProxy(url) ? new URL(raw) : undefined;
}

/** Options for a WebSocket to this address: Bun's takes the proxy only when told. */
export function webSocketProxy(url: string): { proxy?: string } {
  const proxy = proxyFor(new URL(url));
  return proxy ? { proxy: proxy.href } : {};
}

/**
 * The variables a child process needs to reach the network from here. With
 * `credentials: false`, a proxy address that carries a password is left out,
 * for programs that must not see one.
 */
export function networkEnv(options: { credentials: boolean }): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of [...PROXY_ENV, ...CA_ENV]) {
    const value = process.env[key];
    if (!value || (!options.credentials && /^[^/]*(?:\/\/)?[^/@]*@/.test(value))) continue;
    env[key] = value;
  }
  return env;
}
