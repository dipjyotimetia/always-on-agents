/* eslint-disable bun:test/no-standalone-expect -- the fake checks what it is sent */
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createBrainResolver, currentBrain } from "../src/agent/brains/factory.js";
import { resolveBrainKind } from "../src/agent/brains/label.js";
import { createOpenRouterBrain } from "../src/agent/brains/openrouter.js";
import { openRouterKey, openRouterSignedIn } from "../src/agent/brains/openrouter-auth.js";
import { ModelSignIns } from "../src/agent/brains/sign-ins.js";
import { tracedComplete } from "../src/agent/traced.js";
import { signInWithOpenRouter } from "../src/cli/openrouter.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { chooseModel, dropModelChoice } from "../src/core/model-choice.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { createIngressServer } from "../src/http/server.js";
import type { DashboardSnapshot, ModelProvidersResponse } from "../src/http/ui/types.js";
import { insertEvent } from "../src/inbox/store.js";
import { checkProvider, listModels } from "../src/ops/provider-check.js";
import { failureKind } from "../src/util/failures.js";
import { parseJsonObject } from "../src/util/json.js";

const SECRET = "test-operator-secret-0123456789";
let root: string;
let runtime: Runtime;
let config: Config;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-openrouter-"));
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "openrouter",
      openrouterApiKey: "",
      openrouterModel: "anthropic/claude-sonnet-5.5",
      sandbox: "none",
      browser: false,
      approvalSecret: SECRET,
    },
  });
  ({ config } = runtime);
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

/** OpenRouter as its docs describe it. A code is good once, for the verifier behind the challenge. */
class FakeOpenRouter {
  code = "code-1";
  challenge = "";
  bodies: Record<string, unknown>[] = [];
  replies: unknown[] = [];

  readonly visit = (address: string): Promise<string> => {
    const url = new URL(address);
    expect(url.origin + url.pathname).toBe("https://openrouter.ai/auth");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.has("callback_url")).toBe(false);
    this.challenge = url.searchParams.get("code_challenge") ?? "";
    return Promise.resolve(` ${this.code}\n`);
  };

  readonly fetch = (address: string, init: RequestInit): Promise<Response> => {
    const body = parseJsonObject(typeof init.body === "string" ? init.body : "{}");
    const { pathname } = new URL(address);
    if (pathname === "/api/v1/auth/keys") {
      const { code, code_verifier: verifier } = body;
      const proof = createHash("sha256")
        .update(typeof verifier === "string" ? verifier : "")
        .digest("base64url");
      if (code !== this.code || proof !== this.challenge)
        return Promise.resolve(Response.json({ error: { code: 403, message: "Invalid code" } }, { status: 403 }));
      this.code = "used";
      return Promise.resolve(Response.json({ key: "sk-or-v1-mine" }));
    }
    if (new Headers(init.headers).get("authorization") !== "Bearer sk-or-v1-mine")
      return Promise.resolve(Response.json({ error: { code: 401 } }, { status: 401 }));
    if (pathname === "/api/v1/key") return Promise.resolve(Response.json({ data: { label: "mine" } }));
    if (pathname === "/api/v1/models") {
      expect(address).toContain("supported_parameters=tools");
      return Promise.resolve(Response.json({ data: [{ id: "anthropic/claude-sonnet-5.5", name: "Sonnet" }] }));
    }
    expect(pathname).toBe("/api/v1/chat/completions");
    this.bodies.push(body);
    return Promise.resolve(Response.json(this.replies.shift()));
  };
}

const signIn = (router: FakeOpenRouter) => signInWithOpenRouter(config, { fetcher: router.fetch, code: router.visit });

