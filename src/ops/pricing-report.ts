import type { Config } from "../core/config.js";
import { brainLabel, providerForModel, type ResolvedBrain } from "../agent/brains/factory.js";
import { loadAgents } from "../agent/custom-agents.js";
import { priceFor, priceTable, pricingFileStatus, type PricingFileStatus } from "./pricing.js";

/** The model each provider runs when no agent names one. */
function defaultModel(config: Config, kind: ResolvedBrain): string {
  switch (kind) {
    case "anthropic": return config.anthropicModel;
    case "openai": return config.openaiModel;
    case "gemini": return config.geminiModel;
    default: return "mock";
  }
}

export type ConfiguredModel = { use: string; provider: string; model: string; source: string };

/** Every model this configuration can call: primary, BRAIN_FALLBACK, and custom agents' models. */
export function configuredModels(config: Config): ConfiguredModel[] {
  const { brain: primary } = brainLabel(config);
  const wanted: Array<{ use: string; provider: string; model: string }> = [
    { use: "primary", provider: primary, model: defaultModel(config, primary) },
    ...config.brainFallback.map((kind) => ({ use: "fallback", provider: kind, model: defaultModel(config, kind) })),
  ];
  if (config.engine === "claude-agent-sdk") wanted.push({ use: "claude-agent-sdk", provider: "anthropic", model: config.anthropicModel });
  try {
    for (const agent of loadAgents(config.agentsDir).values()) {
      if (agent.model) {
        wanted.push({ use: `agent ${agent.name}`, provider: providerForModel(agent.model) ?? primary, model: agent.model });
      }
    }
  } catch {
    // doctor reports agent file problems elsewhere
  }
  const seen = new Set<string>();
  return wanted.filter((item) => {
    const key = `${item.use}|${item.provider}|${item.model}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map((item) => ({ ...item, source: priceFor(config, item.provider, item.model).source }));
}

/** The pricing part of doctor: the override file and models costed at the fallback rate. */
export function pricingDoctor(config: Config): {
  file: PricingFileStatus;
  models: ConfiguredModel[];
  warnings: string[];
} {
  const models = configuredModels(config);
  const file = pricingFileStatus(config);
  const warnings = models.filter((item) => item.source === "fallback").map((item) =>
    `${item.use} model ${item.provider}/${item.model} has no listed price; it is costed at COST_PER_MTOK_IN/OUT ` +
    `($${config.costPerMTokIn}/$${config.costPerMTokOut} per million tokens). Add it to ${config.pricingPath}.`);
  if (file.error) warnings.push(`${file.path}: ${file.error} (the previous copy, or the built-in table, is in use)`);
  return { file, models, warnings };
}

/** `always-on pricing`: the effective table and where each row came from. */
export function pricingReport(config: Config): ReturnType<typeof priceTable> & { configured: ConfiguredModel[] } {
  return { ...priceTable(config), configured: configuredModels(config) };
}
