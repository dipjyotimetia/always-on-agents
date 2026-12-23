import type { AgentMessage, ToolCall } from "../../agent/types.js";

const MAX_MESSAGES_ON_SPAN = 24;

type Part =
  | { type: "text"; content: string }
  | { type: "tool_call"; id: string; name: string; arguments: unknown }
  | { type: "tool_call_response"; id: string; response: string };

/**
 * Messages in the OpenTelemetry GenAI shape (gen_ai.input.messages): role plus
 * typed parts. System text goes to gen_ai.system_instructions instead. Only the
 * most recent messages are kept, since the whole transcript is sent every turn.
 */
export function genAiMessages(messages: AgentMessage[]): {
  system: Array<{ type: "text"; content: string }>;
  messages: Array<{ role: string; parts: Part[] }>;
} {
  const system = messages
    .filter((message) => message.role === "system")
    .map((message) => ({ type: "text" as const, content: message.content }));
  const rest = messages.filter((message) => message.role !== "system").slice(-MAX_MESSAGES_ON_SPAN);
  return { system, messages: rest.map(genAiMessage) };
}

function genAiMessage(message: AgentMessage): { role: string; parts: Part[] } {
  switch (message.role) {
    case "assistant":
      return {
        role: "assistant",
        parts: [
          ...(message.content ? [{ type: "text" as const, content: message.content }] : []),
          ...(message.toolCalls ?? []).map((call) => toolCallPart(call)),
        ],
      };
    case "tool":
      return {
        role: "tool",
        parts: [{ type: "tool_call_response", id: message.toolCallId, response: message.content }],
      };
    default:
      return { role: message.role, parts: [{ type: "text", content: message.content }] };
  }
}

function toolCallPart(call: ToolCall): Part {
  return { type: "tool_call", id: call.id, name: call.name, arguments: call.arguments };
}

export function genAiOutput(
  content: string | undefined,
  toolCalls: ToolCall[] | undefined,
): Array<{
  role: "assistant";
  parts: Part[];
  finish_reason: string;
}> {
  const parts: Part[] = [
    ...(content ? [{ type: "text" as const, content }] : []),
    ...(toolCalls ?? []).map(toolCallPart),
  ];
  return [{ role: "assistant", parts, finish_reason: toolCalls?.length ? "tool_call" : "stop" }];
}

/** gen_ai.provider.name for a configured brain kind. */
export function genAiProvider(kind: string | undefined): string {
  switch (kind) {
    case "gemini":
      return "gcp.gemini";
    case "anthropic":
    case "openai":
    case "mock":
      return kind;
    default:
      return kind ?? "unknown";
  }
}
