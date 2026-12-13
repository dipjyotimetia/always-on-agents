import type { Db } from "../core/db.js";
import { hardlineViolation } from "../policy/policy.js";
import { isOpRef, isVaultRef, urlAllowed, type SecretCatalog, type SecretSpec } from "./catalog.js";
import type { SecretResolver } from "./onepassword.js";
import { errorMessage } from "../util/errors.js";
import { parseJson, stringField } from "../util/json.js";

/** A request to use one secret, exactly as stored for approval. */
export type SecretUse =
  | { kind: "http"; secret: string; url: string; method: string; body?: string }
  | { kind: "command"; secret: string; command: string; cwd?: string };

/** Values shorter than this are not redacted: they would mangle ordinary output. */
const MIN_REDACT_LENGTH = 6;

/**
 * Holds the secret catalog, fetches values on demand and scrubs every value it has
 * seen out of text that goes back to the model. The model never gets a value from it.
 */
export class SecretBroker {
  private catalog: SecretCatalog = new Map();
  private readonly cache = new Map<string, { ref: string; value: string; at: number }>();
  /** Every form of every value seen, mapped to its secret's name. Never shrinks. */
  private readonly known = new Map<string, string>();
  private readonly resolveOp: SecretResolver | undefined;
  private readonly resolveVault: ((name: string) => string | Promise<string>) | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cacheMs: number;

  constructor(opts: {
    resolveOp?: SecretResolver;
    /** Opens a `vault:name` catalog ref. The model never receives the return value. */
    resolveVault?: (name: string) => string | Promise<string>;
    env?: NodeJS.ProcessEnv;
    cacheMs?: number;
  } = {}) {
    this.resolveOp = opts.resolveOp;
    this.resolveVault = opts.resolveVault;
    this.env = opts.env ?? process.env;
    this.cacheMs = opts.cacheMs ?? 300_000;
  }

  /** Replace the catalog; values already seen stay redacted. */
  setCatalog(catalog: SecretCatalog): void {
    this.catalog = catalog;
    for (const [name, entry] of this.cache) {
      if (catalog.get(name)?.ref !== entry.ref) this.cache.delete(name);
    }
  }

  get size(): number {
    return this.catalog.size;
  }

  get onePassword(): boolean {
    return Boolean(this.resolveOp);
  }

  spec(name: string): SecretSpec | undefined {
    return this.catalog.get(name);
  }

  /** What the model may know: names, descriptions and where each secret can be used. */
  describe(): Array<Record<string, unknown>> {
    return [...this.catalog.values()].map((spec) => ({
      name: spec.name,
      description: spec.description,
      ...(spec.http ? { http: { urls: spec.http.urls, methods: spec.http.methods, returnsBody: spec.http.returnBody } } : {}),
      ...(spec.command ? { command: { env: spec.command.env, pattern: spec.command.pattern, network: spec.command.network } } : {}),
      approval: spec.approval,
    }));
  }

  /** Why this use is not allowed, or undefined when the catalog permits it. */
  check(use: SecretUse): string | undefined {
    const spec = this.spec(use.secret);
    if (!spec) return `unknown secret: ${use.secret}`;
    if (use.kind === "http") {
      if (!spec.http) return `secret ${spec.name} cannot be used for HTTP requests`;
      let url: URL;
      try {
        url = new URL(use.url);
      } catch {
        return "invalid URL";
      }
      if (!urlAllowed(spec, url)) return `secret ${spec.name} may not be sent to ${url.origin}${url.pathname}`;
      if (!spec.http.methods.includes(use.method.toUpperCase())) {
        return `secret ${spec.name} allows ${spec.http.methods.join(", ")}, not ${use.method.toUpperCase()}`;
      }
      return undefined;
    }
    if (!spec.command) return `secret ${spec.name} cannot be used in commands`;
    const hard = hardlineViolation(use.command);
    if (hard) return `hardline block: ${hard}`;
    if (/[\n\r]/.test(use.command)) return "the command must be one line";
    if (!new RegExp(spec.command.pattern).test(use.command)) {
      return `command does not match the pattern for ${spec.name}: ${spec.command.pattern}`;
    }
    return undefined;
  }

