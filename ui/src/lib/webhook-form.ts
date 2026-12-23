import type { CallArgs, ControlRoutes } from "../../../src/http/ui/contract.js";
import {
  OWN_SECRET_TYPES,
  type WebhookEncoding,
  type WebhookRow,
  type WebhookSavedResponse,
  type WebhookType,
} from "../../../src/http/ui/types.js";

/** The webhook form's state and what it sends. Pure. */

export const TYPE_LABELS: Record<WebhookType, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  stripe: "Stripe",
  slack: "Slack",
  linear: "Linear",
  sentry: "Sentry",
  standard: "Standard Webhooks (Svix, OpenAI and others)",
  hmac: "Another service that signs the body",
  token: "Another service with a fixed token",
};

/** Event names to show as an example: each service has its own style. */
export const EVENT_EXAMPLES: Record<WebhookType, string> = {
  github: "issues.opened, pull_request.opened",
  gitlab: "issue.open, pipeline",
  stripe: "invoice.payment_failed",
  slack: "app_mention, message",
  linear: "Issue.create",
  sentry: "issue.created",
  standard: "order.created",
  hmac: "order.created",
  token: "order.created",
};

/** Where to give the service the address, and the secret when it takes ours. */
export const SETUP_HINTS: Partial<Record<WebhookType, string>> = {
  github: "In the repository, open Settings, then Webhooks. Choose the content type application/json.",
  gitlab: "In the project, open Settings, then Webhooks.",
  stripe: "In Stripe, add an event destination with this address.",
  slack: "In your Slack app, turn on Event Subscriptions and give it this address as the request URL.",
};

export const SECRET_WAYS = ["keep", "make", "paste", "reference"] as const;
export type SecretWay = (typeof SECRET_WAYS)[number];
export const SECRET_LABELS: Record<SecretWay, string> = {
  keep: "Keep the secret it has",
  make: "Make a new secret for me",
  paste: "Enter the secret",
  reference: "Read it from where I keep it",
};

export type WebhookDraft = {
  name: string;
  type: WebhookType;
  /** Separated by commas or new lines. */
  events: string;
  header: string;
  prefix: string;
  encoding: WebhookEncoding;
  enabled: boolean;
  way: SecretWay;
  secret: string;
  secretRef: string;
};

export const usesHeader = (type: WebhookType) => type === "hmac" || type === "token";

/** The ways to give the secret that make sense for a service. */
export function secretWays(type: WebhookType, saved: boolean): SecretWay[] {
  return SECRET_WAYS.filter((way) => (way === "keep" ? saved : way === "make" ? OWN_SECRET_TYPES.has(type) : true));
}

export function webhookDraft(row?: WebhookRow): WebhookDraft {
  return {
    name: row?.name ?? "",
    type: row?.type ?? "github",
    events: row?.events.join(", ") ?? "",
    header: row?.header ?? "",
    prefix: row?.prefix ?? "",
    encoding: row?.encoding ?? "hex",
    enabled: row?.enabled ?? true,
    way: row ? "keep" : "make",
    secret: "",
    secretRef: "",
  };
}

/** Another service: its name follows while it was not chosen by hand, and so does a way to give the secret. */
export function withType(draft: WebhookDraft, type: WebhookType): WebhookDraft {
  const ways = secretWays(type, false);
  const named = draft.name !== "" && draft.name !== draft.type;
  return {
    ...draft,
    type,
    name: named ? draft.name : usesHeader(type) || type === "standard" ? "" : type,
    way: ways.includes(draft.way) ? draft.way : (ways[0] ?? "paste"),
  };
}

/** The webhooks with one that was just saved, so its page can open before the list is read again. */
export function withWebhook(webhooks: readonly WebhookRow[], saved: WebhookRow): WebhookRow[] {
  return webhooks.some((hook) => hook.name === saved.name)
    ? webhooks.map((hook) => (hook.name === saved.name ? saved : hook))
    : [...webhooks, saved];
}

type WebhookBody = CallArgs<ControlRoutes["saveWebhook"]>["body"];

export function webhookBody(draft: WebhookDraft, create: boolean): WebhookBody {
  return {
    name: draft.name.trim(),
    type: draft.type,
    enabled: draft.enabled,
    create,
    events: draft.events
      .split(/[,\n]/)
      .map((event) => event.trim())
      .filter(Boolean),
    ...(usesHeader(draft.type) ? { header: draft.header.trim() } : {}),
    ...(draft.type === "hmac" ? { prefix: draft.prefix, encoding: draft.encoding } : {}),
    ...(draft.way === "make"
      ? { newSecret: true }
      : draft.way === "paste"
        ? { secret: draft.secret }
        : draft.way === "reference"
          ? { secretRef: draft.secretRef.trim() }
          : {}),
  };
}

/** A secret made here, shown once for the service. */
export type MadeSecret = { name: string; secret: string };

/** The one to show after a save: another secret for the same webhook makes the one on screen wrong. */
export function madeSecret(
  current: MadeSecret | null,
  { webhook, secret }: WebhookSavedResponse,
  way: SecretWay,
): MadeSecret | null {
  if (secret) return { name: webhook.name, secret };
  return way !== "keep" && current?.name === webhook.name ? null : current;
}
