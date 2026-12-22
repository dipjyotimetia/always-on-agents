import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Options, PermissionResult, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { runSdkAgent, sdkSandboxProblem, type SdkRunOptions } from "../src/agent/sdk-engine.js";
import { healthChecks } from "../src/cli/doctor.js";
import { databaseSummary } from "../src/cli/data.js";
import { createRuntime, type Runtime } from "../src/core/runtime.js";
import { isSessionTainted } from "../src/core/db.js";
import { insertEvent } from "../src/inbox/store.js";
import { assessExposure } from "../src/ops/exposure.js";
import { installationDoctor } from "../src/ops/installation.js";
import { submitApproval } from "../src/permissions/defer.js";

let root: string;
let workspace: string;
let runtime: Runtime;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "aoa-sdk-"));
  workspace = path.join(root, "workspace");
  mkdirSync(path.join(workspace, "build"), { recursive: true });
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"), workspaceDir: workspace, brain: "mock", engine: "claude-agent-sdk", sandbox: "none",
      browser: false, approvalSecret: "test-operator-secret-0123456789",
    },
  });
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

/** Only the fields the engine reads; the SDK's own types ask for many more. */
function sdkMessage(fields: object): SDKMessage {
  return JSON.parse(JSON.stringify(fields));
}

const base = { session_id: "sdk-1", parent_tool_use_id: null };

function reply(id: string, outputTokens: number, session = "sdk-1"): SDKMessage {
  const message = {
    ...base, type: "assistant", session_id: session, uuid: randomUUID(),
    message: {
      id, type: "message", role: "assistant", model: "claude-sonnet-5-5", content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: outputTokens, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  };
  return sdkMessage(message);
}

function result(cost: number, session = "sdk-1", errors?: string[]): SDKMessage {
  const message = {
    ...base, type: "result", session_id: session, uuid: randomUUID(), subtype: errors ? "error_during_execution" : "success",
    ...(errors ? { errors } : { result: "done" }), is_error: Boolean(errors), total_cost_usd: cost, num_turns: 1, modelUsage: {}, permission_denials: [],
    duration_ms: 0, duration_api_ms: 0, stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 },
  };
  return sdkMessage(message);
}

type Use = (tool: string, input: Record<string, unknown>, cwd?: string, agentId?: string) => Promise<{ allowed: boolean; message: string }>;

/** Puts a call through the hook and then the gate, as the SDK does when the hook does not refuse it. */
function caller(options: Options): Use {
  let n = 0;
  return async (tool, input, cwd = workspace, agentId) => {
    const id = `use-${++n}`;
    const signal = new AbortController().signal;
    const hook = options.hooks!.PreToolUse![0]!.hooks[0]!;
    const output = await hook({
      hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, tool_use_id: id, session_id: "s", transcript_path: "", cwd,
      ...(agentId ? { agent_id: agentId, agent_type: "helper" } : {}),
    }, id, { signal });
    const decided = "hookSpecificOutput" in output ? output.hookSpecificOutput : undefined;
    if (decided?.hookEventName === "PreToolUse" && decided.permissionDecision === "deny") {
      return { allowed: false, message: decided.permissionDecisionReason ?? "" };
    }
    const answer: PermissionResult | null = await options.canUseTool!(tool, input, { signal, toolUseID: id, requestId: id, ...(agentId ? { agentID: agentId } : {}) });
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
  const events = extra.events ?? [insertEvent(runtime.db, { source: "cli", sourceId: `e-${++seq}`, sessionKey: "s", payload: { text: "go" } }).event!];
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
    db: runtime.db, config: runtime.config, brain: runtime.brain, inboxId: "default", sessionKey: "s", services: runtime.services(),
    queryImpl: watched, ...extra, events,
  });
  if (failed !== undefined) throw failed;
  return outcome;
}

const session = () => runtime.db.query<{ sdk_session_id: string | null; sdk_cost_total: number }, []>(
  "SELECT sdk_session_id, sdk_cost_total FROM sessions WHERE session_key = 's'",
).get();
const deferredRows = () => runtime.db.query<{ id: string; status: string; arguments_json: string }, []>(
  "SELECT id, status, arguments_json FROM deferred_calls ORDER BY rowid",
).all();

