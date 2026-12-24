import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Brain, BrainInput, BrainOutput } from "../src/agent/types.js";
import { sdkEnv } from "../src/agent/sdk/process.js";
import { withFallback } from "../src/agent/brains/factory.js";
import { wrapUntrusted } from "../src/policy/untrusted.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { createIngressServer } from "../src/http/server.js";
import { insertEvent } from "../src/inbox/store.js";
import { telemetryStatus } from "../src/ops/telemetry/status.js";
import { exportResults, flushTelemetry } from "../src/ops/telemetry/state.js";
import { span } from "../src/ops/telemetry/spans.js";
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
    if (req.method === "GET" && req.url === "/page") {
      // A web page with personal data and a marker word, fetched by web_fetch in the privacy tests.
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`${PAGE_WORD} contact bob@example.org or +44 20 7946 0958`);
      return;
    }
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
const PAGE_WORD = "PAGEWORDFROMTHEWEB";
const LONG_TEXT = "x".repeat(600);

let dataDir: string;
let runtime: Runtime | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "nightporter-telemetry-"));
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
          toolCalls: [
            { id: "call-1", name: "notify_user", arguments: { text: `hello ${OPERATOR_SECRET} ${LONG_TEXT}` } },
          ],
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
    langfuseEnabled: true,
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

async function runEvent(
  config: Partial<Config>,
  payload: unknown = { text: `please ${OPERATOR_SECRET} ${LONG_TEXT}` },
  opts: { source?: string; brain?: Brain; sessionKey?: string } = {},
): Promise<Runtime> {
  const current = createRuntime({ config, brain: opts.brain ?? scriptedBrain(), deliver: async () => {} });
  runtime = current;
  insertEvent(current.db, {
    source: opts.source ?? "user",
    sourceId: `e-${Date.now()}`,
    sessionKey: opts.sessionKey ?? "chat:telemetry",
    payload,
  });
  await current.runOnce();
  await flushTelemetry(5_000);
  return current;
}

function runLogTraceId(current: Runtime): string | null {
  return (
    current.db.query<{ trace_id: string | null }, []>("SELECT trace_id FROM run_log ORDER BY id DESC LIMIT 1").get()
      ?.trace_id ?? null
  );
}

/* ---------- tests ---------- */

