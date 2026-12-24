import { randomUUID } from "node:crypto";
import OpenAI from "openai";
import type { AgentMessage, Brain, BrainInput, BrainOutput, ToolCall } from "../types.js";
import { CHATGPT_API, chatGptToken, type ChatGptStore, type Fetcher } from "./chatgpt-auth.js";
import { acceptedCallId, calledArguments, calledToolName } from "./tool-name.js";

type InputItem = OpenAI.Responses.ResponseInputItem;
type OutputItem = OpenAI.Responses.ResponseOutputItem;

/** A reply that failed after it began. `status` is what HTTP would have said, so a used-up plan waits like an outage. */
class ChatGptReplyError extends Error {
  readonly status: number | undefined;

  constructor(code: string | null | undefined, message: string) {
    super(`ChatGPT plan: ${message || "the reply failed"}${code ? ` (${code})` : ""}`);
    this.name = "ChatGptReplyError";
    this.status = STATUS_OF[code ?? ""];
  }
}

const STATUS_OF: Partial<Record<string, number>> = {
  subscription_sharing_usage_limit_exceeded: 429,
  rate_limit_exceeded: 429,
  subscription_sharing_usage_unavailable: 503,
  subscription_sharing_user_unavailable: 503,
  server_error: 503,
};

/** Tries when OpenAI is unreachable or down. A used-up plan (429) is not asked again: the event waits instead. */
const ATTEMPTS = 3;

/**
 * Brain that spends the operator's ChatGPT plan, through the Responses API. That route takes only
 * `store: false` and `stream: true`, and refuses system messages, so those go as developer messages.
 * https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations
 */
export function createChatGptBrain(opts: {
  auth: ChatGptStore;
  model: string;
  /** Injected for tests. */
  fetcher?: Fetcher;
}): Brain {
  const fetcher = opts.fetcher ?? fetch;
  const send = async (input: BrainInput, token: string) => {
    const sdk = new OpenAI({
      apiKey: token,
      // Named here, so OPENAI_BASE_URL, OPENAI_ORG_ID and OPENAI_PROJECT_ID cannot redirect or bill the plan's calls.
      baseURL: CHATGPT_API,
      organization: null,
      project: null,
      maxRetries: 0,
      fetch: (url, init) => fetcher(url instanceof Request ? url.url : url.toString(), init ?? {}),
    });
    const stream = await sdk.responses.create(
      {
        model: opts.model,
        store: false,
        stream: true,
        ...(input.cacheableSystemPrefix?.trim() ? { instructions: input.cacheableSystemPrefix.trim() } : {}),
        input: toInput(input),
        ...(input.tools.length > 0
          ? {
              tools: input.tools.map((tool) => ({
                type: "function" as const,
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema,
                strict: false,
              })),
            }
          : {}),
      },
      input.signal ? { signal: input.signal } : undefined,
    );
    return await readReply(input, stream);
  };

  return {
    async complete(input) {
      let token = await chatGptToken(opts.auth, fetcher);
      let renewed = false;
      for (let attempt = 1; ; attempt++) {
        try {
          return await send(input, token);
        } catch (error) {
          if (input.signal?.aborted) throw error;
          const status: unknown = error instanceof OpenAI.APIError ? error.status : undefined;
          if (status === 401 && !renewed) {
            renewed = true;
            token = await chatGptToken(opts.auth, fetcher, token);
            continue;
          }
          const down = error instanceof OpenAI.APIConnectionError || (typeof status === "number" && status >= 500);
          if (!down || attempt >= ATTEMPTS) throw error;
          await Bun.sleep(500 * 2 ** (attempt - 1));
        }
      }
    },
  };
}

async function readReply(
  input: BrainInput,
  stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent>,
): Promise<BrainOutput> {
  const items: OutputItem[] = [];
  for await (const event of stream) {
    if (event.type === "response.output_item.done") items.push(event.item);
    else if (event.type === "error") throw new ChatGptReplyError(event.code, event.message);
    else if (event.type === "response.failed") {
      throw new ChatGptReplyError(event.response.error?.code, event.response.error?.message ?? "");
    } else if (event.type === "response.completed" || event.type === "response.incomplete") {
      const { response } = event;
      const reason = response.incomplete_details?.reason;
      const truncated = event.type === "response.incomplete";
      if (truncated && reason !== "max_output_tokens") {
        throw new ChatGptReplyError(reason, "the reply was cut off");
      }
      return toOutput(input, items.length > 0 ? items : response.output, response.usage, truncated);
    }
  }
  // Without a closing event nothing says that the reply is whole.
  throw new OpenAI.APIConnectionError({ message: "ChatGPT plan: the reply ended early" });
}

function toOutput(
  input: BrainInput,
  items: OutputItem[],
  reported: OpenAI.Responses.ResponseUsage | undefined,
  truncated: boolean,
): BrainOutput {
  const cached = reported?.input_tokens_details.cached_tokens ?? 0;
  const usage = {
    inputTokens: reported?.input_tokens ?? 0,
    outputTokens: reported?.output_tokens ?? 0,
    ...(cached > 0 ? { cacheReadTokens: cached } : {}),
  };
  const content = items
    .flatMap((item) => (item.type === "message" ? item.content : []))
    .map((part) => (part.type === "output_text" ? part.text : part.refusal))
    .join("");
  const toolCalls: ToolCall[] = items.flatMap((item) =>
    item.type === "function_call"
      ? [
          {
            id: item.call_id || randomUUID(),
            name: calledToolName(input.tools, item.name),
            ...calledArguments(item.arguments),
          },
        ]
      : [],
  );
  if (toolCalls.length === 0) return { type: "message", content, usage, ...(truncated ? { truncated } : {}) };
  return {
    type: "tool_calls",
    ...(content ? { content } : {}),
    toolCalls,
    usage,
    ...(truncated ? { truncated } : {}),
  };
}

function toInput(input: BrainInput): InputItem[] {
  return input.messages.flatMap(toItems);
}

function toItems(message: AgentMessage): InputItem[] {
  switch (message.role) {
    case "system":
      return [{ role: "developer", content: message.content }];
    case "user":
      return [{ role: "user", content: message.content }];
    case "assistant":
      return [
        ...(message.content.trim() ? [{ role: "assistant" as const, content: message.content }] : []),
        ...(message.toolCalls ?? []).map((call) => ({
          type: "function_call" as const,
          call_id: acceptedCallId(call.id),
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        })),
      ];
    case "tool":
      return [{ type: "function_call_output", call_id: acceptedCallId(message.toolCallId), output: message.content }];
  }
}