  /** Fetch a value for a use the caller has already checked and, where needed, had approved. */
  async value(name: string): Promise<string> {
    const spec = this.spec(name);
    if (!spec) throw new Error(`unknown secret: ${name}`);
    const cached = this.cache.get(name);
    if (cached && cached.ref === spec.ref && Date.now() - cached.at < this.cacheMs) return cached.value;
    let value: string | undefined;
    if (isOpRef(spec.ref)) {
      if (!this.resolveOp) throw new Error("1Password is not configured (set OP_SERVICE_ACCOUNT_TOKEN or a systemd credential)");
      value = await this.resolveOp(spec.ref);
    } else if (isVaultRef(spec.ref)) {
      if (!this.resolveVault) throw new Error("local vault is not configured");
      value = await this.resolveVault(spec.ref.slice("vault:".length));
    } else if (spec.ref.startsWith("env:")) {
      value = this.env[spec.ref.slice("env:".length)];
    } else {
      throw new Error(`unsupported secret ref for ${name}`);
    }
    if (!value) throw new Error(`secret ${name} is empty or missing`);
    this.remember(name, value);
    this.cache.set(name, { ref: spec.ref, value, at: Date.now() });
    return value;
  }

  /** Load every value once so redaction covers files written before a restart. */
  async warm(): Promise<string[]> {
    const errors: string[] = [];
    for (const name of this.catalog.keys()) {
      try {
        await this.value(name);
      } catch (error) {
        errors.push(`${name}: ${errorMessage(error)}`);
      }
    }
    return errors;
  }

  remember(name: string, value: string): void {
    if (value.length < MIN_REDACT_LENGTH) return;
    const forms = new Set([
      value,
      Buffer.from(value).toString("base64"),
      Buffer.from(value).toString("base64").replace(/=+$/, ""),
      Buffer.from(value).toString("base64url"),
      encodeURIComponent(value),
      JSON.stringify(value).slice(1, -1),
      Buffer.from(value).toString("hex"),
    ]);
    for (const form of forms) {
      if (form.length >= MIN_REDACT_LENGTH) this.known.set(form, name);
    }
  }

  /** Replace every known value, and its common encodings, with a placeholder. */
  redact(text: string): string {
    if (this.known.size === 0 || !text) return text;
    let out = text;
    const forms = [...this.known.keys()].sort((a, b) => b.length - a.length);
    for (const form of forms) {
      if (out.includes(form)) out = out.split(form).join(`[secret:${this.known.get(form)}]`);
    }
    return out;
  }

  /** Redact any JSON-serialisable value. */
  redactValue(value: unknown): unknown {
    if (this.known.size === 0 || value === undefined) return value;
    const text = JSON.stringify(value);
    const clean = this.redact(text);
    return clean === text ? value : parseJson(clean);
  }
}

export type SecretAuditOutcome = "requested" | "denied" | "used" | "failed";

export function recordSecretAccess(db: Db, entry: {
  secret: string;
  inboxId: string;
  sessionKey: string;
  tool: string;
  target: string;
  outcome: SecretAuditOutcome;
  deferredId?: string;
  detail?: string;
}): void {
  db.prepare(
    `INSERT INTO secret_access (secret, inbox_id, session_key, tool, target, outcome, deferred_id, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(entry.secret, entry.inboxId, entry.sessionKey, entry.tool, entry.target.slice(0, 1000),
    entry.outcome, entry.deferredId ?? null, entry.detail?.slice(0, 500) ?? null);
}

/** One row of the secret audit log, as listed for the operator. */
export type SecretAccessRow = {
  id: number;
  at: string;
  secret: string;
  sessionKey: string;
  tool: string;
  target: string;
  outcome: SecretAuditOutcome;
  deferredId: string | null;
  detail: string | null;
};

export function listSecretAccess(db: Db, limit = 100): SecretAccessRow[] {
  return db.query<SecretAccessRow, [number]>(
    `SELECT id, at, secret, session_key AS sessionKey, tool, target, outcome, deferred_id AS deferredId, detail
     FROM secret_access ORDER BY id DESC LIMIT ?`,
  ).all(limit);
}

/** The use a tool call asks for, or an error. */
export function parseSecretUse(tool: string, args: Record<string, unknown>): SecretUse | string {
  if (tool === "run_with_secret") {
    const secret = stringField(args, "secret");
    const command = stringField(args, "command");
    if (secret === undefined || command === undefined || !command.trim()) {
      return "run_with_secret needs secret and command";
    }
    const cwd = stringField(args, "cwd");
    return {
      kind: "command", secret, command,
      ...(cwd !== undefined ? { cwd } : {}),
    };
  }
  const url = stringField(args, "url");
  if (url === undefined) return "proxied_request needs url";
  const method = stringField(args, "method");
  const body = stringField(args, "body");
  return {
    kind: "http",
    secret: stringField(args, "credential") ?? "api",
    url,
    method: method !== undefined ? method.toUpperCase() : "POST",
    ...(body !== undefined ? { body } : {}),
  };
}

export function describeUse(use: SecretUse): string {
  return use.kind === "http" ? `${use.method} ${use.url}` : `$ ${use.command}`;
}
