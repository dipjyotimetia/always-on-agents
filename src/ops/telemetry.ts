import { appVersion } from "../core/version.js";
import {
  context,
  createContextKey,
  defaultTextMapGetter,
  defaultTextMapSetter,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Counter,
  type Histogram,
  type Link,
  type Meter,
  type ObservableResult,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  TraceIdRatioBasedSampler,
  TracerProvider,
  type Sampler,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import type { Config, TelemetryConfig } from "../core/config.js";
import { KEY_FIELDS } from "../core/stored-keys.js";
import type { AgentMessage, ToolCall } from "../agent/types.js";
import { errorMessage } from "../util/errors.js";
import { isRecord } from "../util/json.js";
import { log } from "./log.js";
import { createMasker, loadRedactPatterns, type Masker } from "./redact.js";
import {
  OtlpHttpTransport,
  OtlpJsonMetricExporter,
  OtlpJsonSpanExporter,
  probeOtlp,
  type ExportStatus,
  type OtlpDestination,
} from "./otlp.js";

/**
 * The runtime's only door to OpenTelemetry. Everything else calls the small
 * facade below (span, spanSync, metric helpers) and never imports an OTel
 * package, so with telemetry off a call is one branch and a function call.
 *
 * Instrumentation is manual: Node auto-instrumentation relies on require hooks
 * that do not work reliably under Bun. Spans nest through an AsyncLocalStorage
 * context manager, so parallel sessions and subagents keep separate trees.
 *
 * Nothing here may throw into a run or hold one up: exporters run in batch
 * processors off the hot path, and every SDK call is wrapped.
 */

export type AttrValue = string | number | boolean | string[] | null | undefined;
export type Attrs = Record<string, AttrValue>;

export interface SpanHandle {
  /** False when telemetry is off or the span was not sampled. */
  readonly recording: boolean;
  readonly traceId: string | undefined;
  set(attrs: Attrs): void;
  /** Change the span name, e.g. once the run knows which agent it is. */
  rename(name: string): void;
  /**
   * Captured content (prompts, completions, tool arguments and results). Dropped
   * unless a destination captures content. Content of an untrusted session, or
   * marked untrusted, is replaced by a placeholder unless TELEMETRY_CAPTURE_UNTRUSTED
   * is on. Otherwise secrets are redacted, personal data masked and the text cut
   * to telemetryMaxContentChars; stripped again for destinations that do not capture.
   */
  content(key: string, value: unknown, opts?: { untrusted?: boolean }): void;
  /**
   * Short runtime text that every destination receives, such as a silence reason.
   * Redacted, masked, cut to 300 characters, and withheld in an untrusted session.
   */
  note(key: string, text: string | undefined): void;
  /**
   * Tie the trust of this span and every span below it to a run's taint flag. Content
   * recorded while the flag is set counts as untrusted.
   */
  trackTaint(taint: { value: boolean }): void;
  event(name: string, attrs?: Attrs): void;
  /** Mark the span failed. The message is redacted and masked, and withheld like a note in an untrusted session. */
  fail(error: unknown, type?: string): void;
}

export type SpanOptions = {
  kind?: "internal" | "server" | "client";
  attributes?: Attrs;
  /** Trace-level attributes copied onto this span and every span below it. */
  inherit?: Attrs;
  /** W3C traceparent values of related spans, such as the ingest request or the run that deferred. */
  links?: Array<string | null | undefined>;
  /** Continue a remote trace (an incoming traceparent header). */
  parent?: string | undefined;
  /** Start a new trace even when a span is active. */
  root?: boolean;
};

const NOOP_SPAN: SpanHandle = {
  recording: false,
  traceId: undefined,
  set() {},
  rename() {},
  content() {},
  note() {},
  trackTaint() {},
  event() {},
  fail() {},
};

/** Attributes that carry captured content; stripped for destinations that do not capture it. */
const CONTENT_KEYS = new Set([
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.system_instructions",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
  "langfuse.observation.input",
  "langfuse.observation.output",
]);

const INHERIT_KEY = createContextKey("aoa.telemetry.inherit");
const TRUST_KEY = createContextKey("aoa.telemetry.trust");

/** The wrapper src/agent/injection.ts puts around untrusted data (web pages, MCP output, event payloads). */
export const UNTRUSTED_MARKER = "<<<UNTRUSTED_EVENT_DATA>>>";

/**
 * One per span, linked to the parent span's node. A run binds its taint flag to
 * its root span's node (trackTaint), so every span below it, including subagents,
 * tools and sandbox commands, sees the flag as it is when content is recorded.
 */
type TrustNode = { taint?: { value: boolean }; parent: TrustNode | undefined };
const trustNodes = new WeakSet<object>();

function isTrustNode(value: unknown): value is TrustNode {
  return typeof value === "object" && value !== null && trustNodes.has(value);
}

function newTrustNode(parent: TrustNode | undefined): TrustNode {
  const node: TrustNode = { parent };
  trustNodes.add(node);
  return node;
}

function tainted(node: TrustNode | undefined): boolean {
  for (let current = node; current; current = current.parent) {
    if (current.taint?.value) return true;
  }
  return false;
}

/** Attributes that name a session, a source or a tool: masked so they stay stable for grouping. */
const IDENTIFIER_KEYS = new Set([
  "gen_ai.conversation.id",
  "langfuse.session.id",
  "langfuse.user.id",
  "langfuse.trace.name",
  "langfuse.trace.tags",
  "aoa.event.sources",
  "aoa.session_key",
  "gen_ai.tool.name",
]);

/**
 * The runtime's own fixed error phrases, which are shown even from an untrusted run.
 * Any other text there (a thrown message, a silence reason) may echo untrusted input.
 */
const RUNTIME_PHRASE =
  /^(?:the tool returned an error|subagent ended with an error|verify command failed|command timed out|exit [\w-]{1,16}|HTTP \d{3}|run failed|token budget exceeded|runtime stopped|no message produced|empty assistant message|delivery failed)$/;
const SAFE_LABEL = /^[A-Za-z0-9_.:-]{1,80}$/;

/** Keys of the runtime's own message structure that stay when content is withheld. */
const STRUCTURAL_KEYS = new Set(["role", "type", "id", "name", "finish_reason"]);

function placeholder(chars: number): string {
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
function withhold(value: unknown, depth = 0): unknown {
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

const propagator = new W3CTraceContextPropagator();
let contextManagerReady = false;

type Instruments = {
  tokenUsage: Histogram;
  operationDuration: Histogram;
  runs: Counter;
  runDuration: Histogram;
  runCost: Counter;
  toolCalls: Counter;
  toolDuration: Histogram;
  counters: Map<string, Counter>;
  meter: Meter;
};

type State = {
  settings: TelemetryConfig;
  tracer: Tracer | undefined;
  provider: TracerProvider | undefined;
  meterProvider: MeterProvider | undefined;
  instruments: Instruments | undefined;
  traceTransports: OtlpHttpTransport[];
  metricTransport: OtlpHttpTransport | undefined;
  captureContent: boolean;
  /** TELEMETRY_CAPTURE_UNTRUSTED: export untrusted content as well. */
  captureUntrusted: boolean;
  redact: (text: string) => string;
  masker: Masker;
  base: Attributes;
};

let state: State | undefined;

/** Destinations that receive traces, from the configuration alone. */
export function traceDestinations(config: TelemetryConfig): OtlpDestination[] {
  if (config.otelSdkDisabled) return [];
  const out: OtlpDestination[] = [];
  if (config.otelTracesEndpoint) {
    out.push({ name: "otlp", url: config.otelTracesEndpoint, headers: { ...config.otelHeaders }, timeoutMs: 10_000 });
  }
  const langfuse = langfuseDestination(config);
  if (langfuse) out.push(langfuse);
  return out;
}

/**
 * Langfuse's OTLP endpoint. Current Langfuse docs authenticate with the secret
 * key as a Bearer token plus the langfuse-project-id header; older and many
 * self-hosted deployments use Basic auth with public:secret. Which one is used
 * depends on whether LANGFUSE_PROJECT_ID is set.
 */
export function langfuseDestination(config: TelemetryConfig): OtlpDestination | undefined {
  if (config.otelSdkDisabled || !config.langfuseEnabled || !config.langfuseSecretKey) return undefined;
  if (!config.langfusePublicKey && !config.langfuseProjectId) return undefined;
  const headers: Record<string, string> = config.langfuseProjectId
    ? { authorization: `Bearer ${config.langfuseSecretKey}`, "langfuse-project-id": config.langfuseProjectId }
    : {
        authorization: `Basic ${Buffer.from(`${config.langfusePublicKey ?? ""}:${config.langfuseSecretKey}`).toString("base64")}`,
      };
  if (config.langfuseIngestionVersion) headers["x-langfuse-ingestion-version"] = config.langfuseIngestionVersion;
  return {
    name: "langfuse",
    url: `${config.langfuseBaseUrl.replace(/\/+$/, "")}/api/public/otel/v1/traces`,
    headers,
    timeoutMs: 10_000,
  };
}

function metricDestination(config: TelemetryConfig): OtlpDestination | undefined {
  if (config.otelSdkDisabled || !config.otelMetricsEndpoint) return undefined;
  return {
    name: "otlp-metrics",
    url: config.otelMetricsEndpoint,
    headers: { ...config.otelHeaders },
    timeoutMs: 10_000,
  };
}

/** Values the runtime itself holds that must never reach a span. */
function runtimeSecretValues(config: Config): string[] {
  return [
    // By name, so that a new provider or connector cannot be forgotten here.
    ...Object.entries(config).flatMap(([name, value]: [string, unknown]) =>
      /(?:Key|Secret|Token)$/.test(name) ? [value] : [],
    ),
    ...Object.values(config.otelHeaders),
  ].filter((value): value is string => typeof value === "string" && value.length >= 6);
}

const lastErrorLog = new Map<string, number>();

function reportExportError(destination: string, message: string): void {
  const now = Date.now();
  // At most one line per destination a minute: a dead collector must not flood the logs.
  if ((lastErrorLog.get(destination) ?? 0) > now - 60_000) return;
  lastErrorLog.set(destination, now);
  log.warn("telemetry.export_failed", { destination, error: message.slice(0, 300) });
}

function sampler(config: TelemetryConfig): Sampler {
  const ratio = new TraceIdRatioBasedSampler(config.otelTracesSamplerArg ?? 1);
  switch (config.otelTracesSampler) {
    case "always_off":
      return new AlwaysOffSampler();
    case "always_on":
      return new AlwaysOnSampler();
    case "traceidratio":
      return ratio;
    case "parentbased_always_off":
      return new ParentBasedSampler({ root: new AlwaysOffSampler() });
    case "parentbased_traceidratio":
      return new ParentBasedSampler({ root: ratio });
    default:
      return new ParentBasedSampler({ root: new AlwaysOnSampler() });
  }
}

export type TelemetryHandle = {
  readonly enabled: boolean;
  /** Flush and stop exporters, waiting at most timeoutMs. */
  shutdown(timeoutMs?: number): Promise<void>;
};

/**
 * Start (or stop) telemetry for this process from the configuration. A second
 * call replaces the first, so the most recent runtime owns telemetry.
 */
export function configureTelemetry(config: Config, opts: { redact?: (text: string) => string } = {}): TelemetryHandle {
  const previous = state;
  state = undefined;
  if (previous) void stopState(previous, 2_000);
  const traceTargets = traceDestinations(config);
  const metricTarget = metricDestination(config);
  if (traceTargets.length === 0 && !metricTarget) return { enabled: false, shutdown: async () => {} };
  try {
    const created = startState(config, traceTargets, metricTarget, opts.redact);
    state = created;
    return {
      enabled: true,
      shutdown: async (timeoutMs = 5_000) => {
        if (state === created) state = undefined;
        await stopState(created, timeoutMs);
      },
    };
  } catch (error) {
    log.error("telemetry.start_failed", { error: errorMessage(error) });
    return { enabled: false, shutdown: async () => {} };
  }
}

function startState(
  config: Config,
  traceTargets: OtlpDestination[],
  metricTarget: OtlpDestination | undefined,
  redactSecrets: ((text: string) => string) | undefined,
): State {
  if (!contextManagerReady) {
    contextManagerReady = context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  }
  const resource = resourceFromAttributes({
    ...config.otelResourceAttributes,
    "service.name": config.otelServiceName,
    "service.version": appVersion(),
    "telemetry.sdk.language": "nodejs",
    ...(config.langfuseEnvironment ? { "deployment.environment.name": config.langfuseEnvironment } : {}),
  });
  const traceTransports: OtlpHttpTransport[] = [];
  const processors: SpanProcessor[] = [];
  let captureContent = false;
  for (const target of traceTargets) {
    const transport = new OtlpHttpTransport(target, reportExportError);
    const capture = target.name === "langfuse" ? config.langfuseCaptureContent : config.otelCaptureContent;
    captureContent ||= capture;
    traceTransports.push(transport);
    processors.push(
      new BatchSpanProcessor({
        exporter: new OtlpJsonSpanExporter(transport, capture ? undefined : (key) => CONTENT_KEYS.has(key)),
        scheduledDelayMillis: 2_000,
        maxQueueSize: 4_096,
      }),
    );
  }
  const provider =
    processors.length > 0
      ? new TracerProvider({ resource, sampler: sampler(config), spanProcessors: processors })
      : undefined;
  const metricTransport = metricTarget ? new OtlpHttpTransport(metricTarget, reportExportError) : undefined;
  const meterProvider = metricTransport
    ? new MeterProvider({
        resource,
        readers: [
          new PeriodicExportingMetricReader({
            exporter: new OtlpJsonMetricExporter(metricTransport),
            exportIntervalMillis: config.otelMetricExportIntervalMs,
            exportTimeoutMillis: Math.min(30_000, config.otelMetricExportIntervalMs),
          }),
        ],
      })
    : undefined;
  let secrets = runtimeSecretValues(config).sort((a, b) => b.length - a.length);
  // The operator can enter a provider key while the agent runs. An older one stays masked.
  const addNewKeys = () => {
    for (const field of KEY_FIELDS) {
      const { [field]: key } = config;
      if (key && key.length >= 6 && !secrets.includes(key))
        secrets = [...secrets, key].sort((a, b) => b.length - a.length);
    }
  };
  const patterns = loadRedactPatterns(config.telemetryRedactPatternsFile);
  for (const problem of patterns.errors) log.warn("telemetry.redact_pattern_invalid", { error: problem.slice(0, 300) });
  const redact = (text: string): string => {
    addNewKeys();
    let out = redactSecrets ? redactSecrets(text) : text;
    for (const secret of secrets) if (out.includes(secret)) out = out.split(secret).join("[redacted]");
    return out;
  };
  return {
    settings: config,
    tracer: provider?.getTracer("always-on-agents", appVersion()),
    provider,
    meterProvider,
    instruments: meterProvider
      ? createInstruments(meterProvider.getMeter("always-on-agents", appVersion()))
      : undefined,
    traceTransports,
    metricTransport,
    captureContent,
    captureUntrusted: config.telemetryCaptureUntrusted,
    redact,
    masker: createMasker({
      pii: config.telemetryRedactPii,
      extra: patterns.rules,
      hashKey: `aoa-telemetry:${config.approvalSecret}`,
    }),
    base: {
      ...(config.langfuseEnvironment ? { "langfuse.environment": config.langfuseEnvironment } : {}),
      ...(config.langfuseRelease ? { "langfuse.release": config.langfuseRelease } : {}),
    },
  };
}

/**
 * Which destinations get prompts and tool output, and under which rules: one line
 * when the service starts (not from one-shot CLI commands, whose stdout is JSON).
 */
export function logContentRules(config: TelemetryConfig): void {
  const targets = traceDestinations(config);
  if (targets.length === 0) return;
  const destinations = Object.fromEntries(
    targets.map((target) => {
      const capture = target.name === "langfuse" ? config.langfuseCaptureContent : config.otelCaptureContent;
      return [
        target.name,
        capture ? (config.telemetryCaptureUntrusted ? "all content" : "trusted content only") : "no content",
      ];
    }),
  );
  log.info("telemetry.content", {
    destinations,
    masking: config.telemetryRedactPii ? "secrets and personal data" : "secrets only",
    customPatterns: Boolean(config.telemetryRedactPatternsFile),
    maxChars: config.telemetryMaxContentChars,
  });
}

async function stopState(target: State, timeoutMs: number): Promise<void> {
  const work = Promise.allSettled([target.provider?.shutdown(), target.meterProvider?.shutdown()]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([work.then(() => undefined), timeout]);
  if (timer) clearTimeout(timer);
}

/* ---------- spans ---------- */

function cleanAttrs(attrs: Attrs | undefined, current?: State): Attributes {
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
function spanName(current: State, name: string): string {
  return identifier(current, name)
    .replace(/[^\w .:/[\]+-]/g, "_")
    .slice(0, 120);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…[truncated ${text.length - max} chars]` : text;
}

/** Redact secrets, mask personal data, then cut. Only the kept window is scanned. */
function scrubText(current: State, text: string, max: number): string {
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
function scrubValue(value: unknown, current: State, onWithheld: () => void, depth = 0): unknown {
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
const RESULT_KEYS = new Set(["gen_ai.tool.call.result", "langfuse.observation.output"]);

function makeHandle(target: Span, current: State, trust: TrustNode): SpanHandle {
  const traceId = target.spanContext().traceId;
  const withheld = (reason: "untrusted_session" | "untrusted_source") => {
    target.setAttribute("aoa.content.withheld", reason);
  };
  /** Text every destination sees: redacted, masked, cut, and withheld in an untrusted context. */
  const shortText = (raw: string, max: number): string => {
    const text = scrubText(current, raw, max);
    if (current.captureUntrusted || !tainted(trust) || RUNTIME_PHRASE.test(text)) return text;
    withheld("untrusted_session");
    return placeholder(raw.length);
  };
  return {
    recording: target.isRecording(),
    traceId,
    set(attrs) {
      try {
        target.setAttributes(cleanAttrs(attrs, current));
      } catch {
        // never let telemetry break a run
      }
    },
    rename(name) {
      try {
        target.updateName(spanName(current, name));
      } catch {
        // ignored
      }
    },
    content(key, value, opts) {
      if (!current.captureContent || !target.isRecording() || value === undefined) return;
      try {
        CONTENT_KEYS.add(key);
        let out: unknown;
        if (!current.captureUntrusted && tainted(trust)) {
          withheld("untrusted_session");
          out = withhold(value);
        } else if (
          !current.captureUntrusted &&
          (opts?.untrusted === true ||
            (RESULT_KEYS.has(key) && typeof value === "string" && value.includes(UNTRUSTED_MARKER)))
        ) {
          withheld("untrusted_source");
          out = withhold(value);
        } else {
          out = scrubValue(value, current, () => withheld("untrusted_source"));
        }
        target.setAttribute(key, typeof out === "string" ? out : JSON.stringify(out));
      } catch {
        // ignored
      }
    },
    note(key, text) {
      if (text === undefined || !target.isRecording()) return;
      try {
        target.setAttribute(key, shortText(text, 300));
      } catch {
        // ignored
      }
    },
    trackTaint(taint) {
      trust.taint = taint;
    },
    event(name, attrs) {
      try {
        target.addEvent(spanName(current, name), cleanAttrs(attrs, current));
      } catch {
        // ignored
      }
    },
    fail(error, type) {
      try {
        const message = shortText(typeof error === "string" ? error : errorMessage(error), 1_000);
        target.setStatus({ code: SpanStatusCode.ERROR, message });
        target.setAttribute("error.type", type ?? (error instanceof Error ? error.name : "error"));
        target.setAttribute("langfuse.observation.level", "ERROR");
        target.setAttribute("langfuse.observation.status_message", message);
      } catch {
        // ignored
      }
    },
  };
}

function linkFrom(traceparent: string | null | undefined): Link | undefined {
  if (!traceparent) return undefined;
  const extracted = propagator.extract(ROOT_CONTEXT, { traceparent }, defaultTextMapGetter);
  const spanContext = trace.getSpanContext(extracted);
  return spanContext && trace.isSpanContextValid(spanContext) ? { context: spanContext } : undefined;
}

function startSpan(
  current: State,
  tracer: Tracer,
  name: string,
  opts: SpanOptions,
  extra: { startTime?: number; parentCtx?: Context } = {},
): { span: Span; ctx: Context; trust: TrustNode } {
  let parentCtx = extra.parentCtx ?? (opts.root ? ROOT_CONTEXT : context.active());
  if (opts.parent) parentCtx = propagator.extract(ROOT_CONTEXT, { traceparent: opts.parent }, defaultTextMapGetter);
  const detached = opts.root === true || opts.parent !== undefined;
  const inheritedValue: unknown = detached ? undefined : parentCtx.getValue(INHERIT_KEY);
  const parentTrust: unknown = detached ? undefined : parentCtx.getValue(TRUST_KEY);
  const trust = newTrustNode(isTrustNode(parentTrust) ? parentTrust : undefined);
  const inherited: Attributes = {
    ...current.base,
    ...(isAttributes(inheritedValue) ? inheritedValue : {}),
    ...cleanAttrs(opts.inherit, current),
  };
  const links = (opts.links ?? []).map(linkFrom).filter((link): link is Link => link !== undefined);
  const started = tracer.startSpan(
    spanName(current, name),
    {
      kind: opts.kind === "server" ? SpanKind.SERVER : opts.kind === "client" ? SpanKind.CLIENT : SpanKind.INTERNAL,
      attributes: { ...inherited, ...cleanAttrs(opts.attributes, current) },
      ...(links.length ? { links } : {}),
      ...(extra.startTime !== undefined ? { startTime: extra.startTime } : {}),
    },
    parentCtx,
  );
  const ctx = trace.setSpan(parentCtx, started).setValue(INHERIT_KEY, inherited).setValue(TRUST_KEY, trust);
  return { span: started, ctx, trust };
}

function isAttributes(value: unknown): value is Attributes {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Run fn inside a span. With telemetry off, fn runs with a no-op handle. */
export async function span<T>(name: string, opts: SpanOptions, fn: (span: SpanHandle) => Promise<T>): Promise<T> {
  const current = state;
  const tracer = current?.tracer;
  if (!current || !tracer) return fn(NOOP_SPAN);
  let started: { span: Span; ctx: Context; trust: TrustNode };
  try {
    started = startSpan(current, tracer, name, opts);
  } catch {
    return fn(NOOP_SPAN);
  }
  const handle = makeHandle(started.span, current, started.trust);
  try {
    return await context.with(started.ctx, () => fn(handle));
  } catch (error) {
    handle.fail(error);
    throw error;
  } finally {
    endQuietly(started.span);
  }
}

/** A span whose start and end the caller controls, for work reported after the fact (an SDK message stream). */
export interface OpenSpan extends SpanHandle {
  end(endTime?: number): void;
}

const NOOP_OPEN: OpenSpan = { ...NOOP_SPAN, end() {} };
const openContexts = new WeakMap<OpenSpan, Context>();

/** Start a span now (or at startTime, epoch ms) under the active span or under `parentSpan`. */
export function openSpan(name: string, opts: SpanOptions & { startTime?: number; parentSpan?: OpenSpan }): OpenSpan {
  const current = state;
  const tracer = current?.tracer;
  if (!current || !tracer) return NOOP_OPEN;
  try {
    const parentCtx = opts.parentSpan ? openContexts.get(opts.parentSpan) : undefined;
    const started = startSpan(current, tracer, name, opts, {
      ...(opts.startTime !== undefined ? { startTime: opts.startTime } : {}),
      ...(parentCtx ? { parentCtx } : {}),
    });
    const handle: OpenSpan = {
      ...makeHandle(started.span, current, started.trust),
      end(endTime) {
        try {
          started.span.end(endTime);
        } catch {
          // ignored
        }
      },
    };
    openContexts.set(handle, started.ctx);
    return handle;
  } catch {
    return NOOP_OPEN;
  }
}

/** spanSync for synchronous work such as a database transaction. */
export function spanSync<T>(name: string, opts: SpanOptions, fn: (span: SpanHandle) => T): T {
  const current = state;
  const tracer = current?.tracer;
  if (!current || !tracer) return fn(NOOP_SPAN);
  let started: { span: Span; ctx: Context; trust: TrustNode };
  try {
    started = startSpan(current, tracer, name, opts);
  } catch {
    return fn(NOOP_SPAN);
  }
  const handle = makeHandle(started.span, current, started.trust);
  try {
    return context.with(started.ctx, () => fn(handle));
  } catch (error) {
    handle.fail(error);
    throw error;
  } finally {
    endQuietly(started.span);
  }
}

function endQuietly(target: Span): void {
  try {
    target.end();
  } catch {
    // ignored
  }
}

/** Add an event to the active span, if any. */
export function spanEvent(name: string, attrs?: Attrs): void {
  if (!state?.tracer) return;
  try {
    trace.getSpan(context.active())?.addEvent(name, cleanAttrs(attrs, state));
  } catch {
    // ignored
  }
}

/** Set attributes on the active span, if any. */
export function setActiveAttributes(attrs: Attrs): void {
  if (!state?.tracer) return;
  try {
    trace.getSpan(context.active())?.setAttributes(cleanAttrs(attrs, state));
  } catch {
    // ignored
  }
}

/** The active span's trace id, for the run log. */
export function currentTraceId(): string | undefined {
  if (!state?.tracer) return undefined;
  try {
    const spanContext = trace.getSpan(context.active())?.spanContext();
    // An unsampled trace is never exported, so it is not worth a link.
    return spanContext && trace.isSpanContextValid(spanContext) && (spanContext.traceFlags & 1) === 1
      ? spanContext.traceId
      : undefined;
  } catch {
    return undefined;
  }
}

/** The active span's W3C traceparent, to store beside work that resumes later. */
export function currentTraceParent(): string | undefined {
  if (!state?.tracer) return undefined;
  try {
    const active = trace.getSpan(context.active());
    if (!active || !trace.isSpanContextValid(active.spanContext())) return undefined;
    const carrier: Record<string, string> = {};
    propagator.inject(context.active(), carrier, defaultTextMapSetter);
    const { traceparent } = carrier;
    return traceparent;
  } catch {
    return undefined;
  }
}

/** Validate an incoming traceparent header value; malformed values are dropped. */
export function parseTraceParent(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (!value || value.length > 100) return undefined;
  return /^[0-9a-f]{2}-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/.test(value.trim()) ? value.trim() : undefined;
}

/** A trace link for the UI, or undefined when TRACE_URL_TEMPLATE is unset. */
export function traceUrl(template: string | undefined, traceId: string | null | undefined): string | null {
  if (!template || !traceId || !/^[0-9a-f]{32}$/.test(traceId)) return null;
  return template.replaceAll("{traceId}", traceId);
}

/* ---------- GenAI content helpers ---------- */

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

/* ---------- metrics ---------- */

const DURATION_BUCKETS = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92];
const TOKEN_BUCKETS = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864];
const RUN_BUCKETS = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1200];

function createInstruments(meter: Meter): Instruments {
  return {
    meter,
    tokenUsage: meter.createHistogram("gen_ai.client.token.usage", {
      description: "Number of input and output tokens used",
      unit: "{token}",
      advice: { explicitBucketBoundaries: TOKEN_BUCKETS },
    }),
    operationDuration: meter.createHistogram("gen_ai.client.operation.duration", {
      description: "GenAI operation duration",
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_BUCKETS },
    }),
    runs: meter.createCounter("aoa.runs", { description: "Agent runs by outcome", unit: "{run}" }),
    runDuration: meter.createHistogram("aoa.run.duration", {
      description: "Agent run wall time",
      unit: "s",
      advice: { explicitBucketBoundaries: RUN_BUCKETS },
    }),
    runCost: meter.createCounter("aoa.run.cost", { description: "Estimated run cost", unit: "USD" }),
    toolCalls: meter.createCounter("aoa.tool.calls", { description: "Tool calls by tool and outcome", unit: "{call}" }),
    toolDuration: meter.createHistogram("aoa.tool.duration", {
      description: "Tool call duration",
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_BUCKETS },
    }),
    counters: new Map(),
  };
}

export function recordRunMetric(
  attrs: { outcome: string; agent: string; engine: string },
  durationMs: number,
  costUsd: number,
): void {
  const instruments = state?.instruments;
  if (!instruments) return;
  try {
    const labels = { outcome: attrs.outcome, agent: attrs.agent, engine: attrs.engine };
    instruments.runs.add(1, labels);
    instruments.runDuration.record(durationMs / 1000, labels);
    if (costUsd > 0) instruments.runCost.add(costUsd, labels);
  } catch {
    // ignored
  }
}

export function recordModelMetric(
  attrs: { operation: string; provider: string; model: string; errorType?: string },
  durationMs: number,
  usage: { inputTokens: number; outputTokens: number } | undefined,
): void {
  const instruments = state?.instruments;
  if (!instruments) return;
  try {
    const labels: Attributes = {
      "gen_ai.operation.name": attrs.operation,
      "gen_ai.provider.name": attrs.provider,
      "gen_ai.request.model": attrs.model,
      ...(attrs.errorType ? { "error.type": attrs.errorType } : {}),
    };
    instruments.operationDuration.record(durationMs / 1000, labels);
    if (usage) {
      instruments.tokenUsage.record(usage.inputTokens, { ...labels, "gen_ai.token.type": "input" });
      instruments.tokenUsage.record(usage.outputTokens, { ...labels, "gen_ai.token.type": "output" });
    }
  } catch {
    // ignored
  }
}

export function recordToolMetric(attrs: { tool: string; outcome: string }, durationMs: number): void {
  const instruments = state?.instruments;
  if (!instruments) return;
  try {
    // MCP tool names embed a server name; keep them, they are operator-configured and few.
    // A name the model made up (it is model output) collapses to one label.
    const labels = { tool: SAFE_LABEL.test(attrs.tool) ? attrs.tool : "unknown", outcome: attrs.outcome };
    instruments.toolCalls.add(1, labels);
    instruments.toolDuration.record(durationMs / 1000, labels);
  } catch {
    // ignored
  }
}

export type CounterName =
  | "aoa.lease.lost"
  | "aoa.brain.fallbacks"
  | "aoa.delivery.failures"
  | "aoa.events.dead_lettered"
  | "aoa.runs.stalled"
  | "aoa.http.rate_limited"
  | "aoa.http.funnel_refused";

/** Count a runtime incident. Labels must be low-cardinality (tool, provider, channel, route). */
export function countIncident(name: CounterName, labels: Record<string, string> = {}): void {
  const instruments = state?.instruments;
  if (!instruments) return;
  try {
    let counter = instruments.counters.get(name);
    if (!counter) {
      counter = instruments.meter.createCounter(name, { unit: "1" });
      instruments.counters.set(name, counter);
    }
    counter.add(1, labels);
  } catch {
    // ignored
  }
}

/** Values the gauges read from SQLite at collection time. */
export type RuntimeGauges = {
  eventsByStatus: Record<string, number>;
  oldestPendingAgeSeconds: number;
  outbox: Record<string, number>;
  approvalsPending: number;
  timersActive: number;
  runsToday: number;
  runsLimit: number;
  tokensToday: number;
  tokensLimit: number;
  walletAvailableUsd: number;
};

/** Register observable gauges; read is called once per collection and may throw. */
export function observeRuntime(read: () => RuntimeGauges): void {
  const instruments = state?.instruments;
  if (!instruments) return;
  const { meter } = instruments;
  let cached: { at: number; value: RuntimeGauges | undefined } = { at: 0, value: undefined };
  const snapshot = (): RuntimeGauges | undefined => {
    if (Date.now() - cached.at > 1_000) {
      let value: RuntimeGauges | undefined;
      try {
        value = read();
      } catch {
        value = undefined;
      }
      cached = { at: Date.now(), value };
    }
    return cached.value;
  };
  const gauge = (
    name: string,
    unit: string,
    description: string,
    observe: (g: RuntimeGauges, result: ObservableResult) => void,
  ) => {
    meter.createObservableGauge(name, { unit, description }).addCallback((result) => {
      const value = snapshot();
      if (value) observe(value, result);
    });
  };
  try {
    gauge("aoa.inbox.events", "{event}", "Inbox events by status", (g, r) => {
      for (const status of ["pending", "running", "failed", "dead", "done"])
        r.observe(g.eventsByStatus[status] ?? 0, { status });
    });
    gauge("aoa.inbox.oldest_pending_age", "s", "Age of the oldest pending event", (g, r) =>
      r.observe(g.oldestPendingAgeSeconds),
    );
    gauge("aoa.outbox.messages", "{message}", "Outbox messages by status", (g, r) => {
      for (const status of ["pending", "sending", "failed"]) r.observe(g.outbox[status] ?? 0, { status });
    });
    gauge("aoa.approvals.pending", "{approval}", "Approvals waiting for the operator", (g, r) =>
      r.observe(g.approvalsPending),
    );
    gauge("aoa.timers.active", "{timer}", "Active follow-ups and schedules", (g, r) => r.observe(g.timersActive));
    gauge("aoa.budget.runs", "{run}", "Runs today and the daily cap", (g, r) => {
      r.observe(g.runsToday, { kind: "used" });
      r.observe(g.runsLimit, { kind: "limit" });
    });
    gauge("aoa.budget.tokens", "{token}", "Tokens today and the daily cap", (g, r) => {
      r.observe(g.tokensToday, { kind: "used" });
      r.observe(g.tokensLimit, { kind: "limit" });
    });
    gauge("aoa.wallet.available", "USD", "Spend wallet balance available", (g, r) => r.observe(g.walletAvailableUsd));
  } catch (error) {
    log.warn("telemetry.gauges_failed", { error: errorMessage(error) });
  }
}

/* ---------- status, test, flush ---------- */

export type TelemetryStatus = {
  enabled: boolean;
  sdkDisabled: boolean;
  serviceName: string;
  otlp: { traces: string | null; metrics: string | null; headers: string[]; captureContent: boolean };
  langfuse: {
    host: string | null;
    auth: "bearer" | "basic" | null;
    captureContent: boolean;
    environment: string | null;
  };
  maxContentChars: number;
  /** Untrusted sessions and tool results are exported as placeholders unless this is on. */
  captureUntrusted: boolean;
  redactPii: boolean;
  redactPatterns: { file: string | null; count: number; errors: string[] };
  sampler: string;
};

function hostOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return "invalid";
  }
}

/** What is configured, for doctor. Never includes keys or header values. */
export function telemetryStatus(config: TelemetryConfig): TelemetryStatus {
  const langfuse = langfuseDestination(config);
  const patterns = loadRedactPatterns(config.telemetryRedactPatternsFile);
  return {
    enabled: traceDestinations(config).length > 0 || metricDestination(config) !== undefined,
    sdkDisabled: config.otelSdkDisabled,
    serviceName: config.otelServiceName,
    otlp: {
      traces: config.otelSdkDisabled ? null : hostOf(config.otelTracesEndpoint),
      metrics: config.otelSdkDisabled ? null : hostOf(config.otelMetricsEndpoint),
      headers: Object.keys(config.otelHeaders),
      captureContent: config.otelCaptureContent,
    },
    langfuse: {
      host: langfuse ? hostOf(config.langfuseBaseUrl) : null,
      auth: langfuse ? (config.langfuseProjectId ? "bearer" : "basic") : null,
      captureContent: config.langfuseCaptureContent,
      environment: config.langfuseEnvironment ?? null,
    },
    maxContentChars: config.telemetryMaxContentChars,
    captureUntrusted: config.telemetryCaptureUntrusted,
    redactPii: config.telemetryRedactPii,
    redactPatterns: {
      file: config.telemetryRedactPatternsFile ?? null,
      count: patterns.rules.length,
      errors: patterns.errors,
    },
    sampler: config.otelTracesSampler,
  };
}

/** Post an empty OTLP request to each destination. */
export async function probeTelemetry(
  config: TelemetryConfig,
  timeoutMs = 3_000,
): Promise<Record<string, ExportStatus>> {
  const targets = [...traceDestinations(config), ...[metricDestination(config)].filter((item) => item !== undefined)];
  const results = await Promise.all(
    targets.map(async (target) => [target.name, await probeOtlp({ ...target, timeoutMs })] as const),
  );
  return Object.fromEntries(results);
}

/** Flush pending spans and metrics now (tests, `telemetry test`, shutdown). */
export async function flushTelemetry(timeoutMs = 5_000): Promise<void> {
  const current = state;
  if (!current) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs);
  });
  await Promise.race([
    Promise.allSettled([current.provider?.forceFlush(), current.meterProvider?.forceFlush()]).then(() => undefined),
    timeout,
  ]);
  if (timer) clearTimeout(timer);
}

/** Last export result per destination since start. */
export function exportResults(): Record<string, ExportStatus | null> {
  const current = state;
  if (!current) return {};
  const transports = [...current.traceTransports, ...(current.metricTransport ? [current.metricTransport] : [])];
  return Object.fromEntries(transports.map((transport) => [transport.destination.name, transport.last ?? null]));
}

/** Emit one small trace (an agent span with a generation and a tool call) and flush it. */
export async function sendTestTrace(): Promise<{
  traceId: string | undefined;
  results: Record<string, ExportStatus | null>;
}> {
  let traceId: string | undefined;
  await span(
    "invoke_agent telemetry-test",
    {
      root: true,
      inherit: {
        "langfuse.trace.name": "telemetry-test",
        "gen_ai.conversation.id": "telemetry-test",
        "langfuse.session.id": "telemetry-test",
      },
      attributes: {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": "telemetry-test",
        "langfuse.observation.type": "agent",
      },
    },
    async (root) => {
      traceId = root.traceId;
      root.content("langfuse.observation.input", "always-on telemetry test");
      await span(
        "chat mock",
        {
          attributes: {
            "gen_ai.operation.name": "chat",
            "gen_ai.provider.name": "mock",
            "gen_ai.request.model": "mock",
            "gen_ai.response.model": "mock",
            "gen_ai.usage.input_tokens": 1,
            "gen_ai.usage.output_tokens": 1,
            "langfuse.observation.type": "generation",
          },
        },
        async () => {},
      );
      await span(
        "execute_tool record_silence",
        {
          attributes: {
            "gen_ai.operation.name": "execute_tool",
            "gen_ai.tool.name": "record_silence",
            "langfuse.observation.type": "tool",
          },
        },
        async () => {},
      );
      root.content("langfuse.observation.output", "ok");
    },
  );
  recordRunMetric({ outcome: "silence", agent: "telemetry-test", engine: "test" }, 1, 0);
  await flushTelemetry(15_000);
  return { traceId, results: exportResults() };
}
