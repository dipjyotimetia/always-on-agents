import { randomBytes } from "node:crypto";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { createTailscaleClient, type TailscaleClient } from "../ops/tailscale.js";
import {
  OWN_SECRET_TYPES,
  type WebhookEncoding,
  type WebhookRow,
  type WebhooksResponse,
  type WebhookType,
} from "../http/ui/types.js";
import { isOpRef, isVaultRef } from "../secrets/catalog.js";
import { errorMessage, InputError } from "../util/errors.js";
import { isRecord, stringField } from "../util/json.js";
import { listVault, putVault, retireVault, type VaultInfo } from "../vault/store.js";
import { loadWebhooks, parseWebhook, readEntries, writeWebhook } from "./config.js";
import { usableSecret } from "./verify.js";

/** Listing, saving and removing webhooks, for the CLI and the control UI. */

type Store = { config: Config; db: Db };

const sealedName = (name: string) => `webhook-${name}`;
const sealedRef = (name: string) => `vault:${sealedName(name)}`;

export type WebhookInput = {
  name: string;
  type: WebhookType;
  events: readonly string[];
  header?: string | undefined;
  prefix?: string | undefined;
  encoding?: WebhookEncoding | undefined;
  enabled?: boolean;
  /** One of these at most. With none, the webhook keeps the secret it has; a new one gets a new secret. */
  secret?: string | undefined;
  secretRef?: string | undefined;
  newSecret?: boolean;
  /** Refuse to change a webhook that exists. */
  create?: boolean;
};

/** What parseWebhook and the file reader refuse is the operator's to fix. */
function checked<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw new InputError(errorMessage(error));
  }
}

/** The secret given for a webhook, if any. Refuses an unusable one, and more than one source for it. */
function givenSecret(input: WebhookInput): string | undefined {
  const given = input.secret?.trim();
  if (input.secret !== undefined && !given) throw new InputError("the secret is empty");
  if (given && !usableSecret(input.type, given))
    throw new InputError("the secret has no key in it: copy the whole signing secret");
  if ([given, input.secretRef, input.newSecret].filter(Boolean).length > 1)
    throw new InputError("give the secret or where it is kept, not both");
  return given;
}

/** The webhook as it is written to the file. */
function fileEntry({ type, header, prefix, encoding, ...input }: WebhookInput, secret: string) {
  const events = input.events.map((event) => event.trim()).filter(Boolean);
  return {
    type,
    secret,
    ...(input.enabled === false ? { enabled: false } : {}),
    ...(events.length ? { events } : {}),
    ...(header ? { header } : {}),
    ...(prefix ? { prefix } : {}),
    ...(encoding ? { encoding } : {}),
  };
}

/** Save one webhook. Returns the secret when it was made here, which is the only time it is shown. */
export function saveWebhook({ config, db }: Store, input: WebhookInput): { secret: string | null } {
  const { name, type } = input;
  const file = config.webhooksConfigPath;
  const entries = checked(() => readEntries(file));
  const existing = Object.hasOwn(entries, name) ? entries[name] : undefined;
  if (input.create && existing !== undefined) throw new InputError(`there is already a webhook named ${name}`, 409);
  const given = givenSecret(input);
  const stored = isRecord(existing) ? stringField(existing, "secret") : undefined;
  const kept = given || input.secretRef || input.newSecret ? undefined : stored;
  const made = !given && !input.secretRef && !kept;
  if (made && !OWN_SECRET_TYPES.has(type)) {
    throw new InputError(`${type} shows you the signing secret when you add the webhook there: give that one here`);
  }
  const entry = fileEntry(input, input.secretRef?.trim() ?? kept ?? sealedRef(name));
  // Checked before anything is sealed.
  checked(() => parseWebhook(name, entry));
  const secret = made ? randomBytes(32).toString("hex") : given;
  if (secret)
    putVault(db, config, {
      name: sealedName(name),
      kind: "secret",
      label: `Signing secret of the ${name} webhook`,
      secret,
    });
  writeWebhook(file, name, entry);
  if (stored === sealedRef(name) && entry.secret !== stored) retireSealed(db, name);
  return { secret: made && secret ? secret : null };
}

/** Remove one, also an entry that is not in use because of a mistake in it. */
export function removeWebhook({ config, db }: Store, name: string): void {
  const entries = checked(() => readEntries(config.webhooksConfigPath));
  if (!Object.hasOwn(entries, name)) throw new InputError(`there is no webhook named ${name}`, 404);
  const entry = entries[name];
  writeWebhook(config.webhooksConfigPath, name, undefined);
  if (isRecord(entry) && stringField(entry, "secret") === sealedRef(name)) retireSealed(db, name);
}

function retireSealed(db: Db, name: string): void {
  if (listVault(db).some((row) => row.name === sealedName(name))) retireVault(db, sealedName(name));
}

export async function listWebhooks(
  { config, db }: Store,
  options: { tailscale?: TailscaleClient | undefined; onePassword?: boolean } = {},
): Promise<WebhooksResponse> {
  const { webhooks, problems } = loadWebhooks(config.webhooksConfigPath);
  const { origin, funnel } = await webhookOrigin(config, options.tailscale);
  const vault = new Map(listVault(db).map((row) => [row.name, row]));
  // The newest id comes from the index alone; the row is read once.
  const last = db.query<{ at: string }, [string]>(
    "SELECT created_at AS at FROM events WHERE id = (SELECT MAX(id) FROM events WHERE inbox_id = 'default' AND source = ?)",
  );
  const rows = [...webhooks].map(([name, hook]): WebhookRow => ({
    name,
    type: hook.type,
    enabled: hook.enabled,
    events: hook.events,
    header: hook.header ?? null,
    prefix: hook.prefix ?? null,
    encoding: hook.encoding ?? null,
    secretRef: hook.secret,
    secretProblem: secretProblem(hook.secret, vault, options.onePassword),
    url: `${origin}/hooks/${name}`,
    lastEventAt: last.get(name)?.at ?? null,
  }));
  return { webhooks: rows, problems, configPath: config.webhooksConfigPath, funnel };
}

/** Why a secret cannot be read, as far as this machine can tell without asking 1Password. */
function secretProblem(
  ref: string,
  vault: ReadonlyMap<string, VaultInfo>,
  onePassword: boolean | undefined,
): string | null {
  if (isVaultRef(ref)) {
    const entry = vault.get(ref.slice("vault:".length));
    if (entry?.status !== "active") return `${ref} is not in the vault`;
    return entry.expiresAt && Date.parse(entry.expiresAt) <= Date.now() ? `${ref} has expired` : null;
  }
  if (isOpRef(ref)) return onePassword === false ? "1Password is not set up, so this secret cannot be read" : null;
  return process.env[ref.slice("env:".length)]
    ? null
    : `${ref.slice("env:".length)} is not set in the agent's environment`;
}

/** Where a service sends its requests: the Funnel address when there is one, else this machine's own. */
async function webhookOrigin(config: Config, client?: TailscaleClient): Promise<{ origin: string; funnel: boolean }> {
  const tailscale = config.tailscaleServeSocket ? (client ?? createTailscaleClient(config.tailscaleSocket)) : undefined;
  const serve = await tailscale?.serve().catch(() => undefined);
  const funnel = config.allowFunnelEvents ? serve?.funnel[0] : undefined;
  return {
    origin: funnel
      ? `https://${funnel.replace(/:443$/, "")}`
      : (config.publicOrigin ?? `http://${config.host}:${config.port}`),
    funnel: funnel !== undefined,
  };
}
