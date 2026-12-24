import { randomUUID } from "node:crypto";
import {
  FinishReason,
  GoogleGenAI,
  type Content,
  type GenerateContentParameters,
  type GenerateContentResponse,
} from "@google/genai";
import type { AgentMessage, Brain, BrainInput, BrainOutput, ToolCall } from "../types.js";
import { RequestDeclined } from "../../util/failures.js";
import { recordOrEmpty } from "../../util/json.js";
import { calledToolName } from "./tool-name.js";

/** The model finished, whatever it wrote. */
const FINISHED: ReadonlySet<string> = new Set([
  FinishReason.STOP,
  FinishReason.MAX_TOKENS,
  FinishReason.FINISH_REASON_UNSPECIFIED,
]);
const DECLINED: ReadonlySet<string> = new Set([
  FinishReason.SAFETY,
  FinishReason.RECITATION,
  FinishReason.LANGUAGE,
  FinishReason.BLOCKLIST,
  FinishReason.PROHIBITED_CONTENT,
  FinishReason.SPII,
]);

/** Google's documented value for a call that has no signature because Gemini did not make it. */
const NO_SIGNATURE = "skip_thought_signature_validator";

export type GeminiBrainOptions = {
  apiKey?: string | undefined;
  model: string;
  baseUrl?: string | undefined;
  /** Injected for tests. Production builds an official Google GenAI client. */
  client?: GeminiGenerateClient;
};

export interface GeminiGenerateClient {
  models: {
    generateContent: (params: GenerateContentParameters) => Promise<
      Pick<GenerateContentResponse, "text" | "functionCalls" | "usageMetadata" | "candidates" | "promptFeedback"> & {
        modelVersion?: string;
      }
    >;
  };
}

/**
 * Brain backed by the official Google GenAI SDK.
 * Function declarations are data only: automatic function calling is disabled
 * so this runtime executes tools itself.
 * The stable memory prefix leads the system instruction, where Gemini applies automatic prefix caching.
 */
export function createGeminiBrain(opts: GeminiBrainOptions): Brain {
  const client = opts.client ?? createOfficialClient(opts);

  return {
    async complete(input: BrainInput): Promise<BrainOutput> {
      const systemInstruction = geminiSystem(input);
      const response = await client.models.generateContent({
        model: opts.model,
        contents: toGeminiContents(input.messages, opts.model),
        config: {
          ...(systemInstruction ? { systemInstruction } : {}),
          ...(input.signal ? { abortSignal: input.signal } : {}),
          automaticFunctionCalling: { disable: true },
          ...(input.tools.length > 0
            ? {
                tools: [
                  {
                    functionDeclarations: input.tools.map((tool) => ({
                      name: tool.name,
                      description: tool.description,
                      parametersJsonSchema: tool.inputSchema,
                    })),
                  },
                ],
              }
            : {}),
        },
      });

      const served = response.modelVersion ? { servedBy: response.modelVersion } : {};
      const cached = response.usageMetadata?.cachedContentTokenCount ?? 0;
      const usage = {
        inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
        // Thinking tokens are billed as output.
        outputTokens:
          (response.usageMetadata?.candidatesTokenCount ?? 0) + (response.usageMetadata?.thoughtsTokenCount ?? 0),
        ...(cached > 0 ? { cacheReadTokens: cached } : {}),
      };
      const calls = response.functionCalls ?? [];
      // The SDK lists the calls of these same parts in order, without their signatures.
      const callParts = (response.candidates?.[0]?.content?.parts ?? []).filter((part) => part.functionCall);
      const toolCalls = calls.map((call, index): ToolCall => {
        const signature = callParts[index]?.thoughtSignature;
        return {
          id: call.id || randomUUID(),
          name: calledToolName(input.tools, call.name),
          arguments: recordOrEmpty(call.args),
          ...(signature ? { thoughtSignature: signature } : {}),
        };
      });
      const content = geminiText(response);
      const truncated = response.candidates?.[0]?.finishReason === FinishReason.MAX_TOKENS ? { truncated: true } : {};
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
      if (!content) refuseEmpty(response, opts.model);
      return { type: "message", content, usage, ...served, ...truncated };
    },
  };
}

/** Gemini answers with nothing when it declines, or trips over a call. The run must not end as if it had nothing to say. */
function refuseEmpty(response: Pick<GenerateContentResponse, "candidates" | "promptFeedback">, model: string): void {
  const blocked = response.promptFeedback?.blockReason;
  const reason = blocked ?? response.candidates?.[0]?.finishReason;
  if (!reason || (!blocked && FINISHED.has(reason))) return;
  if (blocked || DECLINED.has(reason)) throw new RequestDeclined(`${model} declined this request (${reason})`);
  // Such as MALFORMED_FUNCTION_CALL, which another try can get past.
  throw new Error(`${model} gave no usable answer (${reason})`);
}

function createOfficialClient(opts: GeminiBrainOptions): GeminiGenerateClient {
  if (!opts.apiKey) {
    throw new Error("GEMINI_API_KEY is required for the Gemini brain");
  }
  const sdk = new GoogleGenAI({
    apiKey: opts.apiKey,
    ...(opts.baseUrl ? { httpOptions: { baseUrl: opts.baseUrl } } : {}),
  });
  return {
    models: {
      generateContent: (params) => sdk.models.generateContent(params),
    },
  };
}

function geminiSystem(input: BrainInput): string {
  const parts = [
    input.cacheableSystemPrefix?.trim() ?? "",
    ...input.messages.filter((message) => message.role === "system").map((message) => message.content.trim()),
  ].filter(Boolean);
  return parts.join("\n\n");
}

function toGeminiContents(messages: AgentMessage[], model: string): Content[] {
  // Gemini 3 and later refuse a turn whose first call is unsigned. Earlier models do not check.
  const signed = !/^(models\/)?gemini-[12]\b/i.test(model);
  const contents: Content[] = [];

  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") {
      contents.push({ role: "user", parts: [{ text: message.content }] });
      continue;
    }
    if (message.role === "assistant") {
      const parts: NonNullable<Content["parts"]> = [];
      if (message.content.trim()) parts.push({ text: message.content });
      for (const [index, call] of (message.toolCalls ?? []).entries()) {
        // Of parallel calls, Gemini signs only the first.
        const thoughtSignature = call.thoughtSignature ?? (signed && index === 0 ? NO_SIGNATURE : undefined);
        parts.push({
          functionCall: { id: call.id, name: call.name, args: call.arguments },
          ...(thoughtSignature ? { thoughtSignature } : {}),
        });
      }
      if (parts.length > 0) contents.push({ role: "model", parts });
      continue;
    }

    const part = {
      functionResponse: {
        id: message.toolCallId,
        name: toolName(messages, message.toolCallId),
        response: { output: message.content },
      },
    };
    const last = contents[contents.length - 1];
    const lastParts = last?.parts;
    if (last?.role === "user" && lastParts?.some((item) => item.functionResponse)) {
      lastParts.push(part);
    } else {
      contents.push({ role: "user", parts: [part] });
    }
  }

  return contents;
}

function toolName(messages: AgentMessage[], toolCallId: string): string {
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const call = message.toolCalls?.find((item) => item.id === toolCallId);
    if (call) return call.name;
  }
  return "tool";
}

function geminiText(response: Pick<GenerateContentResponse, "candidates">): string {
  const parts = response.candidates?.[0]?.content?.parts ?? [];
  return parts
    .map((part) => part.text ?? "")
    .filter(Boolean)
    .join("\n");
}
