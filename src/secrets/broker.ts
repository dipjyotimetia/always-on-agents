import type { Db } from "../core/db.js";
import { hardlineViolation } from "../policy/policy.js";
import { isOneTimeRef, isOpRef, isVaultRef, urlAllowed, type SecretCatalog, type SecretSpec } from "./catalog.js";
import type { SecretResolver } from "./onepassword.js";
import { errorMessage } from "../util/errors.js";
import { asRecord, parseJson, stringField } from "../util/json.js";

/** A request to use one secret, exactly as stored for approval. */
export type SecretUse =
  | { kind: "http"; secret: string; url: string; method: string; body?: string }
  | { kind: "command"; secret: string; command: string; cwd?: string };

/** Values shorter than this are not redacted: they would mangle ordinary output. */
const MIN_REDACT_LENGTH = 6;
const REF_CACHE_MS = 60 * 60_000;

/**
 * Holds the secret catalog, fetches values on demand and scrubs every value it has
 * seen out of text that goes back to the model. The model never gets a value from it.
 */
export class SecretBroker {
  private catalog: SecretCatalog = new Map();
  /** What is wrong with secrets.json, for the operator; those entries are left out. */
  problems: readonly string[] = [];
  /** When each secret that could not be loaded was last tried. */
  private readonly failedAt = new Map<string, number>();
  private readonly cache = new Map<string, { ref: string; value: string; at: number }>();
  /** Values read with resolveRef, by reference. */
  private readonly refs = new Map<string, { value: string; at: number }>();
  /** Every form of every value seen, mapped to its secret's name. Never shrinks. */
  private readonly known = new Map<string, string>();
  private readonly resolveOp: SecretResolver | undefined;
  private readonly resolveVault: ((name: string) => string | Promise<string>) | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cacheMs: number;

  constructor(
    opts: {
      resolveOp?: SecretResolver;
      /** Opens a `vault:name` catalog ref. The model never receives the return value. */
      resolveVault?: (name: string) => string | Promise<string>;
      env?: NodeJS.ProcessEnv;
      cacheMs?: number;
    } = {},
  ) {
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
      ...(spec.http
        ? { http: { urls: spec.http.urls, methods: spec.http.methods, returnsBody: spec.http.returnBody } }
        : {}),
      ...(spec.command
        ? { command: { env: spec.command.env, pattern: spec.command.pattern, network: spec.command.network } }
        : {}),
      ...(spec.browser ? { browser: { origins: spec.browser.origins } } : {}),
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
    // Wrapped, because in ^a|b$ each anchor holds for one branch only.
    if (!new RegExp(`^(?:${spec.command.pattern})$`).test(use.command)) {
      return `command does not match the pattern for ${spec.name}: ${spec.command.pattern}`;
    }
    return undefined;
  }

  /** Fetch a value for a use the caller has already checked and, where needed, had approved. */
  async value(name: string): Promise<string> {
    const spec = this.spec(name);
    if (!spec) throw new Error(`unknown secret: ${name}`);
    const cached = this.cache.get(name);
    // Only 1Password limits reads. A local value is read each time, so a new or a retired one counts at once.
    if (cached && isOpRef(spec.ref) && cached.ref === spec.ref && Date.now() - cached.at < this.cacheMs)
      return cached.value;
    const value = await this.read(spec.ref, `secret ${name}`);
    if (isOneTimeRef(spec.ref)) return value;
    this.remember(name, value);
    this.cache.set(name, { ref: spec.ref, value, at: Date.now() });
    return value;
  }

  /** The value behind a reference. `label` names it in errors, which never hold the value. */
  private async read(ref: string, label: string): Promise<string> {
    let value: string | undefined;
    if (isOpRef(ref)) {
      if (!this.resolveOp)
        throw new Error("1Password is not configured (set OP_SERVICE_ACCOUNT_TOKEN or a systemd credential)");
      value = await this.resolveOp(ref);
    } else if (isVaultRef(ref)) {
      if (!this.resolveVault) throw new Error("local vault is not configured");
      value = await this.resolveVault(ref.slice("vault:".length));
    } else if (ref.startsWith("env:")) {
      value = this.env[ref.slice("env:".length)];
    } else {
      throw new Error(`unsupported secret ref for ${label}`);
    }
    if (!value) throw new Error(`${label} is empty or missing`);
    return value;
  }

