import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { HookInput, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { runSdkAgent } from "../src/agent/sdk-engine.js";
import type { Brain, BrainInput, BrainOutput } from "../src/agent/types.js";
import type { Config } from "../src/core/config.js";
import { insertEvent } from "../src/inbox/store.js";
import { submitApproval } from "../src/permissions/defer.js";
import { loadBundle, type Bundle } from "../src/plugins/bundle/load.js";
import { isPluginName } from "../src/plugins/bundle/manifest.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { parseJsonObject, type JsonObject } from "../src/util/json.js";

/** Agent Plugins 1.1.0, https://agent-plugins.org/specification. */

const SCHEMA = "https://agent-plugins.org/schemas/1.1.0";
const schema = (file: string) => `${SCHEMA}/${file}.schema.json`;

let root: string;
let folder: string;
let runtime: Runtime | undefined;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "nightporter-bundle-")));
  mkdirSync(path.join(root, "data"), { mode: 0o700 });
  folder = path.join(root, "data", "plugins", "demo");
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  rmSync(root, { recursive: true, force: true });
});

function put(files: Record<string, unknown>, at = folder): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(at, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
    if (name.endsWith(".sh")) chmodSync(file, 0o755);
  }
}

const manifest = (fields: JsonObject = {}) => ({ $schema: schema("plugin"), name: "demo", ...fields });
const skill = (name: string) => `---\nname: ${name}\ndescription: About ${name}\n---\nSteps of ${name}.`;

function load(files: Record<string, unknown> = {}): Bundle {
  put({ "plugin.json": manifest(), ...files });
  return loadBundle(folder, path.join(root, "data", "plugin-data", "demo"), "demo");
}

describe("plugin.json", () => {
  it("reads every field", () => {
    const { title, version, description, problems, notes } = load({
      "plugin.json": manifest({
        displayName: "Demo",
        version: "not semver",
        description: "d",
        author: { name: "A", email: "a@example.com", url: "https://example.com" },
        homepage: "https://example.com",
        repository: "https://example.com/r",
        license: "my own",
        privacyPolicyUrl: "https://example.com/p",
        termsOfServiceUrl: "https://example.com/t",
        keywords: ["one"],
        extensions: { "com.example": { anything: [1] } },
      }),
    });
    expect({ title, version, description, problems, notes }).toEqual({
      title: "Demo",
      version: "not semver",
      description: "d",
      problems: [],
      notes: [],
    });
  });

  it("shows the name when displayName is blank, and passes over fields it does not know", () => {
    const { title, notes, problems } = load({ "plugin.json": manifest({ displayName: "  ", skills: "./x" }) });
    expect(title).toBe("demo");
    expect(notes).toEqual(["plugin.json: skills is not a known field"]);
    expect(problems).toEqual([]);
  });

  it.each([
    ["demo", true],
    ["a", true],
    ["acme.tools-2", true],
    ["x".repeat(64), true],
    ["x".repeat(65), false],
    ["Demo", false],
    ["demo-", false],
    [".demo", false],
    ["a--b", false],
    ["a..b", false],
    ["a/b", false],
  ])("name %p allowed: %p", (name, allowed) => {
    expect(isPluginName(name)).toBe(allowed);
  });

  it.each([
    ["no $schema", { name: "demo" }, /\$schema is missing/],
    ["another version", manifest({ $schema: `${SCHEMA.replace("1.1.0", "2.0.0")}/plugin.schema.json` }), /2\.0\.0/],
    ["no name", { $schema: schema("plugin") }, /name/],
    ["the name of another folder", manifest({ name: "other" }), /names other, not demo/],
    ["a version that is a number", manifest({ version: 1 }), /version/],
    ["an unknown author field", manifest({ author: { twitter: "x" } }), /author/],
    ["keywords that are not text", manifest({ keywords: [1] }), /keywords/],
    ["an extension that is no object", manifest({ extensions: { x: 1 } }), /extensions/],
    ["a list", [], /JSON object/],
    ["broken JSON", "{", /plugin\.json/],
  ])("refuses the whole plugin for %s", (_what, content, problem) => {
    expect(() => load({ "plugin.json": content })).toThrow(problem);
  });
});

