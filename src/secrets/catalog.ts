import { existsSync, readFileSync } from "node:fs";
import { isRecord, parseJson } from "../util/json.js";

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
const RESERVED_ENV = new Set(["PATH", "HOME", "LANG", "LC_ALL", "TZ", "TERM", "USER", "LOGNAME", "SHELL", "LD_PRELOAD", "LD_LIBRARY_PATH"]);

export function loadSecretCatalog(file: string): SecretCatalog {
  const catalog: SecretCatalog = new Map();
  if (!existsSync(file)) return catalog;
  const raw = parseJson(readFileSync(file, "utf8"));
  const { secrets: entries } = isRecord(raw) ? raw : {};
  if (!isRecord(entries)) {
    throw new Error(`${file} must have a "secrets" object`);
  }
  for (const [name, value] of Object.entries(entries)) {
    catalog.set(name, parseSpec(name, value));
  }
  return catalog;
}

/** Credentials configured the older way: AOA_SECRET_<NAME> with AOA_ENDPOINT_<NAME>. */
export function legacyEnvSpecs(env: NodeJS.ProcessEnv = process.env): SecretSpec[] {
  const specs: SecretSpec[] = [];
  for (const key of Object.keys(env)) {
    if (!key.startsWith("AOA_SECRET_") || !env[key]) continue;
    const upper = key.slice("AOA_SECRET_".length);
    const endpoint = env[`AOA_ENDPOINT_${upper}`];
    const name = upper.toLowerCase();
    if (!endpoint || !NAME.test(name)) continue;
    try {
      specs.push(parseSpec(name, {
        ref: `env:${key}`,
        description: `Credential for ${new URL(endpoint).host}`,
        http: { urls: [endpoint], methods: (env[`AOA_METHODS_${upper}`] ?? "GET").split(",") },
      }));
    } catch {
      // An invalid legacy endpoint stays unusable, as before.
    }
  }
  return specs;
}

function parseSpec(name: string, value: unknown): SecretSpec {
  const fail = (why: string): never => {
    throw new Error(`secret ${name}: ${why}`);
  };
  if (!NAME.test(name)) fail("name must be lowercase letters, digits and _");
  if (!isRecord(value)) return fail("must be an object");
  const { ref: rawRef, approval: rawApproval, description, trustOutput, http, command } = value;
  const ref = typeof rawRef === "string" ? rawRef.trim() : "";
  if (!isOpRef(ref) && !/^env:[A-Z_][A-Z0-9_]*$/.test(ref) && !isVaultRef(ref)) {
    fail("ref must be op://vault/item/field, env:NAME, or vault:name");
  }
  const approval = rawApproval ?? "ask";
  if (approval !== "ask" && approval !== "allow") return fail('approval must be "ask" or "allow"');
  const spec: SecretSpec = {
    name,
    ref,
    description: typeof description === "string" ? description.slice(0, 300) : "",
    approval,
    trustOutput: trustOutput === true,
  };
  if (http !== undefined) {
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
    const methods = (Array.isArray(rawMethods) ? rawMethods : ["GET"]).map((m) => String(m).trim().toUpperCase());
    if (methods.some((m) => !/^[A-Z]{3,7}$/.test(m))) fail("http.methods must be HTTP verbs");
    const header = typeof rawHeader === "string" ? rawHeader : "Authorization";
    if (!HEADER.test(header)) fail("http.header is not a valid header name");
    spec.http = {
      urls,
      methods,
      header,
      scheme: typeof scheme === "string" ? scheme.trim() : "Bearer",
      returnBody: returnBody === true,
    };
  }
  if (command !== undefined) {
    if (!command || typeof command !== "object") fail("command must be an object");
    const { env: rawEnv, pattern: rawPattern, network } = isRecord(command) ? command : {};
    const env = typeof rawEnv === "string" ? rawEnv : "";
    if (!ENV_NAME.test(env) || RESERVED_ENV.has(env)) fail("command.env must be an uppercase variable name the sandbox does not set");
    const pattern = typeof rawPattern === "string" ? rawPattern : "";
    if (!pattern.startsWith("^") || !pattern.endsWith("$")) fail("command.pattern must be anchored with ^ and $");
    new RegExp(pattern);
    spec.command = { env, pattern, network: network !== false };
  }
  if (!spec.http && !spec.command) fail("needs http or command (or both)");
  return spec;
}

export function isOpRef(ref: string): boolean {
  return /^op:\/\/[^/\s]+\/[^/\s]+(\/[^/\s]+){1,2}(\?attribute=[a-z]+)?$/.test(ref);
}

/** A value sealed in the local vault (`always-on vault put`). The name is the entry, not the secret. */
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
    if (allowed.pathname.endsWith("/")) return url.pathname.startsWith(allowed.pathname) && !hasDotSegment(url.pathname);
    return allowed.pathname === url.pathname && url.search === "";
  });
}

function hasDotSegment(pathname: string): boolean {
  return pathname.split("/").some((part) => part === ".." || part === "." || /%2e|%2f|%5c/i.test(part));
}
