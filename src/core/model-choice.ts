import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { MODEL_ACCESS, MODEL_ENGINES, MODEL_PROVIDERS, type ModelProviderId, type ModelWay } from "../http/ui/types.js";
import { tryParseJson } from "../util/json.js";
import type { Config } from "./config.js";

/**
 * The provider, engine and model chosen in the control UI, kept in DATA_DIR/model.json: the settings themselves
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
  engine: z.enum(MODEL_ENGINES),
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

/** The ways the agent could use a provider now. Only Claude runs in the Agent SDK, whose token wins over a key there. */
export function accessWays(config: Config, provider: ModelProviderId): ModelWay[] {
  const key: ModelWay = { access: "api-key", engine: "native" };
  switch (provider) {
    case "anthropic": {
      const sdk: ModelWay = { access: config.claudeOauthToken ? "plan" : "api-key", engine: "claude-agent-sdk" };
      const paid = Boolean(config.claudeOauthToken ?? config.anthropicApiKey);
      return [...(config.anthropicApiKey ? [key] : []), ...(paid && config.sandbox !== "docker" ? [sdk] : [])];
    }
    case "openai":
      return [...(config.openaiApiKey ? [key] : []), { access: "sign-in", engine: "native" }];
    case "gemini":
      return config.geminiApiKey ? [key] : [];
    case "openrouter":
      return [config.openrouterApiKey ? key : { access: "sign-in", engine: "native" }];
  }
}

export const offersWay = (config: Config, provider: ModelProviderId, { access, engine }: ModelWay): boolean =>
  accessWays(config, provider).some((way) => way.access === access && way.engine === engine);

function patch({ provider, access, engine, model }: ModelChoice): Partial<ModelSettings> {
  switch (provider) {
    case "anthropic":
      return { engine, brain: provider, anthropicModel: model };
    case "openai":
      return { engine, brain: provider, openaiModel: model, openaiAuth: access === "sign-in" ? "chatgpt" : "api-key" };
    case "gemini":
      return { engine, brain: provider, geminiModel: model };
    case "openrouter":
      return { engine, brain: provider, openrouterModel: model };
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
  if (!offersWay(config, stored.data.provider, stored.data)) return;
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

/** CONFIG as the settings have it, without the choice. */
export const withoutChoice = (config: Config): Config => ({ ...config, ...originals.get(config) });

export const modelChosen = (config: Config): boolean => originals.has(config);

/** Go back to what the settings say. */
export function dropModelChoice(config: Config): void {
  rmSync(config.modelChoicePath, { force: true });
  const original = originals.get(config);
  if (original) Object.assign(config, original);
  originals.delete(config);
}