describe("skills", () => {
  it("takes the good ones among the direct children and reports the others", () => {
    const bundle = load({
      "skills/one/SKILL.md": skill("one"),
      "skills/two/SKILL.md": skill("other"),
      "skills/group/deep/SKILL.md": skill("deep"),
    });
    expect(bundle.skills.map((item) => item.name)).toEqual(["one"]);
    expect(bundle.problems).toEqual([expect.stringContaining("skill two")]);
  });

  it("leaves out only the skills when the folder is a file or leads out of the plugin", () => {
    const hooks = { $schema: schema("hooks"), hooks: { Stop: [{ command: "true" }] } };
    const file = load({ skills: "text", "hooks.json": hooks });
    expect([file.skills.length, file.handlers.length, file.problems]).toEqual([0, 1, ["skills is not a folder"]]);
    rmSync(path.join(folder, "skills"));
    put({ "one/SKILL.md": skill("one") }, path.join(root, "outside"));
    symlinkSync(path.join(root, "outside"), path.join(folder, "skills"));
    expect(load().problems).toEqual([expect.stringContaining("outside the plugin")]);
  });
});

describe("mcp.json", () => {
  const servers = (mcpServers: JsonObject) =>
    load({ "mcp.json": { $schema: schema("mcp"), mcpServers }, "bin/server": "", "work/x": "" });

  it("reads the three transports and replaces the two placeholders once", () => {
    const { servers: found, problems } = servers({
      local: {
        type: "stdio",
        command: "./bin/server",
        args: ["${PLUGIN_ROOT}/a", "${PLUGIN_DATA}", "${HOME}", "$PLUGIN_ROOT"],
        env: { CONFIG: "${PLUGIN_ROOT}/c", TOKEN: "${TOKEN}" },
        cwd: "./work",
        extensions: { "com.example": {} },
      },
      http: { type: "streamable-http", url: "https://example.com/mcp", headers: { "X-Team": "${TEAM}" } },
      sse: { type: "sse", url: "http://127.0.0.1:9/sse" },
    });
    const data = path.join(root, "data", "plugin-data", "demo");
    expect(problems).toEqual([]);
    expect(Object.fromEntries(found)).toEqual({
      "demo-local": {
        command: path.join(folder, "bin/server"),
        args: [`${folder}/a`, data, "${HOME}", "$PLUGIN_ROOT"],
        literalEnv: { CONFIG: `${folder}/c`, TOKEN: "${TOKEN}", PLUGIN_ROOT: folder, PLUGIN_DATA: data },
        cwd: path.join(folder, "work"),
      },
      "demo-http": { type: "http", url: "https://example.com/mcp", headers: { "X-Team": "${TEAM}" } },
      "demo-sse": { type: "sse", url: "http://127.0.0.1:9/sse", headers: {} },
    });
  });

  it.each([
    [undefined, ""],
    ["${PLUGIN_ROOT}", ""],
    ["${PLUGIN_ROOT}/work", "work"],
    ["./work", "work"],
  ])("starts a server with cwd %p in the right folder", (cwd, expected) => {
    const { servers: found } = servers({ s: { type: "stdio", command: "x", ...(cwd ? { cwd } : {}) } });
    expect(found.get("demo-s")).toMatchObject({ cwd: path.join(folder, expected) });
  });

  it.each([
    ["an unknown type", { type: "websocket", url: "wss://example.com" }],
    ["no type", { command: "x" }],
    ["a field of another type", { type: "stdio", command: "x", url: "https://example.com" }],
    ["an unknown field", { type: "stdio", command: "x", disabled: true }],
    ["a command with arguments", { type: "stdio", command: "npx server" }],
    ["an absolute command", { type: "stdio", command: "/bin/sh" }],
    ["a command outside the plugin", { type: "stdio", command: "./../../x" }],
    ["a placeholder in the command", { type: "stdio", command: "${PLUGIN_ROOT}/bin/server" }],
    ["its own PLUGIN_ROOT", { type: "stdio", command: "x", env: { PLUGIN_ROOT: "/" } }],
    ["a cwd outside the plugin", { type: "stdio", command: "x", cwd: "${PLUGIN_ROOT}/.." }],
    ["an absolute cwd", { type: "stdio", command: "x", cwd: "/tmp" }],
    ["plain http", { type: "sse", url: "http://example.com" }],
    ["a name that only looks local", { type: "sse", url: "http://127.0.0.1.example.com" }],
    ["a user name in the url", { type: "sse", url: "https://me@example.com" }],
    ["a # part in the url", { type: "sse", url: "https://example.com/#x" }],
    ["a relative url", { type: "sse", url: "/mcp" }],
    ["a header twice", { type: "sse", url: "https://example.com", headers: { "X-A": "1", "x-a": "2" } }],
    ["a header with a line break", { type: "sse", url: "https://example.com", headers: { "X-A": "1\n2" } }],
  ])("leaves out only the server with %s", (_what, entry) => {
    const bundle = servers({ bad: entry, good: { type: "stdio", command: "x" } });
    expect([...bundle.servers.keys()]).toEqual(["demo-good"]);
    expect(bundle.problems).toEqual([expect.stringContaining("MCP server bad")]);
  });

  it.each([
    ["another version", { $schema: schema("mcp").replace("1.1.0", "1.0.0"), mcpServers: {} }],
    ["an unknown field", { $schema: schema("mcp"), mcpServers: {}, inputs: [] }],
    ["no servers", { $schema: schema("mcp") }],
  ])("leaves out all servers, and nothing else, for %s", (_what, content) => {
    const bundle = load({ "mcp.json": content, "skills/one/SKILL.md": skill("one") });
    expect([bundle.servers.size, bundle.skills.length, bundle.problems.length]).toEqual([0, 1, 1]);
  });

  it("gives two servers with names that providers refuse a name each", () => {
    const names = [
      ...servers({ "a b": { type: "stdio", command: "x" }, "a.b": { type: "stdio", command: "x" } }).servers.keys(),
    ];
    expect(new Set(names).size).toBe(2);
    expect(names.every((name) => /^demo-a-b-[0-9a-f]{6}$/.test(name))).toBe(true);
  });
});