describe("OpenRouter sign-in", () => {
  it("trades the code for a key, once, and keeps it private", async () => {
    const router = new FakeOpenRouter();
    await signIn(router);
    expect(statSync(config.openrouterAuthPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(config.openrouterAuthPath, "utf8")).not.toContain("sk-or-v1-mine");
    expect(openRouterKey({ ...config, openrouterApiKey: undefined })).toBe("sk-or-v1-mine");
    await expect(
      signInWithOpenRouter(config, {
        fetcher: router.fetch,
        code: async (url) => {
          await router.visit(url);
          return "code-1";
        },
      }),
    ).rejects.toThrow("start the sign-in again");
  });

  it("checks the key and the model", async () => {
    const router = new FakeOpenRouter();
    expect(await checkProvider(config, "openrouter", router.fetch)).toMatchObject({ ok: false, reason: "key" });
    await signIn(router);
    expect(await checkProvider(config, "openrouter", router.fetch)).toMatchObject({ ok: true });
    const variant = { ...config, openrouterModel: "anthropic/claude-sonnet-5.5:nitro" };
    expect(await checkProvider(variant, "openrouter", router.fetch)).toMatchObject({ ok: true });
    const wrong = { ...config, openrouterModel: "nobody/nothing" };
    expect(await checkProvider(wrong, "openrouter", router.fetch)).toMatchObject({ ok: false, reason: "model" });
    const key = { ...config, openrouterApiKey: "sk-or-other" };
    expect(await checkProvider(key, "openrouter", router.fetch)).toMatchObject({ ok: false, reason: "key" });
  });
});

describe("listing models", () => {
  it("shows the chat models of a provider paid by key", async () => {
    const seen: string[] = [];
    const answer = (body: unknown) => (url: string) => {
      seen.push(url);
      return Promise.resolve(Response.json(body));
    };
    const openai = answer({ data: [{ id: "gpt-5.5" }, { id: "text-embedding-3-small" }] });
    expect(await listModels(config, "openai", openai)).toEqual([{ id: "gpt-5.5", name: "gpt-5.5" }]);
    const gemini = answer({
      models: [{ name: "models/gemini-3.8-flash", displayName: "Flash" }, { name: "models/x" }],
    });
    expect(await listModels(config, "gemini", gemini)).toEqual([{ id: "gemini-3.8-flash", name: "Flash" }]);
    expect(seen).toEqual([
      "https://api.openai.com/v1/models",
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000",
    ]);
  });
});

describe("OpenRouter brain", () => {
  const input = { cacheableSystemPrefix: "rules", messages: [{ role: "user" as const, content: "hi" }], tools: [] };

  it("marks the prefix for caching and takes the cost that OpenRouter reports", async () => {
    const router = new FakeOpenRouter();
    await signIn(router);
    const brain = createOpenRouterBrain(config, "anthropic/claude-sonnet-5.5", router.fetch);
    const usage = { prompt_tokens: 9, completion_tokens: 2, cost: 0.25 };
    const choices = [{ message: { content: "hello" }, finish_reason: "stop" }];
    router.replies.push(
      { choices, usage },
      { choices, usage: { ...usage, is_byok: true, cost_details: { upstream_inference_cost: 1 } } },
    );
    const { usage: spent } = await tracedComplete(brain, input, { config, agent: "main", purpose: "turn" });
    expect(spent).toMatchObject({ inputTokens: 9, outputTokens: 2, costUsd: 0.25 });
    expect(router.bodies[0]?.["messages"]).toEqual([
      { role: "system", content: [{ type: "text", text: "rules", cache_control: { type: "ephemeral", ttl: "1h" } }] },
      { role: "user", content: "hi" },
    ]);
    // The end of the conversation, which OpenRouter marks itself.
    expect(router.bodies[0]).toMatchObject({
      cache_control: { type: "ephemeral", ttl: "1h" },
      prompt_cache_key: "nightporter",
    });
    expect((await brain.complete(input)).usage?.costUsd).toBe(1.25);
  });

  it("sees a failure inside a reply with status 200", async () => {
    const router = new FakeOpenRouter();
    await signIn(router);
    const brain = createOpenRouterBrain(config, "openai/gpt-5.5", router.fetch);
    router.replies.push(
      { error: { code: 502, message: "provider down" } },
      { choices: [{ message: { content: "ha" }, error: { code: 400, message: "too long" } }] },
      {},
    );
    const failures: string[] = [];
    for (const _ of [1, 2, 3])
      failures.push(
        await brain.complete(input).then(
          () => "none",
          (error: unknown) => failureKind(error),
        ),
      );
    expect(failures).toEqual(["outage", "error", "outage"]);
  });

  it("says what the provider behind OpenRouter answered, inside a reply and with a status of its own", async () => {
    const router = new FakeOpenRouter();
    await signIn(router);
    const error = {
      code: 400,
      message: "Provider returned error",
      metadata: { provider_name: "DeepSeek", raw: JSON.stringify({ error: { message: "Tool name is too long" } }) },
    };
    const told = "Provider returned error (DeepSeek: Tool name is too long)";
    router.replies.push({ error });
    await expect(createOpenRouterBrain(config, "a/b", router.fetch).complete(input)).rejects.toThrow(told);
    const refuse = () => Promise.resolve(Response.json({ error }, { status: 400 }));
    await expect(createOpenRouterBrain(config, "a/b", refuse).complete(input)).rejects.toThrow(told);
  });
});

describe("signing in while the agent runs", () => {
  // CI sets BRAIN=mock, and these tests read the settings the way a new process does.
  const brain = process.env["BRAIN"];
  beforeEach(() => {
    delete process.env["BRAIN"];
  });
  afterEach(() => {
    if (brain !== undefined) process.env["BRAIN"] = brain;
  });

  it("lets work wait until the operator has signed in", async () => {
    expect(resolveBrainKind(config)).toBe("openrouter");
    insertEvent(runtime.db, { source: "operator", sourceId: "1", payload: { text: "hi" } });
    await runtime.runOnce();
    const row = runtime.db.query<{ status: string; last_error: string | null }, []>("SELECT * FROM events").get();
    expect(row?.status).toBe("pending");
  });

  it("passes over a fallback until it is signed in to", async () => {
    const brainFor = createBrainResolver({ ...config, brain: "mock", brainFallback: ["openrouter"] });
    const before = brainFor();
    expect(brainFor()).not.toBe(before);
    await signIn(new FakeOpenRouter());
    const after = brainFor();
    expect(brainFor()).toBe(after);
  });

  it("switches provider and model while running, and after a restart until the settings change", async () => {
    const load = (extra: Partial<Config> = {}) =>
      loadConfig({
        dataDir: config.dataDir,
        workspaceDir: config.workspaceDir,
        geminiApiKey: "g",
        anthropicApiKey: "",
        ...extra,
      });
    const running = load();
    const { openrouterModel } = running;
    const brainFor = createBrainResolver(running);
    const main = currentBrain(brainFor);
    expect(main.label).toEqual({ provider: "gemini", model: running.geminiModel });

    chooseModel(running, { provider: "openrouter", access: "sign-in", engine: "native", model: "openai/gpt-5.5" });
    expect(main.label).toEqual({ provider: "openrouter", model: "openai/gpt-5.5" });
    chooseModel(running, { provider: "gemini", access: "api-key", engine: "native", model: "gemini-x" });
    expect(running.openrouterModel).toBe(openrouterModel);

    expect(load()).toMatchObject({ brain: "gemini", geminiModel: "gemini-x" });
    // A changed setting, a lost key and a caller that names the provider all end or skip the choice.
    expect(load({ openaiModel: "other" }).geminiModel).toBe("gemini-3.8-flash");
    expect(load({ geminiApiKey: "" }).geminiModel).toBe("gemini-3.8-flash");
    expect(load({ brain: "mock" }).brain).toBe("mock");

    dropModelChoice(running);
    expect(main.label).toEqual({ provider: "gemini", model: "gemini-3.8-flash" });
    expect(load().brain).toBe("auto");
  });

  it("signs in, reports and signs out through the control API", async () => {
    const router = new FakeOpenRouter();
    const signIns = new ModelSignIns(config, { fetcher: router.fetch, port: 0 });
    const server = createIngressServer({ db: runtime.db, config, signIns });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const headers = { "x-approval-secret": SECRET, "content-type": "application/json" };
    async function ask<T>(route: string, body?: unknown): Promise<{ status: number; body: T }> {
      const response = await fetch(
        `http://127.0.0.1:${address && typeof address === "object" ? address.port : 0}/api/${route}`,
        {
          headers,
          ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
        },
      );
      return { status: response.status, body: JSON.parse(await response.text()) };
    }
    const row = async () =>
      (await ask<ModelProvidersResponse>("models")).body.providers.find((item) => item.id === "openrouter");
    try {
      expect((await ask<DashboardSnapshot>("dashboard")).body.signInTo).toBe("OpenRouter");
      expect((await ask("models/openrouter/finish", { answer: "x" })).status).toBe(400);
      expect((await ask("models/gemini/sign-in", {})).status).toBe(400);

      await ask("models/openrouter/sign-in", {});
      await router.visit((await row())?.signIn?.pending?.url ?? "");
      const refused = await ask<{ error: string }>("models/openrouter/finish", { answer: "wrong" });
      expect(refused).toMatchObject({ status: 400, body: { error: expect.stringContaining("did not accept") } });
      expect(await row()).toMatchObject({ signIn: { pending: null, problem: expect.stringContaining("did not") } });

      await ask("models/openrouter/sign-in", {});
      await router.visit((await row())?.signIn?.pending?.url ?? "");
      expect((await ask("models/openrouter/finish", { answer: " code-1 " })).status).toBe(200);
      expect(await row()).toMatchObject({ inUse: true, signIn: { signedIn: true, pending: null, problem: null } });
      expect(JSON.stringify(await row())).not.toContain("sk-or");
      expect((await ask<DashboardSnapshot>("dashboard")).body.signInTo).toBeNull();
      expect((await ask<{ models: unknown[] }>("models/openrouter/offered?access=sign-in")).body.models).toHaveLength(
        1,
      );

      const use = (id: string, body: unknown) =>
        ask<{ ok: boolean; chosen: boolean; error?: string }>(`models/${id}/use`, body);
      expect((await use("gemini", { access: "api-key", engine: "native", model: "x" })).status).toBe(409);
      expect((await use("openrouter", { access: "sign-in", engine: "native", model: "no/model" })).body).toMatchObject({
        ok: false,
      });
      expect((await row())?.model).toBe("anthropic/claude-sonnet-5.5");
      const forced = await use("openrouter", {
        access: "sign-in",
        engine: "native",
        model: "no/model",
        unchecked: true,
      });
      expect(forced.body).toMatchObject({ ok: true, chosen: true });
      expect((await ask<DashboardSnapshot>("dashboard")).body.model).toBe("no/model");
      expect((await ask<{ chosen: boolean }>("models/reset", {})).body.chosen).toBe(false);
      expect((await row())?.model).toBe("anthropic/claude-sonnet-5.5");

      await ask("models/openrouter/sign-out", {});
      expect(openRouterSignedIn(config)).toBe(false);
      expect(existsSync(config.openrouterAuthPath)).toBe(false);
      const actions = runtime.db.query<{ action: string }, []>("SELECT action FROM audit_log ORDER BY id").all();
      expect(actions.map((item) => item.action)).toEqual([
        "model.sign_in",
        "model.use",
        "model.reset",
        "model.sign_out",
      ]);
    } finally {
      signIns.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
