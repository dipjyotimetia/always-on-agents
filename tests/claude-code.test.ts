/**
 * The Agent SDK engine with the real Claude Code program, which the SDK package brings, and a stand-in for the
 * Anthropic API on this machine. What Claude Code keeps between runs does not show with a fake query().
 */
import { query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runSdkAgent } from "../src/agent/sdk-engine.js";
import { insertEvent } from "../src/inbox/store.js";
import { searchTranscripts } from "../src/memory/search.js";
import { writeMemoryFile } from "../src/memory/store.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { recordOrEmpty, stringField } from "../src/util/json.js";

const INSTALLED = [`${process.platform}-${process.arch}`, `${process.platform}-${process.arch}-musl`].some((name) =>
  existsSync(path.join(import.meta.dir, "../node_modules/@anthropic-ai", `claude-agent-sdk-${name}`, "claude")),
);

type Reply = { text: string } | { tool: string; input: Record<string, unknown> };

let root: string;
let runtime: Runtime;
let api: ReturnType<typeof Bun.serve>;
/** What the next requests of the conversation are answered with; after those, plain "ok". */
let replies: Reply[];
/** The system prompt of each request that could call tools. Claude Code asks for a title without any. */
let systems: string[];

function streamed(reply: Reply, model: unknown): Response {
  const isText = "text" in reply;
  const event = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const usage = { input_tokens: 10, output_tokens: 5 };
  const empty = { type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null };
  const block = isText
    ? { type: "text", text: "" }
    : { type: "tool_use", id: `toolu_${crypto.randomUUID().replaceAll("-", "")}`, name: reply.tool, input: {} };
  const delta = isText
    ? { type: "text_delta", text: reply.text }
    : { type: "input_json_delta", partial_json: JSON.stringify(reply.input) };
  return new Response(
    [
      event("message_start", { message: { id: `msg_${crypto.randomUUID()}`, ...empty, usage } }),
      event("content_block_start", { index: 0, content_block: block }),
      event("content_block_delta", { index: 0, delta }),
      event("content_block_stop", { index: 0 }),
      event("message_delta", { delta: { stop_reason: isText ? "end_turn" : "tool_use", stop_sequence: null }, usage }),
      event("message_stop", {}),
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-claude-"));
  mkdirSync(path.join(root, "workspace"));
  replies = [];
  systems = [];
  api = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { model, system, tools } = recordOrEmpty(await req.json().catch(() => ({})));
      if (!new URL(req.url).pathname.endsWith("/v1/messages")) return Response.json({ input_tokens: 10 });
      if (!Array.isArray(tools) || tools.length === 0) return streamed({ text: "A title" }, model);
      systems.push(JSON.stringify(system));
      return streamed(replies.shift() ?? { text: "ok" }, model);
    },
  });
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      engine: "claude-agent-sdk",
      brain: "anthropic",
      anthropicApiKey: "not-a-key",
      anthropicBaseUrl: `http://127.0.0.1:${api.port}`,
      sandbox: "none",
      browser: false,
      approvalSecret: "test-operator-secret-0123456789",
    },
  });
});

afterEach(async () => {
  await runtime.close();
  await api.stop(true);
  rmSync(root, { recursive: true, force: true });
});

async function say(sessionKey: string, text: string, ...answers: Reply[]) {
  replies = answers;
  const { db, config } = runtime;
  const payload = { type: "operator_message", text };
  const { event } = insertEvent(db, { source: "operator", sourceId: crypto.randomUUID(), sessionKey, payload });
  return await runSdkAgent({
    db,
    config,
    brain: { complete: () => Promise.reject(new Error("not used")) },
    inboxId: "default",
    sessionKey,
    events: event ? [event] : [],
    queryImpl: ({ prompt, options }) =>
      query({
        prompt,
        options: { ...options, env: { ...options.env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" } },
      }),
  });
}

it.skipIf(!INSTALLED)(
  "shows a conversation that goes on what memory says now",
  async () => {
    const profile = (said: string) =>
      writeMemoryFile(runtime.config.memoryDir, "notes/profile.md", `# Profile\n${said}`);
    profile("Lives in Hobart.");
    expect((await say("ui:a", "hello")).outcome.type).toBe("answered");
    expect(systems.at(-1)).toContain("Lives in Hobart.");
    // Claude Code has a memory of its own, in a folder that the policy lets nothing write to.
    expect(systems.at(-1)).not.toContain("sdk-home");
    profile("Lives in Perth.");
    await say("ui:a", "and now?");
    expect(systems.at(-1)).toContain("Lives in Perth.");
    expect(systems.at(-1)).not.toContain("Lives in Hobart.");
  },
  60_000,
);

it.skipIf(!INSTALLED)(
  "lets another conversation find what the operator was told",
  async () => {
    const text = "The platypus tickets are booked";
    const { outcome } = await say(
      "ui:a",
      "tell me when it is done",
      { tool: "mcp__runtime__notify_user", input: { text } },
      { text: "Finished." },
    );
    expect(stringField(recordOrEmpty(outcome), "body")).toBe(text);
    expect(searchTranscripts(runtime.db, "default", "platypus").map((hit) => hit.role)).toEqual(["assistant"]);
  },
  60_000,
);
