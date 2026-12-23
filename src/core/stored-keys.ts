import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ModelKeyKind, ModelProviderId } from "../http/ui/types.js";
import { log } from "../ops/log.js";
import { errorMessage } from "../util/errors.js";
import type { Config } from "./config.js";
import { readSealedFile, writeSealedFile, type SecretStore } from "./sealed-file.js";

/**
 * Provider keys entered in the control UI, kept sealed in DATA_DIR/secrets/model-keys.sealed, next to
 * the sign-ins: the settings themselves come from the environment or a file the service may not write.
 * As with the model choice, the later change wins. A key records which setting it was entered over, as a
 * hash, and is dropped once that setting is different.
 */

export const KEY_FIELDS = [
  "anthropicApiKey",
  "claudeOauthToken",
  "openaiApiKey",
  "geminiApiKey",
  "openrouterApiKey",
] as const satisfies readonly (keyof Config)[];
export type KeyField = (typeof KEY_FIELDS)[number];

const entrySchema = z.object({ key: z.string().min(1), over: z.string().nullable() });
const fileSchema = z.partialRecord(z.enum(KEY_FIELDS), entrySchema);
type Stored = z.infer<typeof fileSchema>;

/** What the environment says, for each config that a stored key was applied to. */
const originals = new WeakMap<Config, Map<KeyField, string | undefined>>();

export function keyField(provider: ModelProviderId, kind: ModelKeyKind): KeyField | undefined {
  if (kind === "plan") return provider === "anthropic" ? "claudeOauthToken" : undefined;
  return `${provider}ApiKey`;
}

const digest = (value: string | undefined): string | null =>
  value ? createHash("sha256").update(value).digest("hex") : null;

/** The value from the settings, whether or not a stored key replaces it now. */
const setting = (config: Config, field: KeyField): string | undefined => {
  const replaced = originals.get(config);
  return replaced?.has(field) ? replaced.get(field) : config[field];
};

export const MODEL_KEYS_FILE = "model-keys.sealed";
const fileOf = (store: SecretStore): string => path.join(store.secretsDir, MODEL_KEYS_FILE);

/** Throws when the file cannot be opened, so that a change never writes over keys it could not read. */
function read(store: SecretStore): Stored {
  const parsed = fileSchema.safeParse(readSealedFile(store, fileOf(store)));
  return parsed.success ? parsed.data : {};
}

function write(store: SecretStore, stored: Stored): void {
  if (Object.keys(stored).length === 0) rmSync(fileOf(store), { force: true });
  else writeSealedFile(store, fileOf(store), stored);
}

function apply(config: Config, field: KeyField, key: string): void {
  const replaced = originals.get(config) ?? new Map<KeyField, string | undefined>();
  if (!replaced.has(field)) replaced.set(field, config[field]);
  originals.set(config, replaced);
  config[field] = key;
}

/** At the start: use the stored keys, except where the setting changed since. */
export function applyStoredKeys(config: Config): void {
  let stored: Stored;
  try {
    stored = read(config);
  } catch (error) {
    log.warn("model.keys_unreadable", { error: errorMessage(error) });
    return;
  }
  for (const field of KEY_FIELDS) {
    const entry = stored[field];
    if (entry && entry.over === digest(config[field])) apply(config, field, entry.key);
  }
}

/** Use a key from the next model call on, in this process and the next ones. */
export function storeKey(config: Config, field: KeyField, key: string): void {
  write(config, {
    ...read(config),
    [field]: { key, over: digest(setting(config, field)) },
  });
  apply(config, field, key);
}

/** Forget a key entered here. The setting, if there is one, is used again. */
export function dropKey(config: Config, field: KeyField): void {
  const { [field]: _dropped, ...rest } = read(config);
  write(config, rest);
  config[field] = setting(config, field);
  originals.get(config)?.delete(field);
}

const SETTING_FIELDS: Record<string, KeyField> = {
  ANTHROPIC_API_KEY: "anthropicApiKey",
  CLAUDE_CODE_OAUTH_TOKEN: "claudeOauthToken",
  OPENAI_API_KEY: "openaiApiKey",
  GEMINI_API_KEY: "geminiApiKey",
  GOOGLE_API_KEY: "geminiApiKey",
  OPENROUTER_API_KEY: "openrouterApiKey",
};

/** For `config set`: forget the keys that these settings replace. Returns whether there were any. */
export function forgetReplacedKeys(store: SecretStore, settings: Iterable<string>): boolean {
  const stored = read(store);
  const fields = [...settings].flatMap((name) => SETTING_FIELDS[name.replace(/_FILE$/, "")] ?? []);
  const gone = fields.filter((field) => stored[field] !== undefined);
  if (gone.length === 0) return false;
  for (const field of gone) delete stored[field];
  write(store, stored);
  return true;
}

/** Where a key comes from, or null without one. */
export function keySource(config: Config, field: KeyField): "here" | "settings" | null {
  if (originals.get(config)?.has(field)) return "here";
  return config[field] ? "settings" : null;
}

/** CONFIG as it would be without the key entered here. */
export const withoutStoredKey = (config: Config, field: KeyField): Config => ({
  ...config,
  [field]: setting(config, field),
});
