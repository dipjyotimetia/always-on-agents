import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import type { Config } from "../src/core/config.js";
import { insertEvent } from "../src/inbox/store.js";
import { StallDetector, stableJson } from "../src/agent/stall.js";
import { scanPatch } from "../src/agent/gates.js";
import { outlineText } from "../src/tools/outline.js";
import { loadAgents } from "../src/agent/custom-agents.js";
import type { AgentMessage, Brain, BrainInput, BrainOutput, ToolCall } from "../src/agent/types.js";

let root: string;
let dataDir: string;
let workspace: string;
let runtime: Runtime | undefined;

function config(extra: Partial<Config> = {}): Partial<Config> {
  return {
    dataDir,
    workspaceDir: workspace,
    brain: "mock",
    minFollowupSeconds: 0,
    maxRunsPerDay: 1000,
    maxTokensPerDay: 10_000_000,
    sandbox: "none",
    compactWithModel: false,
    browser: false,
    approvalSecret: "test-operator-secret-0123456789",
    ...extra,
  };
}

let seq = 0;
function call(name: string, args: Record<string, unknown>): ToolCall {
  seq += 1;
  return { id: `call-${seq}`, name, arguments: args };
}

function isSubagent(input: BrainInput): boolean {
  const [first] = input.messages;
  return first?.role === "system" && first.content.includes("You are a subagent");
}

function toolResults(messages: AgentMessage[]): string[] {
  return messages.filter((m) => m.role === "tool").map((m) => m.content);
}

function repairs(messages: AgentMessage[]): number {
  return messages.filter((m) => m.role === "user" && m.content.startsWith("Verification failed")).length;
}

const Report = z.object({
  agent: z.string(),
  status: z.string(),
  report: z.string(),
  verification: z
    .object({
      command: z.string(),
      passed: z.boolean(),
      passedBefore: z.boolean().optional(),
      regression: z.boolean(),
      repairRounds: z.number(),
      output: z.string().optional(),
    })
    .optional(),
  flags: z.array(z.string()).optional(),
});

/** A parent that delegates one task to `agent`, then forwards the reports to the operator. */
function delegatingBrain(agent: string, workdir: string | undefined, sub: (input: BrainInput) => BrainOutput): Brain {
  return {
    async complete(input) {
      if (isSubagent(input)) return sub(input);
      const results = toolResults(input.messages);
      if (results.length === 0) {
        return {
          type: "tool_calls",
          toolCalls: [
            call("delegate", { tasks: [{ agent, goal: "make the change", ...(workdir ? { workdir } : {}) }] }),
          ],
        };
      }
      return { type: "tool_calls", toolCalls: [call("notify_user", { text: results[0] ?? "" })] };
    },
  };
}

async function delegateOnce(brain: Brain, extra: Partial<Config> = {}): Promise<z.infer<typeof Report>> {
  runtime = createRuntime({ config: config(extra), brain });
  insertEvent(runtime.db, { source: "cli", sourceId: `g-${seq}`, sessionKey: "guard", payload: { text: "go" } });
  await runtime.runOnce();
  const body =
    runtime.db.query<{ body: string }, []>("SELECT body FROM outbox WHERE channel = 'notification'").get()?.body ??
    "[]";
  const [report] = z.array(Report).parse(JSON.parse(body));
  if (!report) throw new Error("no report");
  return report;
}

