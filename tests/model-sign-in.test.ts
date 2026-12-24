/* eslint-disable @typescript-eslint/no-unsafe-type-assertion, bun:test/no-standalone-expect -- the fakes send only what is read, and check what they are sent */
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { chatGptAccount, chatGptModels, chatGptSignOut, chatGptToken } from "../src/agent/brains/chatgpt-auth.js";
import { createChatGptBrain } from "../src/agent/brains/chatgpt.js";
import { createBrain } from "../src/agent/brains/factory.js";
import { resolveBrainKind } from "../src/agent/brains/label.js";
import { ModelSignIns } from "../src/agent/brains/sign-ins.js";
import { runSdkAgent } from "../src/agent/sdk-engine.js";
import { sdkEnv, sdkMcpServer } from "../src/agent/sdk/process.js";
import type { BrainInput } from "../src/agent/types.js";
import { signInWithChatGpt } from "../src/cli/chatgpt.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { readSealedFile, writeSealedFile } from "../src/core/sealed-file.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { insertEvent } from "../src/inbox/store.js";
import { checkProvider } from "../src/ops/provider-check.js";
import { failureKind } from "../src/util/failures.js";

let root: string;
let config: Config;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-signin-"));
  config = loadConfig({
    dataDir: path.join(root, "data"),
    workspaceDir: path.join(root, "workspace"),
    brain: "openai",
    openaiAuth: "chatgpt",
    openaiModel: "gpt-6.2-sol",
    anthropicApiKey: "",
    openaiApiKey: "sk-must-not-be-used",
  });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const PLAN = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** OpenAI as its docs describe it: single-use refresh tokens, signed identity, streamed replies. */
class FakeOpenAi {
  subject = "user-1";
  scope = PLAN;
  signer = keys.privateKey;
  nonce: string | undefined;
  refresh = "";
  access = "";
  refreshes = 0;
  revoked: string[] = [];
  forms: URLSearchParams[] = [];
  bodies: Array<Record<string, unknown>> = [];
  replies: Array<() => Response> = [];
  authorize = new URLSearchParams();
  tokenStatus = 200;

  /** What the browser does: go to the address, allow it, and return to the loopback listener. */
  readonly browse = (address: string) => {
    const url = new URL(address);
    expect(url.origin + url.pathname).toBe("https://auth.openai.com/api/accounts/authorize");
    this.authorize = url.searchParams;
    this.nonce ??= url.searchParams.get("nonce") ?? "";
    const back = new URL(url.searchParams.get("redirect_uri") ?? "");
    expect(back.hostname).toBe("127.0.0.1");
    const first = url.searchParams.get("client_id") === "dynamic_agent_client";
    back.search = new URLSearchParams({
      code: "code-1",
      state: url.searchParams.get("state") ?? "",
      ...(first ? { client_id: "oaiapp_1" } : {}),
    }).toString();
    const stranger = new URL(back);
    stranger.searchParams.set("state", "wrong");
    void fetch(stranger).then((response) => {
      expect(response.status).toBe(404);
      return fetch(back);
    });
  };

  issue(status = this.tokenStatus): Response {
    if (status !== 200) return Response.json({}, { status });
    this.access = `access-${this.refreshes}`;
    this.refresh = `refresh-${this.refreshes}`;
    const payload = `${b64({ alg: "RS256", kid: "k1" })}.${b64({
      iss: "https://auth.openai.com",
      aud: "oaiapp_1",
      sub: this.subject,
      email: "me@example.com",
      nonce: this.nonce,
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}`;
    return Response.json({
      access_token: this.access,
      refresh_token: this.refresh,
      id_token: `${payload}.${sign("sha256", Buffer.from(payload), this.signer).toString("base64url")}`,
      expires_in: 3600,
      scope: this.scope,
    });
  }

