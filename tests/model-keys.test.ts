import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createBrainResolver, currentBrain } from "../src/agent/brains/factory.js";
import { createMockBrain } from "../src/agent/brains/mock.js";
import { ModelSignIns } from "../src/agent/brains/sign-ins.js";
import { runAgent } from "../src/agent/loop.js";
import { runSdkAgent } from "../src/agent/sdk-engine.js";
import { sdkEnv } from "../src/agent/sdk/process.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { chooseModel } from "../src/core/model-choice.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { forgetReplacedKeys, storeKey } from "../src/core/stored-keys.js";
import { createIngressServer } from "../src/http/server.js";
import type { ModelProvidersResponse, SaveModelKeyResponse } from "../src/http/ui/types.js";
import { insertEvent, markEventsFailed } from "../src/inbox/store.js";
import { configureTelemetry } from "../src/ops/telemetry/state.js";
import { spanSync } from "../src/ops/telemetry/spans.js";

const SECRET = "test-operator-secret-0123456789";
const NAMES = [
  "BRAIN",
  "ENGINE",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
];

let root: string;
let runtime: Runtime;
const saved = new Map<string, string | undefined>();

const load = (extra: Partial<Config> = {}): Config =>
  loadConfig({
    dataDir: path.join(root, "data"),
    workspaceDir: path.join(root, "workspace"),
    sandbox: "none",
    browser: false,
    approvalSecret: SECRET,
    ...extra,
  });

beforeEach(() => {
  // These tests read the settings the way a new process does.
  for (const name of NAMES) {
    saved.set(name, process.env[name]);
    delete process.env[name];
  }
  root = mkdtempSync(path.join(tmpdir(), "nightporter-keys-"));
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      sandbox: "none",
      browser: false,
      approvalSecret: SECRET,
    },
  });
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
  for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
});

