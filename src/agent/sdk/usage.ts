import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "../../core/config.js";
import { callCost } from "../../ops/pricing.js";
import { numberField, recordOrEmpty, tryParseJson } from "../../util/json.js";
import type { ModelUsage } from "../types.js";

/** One reply's tokens, at the listed price of the model that wrote it. */
export function replyUsage(config: Config, reply: Extract<SDKMessage, { type: "assistant" }>["message"]): ModelUsage {
  const cacheReadTokens = reply.usage.cache_read_input_tokens ?? 0;
  const cacheWriteTokens = reply.usage.cache_creation_input_tokens ?? 0;
  const tokens = {
    inputTokens: (reply.usage.input_tokens ?? 0) + cacheReadTokens + cacheWriteTokens,
    outputTokens: reply.usage.output_tokens ?? 0,
    cacheReadTokens,
    cacheWriteTokens,
    cacheWriteHourTokens: reply.usage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
  };
  return {
    ...tokens,
    provider: "anthropic",
    model: reply.model,
    costUsd: callCost(config, "anthropic", reply.model, tokens).usd,
  };
}

export type Usage = Required<
  Pick<ModelUsage, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "costUsd">
>;

export const NOTHING: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };

function combineUsage(a: Usage, b: ModelUsage, combine: (a: number, b: number) => number): Usage {
  return {
    inputTokens: combine(a.inputTokens, b.inputTokens),
    outputTokens: combine(a.outputTokens, b.outputTokens),
    cacheReadTokens: combine(a.cacheReadTokens, b.cacheReadTokens ?? 0),
    cacheWriteTokens: combine(a.cacheWriteTokens, b.cacheWriteTokens ?? 0),
    costUsd: combine(a.costUsd, b.costUsd),
  };
}

export const addUsage = (a: Usage, b: ModelUsage) => combineUsage(a, b, (x, y) => x + y);

export function storedTotal(row: { sdk_cost_total: number; sdk_tokens_total: string } | null): Usage {
  if (!row) return NOTHING;
  const tokens = recordOrEmpty(tryParseJson(row.sdk_tokens_total));
  const count = (key: string) => numberField(tokens, key) ?? 0;
  return {
    inputTokens: count("inputTokens"),
    outputTokens: count("outputTokens"),
    cacheReadTokens: count("cacheReadTokens"),
    cacheWriteTokens: count("cacheWriteTokens"),
    costUsd: row.sdk_cost_total,
  };
}

export function tokensJson({ costUsd: _cost, ...tokens }: Usage): string {
  return JSON.stringify(tokens);
}

/**
 * What a result adds to what is already charged. The SDK's totals carry on when a session is
 * resumed, and across the results of one query, which has another one after each background
 * subagent. `restarted`: the totals began again, so nothing charged before is in them.
 */
export function resultUsage(
  config: Config,
  model: string,
  result: Extract<SDKMessage, { type: "result" }>,
  charged: Usage,
): { usage: ModelUsage; restarted: boolean } {
  // modelUsage covers subagents and side calls too; usage is the main loop's last turn only.
  const models = Object.values(result.modelUsage ?? {});
  const sum = (pick: (item: (typeof models)[number]) => number) =>
    models.reduce((total, item) => total + pick(item), 0);
  const tokens =
    models.length > 0
      ? {
          inputTokens: sum((item) => item.inputTokens + item.cacheReadInputTokens + item.cacheCreationInputTokens),
          outputTokens: sum((item) => item.outputTokens),
          cacheReadTokens: sum((item) => item.cacheReadInputTokens),
          cacheWriteTokens: sum((item) => item.cacheCreationInputTokens),
        }
      : {
          inputTokens:
            (result.usage.input_tokens ?? 0) +
            (result.usage.cache_read_input_tokens ?? 0) +
            (result.usage.cache_creation_input_tokens ?? 0),
          outputTokens: result.usage.output_tokens ?? 0,
          cacheReadTokens: result.usage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: result.usage.cache_creation_input_tokens ?? 0,
        };
  const cost: number | undefined = result.total_cost_usd;
  // Input tokens are counted alike by the SDK and here; the cost of a cut-off run is only an estimate.
  const restarted =
    models.length > 0 ? tokens.inputTokens < charged.inputTokens : cost !== undefined && cost < charged.costUsd;
  const before = restarted ? NOTHING : charged;
  const added = combineUsage(before, { ...tokens, provider: "anthropic", model, costUsd: cost ?? 0 }, (old, now) =>
    Math.max(0, now - old),
  );
  const spent = models.length > 0 ? added : { ...added, ...tokens };
  return {
    restarted,
    // The SDK's own total is the source of truth for cost. Only when it reports none
    // is the run priced from the table, at the configured model.
    usage: {
      ...spent,
      provider: "anthropic",
      model,
      costUsd: cost === undefined ? callCost(config, "anthropic", model, spent).usd : added.costUsd,
    },
  };
}