  /**
   * A value the operator's own settings refer to, for the runtime's use rather than the
   * agent's: it needs no catalog entry, and list_secrets does not show it. Kept for an
   * hour, because 1Password limits how often a service account may read.
   */
  async resolveRef(ref: string, owner: string, options: { fresh?: boolean } = {}): Promise<string> {
    const cached = this.refs.get(ref);
    if (cached && !options.fresh && Date.now() - cached.at < REF_CACHE_MS) return cached.value;
    const value = await this.read(ref, `the secret ${ref} of ${owner}`);
    if (isOneTimeRef(ref)) return value;
    this.remember(owner, value);
    this.refs.set(ref, { value, at: Date.now() });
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

  /**
   * Load what warm() could not and what was added to secrets.json since, so
   * redaction knows those values too. A failure is tried again after five minutes.
   */
  async warmMissing(now = Date.now()): Promise<void> {
    for (const [name, spec] of this.catalog) {
      if (this.cache.get(name)?.ref === spec.ref || isOneTimeRef(spec.ref)) continue;
      if (now - (this.failedAt.get(name) ?? 0) < 300_000) continue;
      this.failedAt.set(name, now);
      await this.value(name).catch(() => undefined);
    }
  }

  remember(name: string, value: string): void {
    if (value.length < MIN_REDACT_LENGTH) return;
    const forms = new Set([
      value,
      value.trim(),
      // A key of many lines also shows up a line at a time: with line numbers, from grep or from head.
      ...value
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => /^\S{32,}$/.test(line)),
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
    // Not on the JSON text: a value found in a number or across an escape would leave it broken.
    return this.redact(text) === text ? value : this.redactParsed(parseJson(text));
  }

  private redactParsed(value: unknown): unknown {
    if (typeof value === "string") return this.redact(value);
    if (typeof value === "number") {
      const clean = this.redact(String(value));
      return clean === String(value) ? value : clean;
    }
    if (Array.isArray(value)) return value.map((item) => this.redactParsed(item));
    const record = asRecord(value);
    if (!record) return value;
    return Object.fromEntries(Object.entries(record).map(([key, item]) => [this.redact(key), this.redactParsed(item)]));
  }
}

export type SecretAuditOutcome = "requested" | "denied" | "used" | "failed";

export function recordSecretAccess(
  db: Db,
  entry: {
    secret: string;
    inboxId: string;
    sessionKey: string;
    tool: string;
    target: string;
    outcome: SecretAuditOutcome;
    deferredId?: string;
    detail?: string;
  },
): void {
  db.query(
    `INSERT INTO secret_access (secret, inbox_id, session_key, tool, target, outcome, deferred_id, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    entry.secret,
    entry.inboxId,
    entry.sessionKey,
    entry.tool,
    entry.target.slice(0, 1000),
    entry.outcome,
    entry.deferredId ?? null,
    entry.detail?.slice(0, 500) ?? null,
  );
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
  return db
    .query<SecretAccessRow, [number]>(
      `SELECT id, at, secret, session_key AS sessionKey, tool, target, outcome, deferred_id AS deferredId, detail
     FROM secret_access ORDER BY id DESC LIMIT ?`,
    )
    .all(limit);
}

/** Secrets to type into fields of the open page, in order. */
export type SecretFill = { fields: { ref: string; secret: string }[]; submit: boolean };

const MAX_FILL_FIELDS = 5;

export function parseSecretFill(args: Record<string, unknown>): SecretFill | string {
  const { fields: raw, submit } = args;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_FILL_FIELDS)
    return `fields needs 1 to ${MAX_FILL_FIELDS} entries`;
  const fields: SecretFill["fields"] = [];
  for (const item of raw) {
    const entry = asRecord(item) ?? {};
    const ref = stringField(entry, "ref");
    const secret = stringField(entry, "secret");
    if (ref === undefined || secret === undefined) return "each field needs a ref and a secret name";
    fields.push({ ref, secret });
  }
  return { fields, submit: submit === true };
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
      kind: "command",
      secret,
      command,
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
