import { existsSync, readFileSync } from "node:fs";
import { errorMessage } from "../util/errors.js";
import { isRecord, parseJsonFile } from "../util/json.js";

/**
 * The operator's list of secrets the agent may use. It lives in DATA_DIR/secrets.json,
 * which tools can never read or write. The model sees names, descriptions and allowed
 * targets; it never sees a reference or a value.
 */
export type SecretSpec = {
  name: string;
  /** Where the value lives: op://vault/item/[section/]field (1Password) or env:NAME. */
  ref: string;
  description: string;
  /** Use as an HTTP header in proxied_request. */
  http?: {
    /** Allowed HTTPS URLs. A URL ending in "/" allows every path below it; otherwise exact. */
    urls: string[];
    methods: string[];
    /** Header to set. Defaults to Authorization. */
    header: string;
    /** Prefix before the value, such as "Bearer" (the default) or "token". Empty sends the value alone. */
    scheme: string;
    /** Return the response body (redacted) to the agent. Off by default: status only. */
    returnBody: boolean;
  };
  /** Use as an environment variable in run_with_secret. */
  command?: {
    /** Variable name the command receives, such as GH_TOKEN. */
    env: string;
    /** Regex the whole command must match. */
    pattern: string;
    /** Give the sandbox network for this command. Defaults to true. */
    network: boolean;
  };
  /** Type into a login form in the browser with browser_fill_secrets. */
  browser?: {
    /** Exact origins whose pages may receive the value, such as https://github.com. */
    origins: string[];
  };
  /** ask (default): every use waits for operator approval. allow: pinned uses run without asking. */
  approval: "ask" | "allow";
  /**
   * Output of a use that reached the network is untrusted and taints the session, which
   * then cannot use secrets again. Set true only for services whose replies you trust.
   */
  trustOutput: boolean;
};

export type SecretCatalog = Map<string, SecretSpec>;

const NAME = /^[a-z][a-z0-9_]{0,47}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,63}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
/** Variables the sandbox sets itself; a secret must not replace them. */
const RESERVED_ENV = new Set([
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "USER",
  "LOGNAME",
  "SHELL",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
]);

/**
 * Read the catalog. A bad entry is left out and reported in `problems`, so one
 * mistake does not turn every other secret off. Throws when the file itself
 * cannot be read as a catalog.
 */
export function loadSecretCatalog(file: string): { catalog: SecretCatalog; problems: string[] } {
  const catalog: SecretCatalog = new Map();
  const problems: string[] = [];
  if (!existsSync(file)) return { catalog, problems };
  const raw = parseJsonFile(file, readFileSync(file, "utf8"));
  const { secrets: entries } = isRecord(raw) ? raw : {};
  if (!isRecord(entries)) {
    throw new Error(`${file} must have a "secrets" object`);
  }
  for (const [name, value] of Object.entries(entries)) {
    try {
      catalog.set(name, parseSpec(name, value));
    } catch (error) {
      problems.push(errorMessage(error));
    }
  }
  return { catalog, problems };
}

type Fail = (why: string) => never;

function failFor(name: string): Fail {
  return (why) => {
    throw new Error(`secret ${name}: ${why}`);
  };
}

/** A key that is ignored, or a "false" read as true, could lift a limit the operator wrote. */
function onlyKeys(part: string, item: unknown, keys: readonly string[], fail: Fail): void {
  const unknown = isRecord(item) ? Object.keys(item).filter((key) => !keys.includes(key)) : [];
  if (unknown.length > 0)
    fail(`unknown ${unknown.map((key) => part + key).join(", ")}; the keys are ${keys.join(", ")}`);
}

function flag(key: string, item: unknown, fallback: boolean, fail: Fail): boolean {
  if (item === undefined) return fallback;
  return typeof item === "boolean" ? item : fail(`${key} must be true or false, without quotes`);
}

function parseSpec(name: string, value: unknown): SecretSpec {
  const fail = failFor(name);
  if (!NAME.test(name)) fail("name must be lowercase letters, digits and _");
  if (!isRecord(value)) return fail("must be an object");
  onlyKeys("", value, ["ref", "description", "approval", "trustOutput", "http", "command", "browser"], fail);
  onlyKeys("http.", value["http"], ["urls", "methods", "header", "scheme", "returnBody"], fail);
  onlyKeys("command.", value["command"], ["env", "pattern", "network"], fail);
  onlyKeys("browser.", value["browser"], ["origins"], fail);
  const { ref: rawRef, approval: rawApproval, description, trustOutput, http, command, browser } = value;
  const ref = typeof rawRef === "string" ? rawRef.trim() : "";
  if (!isOpRef(ref) && !/^env:[A-Z_][A-Z0-9_]*$/.test(ref) && !isVaultRef(ref)) {
    fail("ref must be op://vault/item/field, env:NAME, or vault:name");
  }
  const approval = rawApproval ?? "ask";
  if (approval !== "ask" && approval !== "allow") return fail('approval must be "ask" or "allow"');
  if (http === undefined && command === undefined && browser === undefined) fail("needs http, command or browser");
  return {
    name,
    ref,
    description: typeof description === "string" ? description.slice(0, 300) : "",
    approval,
    trustOutput: flag("trustOutput", trustOutput, false, fail),
    ...(http === undefined ? {} : { http: parseHttp(http, fail) }),
    ...(command === undefined ? {} : { command: parseCommand(command, fail) }),
    ...(browser === undefined ? {} : { browser: parseBrowser(browser, fail) }),
  };
}

