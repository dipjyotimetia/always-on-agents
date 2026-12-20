import type { AgentMessage, ToolCall } from "./types.js";
import { asRecord, isRecord, tryParseJson } from "../util/json.js";

/**
 * Session transcripts: parsing what sessions.transcript_json holds, and
 * compaction that keeps only complete tool exchanges (an assistant tool call
 * followed by every one of its results), which every provider requires.
 */

function isToolCall(value: unknown): value is ToolCall {
  const record = asRecord(value);
  if (!record) return false;
  const { id, name, arguments: args } = record;
  return typeof id === "string" && typeof name === "string" && isRecord(args);
}

/** A transcript entry read back from sessions.transcript_json. */
export function isAgentMessage(value: unknown): value is AgentMessage {
  const record = asRecord(value);
  if (!record) return false;
  const { role, content, toolCalls, toolCallId } = record;
  switch (role) {
    case "system":
    case "user":
      return typeof content === "string";
    case "assistant":
      return typeof content === "string" &&
        (toolCalls === undefined || (Array.isArray(toolCalls) && toolCalls.every(isToolCall)));
    case "tool":
      return typeof content === "string" && typeof toolCallId === "string";
    default:
      return false;
  }
}

/** Parse stored transcript JSON, dropping anything that is not a transcript entry. */
export function parseTranscript(json: string): AgentMessage[] {
  const parsed = tryParseJson(json);
  return Array.isArray(parsed) ? parsed.filter(isAgentMessage) : [];
}

/**
 * The non-system messages with only complete tool exchanges, for copying into
 * another session (spawn_task with fork). A turn whose calls are still running
 * keeps its text and loses its calls.
 */
export function completeExchanges(messages: AgentMessage[]): AgentMessage[] {
  return compactMessages(messages.filter((message) => message.role !== "system"), Number.POSITIVE_INFINITY, 1);
}

export function compactMessages(
  messages: AgentMessage[],
  maxMessages: number,
  keepRecent: number,
): AgentMessage[] {
  const valid: AgentMessage[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    if (!message || message.role === "tool") continue;
    if (message.role !== "assistant" || !message.toolCalls?.length) {
      valid.push(message);
      continue;
    }
    const expected = new Set(message.toolCalls.map((call) => call.id));
    const results: AgentMessage[] = [];
    for (let cursor = index + 1; cursor < messages.length; cursor++) {
      const result = messages[cursor];
      if (result?.role !== "tool") break;
      if (expected.delete(result.toolCallId)) results.push(result);
      index = cursor;
    }
    if (expected.size === 0) valid.push(message, ...results);
    else if (message.content) valid.push({ role: "assistant", content: message.content });
  }
  if (valid.length <= maxMessages) return valid;
  const system = valid.filter((m) => m.role === "system");
  const rest = valid.filter((m) => m.role !== "system");
  let start = Math.max(0, rest.length - Math.max(1, Math.min(keepRecent, maxMessages - system.length - 1)));
  while (rest[start]?.role === "tool") start++;
  const recent = rest.slice(start);
  const dropped = rest.slice(0, start);
  const summary: AgentMessage = {
    role: "user",
    content: `[compacted ${dropped.length} earlier messages]\n${buildSummary(dropped)}`,
  };
  return [...system, summary, ...recent];
}

export function buildSummary(messages: AgentMessage[]): string {
  const bits: string[] = [];
  for (const m of messages.slice(-20)) {
    if (m.role === "assistant" && m.content) {
      bits.push(`assistant: ${m.content.slice(0, 120)}`);
    }
    if (m.role === "tool") {
      bits.push(`tool: ${m.content.slice(0, 80)}`);
    }
  }
  return bits.join("\n").slice(0, 1500);
}

