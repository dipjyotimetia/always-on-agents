import type { Attributes } from "@opentelemetry/api";
import { isRecord } from "../../util/json.js";
import type { State } from "./state.js";
import { UNTRUSTED_MARKER } from "./trust.js";

export type AttrValue = string | number | boolean | string[] | null | undefined;

export type Attrs = Record<string, AttrValue>;

/** Attributes that carry captured content; stripped for destinations that do not capture it. */
export const CONTENT_KEYS = new Set([
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.system_instructions",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
  "langfuse.observation.input",
  "langfuse.observation.output",
]);

/** Attributes that name a session, a source or a tool: masked so they stay stable for grouping. */
const IDENTIFIER_KEYS = new Set([
  "gen_ai.conversation.id",
  "langfuse.session.id",
  "langfuse.user.id",
  "langfuse.trace.name",
  "langfuse.trace.tags",
  "nightporter.event.sources",
  "nightporter.session_key",
  "gen_ai.tool.name",
]);

/**
 * The runtime's own fixed error phrases, which are shown even from an untrusted run.
 * Any other text there (a thrown message, a silence reason) may echo untrusted input.
 */
export const RUNTIME_PHRASE =
  /^(?:the tool returned an error|subagent ended with an error|verify command failed|command timed out|exit [\w-]{1,16}|HTTP \d{3}|run failed|token budget exceeded|runtime stopped|no message produced|empty assistant message|delivery failed)$/;

export const SAFE_LABEL = /^[A-Za-z0-9_.:-]{1,80}$/;

/** Keys of the runtime's own message structure that stay when content is withheld. */
const STRUCTURAL_KEYS = new Set(["role", "type", "id", "name", "finish_reason"]);

export function placeholder(chars: number): string {
  return `[withheld: untrusted content, ${chars} chars]`;
}

function jsonLength(value: unknown): number {
  try {
    return typeof value === "string" ? value.length : (JSON.stringify(value)?.length ?? 0);
  } catch {
    return 0;
  }
}

/**
 * Keep the structure of withheld content (roles, part types, tool names and ids,
 * list lengths) and replace every piece of text, and every tool argument object,
 * with a placeholder that only says how long it was.
 */
export function withhold(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return placeholder(value.length);
  if (Array.isArray(value))
    return depth > 6 ? placeholder(jsonLength(value)) : value.map((item) => withhold(item, depth + 1));
  if (isRecord(value)) {
    // A bare object (tool arguments, an MCP result) carries text in its keys too.
    if (depth === 0 || depth > 6) return placeholder(jsonLength(value));
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (STRUCTURAL_KEYS.has(key) && typeof item === "string" && SAFE_LABEL.test(item)) return [key, item];
        if (key === "arguments") return [key, placeholder(jsonLength(item))];
        return [key, withhold(item, depth + 1)];
      }),
    );
  }
  return value;
}

export function cleanAttrs(attrs: Attrs | undefined, current?: State): Attributes {
  const out: Attributes = {};
  if (!attrs) return out;
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null) continue;
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    if (current && IDENTIFIER_KEYS.has(key)) {
      out[key] =
        typeof value === "string"
          ? identifier(current, value)
          : Array.isArray(value)
            ? value.map((item) => identifier(current, item))
            : value;
      continue;
    }
    out[key] = value;
  }
  return out;
}

function identifier(current: State, value: string): string {
  return current.masker.identifier(current.redact(value)).slice(0, 200);
}

/** A span name with masked identifiers and only plain characters. */
export function spanName(current: State, name: string): string {
  return identifier(current, name)
    .replace(/[^\w .:/[\]+-]/g, "_")
    .slice(0, 120);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…[truncated ${text.length - max} chars]` : text;
}

/** Redact secrets, mask personal data, then cut. Only the kept window is scanned. */
export function scrubText(current: State, text: string, max: number): string {
  const redacted = current.redact(text);
  const window = redacted.length > max + 512 ? redacted.slice(0, max + 512) : redacted;
  const masked = current.masker.text(window);
  if (redacted.length <= max) return masked.length > max ? clip(masked, max) : masked;
  return `${masked.slice(0, max)}…[truncated ${redacted.length - max} chars]`;
}

/**
 * Scrub every string (and object key) in a JSON-like value. A tool response that
 * carries the untrusted-data wrapper is withheld on its own, even in a trusted session.
 */
export function scrubValue(value: unknown, current: State, onWithheld: () => void, depth = 0): unknown {
  const max = current.settings.telemetryMaxContentChars;
  if (typeof value === "string") return scrubText(current, value, max);
  if (depth > 6) return "[nested]";
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, current, onWithheld, depth + 1));
  if (isRecord(value)) {
    const { type, response } = value;
    if (
      !current.captureUntrusted &&
      type === "tool_call_response" &&
      typeof response === "string" &&
      response.includes(UNTRUSTED_MARKER)
    ) {
      onWithheld();
      return withhold(value, 1);
    }
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        current.masker.text(current.redact(key)).slice(0, 200),
        scrubValue(item, current, onWithheld, depth + 1),
      ]),
    );
  }
  return value;
}

/** Tool results that carry the untrusted-data wrapper are untrusted on their own. */
export const RESULT_KEYS = new Set(["gen_ai.tool.call.result", "langfuse.observation.output"]);