function parseHttp(http: unknown, fail: Fail): NonNullable<SecretSpec["http"]> {
  if (!http || typeof http !== "object") fail("http must be an object");
  const { urls: rawUrls, methods: rawMethods, header: rawHeader, scheme, returnBody } = isRecord(http) ? http : {};
  const listed: readonly unknown[] = Array.isArray(rawUrls) ? rawUrls : [];
  if (listed.length === 0) fail("http.urls needs at least one URL");
  const urls: string[] = [];
  for (const url of listed) {
    if (typeof url !== "string") return fail("http.urls must be strings");
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.hash || parsed.search) {
      fail(`http.urls entry ${url} must be a plain https URL`);
    }
    urls.push(url);
  }
  if (rawMethods !== undefined && !Array.isArray(rawMethods)) fail('http.methods must be a list such as ["GET"]');
  const methods = (Array.isArray(rawMethods) ? rawMethods : ["GET"]).map((m) => String(m).trim().toUpperCase());
  if (methods.some((m) => !/^[A-Z]{3,7}$/.test(m))) fail("http.methods must be HTTP verbs");
  const header = typeof rawHeader === "string" ? rawHeader : "Authorization";
  if (!HEADER.test(header)) fail("http.header is not a valid header name");
  return {
    urls,
    methods,
    header,
    scheme: typeof scheme === "string" ? scheme.trim() : "Bearer",
    returnBody: flag("http.returnBody", returnBody, false, fail),
  };
}

function parseCommand(command: unknown, fail: Fail): NonNullable<SecretSpec["command"]> {
  if (!command || typeof command !== "object") fail("command must be an object");
  const { env: rawEnv, pattern: rawPattern, network } = isRecord(command) ? command : {};
  const env = typeof rawEnv === "string" ? rawEnv : "";
  if (!ENV_NAME.test(env) || RESERVED_ENV.has(env))
    fail("command.env must be an uppercase variable name the sandbox does not set");
  const pattern = typeof rawPattern === "string" ? rawPattern : "";
  if (!pattern.startsWith("^") || !pattern.endsWith("$")) fail("command.pattern must be anchored with ^ and $");
  new RegExp(pattern);
  return { env, pattern, network: flag("command.network", network, true, fail) };
}

function parseBrowser(browser: unknown, fail: Fail): NonNullable<SecretSpec["browser"]> {
  const { origins: rawOrigins } = isRecord(browser) ? browser : {};
  const origins = (Array.isArray(rawOrigins) ? rawOrigins : []).map(
    (item) =>
      pageOrigin(item) ??
      fail(`browser.origins entry ${JSON.stringify(item)} must be an origin such as https://example.com`),
  );
  if (origins.length === 0) fail("browser.origins needs at least one origin");
  return { origins };
}

/** An https origin with nothing after it. Plain http is allowed for this machine only. */
function pageOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  const local = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    (url.protocol !== "https:" && !local) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    return undefined;
  return url.origin;
}

/**
 * op://vault/item/[section/]field. Names may hold spaces; 1Password itself rejects
 * the few other characters it does not support when the secret is fetched.
 */
export function isOpRef(ref: string): boolean {
  const part = String.raw`[^/?#\s](?:[^/?#\r\n\t]*[^/?#\s])?`;
  return new RegExp(`^op://${part}/${part}(?:/${part}){1,2}(?:\\?(?:attribute|attr|ssh-format)=[a-z-]+)?$`).test(ref);
}

/** A one-time password: a new value every 30 seconds, so it is never cached. */
export function isOneTimeRef(ref: string): boolean {
  return isOpRef(ref) && /\?attr(?:ibute)?=otp$/.test(ref);
}

/** Any reference the broker can read a value from. */
export function isSecretRef(ref: string): boolean {
  return isOpRef(ref) || isVaultRef(ref) || /^env:[A-Z_][A-Z0-9_]{0,63}$/.test(ref);
}

/** A value sealed in the local vault (`nightporter vault put`). The name is the entry, not the secret. */
export function isVaultRef(ref: string): boolean {
  return /^vault:[a-z][a-z0-9_-]{0,63}$/.test(ref);
}

/** True when the URL is one the secret may be sent to. */
export function urlAllowed(spec: SecretSpec, url: URL): boolean {
  if (!spec.http) return false;
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return false;
  return spec.http.urls.some((entry) => {
    const allowed = new URL(entry);
    if (allowed.origin !== url.origin) return false;
    if (allowed.pathname.endsWith("/"))
      return url.pathname.startsWith(allowed.pathname) && !hasDotSegment(url.pathname);
    return allowed.pathname === url.pathname && url.search === "";
  });
}

function hasDotSegment(pathname: string): boolean {
  return pathname.split("/").some((part) => part === ".." || part === "." || /%2e|%2f|%5c/i.test(part));
}