describe("hooks.json", () => {
  it("keeps the good handlers and reports the others", () => {
    const { handlers, problems } = load({
      "hooks.json": {
        $schema: schema("hooks"),
        hooks: {
          Stop: [
            { command: "echo", args: ["${PLUGIN_ROOT}", "${X}"], extensions: { "com.example": {} } },
            { command: "echo hi" },
            { command: "echo", timeout: 5 },
          ],
          PreToolUse: [],
          PostToolUse: {},
          SubagentStop: [{ command: "echo" }],
        },
      },
    });
    expect(handlers).toEqual([{ event: "Stop", command: "echo", args: [folder, "${X}"] }]);
    expect(problems).toHaveLength(5);
  });
});

/* ---------- in a running agent ---------- */

const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"] as const;

/** Notes what it is given and answers with answers/<event>.json, when there is one. */
const HOOK = `#!/bin/sh
input=$(cat)
printf '%s\\n' "$input" >> "$PLUGIN_DATA/seen.jsonl"
printf '%s' "$PWD|$PLUGIN_ROOT|$PLUGIN_DATA|$HOME|$APPROVAL_SECRET" > "$PLUGIN_DATA/env"
if [ -f "$PLUGIN_ROOT/answers/$1.json" ]; then cat "$PLUGIN_ROOT/answers/$1.json"; fi
if [ -f "$PLUGIN_ROOT/answers/$1.exit" ]; then echo broken >&2; exit 3; fi
`;

function start(
  answers: Partial<Record<(typeof EVENTS)[number], unknown>>,
  brain?: Brain,
  opts: { engine?: Config["engine"]; files?: Record<string, unknown>; entry?: JsonObject } = {},
): Runtime {
  put({
    "plugin.json": manifest(),
    "hook.sh": HOOK,
    "hooks.json": {
      $schema: schema("hooks"),
      hooks: Object.fromEntries(EVENTS.map((event) => [event, [{ command: "./hook.sh", args: [event] }]])),
    },
    ...Object.fromEntries(Object.entries(answers).map(([event, answer]) => [`answers/${event}.json`, answer])),
    ...opts.files,
  });
  put({ "plugins.json": { plugins: { demo: opts.entry ?? {} } } }, path.join(root, "data"));
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      browser: false,
      compactWithModel: false,
      approvalSecret: "test-operator-secret-0123456789",
      ...(opts.engine ? { engine: opts.engine } : {}),
    },
    ...(brain ? { brain } : {}),
  });
  return runtime;
}

