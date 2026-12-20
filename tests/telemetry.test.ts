import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Brain, BrainInput, BrainOutput } from "../src/agent/types.js";
import { sdkEnv } from "../src/agent/sdk-engine.js";
import type { Config } from "../src/core/config.js";
import { createRuntime, type Runtime } from "../src/core/runtime.js";
import { createIngressServer } from "../src/http/server.js";
import { insertEvent } from "../src/inbox/store.js";
import { flushTelemetry, telemetryStatus } from "../src/ops/telemetry.js";
import { expandEnv } from "../src/tools/mcp.js";
import { RUNTIME_SECRET_ENV, runCommand, scrubbedEnv } from "../src/tools/sandbox.js";
import { acquireLease } from "../src/worker/lease.js";
import { asRecord, tryParseJson } from "../src/util/json.js";

/* ---------- a local OTLP/HTTP JSON receiver ---------- */

type Received = { path: string; headers: IncomingHttpHeaders; body: unknown };

let receiver: Server;
let base = "";
const received: Received[] = [];

beforeAll(async () => {
  receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      received.push({
        path: req.url ?? "",
        headers: req.headers,
        body: tryParseJson(Buffer.concat(chunks).toString("utf8")),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", () => resolve()));
  const address = receiver.address();
  if (!address || typeof address === "string") throw new Error("receiver has no port");
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => receiver.close(() => resolve()));
});

type FlatSpan = {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  name: string;
  attributes: Record<string, unknown>;
  links: string[];
  statusCode: number;
};

function attrValue(value: unknown): unknown {
  const v = asRecord(value);
  if (!v) return undefined;
  const { stringValue, intValue, boolValue, doubleValue, arrayValue } = v;
  if (stringValue !== undefined) return stringValue;
  if (intValue !== undefined) return Number(intValue);
  if (boolValue !== undefined) return boolValue;
  if (doubleValue !== undefined) return Number(doubleValue);
  const values = field(arrayValue, "values");
  if (Array.isArray(values)) return values.map(attrValue);
  return undefined;
}

function attributeMap(list: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!Array.isArray(list)) return out;
  for (const item of list) {
    const key = field(item, "key");
    if (typeof key === "string") out[key] = attrValue(field(item, "value"));
  }
  return out;
}

/** One property of a JSON-like value. */
function field(value: unknown, key: string): unknown {
  const record = asRecord(value);
  return record ? record[key] : undefined;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Spans posted to paths that start with prefix. */
function spansAt(prefix: string): FlatSpan[] {
  const out: FlatSpan[] = [];
  for (const request of received.filter((item) => item.path.startsWith(prefix) && item.path.endsWith("/v1/traces"))) {
    for (const resourceSpans of list(field(request.body, "resourceSpans"))) {
      for (const scopeSpans of list(field(resourceSpans, "scopeSpans"))) {
        for (const raw of list(field(scopeSpans, "spans"))) {
          const s = asRecord(raw);
          if (!s) continue;
          const { traceId, spanId, parentSpanId, name, attributes, links, status } = s;
          out.push({
            traceId: String(traceId ?? ""),
            spanId: String(spanId ?? ""),
            parentSpanId: String(parentSpanId ?? ""),
            name: String(name ?? ""),
            attributes: attributeMap(attributes),
            links: list(links).map((link) => String(field(link, "traceId") ?? "")),
            statusCode: Number(field(status, "code") ?? 0),
          });
        }
      }
    }
  }
  return out;
}

function metricNames(prefix: string): string[] {
  const names: string[] = [];
  for (const request of received.filter((item) => item.path.startsWith(prefix) && item.path.endsWith("/v1/metrics"))) {
    for (const resourceMetrics of list(field(request.body, "resourceMetrics"))) {
      for (const scopeMetrics of list(field(resourceMetrics, "scopeMetrics"))) {
        for (const metric of list(field(scopeMetrics, "metrics"))) {
          const name = field(metric, "name");
          if (typeof name === "string") names.push(name);
        }
      }
    }
  }
  return names;
}

/* ---------- runtime fixtures ---------- */

const OPERATOR_SECRET = "operator-secret-value-0123456789";
const LONG_TEXT = "x".repeat(600);

let dataDir: string;
let runtime: Runtime | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "aoa-telemetry-"));
  received.length = 0;
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  rmSync(dataDir, { recursive: true, force: true });
});

