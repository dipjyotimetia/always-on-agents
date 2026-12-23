import type { Config } from "../../core/config.js";

// Which provider and model a config means, without loading any provider's SDK:
// the control API and most CLI commands only need the name.

export type BrainKind = "auto" | "mock" | "anthropic" | "openai" | "gemini" | "openrouter";
export type ResolvedBrain = Exclude<BrainKind, "auto">;

/**
 * auto prefers Anthropic, then OpenAI, Gemini and OpenRouter, and otherwise the offline mock.
 * An explicit kind with a missing key fails here, before a run starts. A ChatGPT plan and
 * OpenRouter are chosen by name, so they count as configured even while signed out: the agent has to be up for
 * the operator to sign in from the control UI, and falling back to the mock would hide the problem.
 */
export function resolveBrainKind(config: Config): ResolvedBrain {
  switch (config.brain) {
    case "mock":
      return "mock";
    case "anthropic":
      if (!usesClaudeSubscription(config)) requireAnthropicKey(config);
      return "anthropic";
    case "openai":
      if (config.openaiAuth !== "chatgpt") requireKey(config.openaiApiKey, "OPENAI_API_KEY", "openai");
      return "openai";
    case "gemini":
      requireKey(config.geminiApiKey, "GEMINI_API_KEY", "gemini");
      return "gemini";
    case "openrouter":
      return "openrouter";
    case "auto":
      if (config.anthropicApiKey || usesClaudeSubscription(config)) return "anthropic";
      if (config.openaiAuth === "chatgpt" || config.openaiApiKey) return "openai";
      if (config.geminiApiKey) return "gemini";
      if (config.openrouterApiKey) return "openrouter";
      return "mock";
    default: {
      const unknown: never = config.brain;
      throw new Error(`Unknown BRAIN value: ${String(unknown)}`);
    }
  }
}

export function brainLabel(config: Config): { brain: ResolvedBrain; model: string } {
  const brain = resolveBrainKind(config);
  return { brain, model: defaultModel(config, brain) };
}

/** The model a provider runs when nothing names one. Every provider is spelled out: "mock" is priced as free. */
export function defaultModel(config: Config, kind: ResolvedBrain): string {
  switch (kind) {
    case "anthropic":
      return config.anthropicModel;
    case "openai":
      return config.openaiModel;
    case "gemini":
      return config.geminiModel;
    case "openrouter":
      return config.openrouterModel;
    case "mock":
      return "mock";
    default: {
      const unknown: never = kind;
      throw new Error(`Unknown brain: ${String(unknown)}`);
    }
  }
}

/**
 * Whether runs are paid by a Claude subscription. Only the Claude Agent SDK takes its token, and there
 * the token wins over an API key, which then serves nothing but the runtime's own direct calls.
 */
export function usesClaudeSubscription(config: Config): boolean {
  return config.engine === "claude-agent-sdk" && Boolean(config.claudeOauthToken);
}

export function requireAnthropicKey(config: Config): void {
  if (!config.anthropicApiKey && config.claudeOauthToken) {
    throw new Error(
      "CLAUDE_CODE_OAUTH_TOKEN works only with ENGINE=claude-agent-sdk; a direct call to Claude needs ANTHROPIC_API_KEY",
    );
  }
  requireKey(config.anthropicApiKey, "ANTHROPIC_API_KEY", "anthropic");
}

export function requireKey(key: string | undefined, envName: string, brain: string): void {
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
