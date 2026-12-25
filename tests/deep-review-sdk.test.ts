import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Options, PermissionResult, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { runSdkAgent, type SdkRunOptions } from "../src/agent/sdk-engine.js";
import { claudeCode, claudeCodeProblem, sdkSandboxProblem } from "../src/agent/sdk/process.js";
import { healthChecks } from "../src/cli/doctor.js";
import { databaseSummary } from "../src/cli/data.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { isSessionTainted } from "../src/core/db.js";
import { insertEvent } from "../src/inbox/store.js";
import { assessExposure } from "../src/ops/exposure.js";
import { installationDoctor } from "../src/cli/installation.js";
import { submitApproval } from "../src/permissions/defer.js";
import type { Config } from "../src/core/config.js";
import { DEFAULT_POLICY, type PolicyRule } from "../src/policy/policy.js";
import { addStandingRule, removeStandingRule, standingRuleFor } from "../src/policy/rules.js";
import { noteFileWritten } from "../src/policy/untrusted-files.js";
import { listCheckpoints } from "../src/tools/checkpoint.js";

let root: string;
let workspace: string;
let runtime: Runtime;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "nightporter-sdk-")));
  workspace = path.join(root, "workspace");
  mkdirSync(path.join(workspace, "build"), { recursive: true });
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: workspace,
      brain: "mock",
      engine: "claude-agent-sdk",
      sandbox: "none",
      browser: false,
      approvalSecret: "test-operator-secret-0123456789",
    },
  });
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

/** Only the fields the engine reads; the SDK's own types ask for many more. */
function sdkMessage(fields: object): SDKMessage {
  // eslint-disable-next-line unicorn/prefer-structured-clone -- the result is untyped on purpose
  return JSON.parse(JSON.stringify(fields));
}

const base = { session_id: "sdk-1", parent_tool_use_id: null };