function writeAgent(name: string, frontmatter: string): void {
  const dir = path.join(dataDir, "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${name}.md`), `---\nname: ${name}\n${frontmatter}\n---\nYou change code.`);
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-guard-"));
  dataDir = path.join(root, "data");
  workspace = path.join(root, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  rmSync(root, { recursive: true, force: true });
});

describe("stall detection", () => {
  it("warns at the limit and stops two repeats later; changed results do not count", () => {
    const stall = new StallDetector(3);
    const same = call("read_file", { path: "a.txt" });
    expect(stall.record(same, "x").kind).toBe("ok");
    expect(stall.record(call("read_file", { path: "a.txt" }), "y").kind).toBe("ok");
    expect(stall.record(same, "x").kind).toBe("ok");
    expect(stall.record(same, "x").kind).toBe("warn");
    expect(stall.record(same, "x").kind).toBe("warn");
    expect(stall.record(same, "x").kind).toBe("stop");
    expect(new StallDetector(0).record(same, "x").kind).toBe("ok");
  });

  it("treats argument order and idempotency keys as the same call", () => {
    expect(stableJson({ b: 1, a: [{ d: 2, c: 3 }], idempotencyKey: "k" })).toBe(
      stableJson({ a: [{ c: 3, d: 2 }], b: 1 }),
    );
  });

  it("stops a main run that repeats the same call and tells the operator", async () => {
    writeFileSync(path.join(workspace, "same.txt"), "unchanged");
    let turns = 0;
    const brain: Brain = {
      async complete() {
        turns += 1;
        return { type: "tool_calls", toolCalls: [call("read_file", { path: "same.txt" })] };
      },
    };
    runtime = createRuntime({ config: config(), brain });
    insertEvent(runtime.db, { source: "cli", sourceId: "stall-1", sessionKey: "stall", payload: { text: "go" } });
    await runtime.runOnce();
    expect(turns).toBe(5);
    const body =
      runtime.db.query<{ body: string }, []>("SELECT body FROM outbox WHERE channel = 'notification'").get()?.body ??
      "";
    expect(body).toContain("going in circles");
  });
});

describe("verify gate", () => {
  it("parses verify from agent frontmatter", () => {
    writeAgent("coder", "tools: write_file\nverify: bun run check");
    expect(loadAgents(path.join(dataDir, "agents")).get("coder")?.verify).toBe("bun run check");
  });

  it("sends a failing check back for repair and completes once it passes", async () => {
    writeAgent("coder", "tools: write_file, read_file\nverify: test -f repo/done.txt");
    mkdirSync(path.join(workspace, "repo"));
    const report = await delegateOnce(
      delegatingBrain("coder", undefined, (input) => {
        const rounds = repairs(input.messages);
        if (rounds === 0) return { type: "message", content: "all done, tests pass" };
        if (toolResults(input.messages).length === 0) {
          return { type: "tool_calls", toolCalls: [call("write_file", { path: "repo/done.txt", content: "ok" })] };
        }
        return { type: "message", content: "created repo/done.txt" };
      }),
    );
    expect(report.status).toBe("completed");
    expect(existsSync(path.join(workspace, "repo/done.txt"))).toBe(true);
    expect(report.verification).toMatchObject({
      passed: true,
      passedBefore: false,
      regression: false,
      repairRounds: 1,
    });
  });

  it("reports a regression when a passing check fails after the change, after the repair rounds run out", async () => {
    writeAgent("coder", "tools: write_file\nverify: test ! -f broken.txt");
    let replies = 0;
    const report = await delegateOnce(
      delegatingBrain("coder", undefined, (input) => {
        if (toolResults(input.messages).length === 0) {
          return { type: "tool_calls", toolCalls: [call("write_file", { path: "broken.txt", content: "x" })] };
        }
        replies += 1;
        return { type: "message", content: "done" };
      }),
      { verifyRepairRounds: 2 },
    );
    expect(replies).toBe(3);
    expect(report.status).toBe("verify_failed");
    expect(existsSync(path.join(workspace, "broken.txt"))).toBe(false);
    expect(report.verification).toMatchObject({ passed: false, passedBefore: true, regression: true, repairRounds: 2 });
    expect(report.verification?.output).toContain("exit 1");
  });

  it("runs the check in the task's workdir and refuses a workdir outside the workspace", async () => {
    writeAgent("coder", "tools: write_file\nverify: test -f marker");
    mkdirSync(path.join(workspace, "proj"));
    writeFileSync(path.join(workspace, "proj", "marker"), "");
    const report = await delegateOnce(
      delegatingBrain("coder", "proj", () => ({ type: "message", content: "nothing to do" })),
    );
    expect(report.status).toBe("completed");
    await runtime?.close();
    const outside: Brain = {
      async complete(input) {
        const results = toolResults(input.messages);
        if (results.length === 0) {
          return {
            type: "tool_calls",
            toolCalls: [call("delegate", { tasks: [{ agent: "coder", goal: "x", workdir: "../.." }] })],
          };
        }
        return { type: "tool_calls", toolCalls: [call("notify_user", { text: results[0] ?? "" })] };
      },
    };
    runtime = createRuntime({ config: config(), brain: outside });
    insertEvent(runtime.db, { source: "cli", sourceId: "wd", sessionKey: "wd", payload: { text: "go" } });
    await runtime.runOnce();
    const body =
      runtime.db.query<{ body: string }, []>("SELECT body FROM outbox WHERE channel = 'notification'").get()?.body ??
      "";
    expect(body).toContain("workdir");
  });

  it("flags test-weakening changes for review", async () => {
    writeAgent("coder", "tools: write_file");
    const report = await delegateOnce(
      delegatingBrain("coder", undefined, (input) => {
        if (toolResults(input.messages).length === 0) {
          return {
            type: "tool_calls",
            toolCalls: [call("write_file", { path: "tests/math.test.ts", content: 'it.skip("adds", () => {});\n' })],
          };
        }
        return { type: "message", content: "fixed" };
      }),
    );
    expect(report.status).toBe("needs_review");
    expect(existsSync(path.join(workspace, "tests/math.test.ts"))).toBe(false);
    expect(report.flags?.join("\n")).toContain("tests/math.test.ts:1: skips or narrows tests");
  });
});

describe("shortcut scan", () => {
  it("finds skips, mocks, silenced checks, removed assertions and deleted tests", () => {
    const patch = [
      "diff --git a/src/pay.test.ts b/src/pay.test.ts",
      "--- a/src/pay.test.ts",
      "+++ b/src/pay.test.ts",
      "@@ -10,2 +10,1 @@",
      "-  expect(total).toBe(5);",
      "-  expect(fee).toBe(1);",
      '+  vi.mock("./pay");',
      "diff --git a/src/pay.ts b/src/pay.ts",
      "--- a/src/pay.ts",
      "+++ b/src/pay.ts",
      "@@ -3,0 +4,1 @@",
      "+  // @ts-ignore",
      "diff --git a/tests/test_api.py b/tests/test_api.py",
      "deleted file mode 100644",
    ].join("\n");
    const flags = scanPatch(patch).join("\n");
    expect(flags).toContain("src/pay.test.ts:10: adds a mock");
    expect(flags).toContain("src/pay.test.ts: removes 2 more assertion lines than it adds");
    expect(flags).toContain("src/pay.ts:4: silences a type or lint check");
    expect(flags).toContain("tests/test_api.py: deletes a test file");
  });

  it("does not flag a rewritten assertion or ordinary code", () => {
    const patch = [
      "diff --git a/a.test.ts b/a.test.ts",
      "@@ -1,1 +1,1 @@",
      "-  expect(x).toBe(1);",
      "+  expect(x).toBe(2);",
      "diff --git a/src/a.ts b/src/a.ts",
      "@@ -1,0 +1,1 @@",
      "+export const skip = (n: number) => n + 1;",
    ].join("\n");
    expect(scanPatch(patch)).toEqual([]);
  });
});

describe("outline_file", () => {
  it("lists TypeScript declarations with line numbers and skips control flow", () => {
    const source = [
      'import x from "y";',
      "export interface Shape { area(): number }",
      "export async function load(path: string): Promise<void> {",
      "  if (path) {",
      "    return;",
      "  }",
      "}",
      "export const add = (a: number, b: number) => a + b;",
      "class Box {",
      "  constructor(private size: number) {",
      "  }",
      "  area(): number {",
      "    return this.size;",
      "  }",
      "}",
    ].join("\n");
    const outline = outlineText("shapes.ts", source);
    expect(outline).toContain("2\texport interface Shape");
    expect(outline).toContain("3\texport async function load(path: string): Promise<void>");
    expect(outline).toContain("8\texport const add");
    expect(outline).toContain("9\tclass Box");
    expect(outline).toContain("12\t  area(): number");
    expect(outline).not.toContain("if (path)");
  });

  it("outlines Python and Markdown, and refuses unknown types", () => {
    expect(outlineText("m.py", "class A:\n    def f(self):\n        pass\nasync def g():\n    pass")).toContain(
      "4\tasync def g():",
    );
    expect(outlineText("README.md", "# Title\ntext\n## Part")).toContain("3\t## Part");
    expect(() => outlineText("data.bin", "x")).toThrow("no outline");
  });

  it("is a read tool the agent can call", async () => {
    writeFileSync(path.join(workspace, "lib.py"), "def main():\n    pass\n");
    let seen = "";
    const brain: Brain = {
      async complete(input) {
        const results = toolResults(input.messages);
        if (results.length === 0) return { type: "tool_calls", toolCalls: [call("outline_file", { path: "lib.py" })] };
        seen = results[0] ?? "";
        return { type: "tool_calls", toolCalls: [call("record_silence", { reason: "done" })] };
      },
    };
    runtime = createRuntime({ config: config(), brain });
    insertEvent(runtime.db, { source: "cli", sourceId: "o-1", sessionKey: "o", payload: { text: "go" } });
    await runtime.runOnce();
    expect(seen).toContain("1\tdef main():");
  });
});
