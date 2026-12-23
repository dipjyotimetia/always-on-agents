import type { Config } from "../core/config.js";
import { callCost, roundUsd } from "../ops/pricing.js";
import { recordModelMetric, recordToolMetric } from "../ops/telemetry/metrics.js";
import { genAiMessages, genAiOutput, genAiProvider } from "../ops/telemetry/genai.js";
import { span, type SpanHandle } from "../ops/telemetry/spans.js";
import type { Brain, BrainInput, BrainOutput, ModelUsage, TokenUsage, ToolCall, ToolResult } from "./types.js";

/** Usage a provider reported, or the runtime's estimate when it reported none. */
function usageOrEstimate(
  output: BrainOutput,
  { cacheableSystemPrefix = "", messages, tools }: BrainInput,
): { usage: TokenUsage; estimated: boolean } {
  if (output.usage) return { usage: output.usage, estimated: false };
  const sent = cacheableSystemPrefix.length + JSON.stringify(messages).length + JSON.stringify(tools).length;
  return { usage: { inputTokens: Math.ceil(sent / 4), outputTokens: 200 }, estimated: true };
}

/** An answer that hit the output limit reads as complete unless it says so. A summary is for the agent only. */
function withCutOffNote(output: BrainOutput, purpose: ModelCallMeta["purpose"]): BrainOutput {
  if (output.type !== "message" || !output.truncated || purpose === "compaction") return output;
  const note = "[This answer was cut off at the model's output limit.]";
  return { ...output, content: [output.content.trimEnd(), note].filter(Boolean).join("\n\n") };
}

export type ModelCallMeta = {
  config: Pick<Config, "costPerMTokIn" | "costPerMTokOut" | "pricingPath">;
  /** gen_ai.agent.name of the loop making the call. */
  agent: string;
  /** main turn, subagent turn or the compaction summary. */
  purpose: "turn" | "subagent" | "compaction";
  turn?: number;
  depth?: number;
};

/**
 * One model call as a `chat {model}` span (GenAI semantic conventions, plus the
 * attributes Langfuse reads to render a generation). The provider and model on
 * the span are the ones that answered, which differ from the requested ones
 * after a BRAIN_FALLBACK; each failed provider is a span event. The call is
 * costed at the answering model's price; callers sum `usage.costUsd` per run.
 */
export async function tracedComplete(
  brain: Brain,
  input: BrainInput,
  meta: ModelCallMeta,
): Promise<{ output: BrainOutput; usage: ModelUsage; estimated: boolean }> {
  const requestModel = brain.label?.model ?? "unknown";
  const requestProvider = genAiProvider(brain.label?.provider);
  const started = Date.now();
  return span(
    `chat ${requestModel}`,
    {
      kind: "client",
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.provider.name": requestProvider,
        "gen_ai.request.model": requestModel,
        "gen_ai.agent.name": meta.agent,
        "nightporter.model_call.purpose": meta.purpose,
        ...(meta.turn !== undefined ? { "nightporter.turn": meta.turn } : {}),
        ...(meta.depth !== undefined ? { "nightporter.depth": meta.depth } : {}),
        "nightporter.tools.offered": input.tools.length,
        "langfuse.observation.type": "generation",
      },
    },
    async (current) => {
      if (current.recording) {
        const { system, messages } = genAiMessages(input.messages);
        current.content("gen_ai.system_instructions", [
          ...(input.cacheableSystemPrefix ? [{ type: "text", content: input.cacheableSystemPrefix }] : []),
          ...system,
        ]);
        current.content("gen_ai.input.messages", messages);
      }
      let output: BrainOutput;
      try {
        output = withCutOffNote(await brain.complete(input), meta.purpose);
      } catch (error) {
        const errorType = error instanceof Error ? error.name : "error";
        recordModelMetric(
          { operation: "chat", provider: requestProvider, model: requestModel, errorType },
          Date.now() - started,
          undefined,
        );
        throw error;
      }
      const { usage, estimated } = usageOrEstimate(output, input);
      const provider = output.provider ? genAiProvider(output.provider) : requestProvider;
      const model = output.model ?? requestModel;
      const servedProvider = output.provider ?? brain.label?.provider;
      const listed = callCost(meta.config, servedProvider, model, usage);
      const usd = usage.costUsd ?? listed.usd;
      current.set({
        "gen_ai.provider.name": provider,
        "gen_ai.response.model": model,
        "gen_ai.usage.input_tokens": usage.inputTokens,
        "gen_ai.usage.output_tokens": usage.outputTokens,
        "gen_ai.response.finish_reasons": [output.type === "tool_calls" ? "tool_call" : "stop"],
        "nightporter.usage.estimated": estimated,
        "nightporter.fallback": provider !== requestProvider || model !== requestModel,
        "nightporter.tool_calls": output.type === "tool_calls" ? output.toolCalls.length : 0,
        "langfuse.observation.model.name": model,
        "langfuse.observation.cost_details": JSON.stringify({ total: roundUsd(usd) }),
        "nightporter.cost.usd": roundUsd(usd),
        "nightporter.price.source": usage.costUsd === undefined ? listed.price.source : "provider",
        ...(usage.cacheReadTokens ? { "gen_ai.usage.cache_read.input_tokens": usage.cacheReadTokens } : {}),
        ...(usage.cacheWriteTokens ? { "gen_ai.usage.cache_creation.input_tokens": usage.cacheWriteTokens } : {}),
      });
      current.content(
        "gen_ai.output.messages",
        genAiOutput(output.content, output.type === "tool_calls" ? output.toolCalls : undefined),
      );
      recordModelMetric({ operation: "chat", provider, model }, Date.now() - started, usage);
      return {
        output,
        usage: {
          ...usage,
          costUsd: usd,
          model,
          ...(servedProvider ? { provider: servedProvider } : {}),
          ...(estimated ? { estimated } : {}),
        },
        estimated,
      };
    },
  );
}

/** One tool call as an `execute_tool {tool}` span. The work sets policy details on the handle. */
export async function tracedTool(
  call: ToolCall,
  meta: { agent: string; depth: number },
  work: (span: SpanHandle) => Promise<ToolResult>,
): Promise<ToolResult> {
  const started = Date.now();
  let outcome = "error";
  try {
    return await span(
      `execute_tool ${call.name}`,
      {
        attributes: {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": call.name,
          "gen_ai.tool.call.id": call.id,
          "gen_ai.tool.type": call.name.startsWith("mcp") ? "extension" : "function",
          "gen_ai.agent.name": meta.agent,
          "nightporter.depth": meta.depth,
          "langfuse.observation.type": "tool",
        },
      },
      async (current) => {
        current.content("gen_ai.tool.call.arguments", call.arguments);
        const result = await work(current);
        outcome = result.deferred ? "deferred" : result.ok ? "ok" : "failed";
        current.set({
          "nightporter.tool.ok": result.ok,
          "nightporter.tool.deferred": Boolean(result.deferred),
          ...(result.deferredId ? { "nightporter.deferred_id": result.deferredId } : {}),
          "nightporter.tool.outcome": outcome,
        });
        // The message stays generic: tool output is content and only goes on the span when capture is on.
        if (!result.ok) current.fail("the tool returned an error", "tool_error");
        current.content("gen_ai.tool.call.result", result.content);
        return result;
      },
    );
  } finally {
    recordToolMetric({ tool: call.name, outcome }, Date.now() - started);
  }
}