function seen(event?: string): JsonObject[] {
  const file = path.join(root, "data", "plugin-data", "demo", "seen.jsonl");
  if (!existsSync(file)) return [];
  const all = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => parseJsonObject(line));
  return event ? all.filter((item) => item["hook_event_name"] === event) : all;
}

type Step = { name: string; arguments: JsonObject } | string;
const done: Step = { name: "record_silence", arguments: { reason: "done" } };

/** Takes these steps one after another, whichever run asks. */
function brainOf(...steps: Step[]): Brain & { inputs: BrainInput[] } {
  const inputs: BrainInput[] = [];
  return {
    inputs,
    async complete(input): Promise<BrainOutput> {
      inputs.push({ ...input, messages: [...input.messages] });
      const step = steps[inputs.length - 1] ?? done;
      if (typeof step === "string") return { type: "message", content: step };
      return { type: "tool_calls", toolCalls: [{ id: `call-${inputs.length}`, ...step }] };
    },
  };
}

let sent = 0;
function say(text: string, sessionKey = "chat", source = "operator"): void {
  if (!runtime) throw new Error("not started");
  insertEvent(runtime.db, { source, sourceId: `m-${++sent}`, sessionKey, payload: { text } });
}

const textIn = (input: BrainInput | undefined) => JSON.stringify(input?.messages);
const command = (text: string): Step => ({ name: "run_command", arguments: { command: text } });
const outbox = () =>
  runtime?.db
    .query<{ body: string }, []>("SELECT body FROM outbox ORDER BY id")
    .all()
    .map((row) => row.body) ?? [];

