import { context, trace } from "@opentelemetry/api";
import { recordOrEmpty } from "../util/json.js";

/**
 * One-line JSON logs on stdout (info) and stderr (warn, error): time, level and
 * type first, then the fields. When a span is active the line also carries its
 * trace_id and span_id, so a log search can jump to the trace and back.
 */
export type LogFields = Record<string, unknown> & { time?: never; level?: never; type?: never };

type Level = "info" | "warn" | "error";

let redact: (fields: unknown) => unknown = (fields) => fields;

/** Mask known secrets in every line from here on. The most recent runtime decides. */
export function redactLogs(mask: (fields: unknown) => unknown): void {
  redact = mask;
}

function correlation(): Record<string, string> {
  try {
    const span = trace.getSpan(context.active());
    if (!span) return {};
    const { traceId, spanId } = span.spanContext();
    if (!trace.isSpanContextValid(span.spanContext())) return {};
    return { trace_id: traceId, span_id: spanId };
  } catch {
    return {};
  }
}

function write(level: Level, type: string, fields: LogFields): void {
  const head = { time: new Date().toISOString(), level, type };
  let line: string;
  try {
    // The head again at the end: its place stays first, and no field can pass for it.
    line = JSON.stringify({ ...head, ...recordOrEmpty(redact(fields)), ...correlation(), ...head });
  } catch {
    line = JSON.stringify({ ...head, error: "log fields could not be serialised" });
  }
  if (level === "info") console.log(line);
  else if (level === "warn") console.warn(line);
  else console.error(line);
}

export const log = {
  info(type: string, fields: LogFields = {}): void {
    write("info", type, fields);
  },
  warn(type: string, fields: LogFields = {}): void {
    write("warn", type, fields);
  },
  error(type: string, fields: LogFields = {}): void {
    write("error", type, fields);
  },
};