/** Calls notify_user with a secret and a long string in it; a notification ends the run. */
function scriptedBrain(): Brain {
  let turn = 0;
  return {
    async complete(_input: BrainInput): Promise<BrainOutput> {
      turn += 1;
      if (turn === 1) {
        return {
          type: "tool_calls",
          toolCalls: [{ id: "call-1", name: "notify_user", arguments: { text: `hello ${OPERATOR_SECRET} ${LONG_TEXT}` } }],
          usage: { inputTokens: 120, outputTokens: 30 },
        };
      }
      return { type: "message", content: "done", usage: { inputTokens: 150, outputTokens: 5 } };
    },
  };
}

function telemetryConfig(overrides: Partial<Config> = {}): Partial<Config> {
  return {
    dataDir,
    brain: "mock",
    approvalSecret: OPERATOR_SECRET,
    otelSdkDisabled: false,
    otelTracesEndpoint: `${base}/otlp/v1/traces`,
    otelMetricsEndpoint: `${base}/otlp/v1/metrics`,
    otelHeaders: { "x-otlp-token": "otlp-header-value" },
    otelCaptureContent: false,
    langfusePublicKey: "pk-lf-test",
    langfuseSecretKey: "sk-lf-test-secret-value",
    langfuseProjectId: undefined,
    langfuseBaseUrl: `${base}/lf`,
    langfuseCaptureContent: true,
    langfuseEnvironment: "test",
    langfuseRelease: undefined,
    langfuseIngestionVersion: "4",
    telemetryMaxContentChars: 200,
    traceUrlTemplate: undefined,
    ...overrides,
  };
}

async function runEvent(config: Partial<Config>, payload: unknown = { text: `please ${OPERATOR_SECRET} ${LONG_TEXT}` }): Promise<Runtime> {
  const current = createRuntime({ config, brain: scriptedBrain(), deliver: async () => {} });
  runtime = current;
  insertEvent(current.db, { source: "user", sourceId: `e-${Date.now()}`, sessionKey: "chat:telemetry", payload });
  await current.runOnce();
  await flushTelemetry(5_000);
  return current;
}

function runLogTraceId(current: Runtime): string | null {
  return current.db.query<{ trace_id: string | null }, []>("SELECT trace_id FROM run_log ORDER BY id DESC LIMIT 1").get()?.trace_id ?? null;
}

/* ---------- tests ---------- */