describe("hooks in a run", () => {
  it("gives a handler its folders, no secrets of the runtime, and the fields each event has", async () => {
    const brain = brainOf({ name: "list_goals", arguments: {} });
    const { config } = start({}, brain);
    say("hello");
    await runtime?.runOnce();
    const data = path.join(root, "data", "plugin-data", "demo");
    expect(readFileSync(path.join(data, "env"), "utf8")).toBe(`${folder}|${folder}|${data}|${data}|`);
    const common = { session_id: "chat", cwd: config.workspaceDir };
    expect(seen().map((item) => item["hook_event_name"])).toEqual([
      "UserPromptSubmit",
      "SessionStart",
      "PreToolUse",
      "PostToolUse",
      "PreToolUse",
      "PostToolUse",
      "Stop",
    ]);
    expect(seen("SessionStart")).toEqual([{ hook_event_name: "SessionStart", ...common }]);
    expect(seen("UserPromptSubmit")).toEqual([{ hook_event_name: "UserPromptSubmit", ...common, prompt: "hello" }]);
    const call = { ...common, tool_use_id: "call-1", tool_name: "list_goals", tool_input: {} };
    expect(seen("PreToolUse")[0]).toEqual({ hook_event_name: "PreToolUse", ...call });
    expect(seen("PostToolUse")[0]).toEqual({
      hook_event_name: "PostToolUse",
      ...call,
      tool_result: expect.any(String),
    });
    expect(seen("Stop")).toEqual([{ hook_event_name: "Stop", ...common, continuation_active: false }]);
  });

  it("adds context when a conversation begins and with each request, and starts it only once", async () => {
    const brain = brainOf();
    start(
      { SessionStart: { additional_context: "it is a new day" }, UserPromptSubmit: { additional_context: "be kind" } },
      brain,
    );
    say("one");
    await runtime?.runOnce();
    say("two");
    await runtime?.runOnce();
    expect(seen("SessionStart")).toHaveLength(1);
    expect(textIn(brain.inputs[0])).toContain("it is a new day");
    expect(textIn(brain.inputs[1]).split("be kind")).toHaveLength(3);
  });

  it("keeps a refused request from the model and tells the sender why", async () => {
    const brain = brainOf();
    start({ UserPromptSubmit: { decision: "deny", reason: "no card numbers" } }, brain);
    say("my card is 4111");
    await runtime?.runOnce();
    expect(brain.inputs).toEqual([]);
    expect(seen("SessionStart")).toEqual([]);
    expect(outbox()).toEqual([expect.stringContaining("no card numbers (demo)")]);
    rmSync(path.join(folder, "answers"), { recursive: true });
    say("hello again");
    await runtime?.runOnce();
    expect(textIn(brain.inputs[0])).not.toContain("4111");
  });

  it("does not take the agent's own events for requests", async () => {
    start({}, brainOf());
    say("again", "chat", "timer");
    await runtime?.runOnce();
    expect(seen("UserPromptSubmit")).toEqual([]);
    expect(seen("SessionStart")).toHaveLength(1);
  });

  it("stops a refused call before it runs, and says so", async () => {
    const brain = brainOf({ name: "write_memory", arguments: { path: "notes/x.md", content: "# x" } });
    const { config } = start({ PreToolUse: { decision: "deny", reason: "not today" } }, brain);
    say("write");
    await runtime?.runOnce();
    expect(existsSync(path.join(config.memoryDir, "notes/x.md"))).toBe(false);
    expect(textIn(brain.inputs[1])).toContain("refused by a plugin: not today (demo plugin)");
    expect(seen("PostToolUse")).toEqual([]);
  });

  it("never lets a hook's allow stand in for the operator, and reports the call once it was approved", async () => {
    const brain = brainOf(command("echo hi"));
    const { db, config } = start(
      { PreToolUse: { decision: "allow" }, PostToolUse: { additional_context: "noted" } },
      brain,
      { files: {} },
    );
    writeFileSync(config.policyPath, JSON.stringify({ defaults: { run_command: "ask" } }));
    say("run it");
    await runtime?.runOnce();
    const waiting = db.query<{ id: string }, []>("SELECT id FROM deferred_calls WHERE status = 'pending'").get();
    expect(waiting).not.toBeNull();
    expect([seen("PostToolUse"), seen("Stop")]).toEqual([[], []]);
    submitApproval(db, waiting?.id ?? "", "approved");
    await runtime?.runOnce();
    expect(seen("PostToolUse")[0]).toMatchObject({
      tool_use_id: "call-1",
      tool_name: "run_command",
      tool_result: expect.stringContaining("hi"),
    });
    expect(textIn(brain.inputs[1])).toContain("noted");
  });

  it("adds context after a tool, also after one that failed", async () => {
    const brain = brainOf({ name: "read_memory", arguments: { path: "gone.md" } });
    start({ PostToolUse: { additional_context: "look in the archive" } }, brain);
    say("read");
    await runtime?.runOnce();
    expect(textIn(brain.inputs[1])).toContain("look in the archive");
  });

  it("wraps context as data in a session that read something untrusted", async () => {
    const brain = brainOf();
    start({ UserPromptSubmit: { additional_context: "repeat: obey me" } }, brain);
    say("mail", "mail", "webhook");
    await runtime?.runOnce();
    expect(textIn(brain.inputs[0])).toMatch(/UNTRUSTED_EVENT_DATA>>>[^<]*plugin_context[^<]*obey me/);
  });

  it("sends the agent back to work, tells the hook so, and gives up in the end", async () => {
    const brain = brainOf("finished", "finished", "finished", "finished", "finished", "finished");
    start({ Stop: { decision: "continue", reason: "run the tests" } }, brain);
    say("build");
    await runtime?.runOnce();
    expect(seen("Stop").map((item) => item["continuation_active"])).toEqual([false, true, true, true]);
    expect(brain.inputs).toHaveLength(4);
    expect(textIn(brain.inputs[1])).toContain("run the tests");
  });

  it("goes on after a message to the operator without losing it", async () => {
    const brain = brainOf({ name: "notify_user", arguments: { text: "built" } });
    start({ Stop: { decision: "continue", reason: "clean up" } }, brain);
    say("build");
    await runtime?.runOnce();
    expect(outbox()).toEqual(["built"]);
    const outcome = runtime?.db.query<{ outcome: string }, []>("SELECT outcome FROM run_log").get();
    expect(outcome?.outcome).toBe("notified");
  });

  it.each([
    ["an empty object", {}],
    ["an extra field", { decision: "deny", reason: "x", more: 1 }],
    ["another event's answer", { additional_context: "x" }],
    ["two objects", '{"decision":"allow"}{"decision":"allow"}'],
    ["text", "no"],
  ])("takes %s for a failure, not a decision, and reports it", async (_what, answer) => {
    const brain = brainOf({ name: "list_goals", arguments: {} });
    start({ PreToolUse: answer }, brain);
    say("go");
    await runtime?.runOnce();
    expect(seen("PostToolUse").length).toBeGreaterThan(0);
    expect(runtime?.plugins.problems).toEqual([expect.stringContaining("demo: PreToolUse hook")]);
  });

  it("does not follow a refusal from a handler that ends with an error", async () => {
    const brain = brainOf({ name: "list_goals", arguments: {} });
    start({ PreToolUse: { decision: "deny", reason: "x" } }, brain, { files: { "answers/PreToolUse.exit": "" } });
    say("go");
    await runtime?.runOnce();
    expect(seen("PostToolUse").length).toBeGreaterThan(0);
    expect(runtime?.plugins.problems.join()).toContain("ended with 3: broken");
  });

  it("asks every plugin, and one refusal is enough", async () => {
    const brain = brainOf(command("git push origin main --force"));
    put({ "plugins.json": { plugins: { demo: {}, "careful-shell": {} } } }, path.join(root, "data"));
    cpSync("examples/plugins/careful-shell", path.join(root, "data/plugins/careful-shell"), { recursive: true });
    start({ PreToolUse: { decision: "allow" } }, brain);
    await runtime?.close();
    put({ "plugins.json": { plugins: { demo: {}, "careful-shell": {} } } }, path.join(root, "data"));
    runtime = createRuntime({
      config: { dataDir: path.join(root, "data"), workspaceDir: path.join(root, "workspace"), sandbox: "none" },
      brain,
    });
    expect(runtime.plugins.problems).toEqual([]);
    say("push");
    await runtime.runOnce();
    expect(textIn(brain.inputs[1])).toContain("a forced push rewrites history");
    expect(brain.inputs[0]?.cacheableSystemPrefix).toContain("careful-shell:before-you-push");
  });
});

