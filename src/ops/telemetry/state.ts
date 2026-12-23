import { type Attributes, type Tracer, context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { MeterProvider, PeriodicExportingMetricReader } from "@opentelemetry/sdk-metrics";
import {
  AlwaysOffSampler,
  AlwaysOnSampler,
  BatchSpanProcessor,
  ParentBasedSampler,
  type Sampler,
  type SpanProcessor,
  TraceIdRatioBasedSampler,
  TracerProvider,
} from "@opentelemetry/sdk-trace";
import type { Config, TelemetryConfig } from "../../core/config.js";
import { KEY_FIELDS } from "../../core/stored-keys.js";
import { appVersion } from "../../core/version.js";
import { errorMessage } from "../../util/errors.js";
import { log } from "../log.js";
import {
  type ExportStatus,
  type OtlpDestination,
  OtlpHttpTransport,
  OtlpJsonMetricExporter,
  OtlpJsonSpanExporter,
} from "../otlp.js";
import { type Masker, createMasker, loadRedactPatterns } from "../redact.js";
import { CONTENT_KEYS } from "./content.js";
import { type Instruments, createInstruments } from "./instruments.js";

let contextManagerReady = false;

export type State = {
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

/** The running telemetry, or undefined while it is off. */
export function currentState(): State | undefined {
  return state;
}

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

export function metricDestination(config: TelemetryConfig): OtlpDestination | undefined {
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

export function sampler(config: TelemetryConfig): Sampler {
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

/** Flush pending spans and metrics now (tests, `telemetry test`, shutdown). */
export async function flushTelemetry(timeoutMs = 5_000): Promise<void> {
  const current = currentState();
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
  const current = currentState();
  if (!current) return {};
  const transports = [...current.traceTransports, ...(current.metricTransport ? [current.metricTransport] : [])];
  return Object.fromEntries(transports.map((transport) => [transport.destination.name, transport.last ?? null]));
}