describe("telemetry", () => {
  it("exports a run -> chat / execute_tool span tree to OTLP and Langfuse", async () => {
    const current = await runEvent(telemetryConfig());
    const spans = spansAt("/otlp");
    const root = spans.find((item) => item.attributes["gen_ai.operation.name"] === "invoke_agent" && !item.parentSpanId);
    expect(root).toBeDefined();
    if (!root) return;
    expect(root.name.startsWith("invoke_agent")).toBe(true);
    expect(root.attributes["gen_ai.conversation.id"]).toBe("chat:telemetry");
    expect(root.attributes["langfuse.session.id"]).toBe("chat:telemetry");
    expect(root.attributes["aoa.event.count"]).toBe(1);

    const chats = spans.filter((item) => item.attributes["gen_ai.operation.name"] === "chat");
    expect(chats.length).toBe(1);
    for (const chat of chats) {
      expect(chat.traceId).toBe(root.traceId);
      expect(chat.parentSpanId).toBe(root.spanId);
      expect(chat.name.startsWith("chat ")).toBe(true);
      expect(chat.attributes["langfuse.observation.type"]).toBe("generation");
    }
    expect(chats[0]?.attributes["gen_ai.usage.input_tokens"]).toBe(120);
    expect(chats[0]?.attributes["gen_ai.usage.output_tokens"]).toBe(30);
    expect(root.attributes["aoa.outcome"]).toBe("notified");

    const tool = spans.find((item) => item.attributes["gen_ai.operation.name"] === "execute_tool");
    expect(tool?.name).toBe("execute_tool notify_user");
    expect(tool?.parentSpanId).toBe(root.spanId);
    expect(tool?.attributes["gen_ai.tool.name"]).toBe("notify_user");
    expect(tool?.attributes["gen_ai.tool.call.id"]).toBe("call-1");

    // The run_log row carries the trace id the UI links to.
    expect(runLogTraceId(current)).toBe(root.traceId);

    // OTLP headers go to the OTLP endpoint only; Langfuse gets its own auth.
    const otlpRequest = received.find((item) => item.path === "/otlp/v1/traces");
    expect(otlpRequest?.headers["x-otlp-token"]).toBe("otlp-header-value");
    expect(otlpRequest?.headers.authorization).toBeUndefined();

    const lfRequest = received.find((item) => item.path === "/lf/api/public/otel/v1/traces");
    expect(lfRequest).toBeDefined();
    expect(lfRequest?.headers.authorization).toBe(`Basic ${Buffer.from("pk-lf-test:sk-lf-test-secret-value").toString("base64")}`);
    expect(lfRequest?.headers["x-langfuse-ingestion-version"]).toBe("4");
    expect(lfRequest?.headers["x-otlp-token"]).toBeUndefined();
    const lfRoot = spansAt("/lf").find((item) => item.spanId === root.spanId);
    expect(lfRoot?.attributes["langfuse.environment"]).toBe("test");

    // Metrics only go to the OTLP metrics endpoint.
    const metrics = metricNames("/otlp");
    expect(metrics).toContain("gen_ai.client.token.usage");
    expect(metrics).toContain("gen_ai.client.operation.duration");
    expect(metrics).toContain("aoa.runs");
    expect(metrics).toContain("aoa.tool.calls");
  });

  it("keeps content off destinations without capture, and redacts and cuts it where captured", async () => {
    await runEvent(telemetryConfig());
    const contentKeys = ["gen_ai.input.messages", "gen_ai.output.messages", "gen_ai.tool.call.arguments", "langfuse.observation.input"];

    // OTEL_CAPTURE_CONTENT=false: no content attributes at all.
    for (const item of spansAt("/otlp")) {
      for (const key of contentKeys) expect(item.attributes[key]).toBeUndefined();
    }

    // LANGFUSE_CAPTURE_CONTENT=true: content is present, without the secret, and cut.
    const lfSpans = spansAt("/lf");
    const tool = lfSpans.find((item) => item.attributes["gen_ai.operation.name"] === "execute_tool");
    const args = String(tool?.attributes["gen_ai.tool.call.arguments"] ?? "");
    expect(args).toContain("[redacted]");
    expect(args).toContain("[truncated");
    expect(args).not.toContain(OPERATOR_SECRET);
    const root = lfSpans.find((item) => item.attributes["gen_ai.operation.name"] === "invoke_agent" && !item.parentSpanId);
    const input = String(root?.attributes["langfuse.observation.input"] ?? "");
    expect(input.length).toBeGreaterThan(0);
    expect(input).not.toContain(OPERATOR_SECRET);
    const chat = lfSpans.find((item) => item.attributes["gen_ai.operation.name"] === "chat");
    const output = String(chat?.attributes["gen_ai.output.messages"] ?? "");
    expect(output).toContain("notify_user");
    expect(output).toContain("[redacted]");
    expect(output).not.toContain(OPERATOR_SECRET);
    for (const item of lfSpans) {
      for (const value of Object.values(item.attributes)) {
        expect(String(value)).not.toContain(OPERATOR_SECRET);
        expect(String(value)).not.toContain("sk-lf-test-secret-value");
        expect(String(value)).not.toContain("otlp-header-value");
      }
    }
  });

  it("uses Bearer auth and the project header when LANGFUSE_PROJECT_ID is set", async () => {
    await runEvent(telemetryConfig({ langfuseProjectId: "proj-1", langfuseIngestionVersion: undefined, otelTracesEndpoint: undefined, otelMetricsEndpoint: undefined }));
    const lfRequest = received.find((item) => item.path === "/lf/api/public/otel/v1/traces");
    expect(lfRequest?.headers.authorization).toBe("Bearer sk-lf-test-secret-value");
    expect(lfRequest?.headers["langfuse-project-id"]).toBe("proj-1");
    expect(lfRequest?.headers["x-langfuse-ingestion-version"]).toBeUndefined();
    expect(received.some((item) => item.path.startsWith("/otlp"))).toBe(false);
  });

  it("exports nothing when telemetry is disabled", async () => {
    const current = await runEvent(telemetryConfig({ otelSdkDisabled: true }));
    expect(received).toEqual([]);
    expect(runLogTraceId(current)).toBeNull();
    expect(telemetryStatus(current.config).enabled).toBe(false);
    const outcome = current.db.query<{ outcome: string }, []>("SELECT outcome FROM run_log").get()?.outcome;
    expect(outcome).toBeDefined();
  });

  it("finishes the run when the exporter is unreachable", async () => {
    const current = await runEvent(telemetryConfig({
      otelTracesEndpoint: "http://127.0.0.1:1/v1/traces",
      otelMetricsEndpoint: "http://127.0.0.1:1/v1/metrics",
      langfusePublicKey: undefined,
      langfuseSecretKey: undefined,
    }));
    const events = current.db.query<{ status: string }, []>("SELECT status FROM events").all();
    expect(events.map((event) => event.status)).toEqual(["done"]);
    expect(current.db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM outbox").get()?.c).toBe(1);
  });

  it("links the run to the POST /events trace that the caller started", async () => {
    const webhookSecret = "webhook-secret-for-telemetry-test";
    const current = createRuntime({
      config: telemetryConfig({ webhookSecret, langfusePublicKey: undefined, langfuseSecretKey: undefined }),
      brain: scriptedBrain(),
      deliver: async () => {},
    });
    runtime = current;
    const server = createIngressServer({ db: current.db, config: current.config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const callerTrace = "4bf92f3577b34da6a3ce929d0e0e4736";
      const raw = JSON.stringify({ source: "webhook", sourceId: "traced-1", payload: { text: "hi" } });
      const res = await fetch(`http://127.0.0.1:${address.port}/events`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-signature": createHmac("sha256", webhookSecret).update(raw).digest("hex"),
          traceparent: `00-${callerTrace}-00f067aa0ba902b7-01`,
        },
        body: raw,
      });
      expect(res.status).toBe(200);
      const stored = current.db.query<{ trace_parent: string | null }, []>("SELECT trace_parent FROM events").get()?.trace_parent;
      expect(stored).toContain(callerTrace);
      await current.runOnce();
      await flushTelemetry(5_000);
      const spans = spansAt("/otlp");
      const ingest = spans.find((item) => item.name === "POST /events");
      expect(ingest?.traceId).toBe(callerTrace);
      const root = spans.find((item) => item.attributes["gen_ai.operation.name"] === "invoke_agent" && !item.parentSpanId);
      expect(root?.links).toContain(callerTrace);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("GET /ready", () => {
  it("answers 200 when every expected loop is fresh and 503 when one is not", async () => {
    const current = createRuntime({ config: { dataDir, brain: "mock", approvalSecret: OPERATOR_SECRET } });
    runtime = current;
    const server = current.startHttp();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no address");
      const url = `http://127.0.0.1:${address.port}/ready`;

      const idle = await fetch(url);
      expect(idle.status).toBe(200);
      const idleBody: unknown = await idle.json();
      expect(field(idleBody, "ok")).toBe(true);
      expect(field(field(field(idleBody, "checks"), "database"), "ok")).toBe(true);

      current.health.expect("worker", "scheduler");
      current.health.beat("scheduler");
      const stale = await fetch(url);
      expect(stale.status).toBe(503);
      const staleText = await stale.text();
      expect(staleText).not.toContain(dataDir);
      expect(staleText).not.toContain(OPERATOR_SECRET);

      expect(acquireLease(current.db, "default", { ttlMs: 60_000 })).not.toBeNull();
      current.health.beat("worker");
      const ready = await fetch(url);
      expect(ready.status).toBe(200);
      const checks = field(await ready.json(), "checks");
      expect(field(field(checks, "worker"), "lease")).toBe("held");
      expect(field(field(checks, "stop"), "stopped")).toBe(false);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("telemetry secrets stay out of child processes", () => {
  const names = ["LANGFUSE_SECRET_KEY", "LANGFUSE_PUBLIC_KEY", "OTEL_EXPORTER_OTLP_HEADERS"];
  const saved = new Map<string, string | undefined>();

  /** Set after the runtime has loaded its config, so the fake _FILE paths are never read. */
  function plantSecrets(): void {
    for (const name of names.flatMap((item) => [item, `${item}_FILE`])) {
      saved.set(name, process.env[name]);
      process.env[name] = `leak-${name}`;
    }
  }

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    saved.clear();
  });

  it("lists every telemetry secret and its _FILE form", () => {
    for (const name of names) {
      expect(RUNTIME_SECRET_ENV).toContain(name);
      expect(RUNTIME_SECRET_ENV).toContain(`${name}_FILE`);
    }
  });

  it("keeps them out of sandboxed commands, the Agent SDK env and MCP servers", async () => {
    const current = createRuntime({ config: { dataDir, brain: "mock", approvalSecret: OPERATOR_SECRET, sandbox: "none" } });
    runtime = current;
    plantSecrets();
    const leaks = (env: Record<string, string>) => Object.values(env).filter((value) => value.startsWith("leak-"));
    expect(leaks(scrubbedEnv(current.config))).toEqual([]);
    expect(leaks(sdkEnv(current.config, dataDir))).toEqual([]);
    expect(leaks(expandEnv({}))).toEqual([]);
    const result = await runCommand(current.config, { command: "env" });
    expect(result.stdout).not.toContain("leak-");
  });
});
