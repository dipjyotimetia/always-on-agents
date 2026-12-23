import { randomUUID } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import type { Brain, BrainInput, BrainOutput, TokenUsage, ToolCall } from "../types.js";
import { RequestDeclined } from "../../util/failures.js";
import { recordOrEmpty } from "../../util/json.js";
import { calledToolName } from "./tool-name.js";

export type AnthropicBrainOptions = {
  apiKey?: string | undefined;
  model: string;
  baseUrl?: string | undefined;
  maxTokens?: number;
  /** Injected for tests. Production builds an official Anthropic client. */
  client?: AnthropicMessagesClient;
};

export interface AnthropicMessagesClient {
  messages: {
    create: (
      body: Anthropic.MessageCreateParamsNonStreaming,
      options?: { signal?: AbortSignal },
    ) => Promise<Anthropic.Message>;
  };
}

/**
 * Brain backed by the official Anthropic TypeScript SDK.
 * The stable memory prefix is its own system block with a prompt-cache breakpoint.
 */
export function createAnthropicBrain(opts: AnthropicBrainOptions): Brain {
  const client = opts.client ?? createOfficialClient(opts);

  return {
    async complete(input: BrainInput): Promise<BrainOutput> {
      const system = anthropicSystem(input);
      const response = await client.messages.create(
        {
          model: opts.model,
          max_tokens: opts.maxTokens ?? 16_000,
          ...(system.length > 0 ? { system } : {}),
          messages: toAnthropicMessages(input.messages),
          ...(input.tools.length > 0
            ? {
                tools: input.tools.map((tool) => ({
                  name: tool.name,
                  description: tool.description,
                  input_schema: tool.inputSchema,
                })),
              }
            : {}),
        },
        input.signal ? { signal: input.signal } : undefined,
      );

      // What came before the stop is incomplete, its tool calls included, so none of it is used.
      if (response.stop_reason === "refusal") {
        const category = response.stop_details?.category;
        throw new RequestDeclined(`${opts.model} declined this request${category ? ` (${category})` : ""}`);
      }

      const usage = anthropicUsage(response.usage);
      const toolCalls: ToolCall[] = [];
      const texts: string[] = [];
      for (const block of response.content) {
        if (block.type === "text") texts.push(block.text);
        if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id || randomUUID(),
            name: calledToolName(input.tools, block.name),
            arguments: recordOrEmpty(block.input),
          });
        }
      }

      const content = texts.join("\n");
      const truncated =
        response.stop_reason === "max_tokens" || response.stop_reason === "model_context_window_exceeded"
          ? { truncated: true }
          : {};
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

function createOfficialClient(opts: AnthropicBrainOptions): AnthropicMessagesClient {
  if (!opts.apiKey) {
    throw new Error("ANTHROPIC_API_KEY is required for the Anthropic brain");
  }
  const sdk = new Anthropic({
    apiKey: opts.apiKey,
    baseURL: opts.baseUrl,
  });
  return {
    messages: {
      create: (body, options) => sdk.messages.create(body, options),
    },
  };
}

/** Total input tokens include cache writes and cache reads. */
function anthropicUsage(usage: Anthropic.Usage): TokenUsage {
  return {
    inputTokens:
      (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0),
    outputTokens: usage.output_tokens ?? 0,
    ...(usage.cache_read_input_tokens ? { cacheReadTokens: usage.cache_read_input_tokens } : {}),
    ...(usage.cache_creation_input_tokens ? { cacheWriteTokens: usage.cache_creation_input_tokens } : {}),
  };
}

function anthropicSystem(input: BrainInput): Anthropic.TextBlockParam[] {
  const blocks: Anthropic.TextBlockParam[] = [];
  const prefix = input.cacheableSystemPrefix?.trim();
  if (prefix) {
    blocks.push({
      type: "text",
      text: prefix,
      cache_control: { type: "ephemeral" },
    });
  }
  const rest = input.messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n\n")
    .trim();
  if (rest) blocks.push({ type: "text", text: rest });
  return blocks;
}

type AnthropicMessage = Anthropic.MessageParam;

function toAnthropicMessages(messages: BrainInput["messages"]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      out.push({ role: "user", content: message.content });
      continue;
    }
    if (message.role === "assistant") {
      const content: Anthropic.ContentBlockParam[] = [];
      if (message.content.trim()) content.push({ type: "text", text: message.content });
      for (const call of message.toolCalls ?? []) {
        content.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: call.arguments,
        });
      }
      // The API refuses blank text, and an empty turn says nothing.
      if (content.length > 0) out.push({ role: "assistant", content });
      continue;
    }

    const block: Anthropic.ToolResultBlockParam = {
      type: "tool_result",
      tool_use_id: message.toolCallId,
      content: message.content,
    };
    const last = out[out.length - 1];
    if (
      last?.role === "user" &&
      Array.isArray(last.content) &&
      last.content.every((part) => part.type === "tool_result")
    ) {
      last.content.push(block);
    } else {
      out.push({ role: "user", content: [block] });
    }
  }

  return out;
}
