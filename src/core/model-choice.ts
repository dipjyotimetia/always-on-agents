import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { MODEL_ACCESS, MODEL_PROVIDERS, type ModelAccess, type ModelProviderId } from "../http/ui/types.js";
import { tryParseJson } from "../util/json.js";
import type { Config } from "./config.js";

/**
 * The provider and model chosen in the control UI, kept in DATA_DIR/model.json: the settings themselves
 * come from the environment or a file the service may not write. The later change wins, so the choice also
 * records the settings it was made over, and is dropped once those are different.
 */

type ModelSettings = Pick<
  Config,
  | "engine"
  | "brain"
  | "openaiAuth"
  | "openaiBaseUrl"
  | "anthropicModel"
  | "openaiModel"
  | "geminiModel"
  | "openrouterModel"
>;

const choiceSchema = z.object({
  provider: z.enum(MODEL_PROVIDERS),
  access: z.enum(MODEL_ACCESS),
  model: z.string().trim().min(1).max(200),
});
export type ModelChoice = z.infer<typeof choiceSchema>;
const fileSchema = choiceSchema.extend({ over: z.string() });

/** The settings that a choice replaces. Changing one of them ends it. */
export const CHOICE_SETTINGS: ReadonlySet<string> = new Set([
  "ENGINE",
  "BRAIN",
  "OPENAI_AUTH",
  "OPENAI_BASE_URL",
  "ANTHROPIC_MODEL",
  "OPENAI_MODEL",
  "GEMINI_MODEL",
  "OPENROUTER_MODEL",
]);

function settingsOf(config: Config): ModelSettings {
  const { engine, brain, openaiAuth, openaiBaseUrl, anthropicModel, openaiModel, geminiModel, openrouterModel } =
    config;
  return { engine, brain, openaiAuth, openaiBaseUrl, anthropicModel, openaiModel, geminiModel, openrouterModel };
}

/** Tells one set of model settings from another. */
export const modelFingerprint = (config: Config): string => JSON.stringify(Object.values(settingsOf(config)));

/** What the environment says, for each config that a choice was applied to. */
const originals = new WeakMap<Config, ModelSettings>();

/** The ways PROVIDER can be paid for right now. A sign-in counts while signed out: it can be made later. */
export function accessWays(config: Config, provider: ModelProviderId): ModelAccess[] {
  if (config.engine === "claude-agent-sdk") {
    if (provider !== "anthropic") return [];
    return config.claudeOauthToken ? ["plan"] : config.anthropicApiKey ? ["api-key"] : [];
  }
  switch (provider) {
    case "anthropic":
      return config.anthropicApiKey ? ["api-key"] : [];
    case "openai":
      return [...(config.openaiApiKey ? (["api-key"] as const) : []), "sign-in"];
    case "gemini":
      return config.geminiApiKey ? ["api-key"] : [];
    case "openrouter":
      return [config.openrouterApiKey ? "api-key" : "sign-in"];
  }
}

function patch({ provider, access, model }: ModelChoice): Partial<ModelSettings> {
  switch (provider) {
    case "anthropic":
      return { brain: provider, anthropicModel: model };
    case "openai":
      return { brain: provider, openaiModel: model, openaiAuth: access === "sign-in" ? "chatgpt" : "api-key" };
    case "gemini":
      return { brain: provider, geminiModel: model };
    case "openrouter":
      return { brain: provider, openrouterModel: model };
  }
}

/** CONFIG as it would be with the choice, for a check before it is made. */
export const withChoice = (config: Config, choice: ModelChoice): Config => ({ ...config, ...patch(choice) });

/** At the start: apply the stored choice, unless the settings changed since or its key is gone. */
export function applyStoredChoice(config: Config): void {
  const file = config.modelChoicePath;
  if (!existsSync(file)) return;
  const stored = fileSchema.safeParse(tryParseJson(readFileSync(file, "utf8")));
  if (!stored.success || stored.data.over !== modelFingerprint(config)) return;
  if (!accessWays(config, stored.data.provider).includes(stored.data.access)) return;
  originals.set(config, settingsOf(config));
  Object.assign(config, patch(stored.data));
}

/** Make the choice, for this process and the next ones. Runs that have started keep their model. */
export function chooseModel(config: Config, choice: ModelChoice): void {
  const original = originals.get(config) ?? settingsOf(config);
  const file = config.modelChoicePath;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomBytes(6).toString("hex")}`;
  const over = modelFingerprint({ ...config, ...original });
  writeFileSync(temp, `${JSON.stringify({ ...choice, over }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
  originals.set(config, original);
  // From the settings, not from the last choice: only one provider's model is ever replaced.
  Object.assign(config, original, patch(choice));
}

export const modelChosen = (config: Config): boolean => originals.has(config);

/** Go back to what the settings say. */
export function dropModelChoice(config: Config): void {
  rmSync(config.modelChoicePath, { force: true });
  const original = originals.get(config);
  if (original) Object.assign(config, original);
  originals.delete(config);
}
