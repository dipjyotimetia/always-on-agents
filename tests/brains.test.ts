import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import {
  BlockedReason,
  FinishReason,
  type GenerateContentParameters,
  type GenerateContentResponse,
} from "@google/genai";
import { createAnthropicBrain } from "../src/agent/brains/anthropic.js";
import { createBrainResolver } from "../src/agent/brains/factory.js";
import { createGeminiBrain } from "../src/agent/brains/gemini.js";
import { createOpenAiBrain } from "../src/agent/brains/openai.js";
import { resolveBrainKind } from "../src/agent/brains/label.js";
import { TOOL_DEFS } from "../src/agent/tool-registry.js";
import type { AgentMessage } from "../src/agent/types.js";
import { loadConfig } from "../src/core/config.js";
import { getTokensToday } from "../src/core/budgets.js";
import { insertEvent } from "../src/inbox/store.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { startScriptedModel } from "./helpers/scripted-model.js";
import { errorMessage } from "../src/util/errors.js";
import { failureKind, RequestDeclined } from "../src/util/failures.js";

const PREFIX = "# Agent instructions\n\nlayout stable";
const messages: AgentMessage[] = [
  { role: "system", content: "--- reported.md ---\nalready told the user" },
  { role: "user", content: "hello" },
  {
    role: "assistant",
    content: "working",
    toolCalls: [
      { id: "c1", name: "read_memory", arguments: { path: "index.md" } },
      { id: "c2", name: "record_silence", arguments: { reason: "done" } },
    ],
  },
  { role: "tool", toolCallId: "c1", content: "file" },
  { role: "tool", toolCallId: "c2", content: "silence:done" },
];

const EMPTY_GEMINI = { text: undefined, functionCalls: undefined, usageMetadata: {}, candidates: [] };