  readonly fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const { headers, body } = init;
    if (url.endsWith("/openid-configuration")) {
      return Response.json({
        jwks_uri: "https://auth.openai.com/jwks",
        revocation_endpoint: "https://auth.openai.com/revoke",
      });
    }
    if (url === "https://auth.openai.com/jwks") {
      return Response.json({ keys: [{ ...keys.publicKey.export({ format: "jwk" }), kid: "k1" }] });
    }
    if (url === "https://auth.openai.com/revoke") {
      this.revoked.push(new URLSearchParams(body instanceof URLSearchParams ? body : "").get("token") ?? "");
      return new Response("");
    }
    if (url === "https://auth.openai.com/api/accounts/oauth/token") {
      const form = new URLSearchParams(body instanceof URLSearchParams ? body : "");
      this.forms.push(form);
      if (form.get("grant_type") === "authorization_code") return this.issue();
      await Bun.sleep(20);
      if (this.tokenStatus !== 200) return this.issue();
      if (form.get("refresh_token") !== this.refresh) {
        return Response.json({ error: { code: "refresh_token_reused" } }, { status: 400 });
      }
      this.refreshes++;
      return this.issue();
    }
    const bearer = new Headers(headers).get("authorization");
    if (bearer !== `Bearer ${this.access}`) return Response.json({ detail: "no" }, { status: 401 });
    if (url === "https://api.openai.com/v1/models") {
      return Response.json({
        models: [
          { slug: "gpt-6.2-sol", display_name: "Sol", visibility: "list" },
          { slug: "internal", display_name: "Internal", visibility: "hide" },
        ],
      });
    }
    expect(url).toBe("https://api.openai.com/v1/responses");
    this.bodies.push(JSON.parse(typeof body === "string" ? body : "{}"));
    return this.replies.shift()?.() ?? events({ type: "response.completed", response: { output: [] } });
  };
}