function reply(id: string, outputTokens: number, session = "sdk-1"): SDKMessage {
  const message = {
    ...base,
    type: "assistant",
    session_id: session,
    uuid: randomUUID(),
    message: {
      id,
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: {
        input_tokens: 100,
        output_tokens: outputTokens,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  };
  return sdkMessage(message);
}

function result(cost: number, session = "sdk-1", errors?: string[], modelUsage: object = {}): SDKMessage {
  const message = {
    ...base,
    type: "result",
    session_id: session,
    uuid: randomUUID(),
    subtype: errors ? "error_during_execution" : "success",
    ...(errors ? { errors } : { result: "done" }),
    is_error: Boolean(errors),
    total_cost_usd: cost,
    num_turns: 1,
    modelUsage,
    permission_denials: [],
    duration_ms: 0,
    duration_api_ms: 0,
    stop_reason: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  };
  return sdkMessage(message);
}

type Use = (
  tool: string,
  input: Record<string, unknown>,
  cwd?: string,
  agentId?: string,
) => Promise<{ allowed: boolean; message: string }>;

/** Puts a call through the hook and then the gate, as the SDK does when the hook does not refuse it. */
function caller(options: Options): Use {
  let n = 0;
  return async (tool, input, cwd = workspace, agentId) => {
    const id = `use-${++n}`;
    const signal = new AbortController().signal;
    const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const output = await hook(
      {
        hook_event_name: "PreToolUse",
        tool_name: tool,
        tool_input: input,
        tool_use_id: id,
        session_id: "s",
        transcript_path: "",
        cwd,
        ...(tool.startsWith("mcp__runtime__") ? { mcp_server: { name: "runtime", source: "sdk" as const } } : {}),
        ...(agentId ? { agent_id: agentId, agent_type: "helper" } : {}),
      },
      id,
      { signal },
    );
    const decided = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
    if (decided?.hookEventName === "PreToolUse" && decided.permissionDecision === "deny") {
      return { allowed: false, message: decided.permissionDecisionReason ?? "" };
    }
    const answer: PermissionResult | null = await options.canUseTool!(tool, input, {
      signal,
      toolUseID: id,
      requestId: id,
      ...(agentId ? { agentID: agentId } : {}),
    });
    return { allowed: answer?.behavior === "allow", message: answer?.behavior === "deny" ? answer.message : "" };
  };
}

/** An error the SDK itself reports. */
class SdkError extends Error {}

let seq = 0;
async function run(
  stream: (use: Use, params: { prompt: string; options: Options }) => AsyncGenerator<SDKMessage>,
  extra: Partial<SdkRunOptions> = {},
) {
  const events = extra.events ?? [
    insertEvent(runtime.db, { source: "cli", sourceId: `e-${++seq}`, sessionKey: "s", payload: { text: "go" } }).event!,
  ];
  // The engine turns whatever its query throws into an outcome, a failed expect included.
  let failed: unknown;
  async function* watched(params: { prompt: string; options: Options }): AsyncGenerator<SDKMessage> {
    try {
      yield* stream(caller(params.options), params);
    } catch (error) {
      if (!(error instanceof SdkError)) failed = error;
      throw error;
    }
  }
  const outcome = await runSdkAgent({
    db: runtime.db,
    config: runtime.config,
    brain: runtime.brain,
    inboxId: "default",
    sessionKey: "s",
    services: runtime.services(),
    queryImpl: watched,
    ...extra,
    events,
  });
  if (failed !== undefined) throw failed;
  return outcome;
}

const session = () =>
  runtime.db
    .query<{ sdk_session_id: string | null; sdk_cost_total: number }, []>(
      "SELECT sdk_session_id, sdk_cost_total FROM sessions WHERE session_key = 's'",
    )
    .get();
const deferredRows = () =>
  runtime.db
    .query<{ id: string; status: string; arguments_json: string }, []>(
      "SELECT id, status, arguments_json FROM deferred_calls ORDER BY rowid",
    )
    .all();

function approve(id: string) {
  submitApproval(runtime.db, id, "approved", "op");
  return runtime.db
    .query<NonNullable<SdkRunOptions["events"][number]>, []>(
      "SELECT * FROM events WHERE source = 'approval' ORDER BY id DESC",
    )
    .get()!;
}

describe("an approved command and its folder", () => {
  const command = { command: "rm -rf ./*" };
  const build = () => path.join(workspace, "build");

  async function approved() {
    await run(async function* (use) {
      expect((await use("Bash", command, build())).allowed).toBe(false);
      yield reply("m0", 1);
      yield result(0);
    });
    const [row] = deferredRows();
    expect(JSON.parse(row!.arguments_json)).toMatchObject({ cwd: build() });
    return approve(row!.id);
  }

  it("runs only in the folder the approval showed, which the model is told how to reach", async () => {
    const event = await approved();
    await run(
      async function* (use, { prompt }) {
        expect(prompt).toContain(`cd '${build()}'`);
        const elsewhere = await use("Bash", command, workspace);
        expect(elsewhere.allowed).toBe(false);
        expect(elsewhere.message).toContain(`Run cd '${build()}' by itself first`);
        expect(deferredRows()).toHaveLength(1);
        expect((await use("Bash", { command: `cd '${build()}'` }, workspace)).allowed).toBe(true);
        expect((await use("Bash", command, build())).allowed).toBe(true);
        // Once only.
        expect((await use("Bash", command, build())).allowed).toBe(false);
        yield reply("m1", 1);
        yield result(0);
      },
      { events: [event] },
    );
  });

  it("does not follow a link put in the approved folder's place", async () => {
    const event = await approved();
    rmSync(build(), { recursive: true });
    mkdirSync(path.join(workspace, "precious"));
    symlinkSync(path.join(workspace, "precious"), build());
    await run(
      async function* (use) {
        expect((await use("Bash", command, path.join(workspace, "precious"))).allowed).toBe(false);
        yield result(0);
      },
      { events: [event] },
    );
  });

  it("lets only a plain cd inside the workspace through unasked", async () => {
    symlinkSync(tmpdir(), path.join(workspace, "out"));
    const asked = [
      "cd ..",
      "cd /",
      "cd",
      "cd -",
      "cd ~",
      "cd out",
      "cd build && rm -rf x",
      "cd build; ls",
      "cd $(touch x)",
      'cd "$HOME"',
      "cd build\nls",
      "cd build > x",
      "cd a b",
    ];
    await run(async function* (use) {
      for (const ok of ["cd build", "cd ./build", `cd "${build()}"`, "cd 'build'"])
        expect([ok, (await use("Bash", { command: ok })).allowed]).toEqual([ok, true]);
      expect((await use("Bash", { command: "cd .." }, build())).allowed).toBe(true);
      for (const no of asked) expect([no, (await use("Bash", { command: no })).allowed]).toEqual([no, false]);
      yield result(0);
    });
  });

  it("still holds a cd to a rule that asks or refuses", async () => {
    for (const decision of ["ask", "deny"]) {
      writeFileSync(runtime.config.policyPath, JSON.stringify({ rules: [{ tool: "Bash", decision }] }));
      await run(async function* (use) {
        expect((await use("Bash", { command: "cd build" })).allowed).toBe(false);
        yield result(0);
      });
    }
  });
});

describe("a custom agent's tools list", () => {
  function task(tools: string, model = "") {
    mkdirSync(runtime.config.agentsDir, { recursive: true });
    writeFileSync(
      path.join(runtime.config.agentsDir, "reader.md"),
      `---\nname: reader\ndescription: d\ntools: ${tools}\n${model && `model: ${model}\n`}---\nread only`,
    );
    const { event } = insertEvent(runtime.db, {
      source: "task",
      sourceId: `t-${++seq}`,
      sessionKey: "s",
      payload: { type: "task", taskId: "t", agent: "reader", goal: "g", parentSessionKey: "p" },
    });
    return { events: [event!], services: { ...runtime.services() } };
  }
  const write = () => ({ file_path: path.join(workspace, "a.txt"), content: "x" });

  it("holds when a run works as that agent", async () => {
    await run(async function* (use, { options }) {
      expect(options.tools).toContain("Read");
      expect(options.tools).toContain("Grep");
      expect(options.tools).not.toContain("Write");
      expect(options.tools).not.toContain("Bash");
      const refused = await use("Write", write());
      expect(refused).toEqual({
        allowed: false,
        message: "denied by policy: tool Write is not available to this agent",
      });
      expect((await use("Bash", { command: "cd build" })).allowed).toBe(false);
      expect((await use("Read", { file_path: path.join(workspace, "a.txt") })).allowed).toBe(true);
      expect(
        await options.canUseTool!("Write", write(), {
          signal: new AbortController().signal,
          toolUseID: "no-hook",
          requestId: "r",
        }),
      ).toMatchObject({ behavior: "deny" });
      yield result(0);
    }, task("read_file, Grep"));
  });

  it.each([
    ["claude-haiku-5-5", "claude-haiku-5-5"],
    ["gpt-5.5", undefined],
    ["deepseek/deepseek-v4", undefined],
  ])("works on the agent's model %s, or on the main one when that is not Claude's", async (named, used) => {
    await run(
      async function* (_use, { options }) {
        expect(options.model).toBe(used ?? runtime.config.anthropicModel);
        expect(options.agents?.["reader"]?.model).toBe(used ?? "inherit");
        yield result(0);
      },
      task("Read", named),
    );
  });

  it("offers a delegating agent's subagents their tools but not the agent itself", async () => {
    await run(async function* (use, { options }) {
      expect(options.tools).toEqual(expect.arrayContaining(["Agent", "Write"]));
      expect((await use("Write", write())).allowed).toBe(false);
      expect((await use("Write", write(), workspace, "sub-1")).allowed).toBe(true);
      yield result(0);
    }, task("Read, Agent"));
  });
});

describe("the SDK conversation to resume", () => {
  const gone = "No conversation found with session ID: sdk-1";

  it("starts a new one when the old transcript is gone", async () => {
    await run(async function* () {
      yield reply("m1", 1);
      yield result(5);
    });
    const resumed: Array<string | undefined> = [];
    const second = await run(async function* (_use, { options }) {
      resumed.push(options.resume);
      if (options.resume) {
        yield result(0, "sdk-1", [gone]);
        throw new SdkError(`Claude Code returned an error result: ${gone}`);
      }
      yield reply("m2", 1, "sdk-2");
      yield result(6, "sdk-2");
    });
    expect(resumed).toEqual(["sdk-1", undefined]);
    expect(second.outcome.type).toBe("silence");
    // The new conversation's total does not include the old one's.
    expect(second.usage.costUsd).toBe(6);
    expect(session()).toEqual({ sdk_session_id: "sdk-2", sdk_cost_total: 6 });
  });

  it("retries once, and not for another error", async () => {
    await run(async function* () {
      yield reply("m1", 1);
      yield result(5);
    });
    let tries = 0;
    const failing = (message: string) =>
      async function* (): AsyncGenerator<SDKMessage> {
        tries += 1;
        yield* [];
        throw new SdkError(message);
      };
    expect((await run(failing("overloaded"))).outcome.type).toBe("error");
    expect(tries).toBe(1);
    expect(session()).toEqual({ sdk_session_id: "sdk-1", sdk_cost_total: 5 });
    expect((await run(failing(gone))).outcome.type).toBe("error");
    expect(tries).toBe(3);
    expect(session()?.sdk_session_id).toBeNull();
  });

  it("does not keep the id of a run that never got a reply", async () => {
    await run(async function* () {
      yield result(0, "sdk-1", ["Sandbox required but unavailable"]);
    });
    expect(session()?.sdk_session_id).toBeNull();
  });
});

describe("the first untrusted read of a session", () => {
  it("runs, and later calls are held to the untrusted session", async () => {
    writeFileSync(runtime.config.policyPath, JSON.stringify({ rules: [{ tool: "mcp__x__*", decision: "allow" }] }));
    await run(async function* (use) {
      expect((await use("Write", { file_path: path.join(workspace, "a.txt"), content: "x" })).allowed).toBe(true);
      expect((await use("mcp__x__get", {})).allowed).toBe(true);
      expect((await use("mcp__x__get", {})).allowed).toBe(false);
      expect((await use("Write", { file_path: path.join(workspace, "a.txt"), content: "x" })).allowed).toBe(false);
      yield result(0);
    });
    expect(isSessionTainted(runtime.db, "default", "s")).toBe(true);
  });
});

describe("a run cut off before its result", () => {
  /** Two blocks of one reply, then a second reply, then the cut. */
  async function* cut(): AsyncGenerator<SDKMessage> {
    yield reply("a", 5);
    yield reply("a", 20);
    yield reply("b", 10);
    throw new SdkError("aborted by user");
  }

  it("is billed from its replies, and the next run does not pay for it again", async () => {
    await run(async function* () {
      yield reply("m", 1);
      yield result(1);
    });
    const seen: number[] = [];
    const { usage } = await run(cut, {
      onUsage: (turn) => {
        seen.push(turn.inputTokens);
      },
    });
    expect(seen).toEqual([100, 100]);
    expect(usage).toMatchObject({ inputTokens: 200, outputTokens: 30 });
    const cost = usage.costUsd;
    expect(cost).toBeGreaterThan(0);
    // The SDK's running total includes the run that was cut off.
    const next = await run(async function* () {
      yield reply("n", 1);
      yield result(1 + cost + 0.5);
    });
    expect(next.usage.costUsd).toBeCloseTo(0.5);
  });

  it("is billed when STOP ends it too", async () => {
    await run(async function* () {
      yield reply("m", 1);
      yield result(1);
    });
    const stop = new AbortController();
    let tokens = 0;
    const stopped = run(
      async function* () {
        yield reply("a", 20);
        stop.abort();
        throw new SdkError("stopped");
      },
      {
        signal: stop.signal,
        onUsage: (turn) => {
          tokens += turn.inputTokens + turn.outputTokens;
        },
      },
    );
    expect(
      await stopped.then(
        () => "finished",
        () => "threw",
      ),
    ).toBe("threw");
    expect(tokens).toBe(120);
    expect(session()?.sdk_cost_total).toBeGreaterThan(1);
  });
});

describe("the standalone executable, which has no Claude Code in it", () => {
  it("uses the installed one, or says that it is missing", () => {
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const before = process.env["PATH"];
    process.env["PATH"] = bin;
    try {
      expect(claudeCodeProblem(runtime.config, true)).toContain("needs Claude Code");
      expect(claudeCodeProblem({ ...runtime.config, engine: "native" }, true)).toBeUndefined();
      expect(claudeCodeProblem(runtime.config, false)).toBeUndefined();
      const claude = path.join(bin, "claude");
      writeFileSync(claude, "#!/bin/sh\n");
      chmodSync(claude, 0o755);
      expect(claudeCodeProblem(runtime.config, true)).toBeUndefined();
      expect(claudeCode(true)).toEqual({ pathToClaudeCodeExecutable: claude });
      expect(claudeCode(false)).toEqual({});
      // One that is too old for the SDK's options, until it is updated in place.
      const says = (version: string) => writeFileSync(claude, `#!/bin/sh\necho "${version} (Claude Code)"\n`);
      says("2.1.99");
      expect(claudeCodeProblem(runtime.config, true)).toContain(`${claude} is 2.1.99. Run \`claude update\``);
      says("2.1.1326");
      expect(claudeCodeProblem(runtime.config, true)).toBeUndefined();
    } finally {
      process.env["PATH"] = before;
    }
  });
});

describe("bubblewrap without socat", () => {
  it("is a doctor failure for this engine only", async () => {
    const bin = path.join(root, "bin");
    mkdirSync(bin);
    const before = process.env["PATH"];
    process.env["PATH"] = bin;
    try {
      const problem = sdkSandboxProblem(runtime.config, "bwrap");
      expect(problem).toContain("socat");
      expect(sdkSandboxProblem({ ...runtime.config, engine: "native" }, "bwrap")).toBeUndefined();
      expect(sdkSandboxProblem(runtime.config, "none")).toBeUndefined();
      const checks = await healthChecks({
        config: runtime.config,
        db: runtime.db,
        installation: await installationDoctor(runtime.config),
        database: databaseSummary(runtime.config),
        exposure: assessExposure(runtime.config, { runningAsRoot: false }),
        pricing: { warnings: [] },
        sandbox: "bwrap",
        sandboxProbe: "hidden",
        probe: false,
      });
      expect(checks.find((check) => check.name === "Sandbox" && check.status === "fail")?.fix).toContain("socat");
      writeFileSync(path.join(bin, "socat"), "#!/bin/sh\n");
      chmodSync(path.join(bin, "socat"), 0o755);
      expect(sdkSandboxProblem(runtime.config, "bwrap")).toBeUndefined();
    } finally {
      process.env["PATH"] = before;
    }
  });
});

describe("the SDK's running totals", () => {
  const tokens = (input: number, output: number, cached = 0) => ({
    "claude-sonnet-5-5": {
      inputTokens: input,
      outputTokens: output,
      cacheReadInputTokens: cached,
      cacheCreationInputTokens: 0,
    },
  });
  const total = (cost: number, input: number, output: number, cached = 0) =>
    result(cost, "sdk-1", undefined, tokens(input, output, cached));

  it("are charged once over the runs of a session", async () => {
    await run(async function* () {
      yield reply("a", 1);
      yield total(1, 100, 10, 50);
    });
    const second = await run(async function* () {
      yield reply("b", 1);
      yield total(1.5, 130, 14, 90);
    });
    expect(second.usage).toEqual({ inputTokens: 70, outputTokens: 4, costUsd: 0.5 });
    // Cut off after one reply of 100 tokens, which the SDK's next total counts too.
    await run(async function* () {
      yield reply("c", 20);
      throw new SdkError("cut");
    });
    const last = await run(async function* () {
      yield reply("d", 1);
      yield total(3, 240, 40, 90);
    });
    expect(last.usage).toMatchObject({ inputTokens: 10, outputTokens: 6 });
    const logged = runtime.db.query<{ tokens_in: number }, []>("SELECT tokens_in FROM run_log ORDER BY id").all();
    expect(logged.map((row) => row.tokens_in)).toEqual([150, 70, 100, 10]);
  });

  it("are charged once over the results of one query, which has one more per background subagent", async () => {
    const seen: number[] = [];
    const { usage } = await run(
      async function* () {
        yield reply("a", 1);
        yield total(1, 100, 10);
        yield reply("b", 1);
        yield total(1.25, 120, 12);
      },
      {
        onUsage: (turn) => {
          seen.push(turn.inputTokens);
        },
      },
    );
    expect(usage).toEqual({ inputTokens: 120, outputTokens: 12, costUsd: 1.25 });
    expect(seen).toEqual([100, 20]);
  });

  it("are charged in full when they began again", async () => {
    await run(async function* () {
      yield reply("a", 1);
      yield total(5, 1000, 100);
    });
    const second = await run(async function* () {
      yield reply("b", 1);
      yield total(1, 100, 10);
    });
    expect(second.usage).toEqual({ inputTokens: 100, outputTokens: 10, costUsd: 1 });
    expect(session()?.sdk_cost_total).toBe(1);
  });

  it("are not lost when a crash reports zeros", async () => {
    await run(async function* () {
      yield reply("a", 1);
      yield total(5, 1000, 100);
    });
    const crashed = await run(async function* () {
      yield reply("b", 7);
      yield result(0, "sdk-1", ["crashed"]);
    });
    expect(crashed.usage).toMatchObject({ inputTokens: 100, outputTokens: 7 });
    expect(session()?.sdk_cost_total).toBeGreaterThan(5);
  });
});

describe("a policy check that fails", () => {
  it("refuses the call, which the SDK would otherwise run", async () => {
    await run(async function* (use) {
      runtime.db.run("ALTER TABLE standing_rules RENAME TO gone");
      const answer = await use("Read", { file_path: path.join(workspace, "a.txt") });
      runtime.db.run("ALTER TABLE gone RENAME TO standing_rules");
      expect(answer.allowed).toBe(false);
      expect(answer.message).toStartWith("the call could not be checked");
      yield result(0);
    });
  });
});

describe("the folder a search names", () => {
  it("is read as the SDK reads it: ~ is its own home in DATA_DIR, and spaces are cut", async () => {
    await run(async function* (use) {
      for (const tool of ["Grep", "Glob"]) {
        for (const folder of ["~", "~/..", " ~/..", ` ${runtime.config.dataDir}`]) {
          expect([tool, folder, (await use(tool, { pattern: "x", path: folder })).allowed]).toEqual([
            tool,
            folder,
            false,
          ]);
        }
      }
      expect((await use("Grep", { pattern: "x", path: "build" })).allowed).toBe(true);
      yield result(0);
    });
  });

  it("starts at the shell's folder, so a path rule holds there too", async () => {
    mkdirSync(path.join(workspace, "private"));
    writeFileSync(
      runtime.config.policyPath,
      JSON.stringify({ rules: [{ tool: "Grep", path: "**/private", decision: "deny" }] }),
    );
    await run(async function* (use) {
      expect((await use("Grep", { pattern: "x", path: "." }, path.join(workspace, "private"))).allowed).toBe(false);
      expect((await use("Grep", { pattern: "x", path: "../build" }, path.join(workspace, "private"))).allowed).toBe(
        true,
      );
      yield result(0);
    });
  });

  it("may not hold a file that a path rule keeps from Grep", async () => {
    // Not "private": on macOS every temporary folder is below /private.
    mkdirSync(path.join(workspace, "sealed"));
    writeFileSync(path.join(workspace, "sealed", ".key"), "x");
    writeFileSync(path.join(workspace, "build", "a.txt"), "x");
    writeFileSync(
      runtime.config.policyPath,
      JSON.stringify({ rules: [{ tool: "Grep", path: "**/sealed/**", decision: "deny" }] }),
    );
    await run(async function* (use) {
      expect(await use("Grep", { pattern: "x" })).toMatchObject({
        allowed: false,
        message: expect.stringContaining("a file in this folder is kept"),
      });
      expect((await use("Grep", { pattern: "x", path: path.join(workspace, "sealed") })).allowed).toBe(false);
      expect((await use("Grep", { pattern: "x", path: path.join(workspace, "build") })).allowed).toBe(true);
      yield result(0);
    });
  });
});

describe("a subagent's tools list", () => {
  it("names the runtime's tools as the SDK knows them, without the parent's own", async () => {
    mkdirSync(runtime.config.agentsDir, { recursive: true });
    writeFileSync(
      path.join(runtime.config.agentsDir, "helper.md"),
      "---\nname: helper\ndescription: d\ntools: read_file, search_s*, notify_user\n---\nhelp",
    );
    await run(async function* (_use, { options }) {
      const { tools } = options.agents!["helper"]!;
      expect(tools).toContain("Read");
      expect(tools).toContain("mcp__runtime__search_sessions");
      expect(tools).not.toContain("mcp__runtime__notify_user");
      yield result(0);
    });
  });
});

describe("a read-only command", () => {
  const SAFE_ENV = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: SAFE_ENV, stdio: "pipe" });
  /** A sandbox is in use, as far as the engine is concerned. */
  const sandboxed = (extra: Partial<Config> = {}) => ({
    config: { ...runtime.config, sandbox: "docker" as const, ...extra },
  });

  /** What each command gets: "runs" without approval, or why it waits. */
  async function outcomes(commands: readonly string[], extra: Partial<SdkRunOptions> = sandboxed(), cwd = workspace) {
    const found: [string, string][] = [];
    await run(async function* (_use, { options }) {
      const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
      for (const command of commands) {
        const output = await hook(
          {
            hook_event_name: "PreToolUse",
            tool_name: "Bash",
            tool_input: { command },
            tool_use_id: command,
            session_id: "s",
            transcript_path: "",
            cwd,
          },
          command,
          { signal: new AbortController().signal },
        );
        const decided = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
        const asked = decided?.hookEventName === "PreToolUse" ? decided : undefined;
        found.push([command, asked ? `${asked.permissionDecision}: ${asked.permissionDecisionReason}` : "runs"]);
      }
      yield result(0);
    }, extra);
    return found;
  }
  const allRun = (commands: readonly string[]) => commands.map((command): [string, string] => [command, "runs"]);

  beforeEach(() => {
    writeFileSync(path.join(workspace, "a.md"), "alpha\n");
    writeFileSync(path.join(root, "private.txt"), "private\n");
    symlinkSync(path.join(root, "private.txt"), path.join(workspace, "link"));
    symlinkSync(root, path.join(workspace, "up"));
  });

  it("runs without approval on what the agent may read", async () => {
    const fine = [
      "ls",
      "ls -la build",
      "pwd",
      "cat a.md",
      `cat ${path.join(workspace, "a.md")}`,
      "cat 'a.md' \"build/new file\"",
      "head -n 5 a.md",
      "tail -5 a.md",
      "wc -l a.md",
      "grep -rn -i 'al pha' build a.md",
      "grep -A 2 --include=a.md -r alpha",
      "head -- a.md",
      // In quotes a pattern is only that.
      'grep -rn "al.*a" build',
      "grep -n '^[a-z]?' a.md",
      'grep -rn --include="*.md" alpha build',
      "tail -n +2 a.md",
    ];
    expect(await outcomes(fine)).toEqual(allRun(fine));
  });

  it("waits when it could show what Read would refuse, or something else than its words say", async () => {
    const outside = path.join(root, "private.txt");
    const asked = [
      `cat ${outside}`,
      `cat "${outside}"`,
      "cat link",
      "cat 'li'nk",
      "cat a.md link",
      "cat -- link",
      "cat -- -link",
      "head -n 1 link",
      "cat up/private.txt",
      "ls up",
      "ls ..",
      "cat ../private.txt",
      "cat up/../private.txt",
      "cat build/../link",
      "cat /proc/self/environ",
      "cat ~/.netrc",
      "cat a.md ~root/x",
      "cat *",
      "cat lin?",
      "cat [l]ink",
      'cat "lin"?',
      "cat 'x'*'y'",
      "cat a.md\u00a0link",
      "cat a.md\u3000link",
      "cat a.md\u2028link",
      "cat a.md\tlink",
      "cat a.md\nid",
      "cat a.md\rid",
      "cat $HOME/x",
      "cat `id`",
      "cat a.md | sh",
      "cat a.md > b.md",
      "LS_COLORS=x ls",
      "/bin/ls",
      "ls -L build",
      "ls -laR -H up",
      "ls --dereference",
      "ls --deref",
      "grep -f link a.md",
      "grep -flink a.md",
      "grep -if link a.md",
      "grep --file=link a.md",
      "grep --fil=link a.md",
      "grep --exclude-from=link -r x",
      "grep -R alpha",
      "grep --dereference-recursive alpha",
      "grep -rh alpha",
      "wc --files0-from=a.md",
      "wc --files0=a.md",
      "tail -f a.md",
      "tail -5f a.md",
      "tail --follow a.md",
      "tail +5f a.md",
      "cat -",
      "cat 'a.md",
      "find . -name x",
    ];
    const found = await outcomes(asked);
    expect(found.filter(([, what]) => !what.startsWith("ask: "))).toEqual([]);
    expect(found[2]).toEqual(["cat link", expect.stringMatching(/of link: path is outside the readable roots/)]);
  });

  it("waits outside the workspace, near hidden files, and without a sandbox", async () => {
    const asks = async (extra: Partial<Config>, cwd = workspace, command = "ls") =>
      (await outcomes([command], sandboxed(extra), cwd))[0]?.[1];
    expect(await asks({}, root)).toStartWith("ask: ");
    expect(await asks({ readRoots: [workspace, root], sandboxHidePaths: [] }, root)).toStartWith("ask: ");
    const reference = path.join(root, "reference");
    mkdirSync(reference);
    expect(await asks({ readRoots: [workspace, reference] }, workspace, `ls ${reference}`)).toBe("runs");
    const hidden = path.join(workspace, "build", "keys");
    mkdirSync(hidden);
    const hides = { sandboxHidePaths: [hidden] };
    expect(await asks(hides, workspace, "cat build/keys/id")).toStartWith("ask: ");
    expect(await asks(hides, workspace, "grep -r KEY build")).toStartWith("ask: ");
    expect(await asks({ sandbox: "none" })).toContain("no sandbox is available");
  });

  it("holds git to a repository the agent may read, with settings that run nothing", async () => {
    const repo = path.join(workspace, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    symlinkSync(path.join(root, "private.txt"), path.join(repo, "link"));
    const fine = [
      "git status",
      "git log --oneline -n 3 HEAD~2",
      'git log --since="2 weeks ago" -- a.md',
      "git diff --stat main..other",
      "git show HEAD^",
      "git branch -a",
    ];
    expect(await outcomes(fine, sandboxed(), repo)).toEqual(allRun(fine));
    const asked = [
      `git diff --no-index ${path.join(root, "private.txt")} a.md`,
      "git diff --no-index link a.md",
      "git diff a.md link",
      "git diff -Olink",
      "git diff --output=x",
      "git diff --outp=x",
      "git diff --ext-diff",
      "git log --textconv",
      "git -C .. log",
      "git -c core.pager=id log",
      "git --git-dir=../x log",
      "git log -p -- ../..",
      "git grep x",
    ];
    const found = await outcomes(asked, sandboxed(), repo);
    expect(found.filter(([, what]) => !what.startsWith("ask: "))).toEqual([]);

    const status = async (cwd = repo) => (await outcomes(["git status"], sandboxed(), cwd))[0]?.[1];
    git(repo, "remote", "add", "origin", "https://example.com/x.git");
    expect(await status()).toBe("runs");
    for (const [key, value] of [
      ["core.fsmonitor", "./run"],
      ["core.worktree", root],
      ["include.path", "../../x"],
      ["diff.x.textconv", "id"],
    ] as const) {
      git(repo, "config", key, value);
      expect([key, await status()]).toEqual([key, expect.stringContaining("settings that can make git run a program")]);
      git(repo, "config", "--unset", key);
      expect(await status()).toBe("runs");
    }
    const alternates = path.join(repo, ".git", "objects", "info", "alternates");
    writeFileSync(alternates, path.join(root, "objects"));
    expect(await status()).toContain("takes objects from another one");
    // The SDK's own sandbox leaves an empty one behind after any command.
    writeFileSync(alternates, "");
    expect(await status()).toBe("runs");
    rmSync(alternates);
    writeFileSync(path.join(repo, ".git", "hooks", "post-index-change"), "#!/bin/sh\n");
    expect(await status()).toContain("hooks that git may run");

    // A repository around the workspace holds files the agent may not read.
    git(root, "init", "-q");
    expect(await status(path.join(workspace, "build"))).toContain("outside the readable roots");
    const pointer = path.join(workspace, "pointer");
    mkdirSync(pointer);
    writeFileSync(path.join(pointer, ".git"), `gitdir: ${path.join(root, ".git")}\n`);
    expect(await status(pointer)).toContain("outside the readable roots");
    // A folder that only looks like a repository: git passes over it, to the one around the workspace.
    for (const [name, files] of [
      ["decoy", ["HEAD", "objects/a"]],
      ["broken", [".git/HEAD", ".git/objects/a", ".git/refs/a"]],
    ] as const) {
      for (const file of files) {
        mkdirSync(path.dirname(path.join(workspace, name, file)), { recursive: true });
        writeFileSync(path.join(workspace, name, file), "x");
      }
      expect(await status(path.join(workspace, name))).toStartWith("ask: ");
    }
  });

  it("holds git back in a repository that lists others, whose programs it would start", async () => {
    const outer = path.join(workspace, "outer");
    const inner = path.join(outer, "inner");
    const as = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    mkdirSync(inner, { recursive: true });
    for (const repo of [outer, inner]) git(repo, "init", "-q");
    // The size of this file is the number that marks a repository in the index.
    writeFileSync(path.join(outer, "size.bin"), Buffer.alloc(0o160000));
    git(outer, "add", "size.bin");
    git(outer, ...as, "commit", "-qm", "one");
    const status = async () => (await outcomes(["git status"], sandboxed(), outer))[0]?.[1];
    expect(await status()).toBe("runs");
    const shortened = await outcomes(["git log -p --submodule=diff", "git diff --subm=diff"], sandboxed(), outer);
    expect(shortened.filter(([, what]) => !what.startsWith("ask: "))).toEqual([]);

    git(inner, ...as, "commit", "-qm", "one", "--allow-empty");
    git(outer, ...as, "add", "inner");
    for (const version of ["2", "4"]) {
      git(outer, "update-index", "--index-version", version);
      expect([version, await status()]).toEqual([version, expect.stringContaining("holds others")]);
    }
  });

  it("comes without a checkpoint, and any other command after one", async () => {
    const script = async (extra: Partial<SdkRunOptions>) => {
      await run(async function* (use) {
        await use("Bash", { command: "cat a.md" });
        await use("Bash", { command: "node tidy.js" });
        yield result(0);
      }, extra);
      return (await listCheckpoints(runtime.config)).map((row) => row.label);
    };
    const saving = sandboxed({ checkpoints: true });
    // One that waits for the operator changes nothing yet.
    expect(await script(saving)).toEqual([]);
    const rules: PolicyRule[] = [{ tool: "Bash", command: "^node ", decision: "allow" }];
    const allowed = { ...saving, services: { ...runtime.services(), policy: { ...DEFAULT_POLICY, rules } } };
    expect(await script(allowed)).toEqual(["before Bash node tidy.js"]);

    // The agent learns when it cannot count on that.
    writeFileSync(path.join(runtime.config.checkpointsDir, "store.git", "HEAD"), "broken");
    writeFileSync(path.join(runtime.config.checkpointsDir, "store.git", "config"), "[broken");
    let told: unknown;
    await run(async function* (_use, { options }) {
      const [hook] = options.hooks?.PreToolUse?.[0]?.hooks ?? [];
      const call = {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "node tidy.js" },
        tool_use_id: "t",
        session_id: "s",
        transcript_path: "",
        cwd: workspace,
      } as const;
      told = await hook?.(call, "t", { signal: new AbortController().signal });
      yield result(0);
    }, allowed);
    expect(told).toMatchObject({
      hookSpecificOutput: { additionalContext: expect.stringContaining("no checkpoint: the workspace could not be") },
    });
  });

  it("waits for a way of running that hides what was read", async () => {
    await run(async function* (use) {
      expect((await use("Bash", { command: "ls", run_in_background: true })).allowed).toBe(false);
      expect((await use("Bash", { command: "ls", dangerouslyDisableSandbox: true })).allowed).toBe(false);
      expect((await use("Bash", { command: "ls", description: "list", timeout: 1000 })).allowed).toBe(true);
      yield result(0);
    }, sandboxed());
  });

  it("waits when a rule keeps files from the agent, and in an untrusted session", async () => {
    const actor = { workspaceDir: workspace, actor: "op" };
    for (const draft of [
      { tool: "read_file", decision: "deny", path: "**/secret*" },
      { tool: "search_files", decision: "ask", path: "**/secret*" },
      { tool: "read_file", decision: "deny" },
    ] as const) {
      const rule = addStandingRule(runtime.db, draft, actor);
      expect((await outcomes(["cat a.md"]))[0]?.[1]).toContain("your rules keep files from the agent");
      removeStandingRule(runtime.db, rule.id, "op");
    }
    expect((await outcomes(["cat a.md"]))[0]?.[1]).toBe("runs");
    const { event } = insertEvent(runtime.db, { source: "webhook", sourceId: "w", sessionKey: "s", payload: {} });
    expect((await outcomes(["cat a.md"], { ...sandboxed(), events: [event!] }))[0]?.[1]).toContain(
      "read untrusted content",
    );
  });

  it("can still be always allowed for one command, and leaves the operator's own rules alone", async () => {
    const call = { toolName: "sdk:Bash", args: { command: "cat link", cwd: workspace }, tainted: false };
    const offered = standingRuleFor(runtime.db, DEFAULT_POLICY, workspace, call);
    expect(offered).toMatchObject({ decision: "allow", command: "cat link", cwd: workspace });
    addStandingRule(runtime.db, offered!, { workspaceDir: workspace, actor: "op" });
    expect(await outcomes(["cat link"])).toEqual([["cat link", "runs"]]);
    expect((await outcomes(["cat up/private.txt"]))[0]?.[1]).toStartWith("ask: ");

    const own = (rules: PolicyRule[]) => ({
      ...sandboxed(),
      services: { ...runtime.services(), policy: { ...DEFAULT_POLICY, rules } },
    });
    const open = own([{ tool: "Bash", command: "^cat ", decision: "allow" }]);
    expect((await outcomes(["cat up/private.txt"], open))[0]?.[1]).toBe("runs");
    expect((await outcomes(["cat a.md"], own([])))[0]?.[1]).toStartWith("ask: ");
  });

  it("marks the session when it reads a file from an untrusted one, whatever way it is named", async () => {
    noteFileWritten(runtime.db, runtime.config, "a.md", { sessionKey: "other", tainted: true, replaced: true });
    symlinkSync(path.join(workspace, "a.md"), path.join(workspace, "build", "notes"));
    await run(async function* (_use, { options }) {
      for (const { hooks } of options.hooks!.PostToolUse!.filter((item) => item.matcher === undefined))
        for (const hook of hooks)
          await hook(
            {
              hook_event_name: "PostToolUse",
              tool_name: "Bash",
              tool_input: { command: "cat build/notes" },
              tool_response: { stdout: "alpha\n" },
              tool_use_id: "n",
              session_id: "s",
              transcript_path: "",
              cwd: workspace,
            },
            "n",
            { signal: new AbortController().signal },
          );
      yield result(0);
    }, sandboxed());
    expect(isSessionTainted(runtime.db, "default", "s")).toBe(true);
  });
});

describe("path rules on memory", () => {
  it("match the full path of the file", async () => {
    writeFileSync(
      runtime.config.policyPath,
      JSON.stringify({ rules: [{ tool: "write_memory", path: "**/notes/private/*", decision: "deny" }] }),
    );
    let refused: Awaited<ReturnType<Use>> | undefined;
    await run(async function* (use) {
      refused = await use("mcp__runtime__write_memory", { path: "./notes/private/a.md", content: "x" });
      yield result(0);
    });
    expect(refused?.allowed).toBe(false);
    expect(refused?.message).toContain("denied by policy");
  });
});