describe("official SDK brains", () => {
  it("report the model the provider names, next to the one that was configured", async () => {
    const brain = createGeminiBrain({
      model: "gemini-flash-latest",
      client: {
        models: {
          generateContent: () =>
            Promise.resolve({
              modelVersion: "gemini-3.5-flash",
              text: "hi",
              functionCalls: undefined,
              usageMetadata: {},
              candidates: [{ content: { parts: [{ text: "hi" }] } }],
            }),
        },
      },
    });
    expect(await brain.complete({ messages, tools: [] })).toMatchObject({ servedBy: "gemini-3.5-flash" });
  });

  it("sends Anthropic tool schemas, a cached prefix, and merged tool results", async () => {
    let body: Anthropic.MessageCreateParamsNonStreaming | undefined;
    const brain = createAnthropicBrain({
      model: "claude-sonnet-4-5",
      client: {
        messages: {
          async create(params) {
            body = params;
            return {
              id: "msg_1",
              type: "message",
              role: "assistant",
              model: "claude-sonnet-4-5",
              stop_reason: "tool_use",
              stop_sequence: null,
              stop_details: null,
              container: null,
              diagnostics: null,
              content: [
                {
                  type: "tool_use",
                  id: "toolu_1",
                  caller: { type: "direct" },
                  name: "notify_user",
                  input: { text: "hi" },
                },
              ],
              usage: {
                input_tokens: 3,
                cache_creation_input_tokens: 2,
                cache_read_input_tokens: 10,
                output_tokens: 4,
                cache_creation: null,
                inference_geo: null,
                output_tokens_details: null,
                server_tool_use: null,
                service_tier: null,
                speed: null,
              },
            };
          },
        },
      },
    });

    const output = await brain.complete({
      messages,
      tools: TOOL_DEFS,
      cacheableSystemPrefix: PREFIX,
    });

    const customTools = body?.tools?.filter((tool) => "input_schema" in tool) ?? [];
    expect(customTools[0]?.input_schema.properties).toMatchObject({
      path: { type: "string" },
    });
    expect(customTools.map((tool) => tool.name)).toContain("proxied_request");
    const proxied = customTools.find((tool) => tool.name === "proxied_request");
    expect(proxied?.input_schema.required).toContain("url");

    const system = body?.system;
    expect(Array.isArray(system)).toBe(true);
    if (!Array.isArray(system)) throw new Error("system blocks missing");
    expect(system[0]).toMatchObject({
      type: "text",
      text: PREFIX,
      cache_control: { type: "ephemeral" },
    });
    expect(system[1]).toMatchObject({ type: "text", cache_control: { type: "ephemeral" } });
    expect(customTools.filter((tool) => tool.cache_control)).toEqual(customTools.slice(-1));
    expect(String(system[1]?.text)).toContain("already told the user");
    expect(String(system[1]?.text)).not.toContain(PREFIX);

    expect(body?.messages).toHaveLength(3);
    const toolResult = body?.messages[2];
    expect(toolResult?.role).toBe("user");
    expect(Array.isArray(toolResult?.content)).toBe(true);
    if (!Array.isArray(toolResult?.content)) throw new Error("tool results not merged");
    expect(toolResult.content).toHaveLength(2);
    expect(toolResult.content.every((part) => part.type === "tool_result")).toBe(true);
    expect(toolResult.content.map((part) => "cache_control" in part)).toEqual([false, true]);

    expect(output).toMatchObject({
      type: "tool_calls",
      usage: { inputTokens: 15, outputTokens: 4 },
    });
  });

  it("sends OpenAI tool schemas with the stable prefix first", async () => {
    let body: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming | undefined;
    const brain = createOpenAiBrain({
      model: "gpt-5.5",
      client: {
        chat: {
          completions: {
            async create(params) {
              body = params;
              return {
                id: "chat_1",
                object: "chat.completion",
                created: 0,
                model: "gpt-5.5",
                choices: [
                  {
                    index: 0,
                    finish_reason: "stop",
                    logprobs: null,
                    message: { role: "assistant", content: "quiet", refusal: null },
                  },
                ],
                usage: { prompt_tokens: 9, completion_tokens: 2, total_tokens: 11 },
              };
            },
          },
        },
      },
    });

    const output = await brain.complete({
      messages,
      tools: TOOL_DEFS,
      cacheableSystemPrefix: PREFIX,
    });

    expect(body?.messages[0]).toEqual({ role: "system", content: PREFIX });
    expect(body?.messages[1]).toMatchObject({
      role: "system",
      content: expect.stringContaining("already told the user"),
    });
    const assistant = body?.messages[3];
    expect(assistant).toMatchObject({ role: "assistant" });
    if (assistant?.role !== "assistant") throw new Error("missing assistant");
    expect(assistant.tool_calls).toHaveLength(2);
    expect(body?.messages[4]).toMatchObject({ role: "tool", tool_call_id: "c1" });
    expect(body?.messages[5]).toMatchObject({ role: "tool", tool_call_id: "c2" });

    const readMemory = body?.tools?.find((tool) => tool.type === "function" && tool.function.name === "read_memory");
    expect(readMemory && readMemory.type === "function" ? readMemory.function.parameters : {}).toMatchObject({
      properties: { path: { type: "string" } },
      required: ["path"],
    });
    expect(output).toMatchObject({
      type: "message",
      content: "quiet",
      usage: { inputTokens: 9, outputTokens: 2 },
    });
  });

  it("sends Gemini function declarations and disables automatic function calling", async () => {
    let body: GenerateContentParameters | undefined;
    const brain = createGeminiBrain({
      model: "gemini-3.8-flash",
      client: {
        models: {
          async generateContent(params) {
            body = params;
            return {
              text: "",
              functionCalls: [{ id: "g1", name: "record_silence", args: { reason: "noop" } }],
              usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 1 },
              candidates: [],
            };
          },
        },
      },
    });

    const output = await brain.complete({
      messages,
      tools: TOOL_DEFS,
      cacheableSystemPrefix: PREFIX,
    });

    expect(String(body?.config?.systemInstruction).startsWith(PREFIX)).toBe(true);
    expect(String(body?.config?.systemInstruction)).toContain("already told the user");
    expect(body?.config?.automaticFunctionCalling).toEqual({ disable: true });
    const tool = body?.config?.tools?.[0];
    const declarations = tool && "functionDeclarations" in tool ? (tool.functionDeclarations ?? []) : [];
    const readMemory = declarations.find((decl) => decl.name === "read_memory");
    expect(readMemory?.parametersJsonSchema).toMatchObject({
      properties: { path: { type: "string" } },
    });

    const contents = body?.contents;
    expect(Array.isArray(contents)).toBe(true);
    if (!Array.isArray(contents)) throw new Error("contents missing");
    expect(contents).toHaveLength(3);
    const results = contents[2];
    expect(results && typeof results === "object" && "role" in results ? results.role : "").toBe("user");
    const parts =
      results && typeof results === "object" && "parts" in results && Array.isArray(results.parts) ? results.parts : [];
    expect(parts).toHaveLength(2);
    expect(parts[0]).toMatchObject({
      functionResponse: { id: "c1", name: "read_memory" },
    });
    expect(parts[1]).toMatchObject({
      functionResponse: { id: "c2", name: "record_silence" },
    });

    expect(output).toMatchObject({
      type: "tool_calls",
      usage: { inputTokens: 6, outputTokens: 1 },
      toolCalls: [{ name: "record_silence", arguments: { reason: "noop" } }],
    });
  });

  it("selects auto brains by key and rejects an explicit brain with no key", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "nightporter-brain-"));
    try {
      const blank = {
        dataDir: dir,
        anthropicApiKey: "",
        openaiApiKey: "",
        geminiApiKey: "",
      };
      expect(resolveBrainKind(loadConfig({ ...blank, brain: "auto" }))).toBe("mock");
      expect(resolveBrainKind(loadConfig({ ...blank, brain: "auto", openaiApiKey: "sk-openai" }))).toBe("openai");
      expect(
        resolveBrainKind(
          loadConfig({
            ...blank,
            brain: "auto",
            anthropicApiKey: "sk-ant",
            openaiApiKey: "sk-openai",
            geminiApiKey: "gem",
          }),
        ),
      ).toBe("anthropic");
      expect(() => resolveBrainKind(loadConfig({ ...blank, brain: "gemini" }))).toThrow(/GEMINI_API_KEY/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("answers that are none", () => {
  const ask = { messages: [{ role: "user" as const, content: "hello" }], tools: [] };

  it("tells what a server said, or that it is no API, instead of failing on the reply", async () => {
    let answer = () => Response.json({ error: { message: "the model is loading", code: 503 } });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => answer() });
    const at = { apiKey: "k", baseUrl: `http://127.0.0.1:${server.port}` };
    try {
      const openai = createOpenAiBrain({ ...at, model: "local" });
      const loading: unknown = await openai.complete(ask).catch((error: unknown) => error);
      expect(errorMessage(loading)).toBe("the model is loading");
      expect(failureKind(loading)).toBe("outage");
      answer = () => new Response("<html>a dashboard</html>", { headers: { "content-type": "text/html" } });
      await expect(openai.complete(ask)).rejects.toThrow("check OPENAI_BASE_URL");
      const anthropic = createAnthropicBrain({ ...at, model: "claude" });
      await expect(anthropic.complete(ask)).rejects.toThrow("check ANTHROPIC_BASE_URL");
    } finally {
      await server.stop(true);
    }
  });

  it("gives the title of a web page sent as an error, and not the page", async () => {
    const page = `<!DOCTYPE html>\n<html><head><title>api.example.com |\n 502: Bad gateway</title>${"<p>x</p>".repeat(500)}`;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(page, { status: 502, headers: { "content-type": "text/html", "x-should-retry": "false" } }),
    });
    const openaiBaseUrl = `http://127.0.0.1:${server.port}`;
    try {
      const brain = createBrainResolver(loadConfig({ brain: "openai", openaiApiKey: "k", openaiBaseUrl }))();
      const error: unknown = await brain.complete(ask).catch((caught: unknown) => caught);
      expect(errorMessage(error)).toBe("502 the server answered with a web page: api.example.com | 502: Bad gateway");
      expect(failureKind(error)).toBe("outage");
    } finally {
      await server.stop(true);
    }
  });

  it("gives what Gemini says about an error, and not its JSON", async () => {
    const send = globalThis.fetch;
    const error = { code: 429, message: "You exceeded your current quota.", status: "RESOURCE_EXHAUSTED" };
    globalThis.fetch = Object.assign(() => Promise.resolve(Response.json({ error }, { status: 429 })), {
      preconnect: send.preconnect,
    });
    try {
      const brain = createBrainResolver(loadConfig({ brain: "gemini", geminiApiKey: "k" }))();
      const caught: unknown = await brain.complete(ask).catch((thrown: unknown) => thrown);
      expect(errorMessage(caught)).toBe("429 RESOURCE_EXHAUSTED You exceeded your current quota.");
      expect(failureKind(caught)).toBe("outage");
    } finally {
      globalThis.fetch = send;
    }
  });

  it("lets one provider go on with a conversation that another began, whatever ids it gave the calls", async () => {
    const paths: string[] = [];
    let sent = "";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        sent = await req.text();
        paths.push(new URL(req.url).pathname);
        // Kimi's form, numbered from zero in every reply, as some servers do.
        const call = { id: "functions.look:0", type: "function", function: { name: "look", arguments: "{}" } };
        return Response.json(
          req.url.endsWith("/messages")
            ? { model: "claude", stop_reason: "end_turn", content: [{ type: "text", text: "hi" }], usage: {} }
            : { model: "kimi", choices: [{ finish_reason: "tool_calls", message: { tool_calls: [call] } }] },
        );
      },
    });
    const at = `http://127.0.0.1:${server.port}`;
    const brainOf = (brain: "openai" | "anthropic") =>
      createBrainResolver(
        loadConfig({ brain, openaiApiKey: "k", openaiBaseUrl: at, anthropicApiKey: "k", anthropicBaseUrl: at }),
      )();
    try {
      const history: AgentMessage[] = [{ role: "user", content: "look twice" }];
      const kimi = brainOf("openai");
      for (let turn = 0; turn < 2; turn++) {
        const reply = await kimi.complete({ messages: history, tools: [] });
        if (reply.type !== "tool_calls") throw new Error("no call");
        history.push({ role: "assistant", content: "", toolCalls: reply.toolCalls });
        for (const { id } of reply.toolCalls) history.push({ role: "tool", toolCallId: id, content: "seen" });
      }
      // The server that chose the form gets it back.
      expect(sent).toContain('"tool_call_id":"functions.look:0"');
      await brainOf("anthropic").complete({ messages: history, tools: [] });
      expect(paths.at(-1)).toBe("/v1/messages");
      const used = [...sent.matchAll(/"id":"([^"]*)"/g)].map(([, id = ""]) => id);
      const answered = [...sent.matchAll(/"tool_use_id":"([^"]*)"/g)].map(([, id]) => id);
      expect(used).toHaveLength(2);
      expect(new Set(used).size).toBe(2);
      for (const id of used) expect(id).toMatch(/^[a-zA-Z0-9_-]{1,40}$/);
      expect(answered).toEqual(used);
      // A run that is tried again gets the ids it had: they tell whether a request was made already.
      const again = await kimi.complete({ messages: history.slice(0, 3), tools: [] });
      expect(again.type === "tool_calls" && again.toolCalls[0]?.id).toBe(
        history[3]?.role === "assistant" ? history[3].toolCalls?.[0]?.id : "",
      );
    } finally {
      await server.stop(true);
    }
  });

  it("does not take a declined request for a model with nothing to say", async () => {
    const gemini = (reply: Partial<GenerateContentResponse>) =>
      createGeminiBrain({
        model: "gemini",
        client: { models: { generateContent: () => Promise.resolve({ ...EMPTY_GEMINI, ...reply }) } },
      }).complete(ask);
    await expect(gemini({ candidates: [{ finishReason: FinishReason.SAFETY }] })).rejects.toThrow(RequestDeclined);
    await expect(gemini({ promptFeedback: { blockReason: BlockedReason.PROHIBITED_CONTENT } })).rejects.toThrow(
      RequestDeclined,
    );
    // The call was written wrong, so the event is tried again.
    const malformed: unknown = await gemini({
      candidates: [{ finishReason: FinishReason.MALFORMED_FUNCTION_CALL }],
    }).catch((error: unknown) => error);
    expect(errorMessage(malformed)).toContain("MALFORMED_FUNCTION_CALL");
    expect(failureKind(malformed)).toBe("error");
    expect(await gemini({ candidates: [{ finishReason: FinishReason.STOP }] })).toMatchObject({ content: "" });

    const filtered = createOpenAiBrain({
      model: "gpt",
      client: {
        chat: {
          completions: {
            create: () =>
              Promise.resolve({
                id: "c",
                object: "chat.completion",
                created: 0,
                model: "gpt",
                choices: [
                  {
                    index: 0,
                    finish_reason: "content_filter",
                    logprobs: null,
                    message: { role: "assistant", content: null, refusal: null },
                  },
                ],
              }),
          },
        },
      },
    });
    await expect(filtered.complete(ask)).rejects.toThrow(RequestDeclined);
  });
});

