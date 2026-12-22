import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { z } from "zod";
import { isSecretRef } from "../secrets/catalog.js";
import { isRecord, parseJson } from "../util/json.js";

/**
 * DATA_DIR/webhooks.json: the outside services that may send events to
 * POST /hooks/<name>, and how each proves who it is. Read on every request, so
 * an edit applies without a restart.
 */

const NAME = /^[a-z][a-z0-9-]{0,29}$/;
/** Event sources the runtime itself writes or gives a meaning to; a webhook's name becomes its events' source. */
export const RESERVED_SOURCES: ReadonlySet<string> = new Set([
  "approval", "timer", "routine", "task", "task_result", "chat", "cli", "operator", "email", "plugin",
]);

/** Services whose signature scheme is built in, then two generic ones for everything else. */
export const WEBHOOK_TYPES = ["github", "gitlab", "stripe", "slack", "linear", "sentry", "standard", "hmac", "token"] as const;
export type WebhookType = (typeof WEBHOOK_TYPES)[number];

const HEADER = z.string().regex(/^[A-Za-z0-9-]{1,64}$/, "must be a header name").transform((name) => name.toLowerCase());

const entrySchema = z.strictObject({
  type: z.enum(WEBHOOK_TYPES),
  secret: z.string().refine(isSecretRef, "must be a reference (vault:name, env:NAME or op://vault/item/field), never the secret itself"),
  enabled: z.boolean().default(true),
  /** Event names to take, such as "issues.opened", or "issues" for all of them. Empty takes everything. */
  events: z.array(z.string().trim().min(1).max(100)).max(100).default([]),
  /** hmac and token: the header that holds the signature or the token. */
  header: HEADER.optional(),
  /** hmac: text before the signature, such as "sha256=". */
  prefix: z.string().max(20).optional(),
  /** hmac: how the signature is written. */
  encoding: z.enum(["hex", "base64"]).optional(),
}).superRefine((entry, context) => {
  const generic = entry.type === "hmac" || entry.type === "token";
  if (generic && !entry.header) context.addIssue({ code: "custom", path: ["header"], message: `type ${entry.type} needs the header the service sends` });
  if (!generic && entry.header) context.addIssue({ code: "custom", path: ["header"], message: `type ${entry.type} has its own header` });
  if (entry.type !== "hmac" && (entry.prefix !== undefined || entry.encoding)) {
    context.addIssue({ code: "custom", path: [], message: "prefix and encoding are only for type hmac" });
  }
});
export type Webhook = z.infer<typeof entrySchema>;

export type WebhookConfig = {
  webhooks: Map<string, Webhook>;
  /** Entries that are not in use, and why. */
  problems: string[];
};

export function parseWebhook(name: string, value: unknown): Webhook {
  if (!NAME.test(name)) throw new Error("a webhook name is up to 30 lowercase letters, digits and hyphens, starting with a letter");
  if (RESERVED_SOURCES.has(name)) throw new Error(`${name} is reserved for the agent's own events; choose another name`);
  const parsed = entrySchema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(parsed.error.issues.slice(0, 3).map((issue) => `${issue.path.length ? `${issue.path.join(".")}: ` : ""}${issue.message}`).join("; "));
}

/** The entries as written, for reading and for editing one without touching the others. */
function readEntries(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const raw = parseJson(readFileSync(file, "utf8"));
  const { webhooks } = isRecord(raw) ? raw : {};
  if (!isRecord(webhooks)) throw new Error(`${file} must have a "webhooks" object`);
  return webhooks;
}

/** A bad entry is a problem of its own; the others work. Never throws. */
export function loadWebhooks(file: string): WebhookConfig {
  const webhooks = new Map<string, Webhook>();
  const problems: string[] = [];
  let entries: Record<string, unknown> = {};
  try {
    entries = readEntries(file);
  } catch (error) {
    problems.push(`webhooks.json cannot be read: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const [name, value] of Object.entries(entries)) {
    try {
      webhooks.set(name, parseWebhook(name, value));
    } catch (error) {
      problems.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { webhooks, problems };
}

/** Add, replace or (with undefined) remove one entry. The file is replaced in one step. */
export function writeWebhook(file: string, name: string, entry: Record<string, unknown> | undefined): void {
  const entries = { ...readEntries(file) };
  if (entry) {
    parseWebhook(name, entry);
    entries[name] = entry;
  } else {
    delete entries[name];
  }
  const next = `${file}.${process.pid}.tmp`;
  writeFileSync(next, `${JSON.stringify({ webhooks: entries }, null, 2)}\n`, { mode: 0o600 });
  renameSync(next, file);
}
