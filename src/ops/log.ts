import { context, trace } from "@opentelemetry/api";

/**
 * One-line JSON logs on stdout (info) and stderr (warn, error), the format the
 * runtime has always written. When a span is active the line also carries its
 * trace_id and span_id, so a log search can jump to the trace and back.
 */
export type LogFields = Record<string, unknown>;

type Level = "info" | "warn" | "error";

function correlation(): LogFields {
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
  let line: string;
  try {
    line = JSON.stringify({ type, ...fields, ...correlation() });
  } catch {
    line = JSON.stringify({ type, error: "log fields could not be serialised" });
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
