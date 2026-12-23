import type { TelemetryConfig } from "../../core/config.js";
import { type ExportStatus, probeOtlp } from "../otlp.js";
import { loadRedactPatterns } from "../redact.js";
import { recordRunMetric } from "./metrics.js";
import { span } from "./spans.js";
import { exportResults, flushTelemetry, langfuseDestination, metricDestination, traceDestinations } from "./state.js";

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
      root.content("langfuse.observation.input", "nightporter telemetry test");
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
