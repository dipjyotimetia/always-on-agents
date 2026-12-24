import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import type { PromptCacheTtl } from "../../core/config.js";
import type { Brain, BrainInput, BrainOutput, ToolCall } from "../types.js";
import { RequestDeclined } from "../../util/failures.js";
import { recordOrEmpty, stringField } from "../../util/json.js";
import { cacheControl } from "./anthropic.js";
import { acceptedCallId, calledArguments, calledToolName } from "./tool-name.js";

export type OpenAiBrainOptions = {
  apiKey?: string | undefined;
  model: string;
  baseUrl?: string | undefined;
  /** The reply says what the call cost, as OpenRouter's does. */
  billsUsage?: boolean;
  caching?: OpenAiCaching;
  /** Injected for tests. Production builds an official OpenAI client. */
  client?: OpenAiChatClient;
};

/**
 * How the server caches prompts. Any server may do it on its own; a field it does not know can make it refuse
 * the request, so by default none is sent.
 * - `openai`: calls with one key go where the prompt was cached. From GPT-5.6 on, breakpoints can be set as well.
 * - `openrouter`: the key keeps a model's calls at one provider, which holds the cache.
 * - `openrouter-claude`: Claude there also caches nothing without a mark. `ttl` as in the Anthropic brain.
 */
export type OpenAiCaching =
  { style: "openai" } | { style: "openrouter" } | { style: "openrouter-claude"; ttl: PromptCacheTtl };

/** One key for the whole agent, because its conversations start with the same prompt. It names no one. */
const CACHE_KEY = "nightporter";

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
  // Another server gets back the ids it gave: some models expect their own form.
  const strict = opts.caching?.style === "openai" || opts.caching?.style === "openrouter-claude";
  const sentId = strict ? acceptedCallId : (id: string) => id;

  return {
    async complete(input: BrainInput): Promise<BrainOutput> {
      const response = await client.chat.completions.create(
        {
          model: opts.model,
          messages: toOpenAiMessages(input, systemMark(input, opts), sentId),
          ...cacheFields(input, opts),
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
      const served = response.model ? { servedBy: response.model } : {};
      const cached = response.usage?.prompt_tokens_details?.cached_tokens ?? 0;
      const written = response.usage?.prompt_tokens_details?.cache_write_tokens ?? 0;
      const usage = {
        inputTokens: response.usage?.prompt_tokens ?? 0,
        outputTokens: response.usage?.completion_tokens ?? 0,
        ...(cached > 0 ? { cacheReadTokens: cached } : {}),
        ...(written > 0 ? { cacheWriteTokens: written } : {}),
        ...(opts.billsUsage ? billed(response.usage) : {}),
      };
      const toolCalls: ToolCall[] = (choice?.tool_calls ?? []).flatMap((call) => {
        if (call.type !== "function") return [];
        return [
          {
            id: call.id || randomUUID(),
            name: calledToolName(input.tools, call.function.name),
            ...calledArguments(call.function.arguments),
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
          ...served,
          ...truncated,
        };
      }
      if (!content) refuseFiltered(response, opts.model);
      return { type: "message", content, usage, ...served, ...truncated };
    },
  };
}

/** Without this a filtered run would end as if the model had nothing to say. */
function refuseFiltered({ choices: [first] }: OpenAI.Chat.ChatCompletion, model: string): void {
  if (first?.finish_reason === "content_filter")
    throw new RequestDeclined(`${model} declined this request (content filter)`);
}

/** Some servers send an error with status 200, and an address that is no API answers with a web page. */
function assertCompletion(response: unknown, model: string): void {
  const reply = recordOrEmpty(response);
  const { choices } = reply;
  if (Array.isArray(choices) && choices.length > 0) return;
  const { message, code } = recordOrEmpty(reply["error"]);
  const said = typeof message === "string" ? message : stringField(reply, "error");
  if (said === undefined)
    throw new Error(`the server for ${model} did not answer with a chat completion; check OPENAI_BASE_URL`);
  // With the status it stands for, so that an outage is told apart from a request that cannot work.
  throw Object.assign(new Error(said.slice(0, 500)), Number.isInteger(code) ? { status: code } : {});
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
        async create(body, options) {
          const reply = await sdk.chat.completions.create(body, options);
          assertCompletion(reply, body.model);
          return reply;
        },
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

/** GPT-5.6 and later bill cache writes and take breakpoints. Earlier models refuse the fields. */
const takesBreakpoints = (model: string) => /^gpt-(5\.([6-9]|\d\d)|[6-9])/.test(model);

type SystemMark = Pick<OpenAI.Chat.ChatCompletionContentPartText, "prompt_cache_breakpoint"> &
  ReturnType<typeof cacheControl>;

/** Marks the end of each system message. The server marks the end of the conversation itself. */
function systemMark(input: BrainInput, { caching, model }: OpenAiBrainOptions): SystemMark | undefined {
  if (input.resent === "never") return undefined;
  if (caching?.style === "openrouter-claude") return cacheControl(input, caching.ttl);
  if (caching?.style === "openai" && takesBreakpoints(model)) return { prompt_cache_breakpoint: { mode: "explicit" } };
  return undefined;
}

function cacheFields(input: BrainInput, { caching, model }: OpenAiBrainOptions) {
  if (!caching) return {};
  if (input.resent === "never")
    // Explicit breakpoints only, and there are none: nothing is written.
    return caching.style === "openai" && takesBreakpoints(model)
      ? { prompt_cache_options: { mode: "explicit" as const } }
      : {};
  return {
    prompt_cache_key: CACHE_KEY,
    ...(caching.style === "openrouter-claude" ? cacheControl(input, caching.ttl) : {}),
  };
}

function toOpenAiMessages(
  input: BrainInput,
  mark: SystemMark | undefined,
  sentId: (id: string) => string,
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const out: OpenAI.Chat.ChatCompletionMessageParam[] = [];
  const prefix = input.cacheableSystemPrefix?.trim();
  const pushSystem = (text: string) =>
    out.push({ role: "system", content: mark && text.trim() ? [{ type: "text", text, ...mark }] : text });
  if (prefix) pushSystem(prefix);

  for (const message of input.messages) {
    if (message.role === "system") {
      pushSystem(message.content);
      continue;
    }
    if (message.role === "user") {
      out.push({ role: "user", content: message.content });
      continue;
    }
    if (message.role === "assistant") {
      const toolCalls = (message.toolCalls ?? []).map((call) => ({
        id: sentId(call.id),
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
      tool_call_id: sentId(message.toolCallId),
      content: message.content,
    });
  }

  return out;
}
