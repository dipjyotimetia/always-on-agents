import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import type { Brain, BrainInput, BrainOutput, ToolCall } from "../types.js";
import { parseJsonObject, recordOrEmpty } from "../../util/json.js";
import { calledToolName } from "./tool-name.js";

export type OpenAiBrainOptions = {
  apiKey?: string | undefined;
  model: string;
  baseUrl?: string | undefined;
  /** The reply says what the call cost, as OpenRouter's does. */
  billsUsage?: boolean;
  /** Marks the end of the stable prefix, for a server that caches nothing without a mark. */
  markPrefix?: boolean;
  /** Injected for tests. Production builds an official OpenAI client. */
  client?: OpenAiChatClient;
};

export interface OpenAiChatClient {
  chat: {
    completions: {
      create: (
        body: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
        options?: { signal?: AbortSignal },
      ) => Promise<OpenAI.Chat.ChatCompletion>;
    };
  };
}

/**
 * Brain backed by the official OpenAI SDK Chat Completions API.
 * The transcript already stores assistant tool calls and tool results, which this API accepts directly.
 * The stable memory prefix is the first system message so OpenAI's automatic prefix cache can hit it.
 */
export function createOpenAiBrain(opts: OpenAiBrainOptions): Brain {
  const client = opts.client ?? createOfficialClient(opts);

  return {
    async complete(input: BrainInput): Promise<BrainOutput> {
      const response = await client.chat.completions.create(
        {
          model: opts.model,
          messages: toOpenAiMessages(input, opts.markPrefix === true),
          ...(input.tools.length > 0
            ? {
                tools: input.tools.map((tool) => ({
                  type: "function" as const,
                  function: {
                    name: tool.name,
                    description: tool.description,
                    parameters: tool.inputSchema,
                  },
                })),
              }
            : {}),
        },
        input.signal ? { signal: input.signal } : undefined,
      );

      const choice = response.choices[0]?.message;
      const cached = response.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      const usage = {
        inputTokens: response.usage?.prompt_tokens ?? 0,
        outputTokens: response.usage?.completion_tokens ?? 0,
        ...(cached > 0 ? { cacheReadTokens: cached } : {}),
        ...(opts.billsUsage ? billed(response.usage) : {}),
      };
      const toolCalls: ToolCall[] = (choice?.tool_calls ?? []).flatMap((call) => {
        if (call.type !== "function") return [];
        return [
          {
            id: call.id || randomUUID(),
            name: calledToolName(input.tools, call.function.name),
            arguments: parseJsonObject(call.function.arguments),
          },
        ];
      });
      const content = choice?.content || choice?.refusal || "";
      const truncated = response.choices[0]?.finish_reason === "length" ? { truncated: true } : {};
      if (toolCalls.length > 0) {
        return {
          type: "tool_calls",
          ...(content ? { content } : {}),
          toolCalls,
          usage,
          ...truncated,
        };
      }
      return { type: "message", content, usage, ...truncated };
    },
  };
}

function createOfficialClient(opts: OpenAiBrainOptions): OpenAiChatClient {
  if (!opts.apiKey) {
    throw new Error("OPENAI_API_KEY is required for the OpenAI brain");
  }
  const sdk = new OpenAI({
    apiKey: opts.apiKey,
    baseURL: opts.baseUrl,
  });
  return {
    chat: {
      completions: {
        create: (body, options) => sdk.chat.completions.create(body, options),
      },
    },
  };
}

/** OpenRouter's own fields. With the operator's own provider key, `cost` is only OpenRouter's share. */
function billed(usage: unknown): { costUsd?: number } {
  const { cost, is_byok: ownKey, cost_details: details } = recordOrEmpty(usage);
  if (typeof cost !== "number") return {};
  const upstream = recordOrEmpty(details)["upstream_inference_cost"];
  return { costUsd: cost + (ownKey === true && typeof upstream === "number" ? upstream : 0) };
}

function toOpenAiMessages(input: BrainInput, markPrefix: boolean): OpenAI.Chat.ChatCompletionMessageParam[] {
  const out: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  const prefix = input.cacheableSystemPrefix?.trim();
  if (prefix) {
    const marked = { type: "text" as const, text: prefix, cache_control: { type: "ephemeral" } };
    out.push({ role: "system", content: markPrefix ? [marked] : prefix });
  }

  for (const message of input.messages) {
    if (message.role === "system") {
      out.push({ role: "system", content: message.content });
      continue;
    }
    if (message.role === "user") {
      out.push({ role: "user", content: message.content });
      continue;
    }
    if (message.role === "assistant") {
      const toolCalls = (message.toolCalls ?? []).map((call) => ({
        id: call.id,
        type: "function" as const,
        function: {
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      }));
      if (!message.content.trim() && toolCalls.length === 0) continue;
      out.push({
        role: "assistant",
        content: message.content || null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }
    out.push({
      role: "tool",
      tool_call_id: message.toolCallId,
      content: message.content,
    });
  }

  return out;
}