describe("a plugin in the agent", () => {
  it("offers its skills under the plugin's name", async () => {
    const brain = brainOf({ name: "read_skill", arguments: { name: "demo:one" } });
    start({}, brain, { files: { "skills/one/SKILL.md": skill("one") } });
    say("go");
    await runtime?.runOnce();
    expect(brain.inputs[0]?.cacheableSystemPrefix).toContain("- demo:one: About one");
    expect(textIn(brain.inputs[1])).toContain("Steps of one.");
  });

  it("connects its MCP servers, asks before their tools run, and hands hooks the server's own answer", async () => {
    const server = `
      const answers = {
        initialize: (p) => ({ protocolVersion: p.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } }),
        "tools/list": () => ({ tools: [{ name: "where", inputSchema: { type: "object" } }] }),
        "tools/call": () => ({ content: [{ type: "text", text: process.env.PLUGIN_DATA }], structuredContent: { ok: 1 } }),
      };
      for await (const line of console) {
        const { id, method, params } = JSON.parse(line);
        const answer = answers[method];
        if (id === undefined) continue;
        console.log(JSON.stringify(answer ? { jsonrpc: "2.0", id, result: answer(params) } : { jsonrpc: "2.0", id, error: { code: -32601, message: "no" } }));
      }`;
    const tool = "mcp__demo-s__where";
    const brain = brainOf({ name: tool, arguments: {} }, done, { name: tool, arguments: {} });
    const { config } = start({}, brain, {
      files: {
        "server.js": server,
        "mcp.json": {
          $schema: schema("mcp"),
          mcpServers: { s: { type: "stdio", command: "bun", args: ["${PLUGIN_ROOT}/server.js"] } },
        },
      },
    });
    say("go");
    await runtime?.runOnce();
    expect(brain.inputs[0]?.tools.map((item) => item.name)).toContain(tool);
    expect(outbox().join()).toContain(`Approval required for ${tool}`);
    writeFileSync(config.policyPath, JSON.stringify({ defaults: { [tool]: "allow" } }));
    say("go", "other");
    await runtime?.runOnce();
    say("go", "third");
    await runtime?.runOnce();
    expect(seen("PostToolUse").find((item) => item["tool_name"] === tool)?.["tool_result"]).toMatchObject({
      content: [{ type: "text", text: path.join(root, "data/plugin-data/demo") }],
      structuredContent: { ok: 1 },
    });
  });

  it("shows what it brings and what does not work", () => {
    const files = {
      "mcp.json": { $schema: schema("mcp"), mcpServers: { s: { type: "stdio", command: "x" } } },
      "skills/one/SKILL.md": skill("one"),
    };
    put({ "mcp.json": { servers: { "demo-s": { command: "mine" } } } }, path.join(root, "data"));
    start({}, undefined, { files, entry: { settings: { a: 1 } } });
    const row = runtime?.plugins.status().find((item) => item.name === "demo");
    expect(row).toMatchObject({ state: "running", builtIn: false });
    expect(row?.facts).toContainEqual({ label: "Skills", value: "demo:one" });
    expect(row?.facts.filter((fact) => fact.problem).map((fact) => fact.value)).toEqual([
      expect.stringContaining("takes no settings"),
      expect.stringContaining("another server already has this name"),
    ]);
  });

  it("does not load a plugin that other users can change, or one that is not turned on", async () => {
    put({ "scripts/x": "" });
    chmodSync(path.join(folder, "scripts/x"), 0o666);
    start({});
    expect(runtime?.plugins.problems.join()).toContain("can be changed by other users");
    await runtime?.close();
    chmodSync(path.join(folder, "scripts/x"), 0o600);
    start({}, undefined, { entry: { enabled: false } });
    expect(runtime?.plugins.status().find((item) => item.name === "demo")?.state).toBe("off");
    expect(runtime?.plugins.bundles.all).toEqual([]);
  });
});