function approve(id: string) {
  submitApproval(runtime.db, id, "approved", "op");
  return runtime.db.query<NonNullable<SdkRunOptions["events"][number]>, []>("SELECT * FROM events WHERE source = 'approval' ORDER BY id DESC").get()!;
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
    await run(async function* (use, { prompt }) {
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
    }, { events: [event] });
  });

  it("does not follow a link put in the approved folder's place", async () => {
    const event = await approved();
    rmSync(build(), { recursive: true });
    mkdirSync(path.join(workspace, "precious"));
    symlinkSync(path.join(workspace, "precious"), build());
    await run(async function* (use) {
      expect((await use("Bash", command, path.join(workspace, "precious"))).allowed).toBe(false);
      yield result(0);
    }, { events: [event] });
  });

  it("lets only a plain cd inside the workspace through unasked", async () => {
    symlinkSync(tmpdir(), path.join(workspace, "out"));
    const asked = [
      "cd ..", "cd /", "cd", "cd -", "cd ~", "cd out", "cd build && rm -rf x", "cd build; ls", "cd $(touch x)", 'cd "$HOME"', "cd build\nls", "cd build > x", "cd a b",
    ];
    await run(async function* (use) {
      for (const ok of ["cd build", "cd ./build", `cd "${build()}"`, "cd 'build'"]) expect([ok, (await use("Bash", { command: ok })).allowed]).toEqual([ok, true]);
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
  function task(tools: string) {
    mkdirSync(runtime.config.agentsDir, { recursive: true });
    writeFileSync(path.join(runtime.config.agentsDir, "reader.md"), `---\nname: reader\ndescription: d\ntools: ${tools}\n---\nread only`);
    const { event } = insertEvent(runtime.db, {
      source: "task", sourceId: `t-${++seq}`, sessionKey: "s", payload: { type: "task", taskId: "t", agent: "reader", goal: "g", parentSessionKey: "p" },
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
      expect(refused).toEqual({ allowed: false, message: "denied by policy: tool Write is not available to this agent" });
      expect((await use("Bash", { command: "cd build" })).allowed).toBe(false);
      expect((await use("Read", { file_path: path.join(workspace, "a.txt") })).allowed).toBe(true);
      expect(await options.canUseTool!("Write", write(), { signal: new AbortController().signal, toolUseID: "no-hook", requestId: "r" }))
        .toMatchObject({ behavior: "deny" });
      yield result(0);
    }, task("read_file, Grep"));
  });

  it("offers a delegating agent's subagents their tools but not the agent itself", async () => {
    await run(async function* (use, { options }) {
      expect(options.tools).toBeUndefined();
      expect((await use("Write", write())).allowed).toBe(false);
      expect((await use("Write", write(), workspace, "sub-1")).allowed).toBe(true);
      yield result(0);
    }, task("Read, Agent"));
  });
});

describe("the SDK conversation to resume", () => {
  const gone = "No conversation found with session ID: sdk-1";

  it("starts a new one when the old transcript is gone", async () => {
    await run(async function* () { yield reply("m1", 1); yield result(5); });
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
    await run(async function* () { yield reply("m1", 1); yield result(5); });
    let tries = 0;
    const failing = (message: string) => async function* (): AsyncGenerator<SDKMessage> {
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
    await run(async function* () { yield result(0, "sdk-1", ["Sandbox required but unavailable"]); });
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
    await run(async function* () { yield reply("m", 1); yield result(1); });
    const seen: number[] = [];
    const { usage } = await run(cut, { onUsage: (turn) => { seen.push(turn.inputTokens); } });
    expect(seen).toEqual([100, 100]);
    expect(usage).toMatchObject({ inputTokens: 200, outputTokens: 30 });
    const cost = usage.costUsd;
    expect(cost).toBeGreaterThan(0);
    // The SDK's running total includes the run that was cut off.
    const next = await run(async function* () { yield reply("n", 1); yield result(1 + cost + 0.5); });
    expect(next.usage.costUsd).toBeCloseTo(0.5);
  });

  it("is billed when STOP ends it too", async () => {
    await run(async function* () { yield reply("m", 1); yield result(1); });
    const stop = new AbortController();
    let tokens = 0;
    const stopped = run(async function* () { yield reply("a", 20); stop.abort(); throw new SdkError("stopped"); }, {
      signal: stop.signal, onUsage: (turn) => { tokens += turn.inputTokens + turn.outputTokens; },
    });
    expect(await stopped.then(() => "finished", () => "threw")).toBe("threw");
    expect(tokens).toBe(120);
    expect(session()?.sdk_cost_total).toBeGreaterThan(1);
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
        config: runtime.config, db: runtime.db, installation: await installationDoctor(runtime.config), database: databaseSummary(runtime.config),
        exposure: assessExposure(runtime.config, { runningAsRoot: false }), pricing: { warnings: [] }, sandbox: "bwrap", sandboxProbe: "hidden", probe: false,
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