describe("a call whose arguments are no JSON", () => {
  it("does not run with what is left of them", async () => {
    const model = startScriptedModel();
    const root = mkdtempSync(path.join(tmpdir(), "nightporter-brain-"));
    const runtime = createRuntime({
      config: {
        dataDir: path.join(root, "data"),
        workspaceDir: path.join(root, "workspace"),
        brain: "openai",
        openaiApiKey: "k",
        openaiBaseUrl: model.url,
        openaiModel: "scripted",
        sandbox: "none",
      },
    });
    try {
      const text = [
        'CALL set_followup {"inSeconds": 86400, "note": "renew the passport}',
        "CALL list_goals",
        "CALL list_goals null",
        "SAY done",
      ].join("\n");
      insertEvent(runtime.db, { source: "cli", sourceId: "1", sessionKey: "s", payload: { text } });
      await runtime.runOnce();
      expect(model.toolResults()).toEqual([
        "not run: the arguments are not a valid JSON object. Send the call again.",
        "no goals",
        "no goals",
      ]);
      expect(runtime.db.query("SELECT id FROM timers WHERE kind = 'followup'").all()).toEqual([]);
    } finally {
      await runtime.close();
      await model.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("provider usage", () => {
  let dir: string;

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("records returned usage once in the run log and the daily budget", async () => {
    dir = mkdtempSync(path.join(tmpdir(), "nightporter-usage-"));
    const runtime = createRuntime({
      config: {
        dataDir: dir,
        minFollowupSeconds: 0,
        workerIdleMs: 10,
        schedulerIntervalMs: 10,
        dispatcherIntervalMs: 10,
        autoNotifyBareText: false,
      },
      brain: {
        async complete() {
          return {
            type: "message",
            content: "",
            usage: { inputTokens: 11, outputTokens: 7 },
          };
        },
      },
    });

    try {
      insertEvent(runtime.db, {
        source: "user",
        sourceId: "usage-1",
        sessionKey: "s-usage",
        payload: { text: "hi" },
      });
      await runtime.runOnce();
      const run = runtime.db
        .prepare<{ tokens_in: number; tokens_out: number }, []>(
          `SELECT tokens_in, tokens_out FROM run_log ORDER BY id DESC LIMIT 1`,
        )
        .get();
      expect(run).toEqual({ tokens_in: 11, tokens_out: 7 });
      expect(getTokensToday(runtime.db, "default")).toBe(18);
    } finally {
      await runtime.close();
    }
  });
});