describe("entering a key while the agent runs", () => {
  let server: Server;
  let signIns: ModelSignIns;
  /** What the providers accept; anything else is refused. */
  let good: Set<string>;
  let down: boolean;

  beforeEach(async () => {
    good = new Set();
    down = false;
    signIns = new ModelSignIns(runtime.config, {
      port: 0,
      fetcher: (_url, init) => {
        if (down) return Promise.reject(new Error("offline"));
        const sent = JSON.stringify(Object.fromEntries(new Headers(init.headers)));
        return Promise.resolve(new Response("{}", { status: [...good].some((key) => sent.includes(key)) ? 200 : 401 }));
      },
    });
    server = createIngressServer({ db: runtime.db, config: runtime.config, signIns });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  });
  afterEach(async () => {
    signIns.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  async function post<T = SaveModelKeyResponse & { error?: string }>(
    route: string,
    body: unknown,
  ): Promise<{ status: number; body: T; text: string }> {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const response = await fetch(`http://127.0.0.1:${address.port}/api/models/${route}`, {
      method: "POST",
      headers: { "x-approval-secret": SECRET, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text), text };
  }
  const enter = (id: string, key: string, extra: object = {}) => post(`${id}/key`, { kind: "api-key", key, ...extra });
  const provider = (view: ModelProvidersResponse, id: string) => view.providers.find((row) => row.id === id);

  it("checks the key, uses it at once and after a restart, and never shows it", async () => {
    const { config } = runtime;
    const brain = currentBrain(createBrainResolver(config));
    expect(brain.label?.provider).toBe("mock");
    expect((await enter("gemini", "made-up-key")).body).toMatchObject({ ok: false, canForce: false });
    expect(existsSync(config.modelKeysPath)).toBe(false);

    good.add("gemini-real-key");
    const set = await enter("gemini", " gemini-real-key ");
    expect(set.body.ok).toBe(true);
    expect(set.text).not.toContain("gemini-real-key");
    expect(provider(set.body, "gemini")).toMatchObject({ inUse: true, keys: [{ kind: "api-key", from: "here" }] });
    expect(brain.label?.provider).toBe("gemini");
    expect(statSync(config.modelKeysPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(config.modelKeysPath, "utf8")).not.toContain("gemini-real-key");
    expect(load().geminiApiKey).toBe("gemini-real-key");

    const log = runtime.db.query<{ action: string; detail: string }, []>("SELECT action, detail FROM audit_log").all();
    expect(log).toEqual([{ action: "model.key_set", detail: "api-key" }]);
  });

  it("tries what waits out a failure again at once, and nothing else", async () => {
    const waiting = (sourceId: string, kind: "outage" | "error") => {
      const { event } = insertEvent(runtime.db, { source: "operator", sourceId, sessionKey: sourceId, payload: {} });
      runtime.db.query("UPDATE events SET status = 'running', attempts = 1 WHERE id = ?").run(event!.id);
      markEventsFailed(runtime.db, [event!.id], "529 Overloaded", kind);
    };
    waiting("down", "outage");
    waiting("broken", "error");
    good.add("gemini-real-key");
    await enter("gemini", "gemini-real-key");
    const due = runtime.db
      .query<{ source_id: string }, []>("SELECT source_id FROM events WHERE next_attempt_at IS NULL")
      .all();
    expect(due).toEqual([{ source_id: "down" }]);
  });

  it("does not move the agent to the provider whose key was entered", async () => {
    good.add("gemini-real-key").add("anthropic-real-key");
    await enter("gemini", "gemini-real-key");
    const { body } = await enter("anthropic", "anthropic-real-key");
    expect(provider(body, "gemini")?.inUse).toBe(true);
    expect(load().brain).toBe("gemini");
  });

  it("saves an unchecked key only when asked to", async () => {
    down = true;
    expect((await enter("openai", "openai-real-key")).body).toMatchObject({ ok: false, canForce: true });
    expect(runtime.config.openaiApiKey).toBeUndefined();
    expect((await enter("openai", "openai-real-key", { unchecked: true })).body.ok).toBe(true);
    expect(runtime.config.openaiApiKey).toBe("openai-real-key");
  });

  it("removes a key, but not the one the agent answers with", async () => {
    good.add("gemini-real-key").add("openai-real-key");
    await enter("gemini", "gemini-real-key");
    await enter("openai", "openai-real-key");
    expect((await post("gemini/key/remove", { kind: "api-key" })).status).toBe(409);
    expect((await post("openai/key/remove", { kind: "api-key" })).status).toBe(200);
    expect((await post("openai/key/remove", { kind: "api-key" })).status).toBe(409);
    expect(load()).toMatchObject({ geminiApiKey: "gemini-real-key", openaiApiKey: undefined });
  });

  it("tells Claude's two kinds of key apart", async () => {
    expect((await enter("anthropic", "sk-ant-oat01-token")).status).toBe(400);
    expect((await post("anthropic/key", { kind: "plan", key: "sk-ant-api03-key" })).status).toBe(400);
    expect((await post("openai/key", { kind: "plan", key: "whatever-token" })).status).toBe(400);
    expect((await enter("openai", "two words here")).status).toBe(400);
  });

  it("moves to the Claude Agent SDK and back without a restart", async () => {
    const { config } = runtime;
    good.add("gemini-real-key");
    await enter("gemini", "gemini-real-key");
    const token = await post("anthropic/key", { kind: "plan", key: "sk-ant-oat01-token" });
    expect(provider(token.body, "anthropic")).toMatchObject({
      inUse: false,
      access: "plan",
      ways: [{ access: "plan", engine: "claude-agent-sdk" }],
    });
    const plan = { access: "plan", engine: "claude-agent-sdk", model: "claude-opus-5-6" };
    expect((await post("anthropic/use", { ...plan, engine: "native" })).status).toBe(409);
    expect((await post("anthropic/use", plan)).body).toMatchObject({ ok: true, engine: "claude-agent-sdk" });
    expect(sdkEnv(config, root)["CLAUDE_CODE_OAUTH_TOKEN"]).toBe("sk-ant-oat01-token");
    expect(load()).toMatchObject({ engine: "claude-agent-sdk", anthropicModel: "claude-opus-5-6" });
    expect((await post("anthropic/key/remove", { kind: "plan" })).status).toBe(409);

    const back = await post("gemini/use", { access: "api-key", engine: "native", model: "gemini-x" });
    expect(back.body).toMatchObject({ ok: true, engine: "native" });
    expect(load()).toMatchObject({ engine: "native", brain: "gemini", geminiModel: "gemini-x" });
  });

  it("refuses the Agent SDK where it could not start", async () => {
    const plan = { access: "plan", engine: "claude-agent-sdk", model: "claude-opus-5-6" };
    storeKey(runtime.config, "claudeOauthToken", "sk-ant-oat01-token");
    runtime.config.anthropicBaseUrl = "https://gateway.example";
    expect((await post("anthropic/use", plan)).body.error).toContain("works only with");
    runtime.config.anthropicBaseUrl = "https://api.anthropic.com";
    runtime.config.sandbox = "docker";
    expect((await post("anthropic/use", plan)).status).toBe(409);
    expect(runtime.config.engine).toBe("native");
  });
});

describe("a stored key and the settings", () => {
  it("gives way to a setting that changed later", () => {
    storeKey(load({ openaiApiKey: "from-settings" }), "openaiApiKey", "entered-here");
    expect(load({ openaiApiKey: "from-settings" }).openaiApiKey).toBe("entered-here");
    expect(load({ openaiApiKey: "a-newer-setting" }).openaiApiKey).toBe("a-newer-setting");
    expect(readFileSync(runtime.config.modelKeysPath, "utf8")).not.toContain("from-settings");
    expect(forgetReplacedKeys(runtime.config, ["OPENAI_API_KEY_FILE"])).toBe(true);
    expect(existsSync(runtime.config.modelKeysPath)).toBe(false);
  });

  it("is masked in telemetry from the moment it is entered", async () => {
    let sent = "";
    const receiver = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => {
        sent += await request.text();
        return Response.json({});
      },
    });
    const config = load({
      otelTracesEndpoint: `http://127.0.0.1:${receiver.port}/v1/traces`,
      otelMetricsEndpoint: undefined,
      otelCaptureContent: true,
    });
    const telemetry = configureTelemetry(config);
    try {
      storeKey(config, "openaiApiKey", "plain-looking-value");
      spanSync("test", {}, (span) => span.content("nightporter.note", "it is plain-looking-value"));
    } finally {
      await telemetry.shutdown();
      await receiver.stop(true);
    }
    expect(sent).toContain("[redacted]");
    expect(sent).not.toContain("plain-looking-value");
  });
});

describe("one conversation on both engines", () => {
  /** Only the fields the engine reads; the SDK's own types ask for many more. */
  const sdk = (fields: object): SDKMessage =>
    // eslint-disable-next-line unicorn/prefer-structured-clone -- the result is untyped on purpose
    JSON.parse(JSON.stringify(fields));

  it("tells each engine what was said on the other", async () => {
    const { db, config } = runtime;
    const brain = createMockBrain();
    const event = (id: string, text: string) => {
      insertEvent(db, { source: "operator", sourceId: id, sessionKey: "s", payload: { text } });
      return db
        .query<Parameters<typeof runAgent>[0]["events"][number], [string]>("SELECT * FROM events WHERE source_id = ?")
        .all(id);
    };
    const base = { db, config, brain, inboxId: "default", sessionKey: "s" };
    const prompts: { prompt: string; resume: string | undefined }[] = [];
    const queryImpl = async function* ({ prompt, options }: { prompt: string; options: Options }) {
      prompts.push({ prompt, resume: options.resume });
      const usage = { input_tokens: 1, output_tokens: 1 };
      yield sdk({
        type: "result",
        subtype: "success",
        session_id: "sdk-1",
        result: "the ladder is green",
        num_turns: 1,
        total_cost_usd: 0,
        usage,
        modelUsage: {},
      });
    };

    await runAgent({ ...base, events: event("1", "remember the bicycle") });
    await runSdkAgent({ ...base, events: event("2", "and the ladder"), queryImpl });
    await runSdkAgent({ ...base, events: event("3", "anything else"), queryImpl });
    expect(prompts[0]?.prompt).toContain("remember the bicycle");
    expect(prompts[1]?.resume).toBe("sdk-1");
    expect(prompts[1]?.prompt).not.toContain("remember the bicycle");

    let seen = "";
    await runAgent({
      ...base,
      events: event("4", "what colour"),
      brain: {
        complete: ({ messages }) => {
          seen = JSON.stringify(messages);
          return Promise.resolve({ type: "message", content: "green" });
        },
      },
    });
    expect(seen).toContain("remember the bicycle");
    expect(seen).toContain("the ladder is green");

    await runSdkAgent({ ...base, events: event("5", "thanks"), queryImpl });
    expect(prompts[2]?.resume).toBeUndefined();
    expect(prompts[2]?.prompt).toContain("what colour");
  });

  it("asks for the engine at each run", async () => {
    // Without a key the SDK engine is not offered, so the choice at the next start is dropped too.
    chooseModel(runtime.config, { provider: "anthropic", access: "plan", engine: "claude-agent-sdk", model: "m" });
    expect(runtime.config.engine).toBe("claude-agent-sdk");
    expect(load().engine).toBe("native");
  });
});