function events(...list: Array<Record<string, unknown>>): Response {
  return new Response(
    list.map((item) => `event: ${String(item["type"])}\ndata: ${JSON.stringify(item)}\n\n`).join(""),
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

const signIn = (openai: FakeOpenAi, extra: { newAccount?: boolean } = {}) =>
  signInWithChatGpt(config, { port: 0, fetcher: openai.fetch, show: openai.browse, ...extra });

type Saved = { hostId: string; account: { subject: string }; tokens?: { refresh: string; expiresAt: number } };
const saved = () => readSealedFile(config, config.chatgptAuthPath) as Saved;
function expireAccess(): void {
  const value = saved();
  value.tokens!.expiresAt = Date.now();
  writeSealedFile(config, config.chatgptAuthPath, value);
}

describe("ChatGPT sign-in", () => {
  it("registers once, checks the identity, and keeps the tokens private", async () => {
    const openai = new FakeOpenAi();
    expect(await signIn(openai)).toEqual({ signedIn: true, email: "me@example.com" });
    const [form] = openai.forms;
    const challenge = createHash("sha256")
      .update(form?.get("code_verifier") ?? "")
      .digest("base64url");
    expect(openai.authorize.get("code_challenge")).toBe(challenge);
    expect(openai.authorize.get("scope")).toBe(PLAN);
    expect(openai.authorize.get("ext_agent_host_id")).toMatch(/^urn:uuid:/);
    expect(form?.get("client_id")).toBe("oaiapp_1");
    expect(form?.get("redirect_uri")).toBe(openai.authorize.get("redirect_uri"));
    expect(statSync(config.chatgptAuthPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(config.chatgptAuthPath, "utf8")).not.toMatch(/access-0|refresh-0/);
    expect(existsSync(`${config.chatgptAuthPath}.lock`)).toBe(false);

    const { hostId } = saved();
    const again = new FakeOpenAi();
    await signIn(again);
    expect(again.authorize.get("client_id")).toBe("oaiapp_1");
    expect(again.authorize.get("agent_name_hint")).toBeNull();
    expect(saved().hostId).toBe(hostId);
  });

  it("refuses a forged identity, a replayed one, a missing permission and another account", async () => {
    const forged = new FakeOpenAi();
    forged.signer = other.privateKey;
    await expect(signIn(forged)).rejects.toThrow("signature");
    const replayed = new FakeOpenAi();
    replayed.nonce = "old";
    await expect(signIn(replayed)).rejects.toThrow("not for this sign-in");
    const narrow = new FakeOpenAi();
    narrow.scope = "openid email";
    await expect(signIn(narrow)).rejects.toThrow("did not allow");
    expect(chatGptAccount(config)).toBeUndefined();

    await signIn(new FakeOpenAi());
    const stranger = new FakeOpenAi();
    stranger.subject = "user-2";
    await expect(signIn(stranger)).rejects.toThrow("--new-account");
    expect(saved().account.subject).toBe("user-1");
    const switched = new FakeOpenAi();
    switched.subject = "user-2";
    await signIn(switched, { newAccount: true });
    expect(saved().account.subject).toBe("user-2");
  });

  it("refreshes once for calls made together, and replaces the single-use token", async () => {
    const openai = new FakeOpenAi();
    await signIn(openai);
    expireAccess();
    const tokens = await Promise.all([1, 2, 3].map(() => chatGptToken(config, openai.fetch)));
    expect(tokens).toEqual(["access-1", "access-1", "access-1"]);
    expect(openai.refreshes).toBe(1);
    expect(saved().tokens!.refresh).toBe("refresh-1");
  });

  it("takes over the lock of a crashed process", async () => {
    const openai = new FakeOpenAi();
    await signIn(openai);
    expireAccess();
    const lock = `${config.chatgptAuthPath}.lock`;
    writeFileSync(lock, "");
    utimesSync(lock, new Date(0), new Date(0));
    expect(await chatGptToken(config, openai.fetch)).toBe("access-1");
  });

  it("keeps the tokens through an outage, and asks for a sign-in when they are spent", async () => {
    const openai = new FakeOpenAi();
    await signIn(openai);
    expireAccess();
    openai.tokenStatus = 503;
    const outage = await chatGptToken(config, openai.fetch).catch((error: unknown) => error);
    expect(failureKind(outage)).toBe("outage");
    expect(chatGptAccount(config)?.signedIn).toBe(true);
    openai.tokenStatus = 200;
    openai.refresh = "used elsewhere";
    await expect(chatGptToken(config, openai.fetch)).rejects.toThrow("nightporter chatgpt login");
    expect(chatGptAccount(config)).toEqual({ signedIn: false, email: "me@example.com" });
  });

  it("signs out here and at OpenAI", async () => {
    const openai = new FakeOpenAi();
    await signIn(openai);
    expect(await chatGptSignOut(config, openai.fetch)).toBeUndefined();
    expect(openai.revoked).toEqual(["refresh-0"]);
    expect(saved().account).toBeDefined();
    expect(saved().tokens).toBeUndefined();
  });

  it("signs in from the control UI: the browser comes back by itself, or its address is pasted", async () => {
    const openai = new FakeOpenAi();
    const signIns = new ModelSignIns(config, { fetcher: openai.fetch, port: 0 });
    const state = () => signIns.list().find((item) => item.id === "openai")?.signIn;
    const done: string[] = [];
    try {
      await signIns.start("openai", { newAccount: false, done: () => done.push("browser") });
      await expect(signIns.finish("openai", "http://127.0.0.1/auth/callback?state=old")).rejects.toThrow(
        "not the address",
      );
      openai.browse(state()?.pending?.url ?? "");
      while (state()?.pending) await Bun.sleep(5);
      expect(state()).toMatchObject({ signedIn: true, account: "me@example.com", problem: null });

      expect(await signIns.signOut("openai")).toBeNull();
      expect(state()).toMatchObject({ signedIn: false, account: "me@example.com" });
      await signIns.start("openai", { newAccount: false, done: () => done.push("pasted") });
      const { searchParams } = new URL(state()?.pending?.url ?? "");
      openai.nonce = searchParams.get("nonce") ?? "";
      const back = `${searchParams.get("redirect_uri")}?code=c&state=${searchParams.get("state")}`;
      await signIns.finish("openai", back);
      expect(state()).toMatchObject({ signedIn: true, pending: null });
      expect(done).toEqual(["browser", "pasted"]);

      openai.subject = "user-2";
      await signIns.start("openai", { newAccount: false, done: () => done.push("wrong") });
      openai.nonce = undefined;
      openai.browse(state()?.pending?.url ?? "");
      while (state()?.pending) await Bun.sleep(5);
      expect(state()?.problem).toContain("another ChatGPT account");
      expect(done).toHaveLength(2);
    } finally {
      signIns.close();
    }
  });

  it("checks the plan's own model list, without the API key", async () => {
    const openai = new FakeOpenAi();
    expect(await checkProvider(config, "openai", openai.fetch)).toMatchObject({ ok: false, reason: "key" });
    await signIn(openai);
    expect(await chatGptModels(config, openai.fetch)).toEqual([{ id: "gpt-6.2-sol", name: "Sol" }]);
    expect(await checkProvider(config, "openai", openai.fetch)).toEqual({ ok: true, model: "gpt-6.2-sol" });
    const wrong = { ...config, openaiModel: "gpt-5.5" };
    expect(await checkProvider(wrong, "openai", openai.fetch)).toMatchObject({ ok: false, reason: "model" });
  });
});

describe("ChatGPT plan brain", () => {
  const input: BrainInput = {
    cacheableSystemPrefix: "rules",
    messages: [
      { role: "system", content: "memory" },
      { role: "user", content: "hello" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read_memory", arguments: { path: "a" } }] },
      { role: "tool", toolCallId: "c1", content: "file" },
    ],
    tools: [{ name: "notify_user", description: "tell", inputSchema: { type: "object", properties: {} } }],
  };
  const completed = (extra: Record<string, unknown> = {}) => ({
    type: "response.completed",
    response: {
      output: [],
      usage: { input_tokens: 9, output_tokens: 2, input_tokens_details: { cached_tokens: 4 } },
      ...extra,
    },
  });
  const said = (text: string) => ({
    type: "response.output_item.done",
    item: { type: "message", role: "assistant", content: [{ type: "output_text", text }] },
  });

  async function ready() {
    const openai = new FakeOpenAi();
    await signIn(openai);
    const brain = createChatGptBrain({
      auth: config,
      model: "gpt-6.2-sol",
      fetcher: openai.fetch,
    });
    return { openai, brain };
  }

  it("sends only what the plan's route takes, and reads tool calls back", async () => {
    const { openai, brain } = await ready();
    openai.replies.push(() =>
      events(
        said("one moment"),
        {
          type: "response.output_item.done",
          item: { type: "function_call", call_id: "c2", name: "notify_user", arguments: '{"text":"hi"}' },
        },
        completed(),
      ),
    );
    expect(await brain.complete(input)).toEqual({
      type: "tool_calls",
      content: "one moment",
      toolCalls: [{ id: "c2", name: "notify_user", arguments: { text: "hi" } }],
      usage: { inputTokens: 9, outputTokens: 2, cacheReadTokens: 4 },
    });
    const [body] = openai.bodies;
    expect(Object.keys(body ?? {}).sort()).toEqual(["input", "instructions", "model", "store", "stream", "tools"]);
    expect(body).toMatchObject({
      store: false,
      stream: true,
      instructions: "rules",
      input: [
        { role: "developer", content: "memory" },
        { role: "user", content: "hello" },
        { type: "function_call", call_id: "c1", name: "read_memory", arguments: '{"path":"a"}' },
        { type: "function_call_output", call_id: "c1", output: "file" },
      ],
    });
  });

  it("renews a refused token once and tries again", async () => {
    const { openai, brain } = await ready();
    openai.access = "revoked by OpenAI";
    openai.replies.push(() => events(said("ok"), completed()));
    expect(await brain.complete(input)).toMatchObject({ type: "message", content: "ok" });
    expect(openai.refreshes).toBe(1);
  });

  it("waits, without asking again, when the plan is used up", async () => {
    const { openai, brain } = await ready();
    const code = "subscription_sharing_usage_limit_exceeded";
    openai.replies.push(
      () => events({ type: "response.failed", response: { error: { code, message: "limit" } } }),
      () => Response.json({ error: { code, message: "limit" } }, { status: 429 }),
    );
    for (const _ of [1, 2]) {
      const error = await brain.complete(input).catch((caught: unknown) => caught);
      expect(failureKind(error)).toBe("outage");
      expect(String(error)).toContain("limit");
    }
    expect(openai.bodies).toHaveLength(2);
  });

  it("does not take a cut-off reply for a whole one", async () => {
    const { openai, brain } = await ready();
    openai.replies.push(
      () => events(said("half")),
      () =>
        events(
          {
            type: "response.output_item.done",
            item: { type: "function_call", call_id: "c", name: "x", arguments: "{" },
          },
          {
            type: "response.incomplete",
            response: { output: [], incomplete_details: { reason: "max_output_tokens" } },
          },
        ),
    );
    expect(await brain.complete(input)).toMatchObject({ type: "tool_calls", truncated: true });
    expect(openai.bodies).toHaveLength(2);
  });
});

describe("which credential pays", () => {
  it("never uses the API key in place of the plan", async () => {
    expect(resolveBrainKind({ ...config, brain: "auto" })).toBe("openai");
    // Signed out, the agent still starts: the operator signs in from its control UI.
    await expect(createBrain(config).complete({ messages: [], tools: [] })).rejects.toThrow(
      "nightporter chatgpt login",
    );
  });

  it("sends subscription credentials to their own provider only", () => {
    expect(() => loadConfig({ ...config, openaiBaseUrl: "https://gateway.example/v1" })).toThrow("OPENAI_BASE_URL");
    const claude = {
      ...config,
      brain: "auto",
      engine: "claude-agent-sdk",
      claudeOauthToken: "sk-ant-oat01-x",
    } as const;
    expect(resolveBrainKind(loadConfig(claude))).toBe("anthropic");
    expect(() => loadConfig({ ...claude, anthropicBaseUrl: "https://gateway.example" })).toThrow("ANTHROPIC_BASE_URL");
    expect(() => loadConfig({ ...claude, claudeOauthToken: "" })).toThrow("CLAUDE_CODE_OAUTH_TOKEN");
    const direct = loadConfig({ ...claude, engine: "native", brain: "anthropic" });
    expect(() => resolveBrainKind(direct)).toThrow("only with ENGINE=claude-agent-sdk");
  });

  it("gives the Agent SDK one credential, and hides both from what it starts", () => {
    const both = { ...config, anthropicApiKey: "sk-ant-key", claudeOauthToken: "sk-ant-oat01-x" };
    expect(sdkEnv(both, root)).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" });
    expect(sdkEnv(both, root)).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(sdkEnv({ ...both, claudeOauthToken: undefined }, root)).toMatchObject({ ANTHROPIC_API_KEY: "sk-ant-key" });
    expect(sdkMcpServer({ command: "x" })).toMatchObject({
      env: { ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" },
    });
  });

  it.each([
    {
      why: "is used up",
      error: "rate_limit",
      text: "You've hit your session limit · resets 3pm",
      told: "session limit",
    },
    {
      why: "has a token that Claude no longer accepts",
      error: "authentication_failed",
      text: "Failed to authenticate. API Error: 401 OAuth token has expired.",
      told: "claude setup-token",
    },
  ])("lets a message wait when the Claude plan $why", async ({ error, text, told }) => {
    const runtime = createRuntime({ config: { dataDir: path.join(root, "sdk"), brain: "mock" } });
    try {
      const { event } = insertEvent(runtime.db, { source: "operator", sourceId: "1", payload: { text: "hi" } });
      const { outcome } = await runSdkAgent({
        db: runtime.db,
        config: { ...runtime.config, engine: "claude-agent-sdk", claudeOauthToken: "sk-ant-oat01-x" },
        brain: runtime.brain,
        services: runtime.services(),
        inboxId: "default",
        sessionKey: "main",
        events: [event!],
        // Shaped like the messages the SDK sends for a refused call; it then throws.
        async *queryImpl() {
          yield {
            type: "assistant",
            parent_tool_use_id: null,
            error,
            message: { id: "m", model: "<synthetic>", content: [{ type: "text", text }], usage: {} },
          } as unknown as SDKMessage;
          throw new Error(`Claude Code returned an error result: ${text}`);
        },
      });
      expect(outcome).toMatchObject({ type: "error", error: expect.stringContaining(told) });
      expect(failureKind(outcome.type === "error" ? outcome.error : "")).toBe("outage");
    } finally {
      await runtime.close();
    }
  });
});
