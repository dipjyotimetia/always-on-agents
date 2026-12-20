import type { Config } from "../../core/config.js";
import { createAnthropicBrain } from "./anthropic.js";
import { createGeminiBrain } from "./gemini.js";
import { createMockBrain } from "./mock.js";
import { createOpenAiBrain } from "./openai.js";
import type { Brain } from "../types.js";
import { errorMessage } from "../../util/errors.js";
import { log } from "../../ops/log.js";
import { countIncident, spanEvent } from "../../ops/telemetry.js";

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

export function createBrain(config: Config): Brain {
  return createBrainResolver(config)();
}

function requireKey(
  key: string | undefined,
  envName: string,
  brain: string,
): void {
  if (!key) {
    throw new Error(`${envName} is required when BRAIN=${brain}`);
  }
}

/** Tag a brain and its outputs with the provider and model it calls. */
function labeled(brain: Brain, provider: ResolvedBrain, model: string): Brain {
  return {
    label: { provider, model },
    async complete(input) {
      const output = await brain.complete(input);
      return { ...output, provider: output.provider ?? provider, model: output.model ?? model };
    },
  };
}

function modelFor(config: Config, kind: ResolvedBrain, model: string | undefined): string {
  if (model) return model;
  switch (kind) {
    case "anthropic": return config.anthropicModel;
    case "openai": return config.openaiModel;
    case "gemini": return config.geminiModel;
    default: return "mock";
  }
}

/** A brain for one provider, with an optional model override. */
export function createBrainOfKind(config: Config, kind: ResolvedBrain, model?: string): Brain {
  return labeled(createUnlabeledBrain(config, kind, model), kind, modelFor(config, kind, model));
}

function createUnlabeledBrain(config: Config, kind: ResolvedBrain, model?: string): Brain {
  switch (kind) {
    case "mock":
      return createMockBrain();
    case "anthropic":
      requireKey(config.anthropicApiKey, "ANTHROPIC_API_KEY", "anthropic");
      return createAnthropicBrain({
        apiKey: config.anthropicApiKey, model: model ?? config.anthropicModel, baseUrl: config.anthropicBaseUrl,
      });
    case "openai":
      requireKey(config.openaiApiKey, "OPENAI_API_KEY", "openai");
      return createOpenAiBrain({
        apiKey: config.openaiApiKey, model: model ?? config.openaiModel, baseUrl: config.openaiBaseUrl,
      });
    case "gemini":
      requireKey(config.geminiApiKey, "GEMINI_API_KEY", "gemini");
      return createGeminiBrain({
        apiKey: config.geminiApiKey,
        model: model ?? config.geminiModel,
        ...(config.geminiBaseUrl ? { baseUrl: config.geminiBaseUrl } : {}),
      });
    default: {
      const unknown: never = kind;
      throw new Error(`Unknown brain: ${String(unknown)}`);
    }
  }
}

/** Infer the provider from a model id, so an agent file can name a model from another provider. */
export function providerForModel(model: string): ResolvedBrain | undefined {
  if (/^claude/i.test(model)) return "anthropic";
  if (/^(gpt|o\d|chatgpt)/i.test(model)) return "openai";
  if (/^gemini/i.test(model)) return "gemini";
  return undefined;
}

/**
 * Try each brain in order. A provider error (not an abort) falls through to the next one.
 * Used for BRAIN_FALLBACK, e.g. BRAIN=anthropic BRAIN_FALLBACK=openai,gemini.
 */
export function withFallback(brains: Brain[]): Brain {
  const [only] = brains;
  if (only && brains.length === 1) return only;
  return {
    ...(only?.label ? { label: only.label } : {}),
    async complete(input) {
      let last: unknown;
      for (const brain of brains) {
        try {
          return await brain.complete(input);
        } catch (error) {
          if (input.signal?.aborted) throw error;
          last = error;
          const provider = brain.label?.provider ?? "unknown";
          log.error("brain.fallback", { error: errorMessage(error), provider, model: brain.label?.model });
          // Recorded on the active chat span, so the trace shows which provider failed before the one that answered.
          spanEvent("gen_ai.provider.fallback", {
            "gen_ai.provider.name": provider, "gen_ai.request.model": brain.label?.model, "error.type": errorType(error),
          });
          countIncident("aoa.brain.fallbacks", { provider });
        }
      }
      throw last instanceof Error ? last : new Error(String(last));
    },
  };
}

export type BrainResolver = (model?: string) => Brain;

/**
 * Returns a cached brain per model. An injected brain (tests) serves every model.
 * Without a model, the configured primary provider and model are used, with fallbacks.
 */
export function createBrainResolver(config: Config, injected?: Brain): BrainResolver {
  const cache = new Map<string, Brain>();
  return (model) => {
    if (injected) return injected;
    const key = model ?? "";
    let brain = cache.get(key);
    if (!brain) {
      const primary = resolveBrainKind(config);
      let kind = model ? providerForModel(model) ?? primary : primary;
      let chosenModel = model;
      let first: Brain;
      try {
        first = createBrainOfKind(config, kind, chosenModel);
      } catch (error) {
        // An agent asks for a provider with no API key: use the primary brain and its model.
        if (kind === primary) throw error;
        log.error("brain.model_unavailable", { model, error: errorMessage(error) });
        kind = primary;
        chosenModel = undefined;
        first = createBrainOfKind(config, kind);
      }
      const chain = [first];
      for (const fallback of config.brainFallback) {
        if (fallback === kind) continue;
        try {
          chain.push(createBrainOfKind(config, fallback));
        } catch {
          // A fallback without a key is skipped.
        }
      }
      brain = withFallback(chain);
      cache.set(key, brain);
    }
    return brain;
  };
}

function errorType(error: unknown): string {
  if (error instanceof Error) {
    return "status" in error && typeof error.status === "number" ? String(error.status) : error.name;
  }
  return "error";
}
