import { createHash } from "node:crypto";
import { isRecord, tryParseJson } from "../../util/json.js";
import type { ToolCall, ToolDef } from "../types.js";

/**
 * The name of a tool the model called. An unknown one is kept, so dispatch can answer
 * that it is not available, but in characters every provider accepts: the call is sent
 * back with the history, where an invalid name would fail every later request.
 */
export function calledToolName(tools: readonly ToolDef[], name: string | undefined): string {
  if (name && tools.some((tool) => tool.name === name)) return name;
  return name?.replaceAll(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "unknown_tool";
}

/** The arguments of a call as the model wrote them. Some models write nothing, or null, for a tool that takes none. */
export function calledArguments(text: string): Pick<ToolCall, "arguments" | "unreadable"> {
  if (!text.trim() || text.trim() === "null") return { arguments: {} };
  const parsed = tryParseJson(text);
  return isRecord(parsed) ? { arguments: parsed } : { arguments: {}, unreadable: true };
}

/**
 * A call's id as Claude and OpenAI take it. The history may come from another provider: some name a call
 * "functions.read_file:0", and one such id would make them refuse every later request of the conversation.
 */
export const acceptedCallId = (id: string): string =>
  /^[a-zA-Z0-9_-]{1,40}$/.test(id) ? id : `call_${createHash("sha256").update(id).digest("hex").slice(0, 24)}`;
