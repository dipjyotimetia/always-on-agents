import type { Counter, Histogram, Meter } from "@opentelemetry/api";

export type Instruments = {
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

const DURATION_BUCKETS = [0.01, 0.02, 0.04, 0.08, 0.16, 0.32, 0.64, 1.28, 2.56, 5.12, 10.24, 20.48, 40.96, 81.92];

const TOKEN_BUCKETS = [1, 4, 16, 64, 256, 1024, 4096, 16384, 65536, 262144, 1048576, 4194304, 16777216, 67108864];

const RUN_BUCKETS = [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300, 600, 1200];

export function createInstruments(meter: Meter): Instruments {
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
    runs: meter.createCounter("nightporter.runs", { description: "Agent runs by outcome", unit: "{run}" }),
    runDuration: meter.createHistogram("nightporter.run.duration", {
      description: "Agent run wall time",
      unit: "s",
      advice: { explicitBucketBoundaries: RUN_BUCKETS },
    }),
    runCost: meter.createCounter("nightporter.run.cost", { description: "Estimated run cost", unit: "USD" }),
    toolCalls: meter.createCounter("nightporter.tool.calls", {
      description: "Tool calls by tool and outcome",
      unit: "{call}",
    }),
    toolDuration: meter.createHistogram("nightporter.tool.duration", {
      description: "Tool call duration",
      unit: "s",
      advice: { explicitBucketBoundaries: DURATION_BUCKETS },
    }),
    counters: new Map(),
  };
}
