import type { Config } from "../../core/config.js";

// Which provider and model a config means, without loading any provider's SDK:
// the control API and most CLI commands only need the name.

export type BrainKind = "auto" | "mock" | "anthropic" | "openai" | "gemini";
export type ResolvedBrain = Exclude<BrainKind, "auto">;

/**
 * auto prefers Anthropic, then OpenAI, then Gemini, and otherwise the offline mock.
 * An explicit kind with a missing key fails here, before a run starts.
 */
export function resolveBrainKind(config: Config): ResolvedBrain {
  switch (config.brain) {
    case "mock":
      return "mock";
    case "anthropic":
      requireKey(config.anthropicApiKey, "ANTHROPIC_API_KEY", "anthropic");
      return "anthropic";
    case "openai":
      requireKey(config.openaiApiKey, "OPENAI_API_KEY", "openai");
      return "openai";
    case "gemini":
      requireKey(config.geminiApiKey, "GEMINI_API_KEY", "gemini");
      return "gemini";
    case "auto":
      if (config.anthropicApiKey) return "anthropic";
      if (config.openaiApiKey) return "openai";
      if (config.geminiApiKey) return "gemini";
      return "mock";
    default: {
      const unknown: never = config.brain;
      throw new Error(`Unknown BRAIN value: ${String(unknown)}`);
    }
  }
}

export function brainLabel(config: Config): { brain: ResolvedBrain; model: string } {
  const brain = resolveBrainKind(config);
  const model =
    brain === "anthropic"
      ? config.anthropicModel
      : brain === "openai"
        ? config.openaiModel
        : brain === "gemini"
          ? config.geminiModel
          : "mock";
  return { brain, model };
}

export function requireKey(
  key: string | undefined,
  envName: string,
  brain: string,
): void {
  if (!key) {
    throw new Error(`${envName} is required when BRAIN=${brain}`);
  }
}

/** Infer the provider from a model id, so an agent file can name a model from another provider. */
export function providerForModel(model: string): ResolvedBrain | undefined {
  if (/^claude/i.test(model)) return "anthropic";
  if (/^(gpt|o\d|chatgpt)/i.test(model)) return "openai";
  if (/^gemini/i.test(model)) return "gemini";
  return undefined;
}
