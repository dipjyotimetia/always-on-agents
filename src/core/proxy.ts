import { type BlockList, isIP } from "node:net";
import { addressList } from "../util/ip.js";
import { envSecret, envString } from "./env.js";

/**
 * The machine's own way out. Many sandboxes (Docker Sandboxes, corporate and CI
 * containers) have no direct route and no public DNS: everything goes through an
 * HTTP proxy named in the environment. Bun's `fetch` reads these variables by
 * itself; its WebSocket, node:http and child processes with a scrubbed
 * environment do not, so they ask here. Both must give the same answer, or a
 * request that was checked as direct would leave through the proxy.
 */
const PROXY_NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"] as const;
type ProxyName = (typeof PROXY_NAMES)[number];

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

/** This machine is never behind the proxy: a local model, the CLI's own server, SearXNG on localhost. */
const LOOPBACK = ["localhost", "127.0.0.0/8", "::1"];

const bare = (host: string) =>
  host
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");

/** The lower-case name wins, as it does in Bun and curl. NAME_FILE works as for every other secret. */
const given = (name: ProxyName) => process.env[name.toLowerCase()]?.trim() || envSecret(name)?.trim();

/** The proxy for http or https addresses. Never puts the value in an error: it may hold a password. */
function proxyAddress(secure: boolean): URL | undefined {
  const own = secure ? "HTTPS_PROXY" : "HTTP_PROXY";
  const name = given(own) ? own : "ALL_PROXY";
  const raw = given(name);
  if (!raw) return undefined;
  const url = URL.parse(raw.includes("://") ? raw : `http://${raw}`);
  if (!url?.hostname) throw new Error(`${name} must be the address of a proxy, such as http://proxy.example:3128`);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error(
      `${name}: ${url.protocol}// proxies are not supported, only http:// and https://. Put an HTTP proxy such as Privoxy in front of it`,
    );
  return url;
}

function exceptions(): string[] {
  const raw = process.env["no_proxy"]?.trim() || envString("NO_PROXY") || "";
  return [...new Set([...raw.split(/[\s,]+/).filter(Boolean), ...LOOPBACK])];
}

/** The addresses and ranges among the exceptions; what is neither is a name. */
function rangeOf(entry: string): BlockList | undefined {
  try {
    return addressList("NO_PROXY", [entry]);
  } catch {
    return undefined;
  }
}

/** Whether NO_PROXY sends this address around the proxy: `*`, a name (and its subdomains) or an address, each optionally with a port, or a CIDR range. */
function bypassesProxy(url: URL): boolean {
  const host = bare(url.hostname);
  const version = isIP(host);
  const port = url.port || (url.protocol === "https:" || url.protocol === "wss:" ? "443" : "80");
  return exceptions().some((entry) => {
    if (entry === "*") return true;
    if (entry.includes("/")) return version !== 0 && rangeOf(entry)?.check(host, version === 4 ? "ipv4" : "ipv6");
    const withPort = isIP(bare(entry)) ? null : /^(.+):(\d+)$/.exec(entry);
    if (withPort && withPort[2] !== port) return false;
    const name = bare(withPort?.[1] ?? entry).replace(/^\*?\./, "");
    return host === name || (version === 0 && host.endsWith(`.${name}`));
  });
}

/** The HTTP proxy from the environment that carries this URL, if any; that proxy resolves the name. */
export function proxyFor(url: URL): URL | undefined {
  const proxy = proxyAddress(url.protocol === "https:" || url.protocol === "wss:");
  return proxy && !bypassesProxy(url) ? proxy : undefined;
}

/** Options for a WebSocket to this address: Bun's takes the proxy only when told. */
export function webSocketProxy(url: string): { proxy?: string } {
  const proxy = proxyFor(new URL(url));
  return proxy ? { proxy: proxy.href } : {};
}

/** Stops startup on a proxy that nothing here could use. Asks for every name, so that all are known settings. */
export function assertProxy(): void {
  for (const name of PROXY_NAMES) envSecret(name);
  envString("NO_PROXY");
  proxyAddress(true);
  proxyAddress(false);
}

/** What the variables say for everyone: ALL_PROXY filled in, the scheme written out, this machine left out. */
function proxyVariables(): Map<string, string> {
  // Without the slash that URL adds, which some programs take for a path.
  const http = proxyAddress(false)?.href.replace(/\/$/, "");
  const https = proxyAddress(true)?.href.replace(/\/$/, "");
  if (!http && !https) return new Map();
  return new Map([
    ...(http ? [["HTTP_PROXY", http] as const] : []),
    ...(https ? [["HTTPS_PROXY", https] as const] : []),
    ["NO_PROXY", exceptions().join(",")],
  ]);
}

/** What the variables that applyProxy() rewrote held before. */
const before = new Map<string, string | undefined>();

/** A variable as the operator gave it, for comparing it with the settings file. */
export function asGiven(name: string): string | undefined {
  return before.has(name) ? before.get(name) : process.env[name];
}

/**
 * Write the proxy settings back in the one form that Bun's own `fetch`, and every library
 * on it, reads as this module does. Bun sends even 127.0.0.1 to the proxy unless NO_PROXY
 * names it. Run once, when the process starts. An unusable address is left for assertProxy
 * to report, so that `nightporter config set` can still mend it.
 */
export function applyProxy(): void {
  let variables: Map<string, string>;
  try {
    variables = proxyVariables();
  } catch {
    return;
  }
  for (const [name, value] of variables) {
    const lower = name.toLowerCase();
    if (!before.has(name)) before.set(name, process.env[lower] || process.env[name]);
    process.env[name] = value;
    // One of the two spellings, or a later change to a setting would lose to the other.
    Reflect.deleteProperty(process.env, lower);
  }
}

/** The proxy in words, without its password; undefined without one. */
export function describeProxy(): string | undefined {
  const variables = proxyVariables();
  if (variables.size === 0) return undefined;
  const shown = (name: string) => {
    const url = URL.parse(variables.get(name) ?? "");
    return url ? `${url.protocol}//${url.host}${url.username ? " (with a password)" : ""}` : "no proxy";
  };
  const [http, https] = [shown("HTTP_PROXY"), shown("HTTPS_PROXY")];
  const except = exceptions().filter((entry) => !LOOPBACK.includes(entry));
  return `${http === https ? https : `${https} for https, ${http} for http`}${except.length ? `; direct: ${except.join(", ")}` : ""}`;
}

/** Whether a proxy address holds a password, which commands are not shown. */
export const proxyHasPassword = () => [true, false].some((secure) => Boolean(proxyAddress(secure)?.username));

/**
 * The variables a child process needs to reach the network from here, in both spellings,
 * since programs differ in which they read. With `credentials: false`, a proxy address
 * that carries a password is left out, for programs that must not see one.
 */
export function networkEnv(options: { credentials: boolean }): Record<string, string> {
  const env: Record<string, string> = {};
  const variables = proxyVariables();
  const all = given("ALL_PROXY");
  if (all) variables.set("ALL_PROXY", all);
  for (const [name, value] of variables) {
    if (!options.credentials && value.includes("@") && name !== "NO_PROXY") continue;
    env[name] = value;
    env[name.toLowerCase()] = value;
    // Node reads the others only when told to.
    if (name !== "NO_PROXY") env["NODE_USE_ENV_PROXY"] = "1";
  }
  for (const key of CA_ENV) {
    const value = process.env[key];
    if (value) env[key] = value;
  }
  return env;
}
