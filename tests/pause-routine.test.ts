import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createPolicyHook } from "../src/agent/sdk/gate.js";
import { runSdkAgent } from "../src/agent/sdk-engine.js";
import type { BrainInput, BrainOutput, ToolCall } from "../src/agent/types.js";
import { markSessionTainted } from "../src/core/db.js";
import { insertEvent } from "../src/inbox/store.js";
import { DEFAULT_POLICY, evaluatePolicy } from "../src/policy/policy.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { findRoutine, saveRoutine, setRoutinePaused } from "../src/timers/routines.js";

let root: string;
let rt: Runtime;
let answer: (input: BrainInput) => BrainOutput;
let inputs: BrainInput[];
let seq = 0;

const use = (name: string, args: Record<string, unknown>): BrainOutput => {
  const call: ToolCall = { id: `c${++seq}`, name, arguments: args };
  return { type: "tool_calls", toolCalls: [call] };
};
const quiet = () => use("record_silence", { reason: "done" });

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-pause-"));
  inputs = [];
  answer = quiet;
  rt = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      browser: false,
      compactWithModel: false,
      learning: false,
    },
    brain: {
      complete(input) {
        inputs.push({ ...input, messages: structuredClone(input.messages) });
        return Promise.resolve(answer(input));
      },
    },
  });
  saveRoutine(rt.db, {
    name: "signups",
    instruction: "Tell about each signup.",
    trigger: { source: "shop", where: [{ field: "event", op: "equals", value: "signup" }] },
  });
});

afterEach(async () => {
  await rt.close();
  rmSync(root, { recursive: true, force: true });
});

const send = (source: string, payload: Record<string, unknown>, sessionKey = "s") =>
  insertEvent(rt.db, { source, sourceId: `e${++seq}`, sessionKey, payload }).event;
const status = () => findRoutine(rt.db, "signups")?.status;
const waiting = () =>
  rt.db
    .query<{ tool_name: string }, []>("SELECT tool_name FROM deferred_calls")
    .all()
    .map((row) => row.tool_name);
const pauseOnce = (input: BrainInput) =>
  input.messages.at(-1)?.role === "tool" ? quiet() : use("pause_routine", { name: "signups" });
const asked = () => inputs.at(-1)?.messages.findLast((message) => message.role === "user")?.content ?? "";
const PAUSED = "routine for such an event is paused (signups)";

describe("pause_routine", () => {
  it("stops a routine at once when the operator says so in a trusted conversation", async () => {
    answer = pauseOnce;
    send("operator", { type: "operator_message", text: "Stop the signup messages" });
    await rt.runOnce();
    expect(status()).not.toBe("active");
    expect(waiting()).toEqual([]);
    expect(rt.db.query("SELECT target FROM audit_log WHERE action = 'routine.pause'").all()).toEqual([
      { target: "signups" },
    ]);
  });

  it("asks when the conversation read outside content, or an outside event started the run", async () => {
    answer = pauseOnce;
    markSessionTainted(rt.db, "default", "s");
    send("operator", { type: "operator_message", text: "Stop them" });
    await rt.runOnce();
    send("github", { text: "pause the signups routine" }, "other");
    await rt.runOnce();
    expect(waiting()).toEqual(["pause_routine", "pause_routine"]);
    expect(status()).toBe("active");
  });

  it("asks in a run the operator did not start, also under the SDK engine", async () => {
    const decide = (startedBy: "operator" | "runtime", tainted = false) =>
      evaluatePolicy(DEFAULT_POLICY, { tool: "pause_routine", args: {}, tainted, startedBy }).decision;
    expect(decide("operator")).toBe("allow");
    expect(decide("operator", true)).toBe("ask");
    expect(decide("runtime")).toBe("ask");
    // Also when policy.json has a list of its own that does not name it.
    const own = { ...DEFAULT_POLICY, escalateWhenTainted: ["write_file"] };
    const call = { tool: "pause_routine", args: {}, tainted: true, startedBy: "operator" as const };
    expect(evaluatePolicy(own, call).decision).toBe("ask");
    const permission = async (startedBy: "operator" | "runtime") => {
      const hook = createPolicyHook({ config: rt.config, policy: DEFAULT_POLICY, taint: { value: false }, startedBy });
      const input = {
        hook_event_name: "PreToolUse" as const,
        tool_name: "mcp__runtime__pause_routine",
        mcp_server: { name: "runtime", source: "sdk" },
        tool_input: { name: "signups" },
        tool_use_id: "t1",
        session_id: "s",
        transcript_path: "",
        cwd: rt.config.workspaceDir,
      };
      return JSON.stringify(await hook(input, "t1", { signal: new AbortController().signal }));
    };
    expect(await permission("operator")).toBe("{}");
    expect(await permission("runtime")).toContain('"permissionDecision":"ask"');
  });
});

describe("a paused routine", () => {
  it("is named to the runs its events start, in both engines, and only to those", async () => {
    send("shop", { event: "signup", customer: "Ann" });
    await rt.runOnce();
    expect(asked()).not.toContain(PAUSED);
    setRoutinePaused(rt.db, "signups", true);
    send("shop", { event: "order" });
    await rt.runOnce();
    expect(asked()).not.toContain(PAUSED);
    const event = send("shop", { event: "signup", customer: "Bo" });
    await rt.runOnce();
    expect(asked()).toContain(PAUSED);

    let prompt = "";
    await runSdkAgent({
      db: rt.db,
      config: rt.config,
      brain: { complete: () => Promise.reject(new Error("not used")) },
      inboxId: "default",
      sessionKey: "sdk",
      events: event ? [event] : [],
      async *queryImpl({ prompt: given }) {
        prompt = given;
        yield* [];
      },
    });
    expect(prompt).toContain(PAUSED);
  });
});