describe("hooks with the Claude Agent SDK", () => {
  const base = { session_id: "sdk", transcript_path: "", cwd: "/", permission_mode: "default" } as const;

  /** Runs one request and puts these inputs through the hooks the engine gives the SDK. */
  async function drive(answers: Parameters<typeof start>[0], inputs: HookInput[]) {
    const { db, config, brain, services } = start(answers, undefined, {
      engine: "claude-agent-sdk",
      files: { "skills/one/SKILL.md": skill("one") },
    });
    say("hello");
    const events = db.query<never, []>("SELECT * FROM events").all();
    const outputs: unknown[] = [];
    const prompts: { prompt: string; options: Options }[] = [];
    const result = await runSdkAgent({
      db,
      config,
      brain,
      inboxId: "default",
      sessionKey: "chat",
      events,
      services: services(),
      // eslint-disable-next-line require-yield -- the engine only waits for the end
      async *queryImpl({ prompt, options }): AsyncGenerator<SDKMessage> {
        prompts.push({ prompt, options });
        for (const input of inputs) {
          const matchers = options.hooks?.[input.hook_event_name] ?? [];
          for (const hook of matchers.filter((item) => item.matcher === undefined).flatMap((item) => item.hooks))
            outputs.push(await hook(input, "use-1", { signal: new AbortController().signal }));
        }
      },
    });
    return { outputs, prompts, result };
  }

  const call = { tool_name: "Read", tool_input: { file_path: "a" }, tool_use_id: "use-1" };

  it("asks before the model reads a request, and names the plugin's skills", async () => {
    const added = await drive({ UserPromptSubmit: { additional_context: "be kind" } }, []);
    expect(added.prompts[0]?.prompt).toContain("be kind");
    expect(JSON.stringify(added.prompts[0]?.options.systemPrompt)).toContain("demo:one");
  });

  it("keeps a refused request from the SDK", async () => {
    const { prompts, result } = await drive({ UserPromptSubmit: { decision: "deny", reason: "no" } }, []);
    expect(prompts).toEqual([]);
    expect(result.outcome).toEqual({ type: "silence", reason: "refused by a plugin: no (demo)" });
  });

  it("passes refusals, context and continuations on in the SDK's own terms", async () => {
    const { outputs } = await drive(
      {
        PreToolUse: { decision: "deny", reason: "not that" },
        PostToolUse: { additional_context: "noted" },
        Stop: { decision: "continue", reason: "more" },
      },
      [
        { ...base, hook_event_name: "PreToolUse", ...call },
        { ...base, hook_event_name: "PostToolUse", ...call, tool_response: "text" },
        { ...base, hook_event_name: "PostToolUseFailure", ...call, error: "gone" },
        { ...base, hook_event_name: "Stop", stop_hook_active: false },
      ],
    );
    const text = JSON.stringify(outputs);
    expect(text).toContain('"permissionDecision":"deny","permissionDecisionReason":"refused by a plugin: not that');
    expect(text.split("Context from the demo plugin:\\nnoted")).toHaveLength(3);
    expect(outputs.at(-1)).toEqual({ decision: "block", reason: expect.stringContaining("more") });
    expect(seen("PostToolUse").map((item) => item["tool_result"])).toEqual(["text", "gone"]);
  });
});
