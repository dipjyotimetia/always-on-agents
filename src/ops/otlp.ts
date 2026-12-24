import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { JsonMetricsSerializer, JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import type { PushMetricExporter, ResourceMetrics } from "@opentelemetry/sdk-metrics";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import type { Attributes } from "@opentelemetry/api";
import { errorMessage } from "../util/errors.js";
import { recordOrEmpty, tryParseJson } from "../util/json.js";

/**
 * OTLP/HTTP with JSON bodies over fetch.
 *
 * The official Node exporters merge OTEL_EXPORTER_OTLP_HEADERS from the process
 * environment into every exporter they build, which would send the generic
 * backend's API key to Langfuse too, and they post through node:http agents.
 * This transport sends exactly the headers its destination was given, uses
 * fetch (which honours HTTPS_PROXY and NO_PROXY under Bun), and reuses the
 * official OTLP JSON serializers so the payload is the same.
 */

export type ExportStatus = {
  ok: boolean;
  /** HTTP status, when the request got an answer. */
  status?: number;
  error?: string;
  at: string;
};

export interface OtlpDestination {
  /** Short label for logs and doctor output: otlp or langfuse. */
  name: string;
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
}

/** A receiver may answer 200 and still take none or only some of what it was sent, for example over a quota. */
function rejected(answer: string): string {
  const { partialSuccess } = recordOrEmpty(tryParseJson(answer));
  const { rejectedSpans, rejectedDataPoints, errorMessage: why } = recordOrEmpty(partialSuccess);
  // Counts are 64-bit numbers, which OTLP writes as strings.
  const count = Number(rejectedSpans ?? rejectedDataPoints ?? 0);
  if (!(count > 0)) return "";
  return `${count} rejected${typeof why === "string" && why ? `: ${why.slice(0, 200)}` : ""}`;
}

export class OtlpHttpTransport {
  last: ExportStatus | undefined;
  readonly destination: OtlpDestination;
  private readonly pending = new Set<Promise<boolean>>();
  private readonly onError: (destination: string, message: string) => void;

  constructor(destination: OtlpDestination, onError: (destination: string, message: string) => void) {
    this.destination = destination;
    this.onError = onError;
  }

  send(body: Uint8Array): Promise<boolean> {
    const attempt = this.post(body);
    this.pending.add(attempt);
    void attempt.finally(() => this.pending.delete(attempt));
    return attempt;
  }

  async settle(): Promise<void> {
    await Promise.allSettled(this.pending);
  }

  private async post(body: Uint8Array): Promise<boolean> {
    const at = () => new Date().toISOString();
    try {
      const response = await fetch(this.destination.url, {
        method: "POST",
        headers: { ...this.destination.headers, "content-type": "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(this.destination.timeoutMs),
      });
      const answer = await response.text().catch(() => "");
      const refused = response.ok ? rejected(answer) : answer.slice(0, 200);
      const ok = response.ok && refused === "";
      this.last = { ok, status: response.status, ...(refused ? { error: refused } : {}), at: at() };
      if (!ok) this.onError(this.destination.name, `HTTP ${response.status}${refused ? `: ${refused}` : ""}`);
      return ok;
    } catch (error) {
      const message = errorMessage(error);
      this.last = { ok: false, error: message, at: at() };
      this.onError(this.destination.name, message);
      return false;
    }
  }
}

function result(ok: boolean): ExportResult {
  return ok
    ? { code: ExportResultCode.SUCCESS }
    : { code: ExportResultCode.FAILED, error: new Error("OTLP export failed") };
}

/** A span with some attributes left out, for a destination that must not receive them. */
function withoutAttributes(span: ReadableSpan, drop: (key: string) => boolean): ReadableSpan {
  const attributes: Attributes = {};
  let dropped = 0;
  for (const [key, value] of Object.entries(span.attributes)) {
    if (drop(key)) dropped += 1;
    else attributes[key] = value;
  }
  if (dropped === 0) return span;
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    ...(span.parentSpanContext ? { parentSpanContext: span.parentSpanContext } : {}),
    startTime: span.startTime,
    endTime: span.endTime,
    status: span.status,
    attributes,
    links: span.links,
    events: span.events,
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

export class OtlpJsonSpanExporter implements SpanExporter {
  readonly transport: OtlpHttpTransport;
  /** Attributes this destination must not receive, such as captured content. */
  private readonly drop: ((key: string) => boolean) | undefined;

  constructor(transport: OtlpHttpTransport, drop?: (key: string) => boolean) {
    this.transport = transport;
    this.drop = drop;
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    try {
      const { drop } = this;
      const filtered = drop ? spans.map((span) => withoutAttributes(span, drop)) : spans;
      const body = JsonTraceSerializer.serializeRequest(filtered);
      if (!body) {
        resultCallback(result(false));
        return;
      }
      void this.transport.send(body).then((ok) => resultCallback(result(ok)));
    } catch (error) {
      this.transport.last = { ok: false, error: errorMessage(error), at: new Date().toISOString() };
      resultCallback(result(false));
    }
  }

  async forceFlush(): Promise<void> {
    await this.transport.settle();
  }

  async shutdown(): Promise<void> {
    await this.transport.settle();
  }
}

export class OtlpJsonMetricExporter implements PushMetricExporter {
  readonly transport: OtlpHttpTransport;

  constructor(transport: OtlpHttpTransport) {
    this.transport = transport;
  }

  export(metrics: ResourceMetrics, resultCallback: (result: ExportResult) => void): void {
    try {
      const body = JsonMetricsSerializer.serializeRequest(metrics);
      if (!body) {
        resultCallback(result(false));
        return;
      }
      void this.transport.send(body).then((ok) => resultCallback(result(ok)));
    } catch (error) {
      this.transport.last = { ok: false, error: errorMessage(error), at: new Date().toISOString() };
      resultCallback(result(false));
    }
  }

  async forceFlush(): Promise<void> {
    await this.transport.settle();
  }

  async shutdown(): Promise<void> {
    await this.transport.settle();
  }
}

/** POST an empty OTLP request to see whether the endpoint answers and accepts the credentials. */
export async function probeOtlp(destination: OtlpDestination): Promise<ExportStatus> {
  const at = new Date().toISOString();
  try {
    const response = await fetch(destination.url, {
      method: "POST",
      headers: { ...destination.headers, "content-type": "application/json" },
      body: JSON.stringify(destination.url.endsWith("/metrics") ? { resourceMetrics: [] } : { resourceSpans: [] }),
      redirect: "error",
      signal: AbortSignal.timeout(destination.timeoutMs),
    });
    const detail = response.ok ? "" : (await response.text().catch(() => "")).slice(0, 200);
    await response.body?.cancel().catch(() => undefined);
    return { ok: response.ok, status: response.status, ...(detail ? { error: detail } : {}), at };
  } catch (error) {
    return { ok: false, error: errorMessage(error), at };
  }
}