describe("telemetry", () => {
  it("exports a run -> chat / execute_tool span tree to OTLP and Langfuse", async () => {
    const current = await runEvent(telemetryConfig());
    const spans = spansAt("/otlp");
    const root = spans.find(
      (item) => item.attributes["gen_ai.operation.name"] === "invoke_agent" && !item.parentSpanId,
    );
    expect(root).toBeDefined();
    if (!root) return;
    expect(root.name.startsWith("invoke_agent")).toBe(true);
    expect(root.attributes["gen_ai.conversation.id"]).toBe("chat:telemetry");
    expect(root.attributes["langfuse.session.id"]).toBe("chat:telemetry");
    expect(root.attributes["nightporter.event.count"]).toBe(1);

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
    expect(root.attributes["nightporter.outcome"]).toBe("notified");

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
    expect(lfRequest?.headers.authorization).toBe(
      `Basic ${Buffer.from("pk-lf-test:sk-lf-test-secret-value").toString("base64")}`,
    );
    expect(lfRequest?.headers["x-langfuse-ingestion-version"]).toBe("4");
    expect(lfRequest?.headers["x-otlp-token"]).toBeUndefined();
    const lfRoot = spansAt("/lf").find((item) => item.spanId === root.spanId);
    expect(lfRoot?.attributes["langfuse.environment"]).toBe("test");

    // Metrics only go to the OTLP metrics endpoint.
    const metrics = metricNames("/otlp");
    expect(metrics).toContain("gen_ai.client.token.usage");
    expect(metrics).toContain("gen_ai.client.operation.duration");
    expect(metrics).toContain("nightporter.runs");
    expect(metrics).toContain("nightporter.tool.calls");
  });

  it("keeps content off destinations without capture, and redacts and cuts it where captured", async () => {
    // A trusted (chat) event: an untrusted one would be withheld, see the privacy tests below.
    await runEvent(telemetryConfig(), undefined, { source: "chat" });
    const contentKeys = [
      "gen_ai.input.messages",
      "gen_ai.output.messages",
      "gen_ai.tool.call.arguments",
      "langfuse.observation.input",
    ];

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
    const root = lfSpans.find(
      (item) => item.attributes["gen_ai.operation.name"] === "invoke_agent" && !item.parentSpanId,
    );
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
    await runEvent(
      telemetryConfig({
        langfuseProjectId: "proj-1",
        langfuseIngestionVersion: undefined,
        otelTracesEndpoint: undefined,
        otelMetricsEndpoint: undefined,
      }),
    );
    const lfRequest = received.find((item) => item.path === "/lf/api/public/otel/v1/traces");
    expect(lfRequest?.headers.authorization).toBe("Bearer sk-lf-test-secret-value");
    expect(lfRequest?.headers["langfuse-project-id"]).toBe("proj-1");
    expect(lfRequest?.headers["x-langfuse-ingestion-version"]).toBeUndefined();
    expect(received.some((item) => item.path.startsWith("/otlp"))).toBe(false);
  });

  it("keeps OTLP active when Langfuse is switched off with saved keys", async () => {
    const current = await runEvent(telemetryConfig({ langfuseEnabled: false }));
    expect(telemetryStatus(current.config).langfuse.host).toBeNull();
    expect(received.map((item) => item.path)).toContain("/otlp/v1/traces");
    expect(received.every((item) => item.path.startsWith("/otlp/"))).toBe(true);
  });

  it("ignores incomplete Langfuse settings when explicitly disabled", () => {
    const config = loadConfig(
      telemetryConfig({
        langfuseEnabled: false,
        langfuseBaseUrl: "invalid",
        langfuseSecretKey: undefined,
      }),
    );
    expect(telemetryStatus(config).langfuse.host).toBeNull();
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
    const current = await runEvent(
      telemetryConfig({
        otelTracesEndpoint: "http://127.0.0.1:1/v1/traces",
        otelMetricsEndpoint: "http://127.0.0.1:1/v1/metrics",
        langfusePublicKey: undefined,
        langfuseSecretKey: undefined,
      }),
    );
    const events = current.db.query<{ status: string }, []>("SELECT status FROM events").all();
    expect(events.map((event) => event.status)).toEqual(["done"]);
    expect(current.db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM outbox").get()?.c).toBe(1);
  });

  it("reports spans that a receiver answers 200 to and does not take", async () => {
    const full = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () => Response.json({ partialSuccess: { rejectedSpans: "3", errorMessage: "over the quota" } }),
    });
    try {
      await runEvent(telemetryConfig({ otelTracesEndpoint: `${full.url.href}v1/traces` }));
      const { otlp, langfuse } = exportResults();
      expect(otlp).toMatchObject({ ok: false, status: 200, error: "3 rejected: over the quota" });
      expect(langfuse).toMatchObject({ ok: true });
    } finally {
      await full.stop(true);
    }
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
      const stored = current.db
        .query<{ trace_parent: string | null }, []>("SELECT trace_parent FROM events")
        .get()?.trace_parent;
      expect(stored).toContain(callerTrace);
      await current.runOnce();
      await flushTelemetry(5_000);
      const spans = spansAt("/otlp");
      const ingest = spans.find((item) => item.name === "POST /events");
      expect(ingest?.traceId).toBe(callerTrace);
      const root = spans.find(
        (item) => item.attributes["gen_ai.operation.name"] === "invoke_agent" && !item.parentSpanId,
      );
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
    const current = createRuntime({
      config: { dataDir, brain: "mock", approvalSecret: OPERATOR_SECRET, sandbox: "none" },
    });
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

/* ---------- content privacy ---------- */

const CONTENT_ATTRS = [
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.system_instructions",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
  "langfuse.observation.input",
  "langfuse.observation.output",
];
const PERSONAL = {
  email: "jane.doe@example.com",
  phone: "+1 415 555 0132",
  card: "4111 1111 1111 1111",
  bearer: "Bearer abcDEF123456ghiJKL789",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
  employee: "EMP-424242",
};
const ORDINARY = "In 2025 we shipped 3 releases and 42 fixes for order 123456 at 10:30.";
const UNTRUSTED_WORD = "UNTRUSTEDPAYLOADWORD";

/** notify_user with personal data, a secret and an ordinary sentence, plus nested arguments. */
function personalBrain(): Brain {
  let turn = 0;
  return {
    async complete(): Promise<BrainOutput> {
      turn += 1;
      if (turn === 1) {
        return {
          type: "tool_calls",
          toolCalls: [
            {
              id: "call-p",
              name: "notify_user",
              arguments: {
                text: `${ORDINARY} Mail ${PERSONAL.email}, call ${PERSONAL.phone}, card ${PERSONAL.card}, ${PERSONAL.employee} ${OPERATOR_SECRET}`,
                meta: {
                  contact: {
                    email: PERSONAL.email,
                    headers: [`Authorization: ${PERSONAL.bearer}`],
                    token: PERSONAL.jwt,
                  },
                },
              },
            },
          ],
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      }
      return { type: "message", content: "done", usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
}

function allAttributeText(spans: FlatSpan[]): string {
  return spans.map((item) => `${item.name} ${JSON.stringify(item.attributes)}`).join("\n");
}

function privacyConfig(overrides: Partial<Config> = {}): Partial<Config> {
  return telemetryConfig({
    otelTracesEndpoint: undefined,
    otelMetricsEndpoint: undefined,
    telemetryMaxContentChars: 4_000,
    webFetchAllowPrivate: true,
    sandbox: "none",
    ...overrides,
  });
}

describe("telemetry content privacy", () => {
  it("sends Langfuse no content unless LANGFUSE_CAPTURE_CONTENT is set", async () => {
    const { langfuseCaptureContent: _explicit, ...defaults } = privacyConfig();
    const current = await runEvent(defaults, undefined, { source: "chat", brain: personalBrain() });
    expect(current.config.langfuseCaptureContent).toBe(false);
    const spans = spansAt("/lf");
    expect(spans.length).toBeGreaterThan(0);
    for (const item of spans) for (const key of CONTENT_ATTRS) expect(item.attributes[key]).toBeUndefined();
    expect(allAttributeText(spans)).not.toContain(PERSONAL.email);
  });

  it("masks personal data and credentials in a trusted run, including nested arguments, and keeps ordinary text", async () => {
    const patterns = path.join(dataDir, "patterns.txt");
    writeFileSync(patterns, "# operator patterns\nemployee=EMP-\\d{6}\n(a+)+\n");
    await runEvent(privacyConfig({ telemetryRedactPatternsFile: patterns }), undefined, {
      source: "chat",
      brain: personalBrain(),
    });
    const spans = spansAt("/lf");
    const text = allAttributeText(spans);
    for (const value of [...Object.values(PERSONAL), OPERATOR_SECRET, "abcDEF123456ghiJKL789"])
      expect(text).not.toContain(value);
    const tool = spans.find((item) => item.attributes["gen_ai.tool.name"] === "notify_user");
    const args = String(tool?.attributes["gen_ai.tool.call.arguments"] ?? "");
    for (const tag of ["[email]", "[phone]", "[card]", "[employee]", "[redacted]", "Bearer [credential]", "[jwt]"]) {
      expect(args).toContain(tag);
    }
    expect(args).toContain(ORDINARY);
    // Nested string leaves are masked, the structure stays.
    expect(args).toContain('"contact"');
    expect(tool?.attributes["nightporter.content.withheld"]).toBeUndefined();
  });

  it("withholds the content of a run started by an untrusted event, unless TELEMETRY_CAPTURE_UNTRUSTED is on", async () => {
    const payload = { text: `${UNTRUSTED_WORD} from ${PERSONAL.email}` };
    await runEvent(privacyConfig(), payload, { source: "webhook", brain: personalBrain() });
    let spans = spansAt("/lf");
    let text = allAttributeText(spans);
    expect(text).not.toContain(UNTRUSTED_WORD);
    expect(text).not.toContain(ORDINARY);
    expect(text).toContain("[withheld: untrusted content,");
    const root = spans.find(
      (item) => item.attributes["gen_ai.operation.name"] === "invoke_agent" && !item.parentSpanId,
    );
    expect(root?.attributes["nightporter.content.withheld"]).toBe("untrusted_session");
    const chat = spans.find((item) => item.attributes["gen_ai.operation.name"] === "chat");
    const output = String(chat?.attributes["gen_ai.output.messages"] ?? "");
    // Structure stays: the role, the tool name and the call id.
    expect(output).toContain('"role":"assistant"');
    expect(output).toContain('"name":"notify_user"');
    expect(output).toContain('"id":"call-p"');
    const tool = spans.find((item) => item.attributes["gen_ai.tool.name"] === "notify_user");
    expect(String(tool?.attributes["gen_ai.tool.call.arguments"])).toMatch(
      /^\[withheld: untrusted content, \d+ chars\]$/,
    );

    await runtime?.close();
    runtime = undefined;
    received.length = 0;
    await runEvent(privacyConfig({ telemetryCaptureUntrusted: true }), payload, {
      source: "webhook",
      brain: personalBrain(),
    });
    spans = spansAt("/lf");
    text = allAttributeText(spans);
    expect(text).toContain(UNTRUSTED_WORD);
    expect(text).not.toContain(PERSONAL.email);
    expect(text).not.toContain("[withheld");
  });

  it("withholds a web_fetch result and everything after it in a trusted run", async () => {
    let turn = 0;
    const brain: Brain = {
      async complete(): Promise<BrainOutput> {
        turn += 1;
        if (turn === 1) {
          return {
            type: "tool_calls",
            toolCalls: [{ id: "w1", name: "web_fetch", arguments: { url: `${base}/page` } }],
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        }
        return { type: "message", content: `The page says ${PAGE_WORD}`, usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    const current = await runEvent(privacyConfig(), { text: "read the page" }, { source: "cli", brain });
    const tainted = current.db
      .query<{ c: number }, []>("SELECT COUNT(*) AS c FROM sessions WHERE tainted = 1")
      .get()?.c;
    expect(tainted).toBe(1);
    const spans = spansAt("/lf");
    expect(allAttributeText(spans)).not.toContain(PAGE_WORD);
    const fetch = spans.find((item) => item.attributes["gen_ai.tool.name"] === "web_fetch");
    expect(fetch?.attributes["nightporter.content.withheld"]).toBe("untrusted_session");
    expect(String(fetch?.attributes["gen_ai.tool.call.result"])).toMatch(
      /^\[withheld: untrusted content, \d+ chars\]$/,
    );
    // The arguments were recorded while the run was still trusted.
    expect(String(fetch?.attributes["gen_ai.tool.call.arguments"])).toContain("/page");
    const chats = spans.filter((item) => item.attributes["gen_ai.operation.name"] === "chat");
    expect(chats.length).toBe(2);
    expect(String(chats[1]?.attributes["gen_ai.input.messages"])).toContain("[withheld: untrusted content,");
  });

  it("keeps personal data out of span names, session ids, events and error text", async () => {
    const brain: Brain = {
      async complete(): Promise<BrainOutput> {
        throw new Error(`provider rejected the prompt for carol@example.net ${OPERATOR_SECRET}`);
      },
    };
    const sessionKey = "email:dave@example.com";
    await runEvent(privacyConfig(), { text: "hi" }, { source: "chat", brain, sessionKey });
    let spans = spansAt("/lf");
    let text = allAttributeText(spans);
    expect(text).not.toContain("dave@example.com");
    expect(text).not.toContain("carol@example.net");
    expect(text).not.toContain(OPERATOR_SECRET);
    const root = spans.find(
      (item) => item.attributes["gen_ai.operation.name"] === "invoke_agent" && !item.parentSpanId,
    );
    const session = String(root?.attributes["langfuse.session.id"]);
    expect(session).toMatch(/^email:\[email:[0-9a-f]{8}\]$/);
    // Stable, so Langfuse still groups the session's runs.
    expect(
      spans.every(
        (item) =>
          item.attributes["langfuse.session.id"] === undefined || item.attributes["langfuse.session.id"] === session,
      ),
    ).toBe(true);
    expect(root?.statusCode).toBe(2);

    // A model-invented tool name is model output too.
    await runtime?.close();
    runtime = undefined;
    received.length = 0;
    let turn = 0;
    const inventive: Brain = {
      async complete(): Promise<BrainOutput> {
        turn += 1;
        if (turn === 1) {
          return {
            type: "tool_calls",
            toolCalls: [{ id: "x1", name: "send_to_erin@example.com", arguments: {} }],
            usage: { inputTokens: 1, outputTokens: 1 },
          };
        }
        return { type: "message", content: "", usage: { inputTokens: 1, outputTokens: 1 } };
      },
    };
    await runEvent(privacyConfig(), { text: "hi" }, { source: "chat", brain: inventive });
    spans = spansAt("/lf");
    text = allAttributeText(spans);
    expect(text).not.toContain("erin@example.com");
    expect(spans.some((item) => /^execute_tool \[email:[0-9a-f]{8}\]$/.test(item.name))).toBe(true);
  });

  it("withholds error text in an untrusted run, other than the runtime's own fixed phrases", async () => {
    const brain: Brain = {
      async complete(): Promise<BrainOutput> {
        throw new Error(`model echoed ${UNTRUSTED_WORD} from the page`);
      },
    };
    await runEvent(privacyConfig(), { text: "hi" }, { source: "webhook", brain });
    const spans = spansAt("/lf");
    expect(allAttributeText(spans)).not.toContain(UNTRUSTED_WORD);
    const root = spans.find(
      (item) => item.attributes["gen_ai.operation.name"] === "invoke_agent" && !item.parentSpanId,
    );
    expect(String(root?.attributes["langfuse.observation.status_message"])).toMatch(/^\[withheld: untrusted content/);
    expect(root?.attributes["error.type"]).toBe("run_error");
  });
});

describe("telemetry content gate", () => {
  it("withholds a wrapped tool response on its own, even in a trusted run", async () => {
    const current = createRuntime({ config: privacyConfig(), deliver: async () => {} });
    runtime = current;
    await span("invoke_agent unit", { root: true }, async (root) => {
      root.trackTaint({ value: false });
      await span("execute_tool mcp__x__read", {}, async (tool) => {
        tool.content("gen_ai.tool.call.result", wrapUntrusted(`${UNTRUSTED_WORD} ${PERSONAL.email}`));
      });
      await span("chat unit", {}, async (chat) => {
        chat.content("gen_ai.input.messages", [
          { role: "user", parts: [{ type: "text", content: "trusted question" }] },
          { role: "tool", parts: [{ type: "tool_call_response", id: "t1", response: wrapUntrusted(UNTRUSTED_WORD) }] },
        ]);
      });
    });
    await flushTelemetry(5_000);
    const spans = spansAt("/lf");
    expect(allAttributeText(spans)).not.toContain(UNTRUSTED_WORD);
    const tool = spans.find((item) => item.name === "execute_tool mcp__x__read");
    expect(tool?.attributes["nightporter.content.withheld"]).toBe("untrusted_source");
    const chat = spans.find((item) => item.name === "chat unit");
    const input = String(chat?.attributes["gen_ai.input.messages"]);
    expect(input).toContain("trusted question");
    expect(input).toContain('"type":"tool_call_response"');
    expect(input).toContain('"id":"t1"');
    expect(chat?.attributes["nightporter.content.withheld"]).toBe("untrusted_source");
  });

  it("redacts known secret values before masking, so a secret shaped like an address is still [redacted]", async () => {
    const secret = "operator.secret.value@example.com";
    const current = createRuntime({ config: privacyConfig({ approvalSecret: secret }), deliver: async () => {} });
    runtime = current;
    await span("invoke_agent unit", { root: true }, async (root) => {
      root.content("langfuse.observation.input", `use ${secret} and reply to zoe@example.com`);
    });
    await flushTelemetry(5_000);
    const input = String(
      spansAt("/lf").find((item) => item.name === "invoke_agent unit")?.attributes["langfuse.observation.input"],
    );
    expect(input).toBe("use [redacted] and reply to [email]");
  });

  it("reports invalid redaction patterns without failing", () => {
    const patterns = path.join(dataDir, "bad-patterns.txt");
    writeFileSync(patterns, "ok=foo\n[unclosed\n(a+)+\n.*\n");
    const status = telemetryStatus(
      loadConfig({ dataDir, approvalSecret: OPERATOR_SECRET, telemetryRedactPatternsFile: patterns }),
    );
    expect(status.redactPatterns.count).toBe(1);
    expect(status.redactPatterns.errors.length).toBe(3);
  });
});

describe("telemetry cost attributes", () => {
  it("puts the answering model and its price on the span after a fallback", async () => {
    const failing: Brain = {
      label: { provider: "anthropic", model: "claude-sonnet-5-5" },
      async complete() {
        throw new Error("down");
      },
    };
    const answering: Brain = {
      label: { provider: "openai", model: "gpt-5.5" },
      async complete(): Promise<BrainOutput> {
        return {
          type: "message",
          content: "",
          usage: { inputTokens: 1000, outputTokens: 100 },
          provider: "openai",
          model: "gpt-5.5",
        };
      },
    };
    await runEvent(privacyConfig(), { text: "hi" }, { source: "chat", brain: withFallback([failing, answering]) });
    const spans = spansAt("/lf");
    const chat = spans.find((item) => item.attributes["gen_ai.operation.name"] === "chat");
    expect(chat?.attributes["gen_ai.request.model"]).toBe("claude-sonnet-5-5");
    expect(chat?.attributes["gen_ai.response.model"]).toBe("gpt-5.5");
    expect(chat?.attributes["nightporter.fallback"]).toBe(true);
    expect(chat?.attributes["nightporter.price.source"]).toBe("builtin");
    expect(String(chat?.attributes["langfuse.observation.cost_details"])).toBe(JSON.stringify({ total: 0.008 }));
    const root = spans.find(
      (item) => item.attributes["gen_ai.operation.name"] === "invoke_agent" && !item.parentSpanId,
    );
    expect(root?.attributes["nightporter.cost.estimated_usd"]).toBeCloseTo(0.008, 6);
  });
});
