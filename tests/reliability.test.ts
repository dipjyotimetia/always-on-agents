import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { getRunsToday } from "../src/core/budgets.js";
import type { Config } from "../src/core/config.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { insertEvent, markEventsFailed, reopenDead } from "../src/inbox/store.js";
import { loadMcpRuntime, saveMcpServer, saveMcpToken } from "../src/mcp/store.js";
import { getBacklogMetrics } from "../src/ops/metrics.js";
import { pruneHistory } from "../src/ops/retention.js";
import { createWebhookDelivery, runDispatcher } from "../src/outbox/dispatcher.js";
import { claimPendingOutbox, enqueueOutbox } from "../src/outbox/store.js";
import { createDeferredCall, expireDeferredCalls, getDeferredCall, submitApproval } from "../src/permissions/defer.js";
import { DEFAULT_POLICY, evaluatePolicy } from "../src/policy/policy.js";
import { policyVerdict } from "../src/agent/verdict.js";
import { untrustedGitDir } from "../src/tools/git-safety.js";
import { checkpoint, describeCheckpoint, diffCheckpoint, listCheckpoints, rollback } from "../src/tools/checkpoint.js";
import { executeSystemTool } from "../src/agent/system-tools.js";
import { McpManager } from "../src/tools/mcp.js";
import { runCommand } from "../src/tools/sandbox.js";
import { fetchChecked } from "../src/tools/web.js";
import { stageWorkspace } from "../src/tools/workspace.js";
import type { Brain, BrainInput, BrainOutput, ToolCall } from "../src/agent/types.js";
import { failureKind } from "../src/util/failures.js";
import {
  fundAccount,
  inboxAccount,
  placeHold,
  releaseExpiredHolds,
  settleHold,
  walletTotals,
} from "../src/wallet/ledger.js";

let root: string;
let workspace: string;
let runtime: Runtime;

const config = (extra: Partial<Config> = {}): Partial<Config> => ({
  dataDir: path.join(root, "data"),
  workspaceDir: workspace,
  brain: "mock",
  sandbox: "none",
  compactWithModel: false,
  approvalSecret: "test-operator-secret-0123456789",
  ...extra,
});

let seq = 0;
const call = (name: string, args: Record<string, unknown>): ToolCall => ({ id: `r-${++seq}`, name, arguments: args });
const brainOf = (step: (input: BrainInput) => BrainOutput): Brain => ({ complete: async (input) => step(input) });

async function restart(extra: Partial<Config>, brain?: Brain): Promise<void> {
  await runtime.close();
  runtime = createRuntime({ config: config(extra), ...(brain ? { brain } : {}) });
}

const events = () =>
  runtime.db
    .query<
      { id: number; source: string; status: string; attempts: number; payload: string; next_attempt_at: string | null },
      []
    >("SELECT id, source, status, attempts, payload, next_attempt_at FROM events ORDER BY id")
    .all();
const outbox = () =>
  runtime.db
    .query<{ body: string; status: string; meta: string }, []>("SELECT body, status, meta FROM outbox ORDER BY id")
    .all();
const runDue = async () => {
  runtime.db.run("UPDATE events SET next_attempt_at = NULL WHERE status = 'pending'");
  await runtime.runOnce();
};

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-reliability-"));
  workspace = path.join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  runtime = createRuntime({ config: config() });
});
afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

describe("git without approval", () => {
  const verdict = (tool: string, args: Record<string, unknown>) =>
    evaluatePolicy(DEFAULT_POLICY, { tool, args }).decision;

  it("asks before writing a .git file, not only inside .git", () => {
    for (const tool of ["write_file", "Write", "Edit"]) {
      expect(verdict(tool, { resolvedPath: `${workspace}/sub/.git` })).toBe("ask");
      expect(verdict(tool, { resolvedPath: `${workspace}/.git/config` })).toBe("ask");
      expect(verdict(tool, { resolvedPath: `${workspace}/.gitignore` })).toBe("allow");
    }
  });

  it("allows git commands that only read", () => {
    const run = (command: string) => verdict("run_command", { command });
    for (const command of [
      "git status",
      "git log --oneline -20",
      'git log --format="%h %s" -5',
      "git diff HEAD -- src/a.ts",
      "git show HEAD~1:file",
      "git branch",
      "git branch -a",
      "git branch --show-current",
      'grep -rn "foo bar" src',
    ]) {
      expect([command, run(command)]).toEqual([command, "allow"]);
    }
    for (const command of [
      "git branch -D main",
      "git branch new",
      "git branch -a -f main HEAD~3",
      "git diff --output=x",
      'git diff "--output=x"',
      "git diff --out'put'=x",
      "git diff *",
      "git diff --ext-diff",
      "git log --textconv",
      "git push",
    ]) {
      expect([command, run(command)]).toEqual([command, "ask"]);
    }
  });

  it("asks when the repository's own settings are in a writable folder", () => {
    const cfg = runtime.config;
    mkdirSync(path.join(workspace, ".git"));
    writeFileSync(path.join(workspace, ".git", "HEAD"), "ref: refs/heads/main\n");
    mkdirSync(path.join(workspace, "sub", "fake"), { recursive: true });
    expect(untrustedGitDir(cfg, "sub")).toBeUndefined();
    writeFileSync(path.join(workspace, "sub", ".git"), "gitdir: ./fake\n");
    expect(untrustedGitDir(cfg, "sub")).toContain("can write");
    writeFileSync(path.join(workspace, "sub", ".git"), "gitdir: ../.git/modules/sub\n");
    expect(untrustedGitDir(cfg, "sub")).toBeUndefined();
    const bare = path.join(workspace, "bare");
    for (const dir of ["objects", "refs"]) mkdirSync(path.join(bare, dir), { recursive: true });
    writeFileSync(path.join(bare, "HEAD"), "ref: refs/heads/main\n");
    expect(untrustedGitDir(cfg, "bare")).toContain("laid out as a git repository");
    const ctx = { config: cfg, taint: { value: false }, policy: { ...DEFAULT_POLICY, rules: DEFAULT_POLICY.rules } };
    expect(policyVerdict(ctx, call("run_command", { command: "git status", cwd: "bare" })).decision).toBe("ask");
  });
});

describe("workspace copies", () => {
  it("lets parallel jobs publish different files and removes what a job deleted", () => {
    mkdirSync(path.join(workspace, "src"));
    writeFileSync(path.join(workspace, "src", "old"), "old");
    const first = stageWorkspace(runtime.config);
    const second = stageWorkspace(runtime.config);
    try {
      writeFileSync(path.join(first.config.workspaceDir, "src", "a"), "one");
      writeFileSync(path.join(second.config.workspaceDir, "src", "b"), "two");
      rmSync(path.join(second.config.workspaceDir, "src", "old"));
      mkdirSync(path.join(second.config.workspaceDir, "src", "deep", "er"), { recursive: true });
      writeFileSync(path.join(second.config.workspaceDir, "src", "deep", "er", "c"), "three");
      first.promote();
      second.promote();
      expect(readFileSync(path.join(workspace, "src", "a"), "utf8")).toBe("one");
      expect(readFileSync(path.join(workspace, "src", "b"), "utf8")).toBe("two");
      expect(readFileSync(path.join(workspace, "src", "deep", "er", "c"), "utf8")).toBe("three");
      expect(existsSync(path.join(workspace, "src", "old"))).toBe(false);
    } finally {
      first.close();
      second.close();
    }
  });

  it("leaves links, nested repositories and dependencies in place", () => {
    mkdirSync(path.join(workspace, "repo", ".git"), { recursive: true });
    writeFileSync(path.join(workspace, "repo", ".git", "HEAD"), "x");
    writeFileSync(path.join(workspace, "repo", "code"), "v1");
    mkdirSync(path.join(workspace, "node_modules", "pkg"), { recursive: true });
    symlinkSync("code", path.join(workspace, "repo", "link"));
    const job = stageWorkspace(runtime.config);
    try {
      expect(job.skipped.sort()).toEqual(["node_modules", "repo/.git", "repo/link"]);
      writeFileSync(path.join(job.config.workspaceDir, "repo", "code"), "v2");
      job.promote();
      expect(readFileSync(path.join(workspace, "repo", "link"), "utf8")).toBe("v2");
      expect(existsSync(path.join(workspace, "repo", ".git", "HEAD"))).toBe(true);
      expect(existsSync(path.join(workspace, "node_modules", "pkg"))).toBe(true);
      // Taking a name the copy left out is a conflict, not an overwrite.
      writeFileSync(path.join(job.config.workspaceDir, "repo", "link"), "mine");
      expect(job.promote).toThrow("Workspace changed");
    } finally {
      job.close();
    }
  });

  it("rolls back every file when one cannot be published", () => {
    writeFileSync(path.join(workspace, "a"), "a");
    writeFileSync(path.join(workspace, "thing"), "file");
    const job = stageWorkspace(runtime.config);
    try {
      writeFileSync(path.join(job.config.workspaceDir, "a"), "changed");
      mkdirSync(path.join(job.config.workspaceDir, "new"));
      writeFileSync(path.join(job.config.workspaceDir, "new", "x"), "x");
      writeFileSync(path.join(workspace, "new"), "someone else's");
      expect(job.promote).toThrow("Workspace changed");
      expect(readFileSync(path.join(workspace, "a"), "utf8")).toBe("a");
      expect(readFileSync(path.join(workspace, "new"), "utf8")).toBe("someone else's");
    } finally {
      job.close();
    }
  });

  it("tells the session that a task's workspace is too large, and what fits", async () => {
    writeFileSync(path.join(workspace, "data.bin"), Buffer.alloc(17 * 1024 * 1024));
    insertEvent(runtime.db, {
      source: "task",
      sourceId: "t1",
      sessionKey: "task:t1",
      payload: { taskId: "t1", goal: "x", parentSessionKey: "main" },
    });
    for (let attempt = 0; attempt < 3; attempt++) await runDue();
    const report = events().find((event) => event.source === "task_result")?.payload;
    expect(report).toContain("may hold 16 MiB in 8192 files and folders");
  });

  it("runs a background task in a workspace with a nested repository", async () => {
    mkdirSync(path.join(workspace, "repo", ".git"), { recursive: true });
    let system = "";
    await restart(
      {},
      brainOf((input) => {
        system ||= input.messages[0]?.content ?? "";
        return input.messages.some((message) => message.role === "tool")
          ? { type: "message", content: "done" }
          : { type: "tool_calls", toolCalls: [call("write_file", { path: "repo/out.txt", content: "hi" })] };
      }),
    );
    insertEvent(runtime.db, {
      source: "task",
      sourceId: "t1",
      sessionKey: "task:t1",
      payload: { taskId: "t1", goal: "x", parentSessionKey: "main" },
    });
    await runtime.runOnce();
    expect(events()[0]?.status).toBe("done");
    expect(readFileSync(path.join(workspace, "repo", "out.txt"), "utf8")).toBe("hi");
    expect(system).toContain("not in the copy, and cannot be changed here: repo/.git");
  });
});

describe("a workspace with files the agent cannot use", () => {
  const file = (name: string) => path.join(workspace, name);
  // Without the developer's own settings.
  const gitIn = (folder: string, ...args: string[]) => {
    const settings = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const result = Bun.spawnSync(["git", "-C", file(folder), ...settings, ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
    });
    expect(result.stderr.toString() + result.exitCode).toEndWith("0");
    return result.stdout.toString();
  };
  const repository = (folder: string) => {
    mkdirSync(file(folder));
    gitIn(folder, "init", "-q");
  };
  /** What the model gets back from these calls, made one a turn. */
  async function results(...steps: ToolCall[]): Promise<string[]> {
    let seen: string[] = [];
    await restart(
      {},
      brainOf(({ messages }) => {
        seen = messages.flatMap((message) => (message.role === "tool" ? [message.content] : []));
        const step = steps[seen.length];
        return step ? { type: "tool_calls", toolCalls: [step] } : { type: "message", content: "" };
      }),
    );
    insertEvent(runtime.db, { source: "cli", sourceId: `c${++seq}`, sessionKey: "s", payload: { text: "go" } });
    await runtime.runOnce();
    return seen;
  }

  it("does not damage a file in another character set, and says what is binary", async () => {
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x20, 0x6f, 0x6e, 0x65]);
    writeFileSync(file("latin.txt"), latin);
    writeFileSync(file("windows.txt"), Buffer.from("\ufeffhi", "utf16le"));
    writeFileSync(file("photo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0]));
    const seen = await results(
      call("edit_file", { path: "latin.txt", old_text: "one", new_text: "two" }),
      call("read_file", { path: "windows.txt" }),
      call("read_file", { path: "photo.png" }),
      call("read_file", { path: "windows.txt", offset: 9 }),
    );
    expect(seen[0]).toContain("not UTF-8 text");
    expect(readFileSync(file("latin.txt")).equals(latin)).toBe(true);
    expect(seen[1]).toBe("1\thi");
    expect(seen[2]).toContain("binary file (6 bytes)");
    expect(seen[3]).toContain("past the end");
  });

  it("names a missing folder instead of blaming the sandbox", async () => {
    await expect(runCommand(runtime.config, { command: "ls", cwd: "nosuch" })).rejects.toThrow(
      "cwd is not a folder in the workspace: nosuch",
    );
  });

  it("keeps the first matches when a search finds more than it can hold", async () => {
    const line = `needle ${"x".repeat(250)}\n`;
    mkdirSync(file("many"));
    for (let index = 0; index < 900; index++) writeFileSync(file(`many/${index}`), line.repeat(20));
    const [found = ""] = await results(call("search_files", { pattern: "needle", path: "many" }));
    expect(found).toContain(":1:needle");
    expect(found).toContain("[truncated");
  });

  it("saves the workspace before any command that can change files, and lists what it was before each change", async () => {
    await restart({ checkpoints: true, sandbox: "none" }, undefined);
    const run = (command: string) => executeSystemTool(runtime.config, "run_command", { command });
    writeFileSync(file("a.md"), "one");
    writeFileSync(file("tidy.sh"), "rm a.md\n");
    expect(await run("cat a.md")).not.toContain("checkpoint");
    expect(await run("sh -c true")).toMatch(/\(checkpoint [0-9a-f]+\)/);
    const id = /checkpoint ([0-9a-f]+)/.exec(await run("sh tidy.sh"))?.[1] ?? "none";
    expect(existsSync(file("a.md"))).toBe(false);
    // The command that changed nothing does not stand for the one that did.
    expect((await listCheckpoints(runtime.config)).map((row) => row.label)).toEqual(["before run_command sh tidy.sh"]);
    await rollback(runtime.config, id);
    expect(readFileSync(file("a.md"), "utf8")).toBe("one");

    // A job works in a copy, and the workspace is saved when its work arrives.
    const job = stageWorkspace(runtime.config);
    try {
      expect(await executeSystemTool(job.config, "run_command", { command: "sh tidy.sh" })).not.toContain("checkpoint");
      symlinkSync("tidy.sh", path.join(job.config.workspaceDir, "link"));
      expect(job.promote).toThrow("link is a link or a special file, which a job of its own cannot hand over");
    } finally {
      job.close();
    }
    writeFileSync(path.join(runtime.config.checkpointsDir, "store.git", "HEAD"), "broken");
    writeFileSync(path.join(runtime.config.checkpointsDir, "store.git", "config"), "[broken");
    expect(await run("sh -c true")).toContain("(no checkpoint: the workspace could not be saved first");
  });

  it("takes checkpoints beside a new repository that has no commit yet", async () => {
    writeFileSync(file("plan.md"), "first");
    expect(Bun.spawnSync(["git", "init", "-q", file("project")]).exitCode).toBe(0);
    const [written = ""] = await results(call("write_file", { path: "plan.md", content: "second" }));
    const id = /checkpoint ([0-9a-f]+)/.exec(written)?.[1] ?? "none";
    expect((await rollback(runtime.config, id)).savedAs).toBeString();
    expect(readFileSync(file("plan.md"), "utf8")).toBe("first");
  });

  // Root can read every file.
  it.skipIf(process.getuid?.() === 0)("works around a file it may not read", async () => {
    writeFileSync(file("open.txt"), "needle");
    writeFileSync(file("closed.txt"), "needle");
    writeFileSync(file("later.txt"), "v1");
    chmodSync(file("closed.txt"), 0);
    mkdirSync(file("private"), { mode: 0 });
    try {
      const [found = "", written = ""] = await results(
        call("search_files", { pattern: "needle" }),
        call("write_file", { path: "new.txt", content: "x" }),
      );
      expect(found).toContain("open.txt:1:needle");
      expect(found).toContain("some files could not be read");
      const id = /checkpoint ([0-9a-f]+)/.exec(written)?.[1] ?? "none";

      insertEvent(runtime.db, {
        source: "task",
        sourceId: "t1",
        sessionKey: "task:t1",
        payload: { taskId: "t1", goal: "x", parentSessionKey: "main" },
      });
      await runtime.runOnce();
      expect(events().find((event) => event.source === "task")?.status).toBe("done");

      expect((await rollback(runtime.config, id)).savedAs).toBeString();
      // The only copy of what cannot be saved must not be replaced by an older one.
      chmodSync(file("later.txt"), 0);
      await expect(rollback(runtime.config, id)).rejects.toThrow("not in a checkpoint: later.txt");
    } finally {
      chmodSync(file("private"), 0o700);
    }
  });

  it.skipIf(process.getuid?.() === 0)(
    "says where the workspace was saved when it can restore only a part",
    async () => {
      mkdirSync(file("open"));
      mkdirSync(file("locked"));
      for (const name of ["open/a.md", "locked/b.md"]) writeFileSync(file(name), "v1");
      const id = (await checkpoint(runtime.config, "first")) ?? "none";
      for (const name of ["open/a.md", "locked/b.md"]) writeFileSync(file(name), "v2");
      chmodSync(file("locked"), 0o500);
      try {
        const error = await rollback(runtime.config, id).catch(String);
        const saved = (await listCheckpoints(runtime.config))[0]?.id ?? "none";
        expect(error).toContain("not everything could be restored");
        expect(error).toContain(`The workspace as it was before this is checkpoint ${saved}`);
      } finally {
        chmodSync(file("locked"), 0o700);
      }
    },
  );

  it("does not replace a file that no checkpoint holds as it is", async () => {
    mkdirSync(file("project"));
    writeFileSync(file("project/plan.md"), "v1");
    const id = (await checkpoint(runtime.config, "with it")) ?? "none";
    rmSync(file("project"), { recursive: true });
    await checkpoint(runtime.config, "without it");
    // More than a checkpoint takes in from a repository. The size is only claimed, not written.
    repository("project");
    writeFileSync(file("project/plan.md"), "v2");
    writeFileSync(file("project/data.bin"), "");
    truncateSync(file("project/data.bin"), 300 * 1024 * 1024);
    const [written] = await results(call("write_file", { path: "note.md", content: "x" }));
    expect(written).toContain(", without new files in project (too large))");
    expect((await listCheckpoints(runtime.config, 1))[0]?.label).toContain("without new files in project (too large)");
    await expect(rollback(runtime.config, id)).rejects.toThrow("not in a checkpoint: project/plan.md");
    expect(readFileSync(file("project/plan.md"), "utf8")).toBe("v2");

    // What its .gitignore names does not count.
    writeFileSync(file("project/.gitignore"), "*.bin\n");
    expect((await rollback(runtime.config, id)).savedAs).toBeString();
    expect(readFileSync(file("project/plan.md"), "utf8")).toBe("v1");
  });

  it("saves the rest of the workspace beside a huge file, and does not lose that file either", async () => {
    // The size is only claimed, not written.
    const grow = (name: string) => truncateSync(file(name), 1024 ** 3 + 1);
    writeFileSync(file("plan.md"), "v1");
    writeFileSync(file("log[1].bin"), "small");
    const id = (await checkpoint(runtime.config, "small")) ?? "none";
    writeFileSync(file("film.mp4"), "");
    for (const name of ["film.mp4", "log[1].bin"]) grow(name);
    const [written = ""] = await results(call("write_file", { path: "plan.md", content: "v2" }));
    const later = /checkpoint ([0-9a-f]+), without/.exec(written)?.[1] ?? "none";
    expect(written).toContain(", without film.mp4 (over 1 GB), log[1].bin (over 1 GB))");

    // Not deleted, as git sees it once it is left out.
    expect(await diffCheckpoint(runtime.config, id)).toMatch(/plan\.md[^]+log\[1\]\.bin is now over 1 GB$/);
    const { files, patch } = await describeCheckpoint(runtime.config, id);
    expect(files.map((item) => [item.path, item.change])).toEqual([
      ["log[1].bin", "changed"],
      ["plan.md", "changed"],
    ]);
    expect(patch).not.toContain("deleted");

    await expect(rollback(runtime.config, id)).rejects.toThrow("not in a checkpoint: log[1].bin");
    await rollback(runtime.config, id, "plan.md");
    expect(readFileSync(file("plan.md"), "utf8")).toBe("v1");
    expect((await rollback(runtime.config, later)).savedAs).toBeString();
    expect(statSync(file("film.mp4")).size).toBeGreaterThan(1024 ** 3);
  });

  it("keeps saving the files of a repository that has become too large for more", async () => {
    repository("project");
    writeFileSync(file("project/plan.md"), "v1");
    const id = (await checkpoint(runtime.config, "small")) ?? "none";
    writeFileSync(file("project/data.bin"), "");
    truncateSync(file("project/data.bin"), 300 * 1024 * 1024);
    writeFileSync(file("project/plan.md"), "v2");
    const { savedAs } = await rollback(runtime.config, id);
    expect(readFileSync(file("project/plan.md"), "utf8")).toBe("v1");
    await rollback(runtime.config, savedAs ?? "none");
    expect(readFileSync(file("project/plan.md"), "utf8")).toBe("v2");
  });

  it("brings back what was in repositories inside the workspace, and leaves their .git alone", async () => {
    repository("clone");
    mkdirSync(file("clone/src"));
    writeFileSync(file("clone/src/a.ts"), "one\r\ntwo\r\n");
    writeFileSync(file('clone/odd "é\n name'), "odd");
    writeFileSync(file("clone/run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    symlinkSync("/etc/hostname", file("clone/link"));
    writeFileSync(file("clone/.gitignore"), "build/\n");
    mkdirSync(file("clone/build"));
    writeFileSync(file("clone/build/out.js"), "built");
    mkdirSync(file("clone/node_modules/dep"), { recursive: true });
    writeFileSync(file("clone/node_modules/dep/index.js"), "x");
    gitIn("clone", "add", "-A");
    gitIn("clone", "commit", "-qm", "one");
    // Settings that would save another text than the file has, or keep git from saving anything.
    writeFileSync(file("clone/.gitattributes"), "* text=auto\n*.sh working-tree-encoding=UTF-16\n");
    // A worktree has a .git file, as a submodule does.
    gitIn("clone", "worktree", "add", "-q", file("tree"));
    repository("clone/inner");
    writeFileSync(file("clone/inner/deep.txt"), "deep");
    const gitDir = () => gitIn("clone", "rev-parse", "HEAD", "--git-dir");
    const before = { git: gitDir(), pointer: readFileSync(file("tree/.git"), "utf8") };

    const [written = ""] = await results(call("write_file", { path: "clone/src/a.ts", content: "changed" }));
    const id = /\(checkpoint ([0-9a-f]+)\)/.exec(written)?.[1] ?? "none";
    const store = `--git-dir=${path.join(runtime.config.checkpointsDir, "store.git")}`;
    const saved = Bun.spawnSync(["git", store, "ls-tree", "-r", "--name-only", "-z", id]);
    const names = saved.stdout.toString().split("\0");
    expect(names).toContain("clone/.gitignore");
    expect(names.filter((name) => /build|node_modules|\.git\/|\.git$|nightporter/.test(name))).toEqual([]);

    rmSync(file('clone/odd "é\n name'));
    rmSync(file("clone/run.sh"));
    rmSync(file("clone/link"));
    rmSync(file("clone/inner/deep.txt"));
    writeFileSync(file("tree/src/a.ts"), "changed");
    const { files } = await describeCheckpoint(runtime.config, id);
    const changes = files.map((entry) => `${entry.change} ${entry.path}`).toSorted();
    expect(changes).toEqual(
      [
        "changed clone/src/a.ts",
        "changed tree/src/a.ts",
        "deleted clone/inner/deep.txt",
        "deleted clone/link",
        'deleted clone/odd "é\n name',
        "deleted clone/run.sh",
      ].toSorted(),
    );

    await rollback(runtime.config, id, "clone/inner/deep.txt");
    expect(readFileSync(file("clone/inner/deep.txt"), "utf8")).toBe("deep");
    expect(readFileSync(file("clone/src/a.ts"), "utf8")).toBe("changed");
    await rollback(runtime.config, id);
    expect(readFileSync(file("clone/src/a.ts"), "utf8")).toBe("one\r\ntwo\r\n");
    expect(readFileSync(file("tree/src/a.ts"), "utf8")).toBe("one\r\ntwo\r\n");
    expect(readFileSync(file('clone/odd "é\n name'), "utf8")).toBe("odd");
    expect(statSync(file("clone/run.sh")).mode & 0o111).toBe(0o111);
    expect(readlinkSync(file("clone/link"))).toBe("/etc/hostname");
    expect({ git: gitDir(), pointer: readFileSync(file("tree/.git"), "utf8") }).toEqual(before);
    expect(gitIn("clone", "status", "--porcelain", "src", "run.sh")).toBe("");
  });

  it.each([false, true])("saves a repository that took the place of a file (with a commit: %p)", async (committed) => {
    writeFileSync(file("project"), "a file");
    await checkpoint(runtime.config, "a file");
    rmSync(file("project"));
    repository("project");
    writeFileSync(file("project/plan.md"), "v1");
    if (committed) {
      gitIn("project", "add", "-A");
      gitIn("project", "commit", "-qm", "one");
    }
    const id = (await checkpoint(runtime.config, "a repository")) ?? "none";
    rmSync(file("project/plan.md"));
    await rollback(runtime.config, id);
    expect(readFileSync(file("project/plan.md"), "utf8")).toBe("v1");
  });

  it("restores over what .gitignore names now and over a folder in the place of a file, and can undo that", async () => {
    mkdirSync(file("dist"));
    writeFileSync(file("dist/app.js"), "built once");
    writeFileSync(file("notes"), "a file");
    const id = (await checkpoint(runtime.config, "first")) ?? "none";
    rmSync(file("dist"), { recursive: true });
    rmSync(file("notes"));
    writeFileSync(file(".gitignore"), "dist\nraw\n");
    mkdirSync(file("notes"));
    writeFileSync(file("notes/today.md"), "in a folder");
    await checkpoint(runtime.config, "second");
    mkdirSync(file("dist"));
    writeFileSync(file("dist/app.js"), "built again");
    writeFileSync(file("notes/raw"), "ignored");

    const { savedAs } = await rollback(runtime.config, id);
    expect(readFileSync(file("dist/app.js"), "utf8")).toBe("built once");
    expect(readFileSync(file("notes"), "utf8")).toBe("a file");
    await rollback(runtime.config, savedAs ?? "none");
    expect(readFileSync(file("dist/app.js"), "utf8")).toBe("built again");
    expect(readFileSync(file("notes/today.md"), "utf8")).toBe("in a folder");
    expect(readFileSync(file("notes/raw"), "utf8")).toBe("ignored");

    // The history of a repository is never saved, so nothing may take its place.
    mkdirSync(file("notes/.git"));
    writeFileSync(file("notes/.git/HEAD"), "ref: refs/heads/main");
    await expect(rollback(runtime.config, id)).rejects.toThrow("not in a checkpoint: notes/.git)");
    expect(existsSync(file("notes/.git/HEAD"))).toBe(true);
  });

  it("keeps an ignored file that a restore had to save out of every later checkpoint", async () => {
    writeFileSync(file(".env"), "KEY=old");
    const id = (await checkpoint(runtime.config, "first")) ?? "none";
    rmSync(file(".env"));
    await checkpoint(runtime.config, "second");
    writeFileSync(file(".gitignore"), ".env\n");
    writeFileSync(file(".env"), "KEY=new");
    const held = async (at: string) => (await describeCheckpoint(runtime.config, at)).files.map((item) => item.path);

    // Refused: the repository in the way cannot be saved, so the other file is not taken in either.
    writeFileSync(file("notes"), "a file");
    const later = (await checkpoint(runtime.config, "third")) ?? "none";
    rmSync(file("notes"));
    mkdirSync(file("notes/.git"), { recursive: true });
    writeFileSync(file("notes/.git/HEAD"), "ref: refs/heads/main");
    await expect(rollback(runtime.config, later)).rejects.toThrow("notes/.git");
    rmSync(file("notes"), { recursive: true });
    expect(await held((await checkpoint(runtime.config, "fourth")) ?? "none")).toEqual([]);

    const { savedAs } = await rollback(runtime.config, id, ".env");
    expect(readFileSync(file(".env"), "utf8")).toBe("KEY=old");
    writeFileSync(file(".env"), "KEY=secret");
    const after = (await checkpoint(runtime.config, "fifth")) ?? "none";
    // It is in the checkpoint made for the restore, which can still be undone, and in none after it.
    await expect(rollback(runtime.config, after, ".env")).rejects.toThrow("does not hold .env");
    await rollback(runtime.config, savedAs ?? "none", ".env");
    expect(readFileSync(file(".env"), "utf8")).toBe("KEY=new");
  });

  it("says when a checkpoint holds nothing to restore", async () => {
    const id = (await checkpoint(runtime.config, "empty")) ?? "none";
    writeFileSync(file("a.md"), "x");
    await expect(rollback(runtime.config, id)).rejects.toThrow("the workspace was empty at checkpoint");
    await expect(rollback(runtime.config, id, "a.md")).rejects.toThrow(`checkpoint ${id} does not hold a.md`);
    expect(await listCheckpoints(runtime.config)).toHaveLength(1);
  });

  it("waits for another process in the store, and clears what a killed git left there", async () => {
    writeFileSync(file("a.md"), "one");
    await checkpoint(runtime.config, "first");
    const store = path.join(runtime.config.checkpointsDir, "store.git");
    const lock = path.join(store, "index.lock");
    // Killed a moment ago, together with the git that took the lock; that one is gone, and another one is not.
    const running = (pid: number) => path.join(store, `running-${pid}`);
    const space = existsSync("/proc/self/ns/pid") ? readlinkSync("/proc/self/ns/pid") : hostname();
    const seconds = (ago: number) =>
      utimesSync(lock, new Date(Date.now() - ago * 1000), new Date(Date.now() - ago * 1000));
    for (const [pid, saved] of [
      [process.pid, false],
      [999_999_999, true],
    ] as const) {
      writeFileSync(lock, "");
      seconds(5);
      writeFileSync(running(pid), space);
      expect((await checkpoint(runtime.config, "after a kill")) !== undefined).toBe(saved);
      expect(existsSync(running(pid))).toBe(!saved);
      rmSync(running(pid), { force: true });
    }
    // Nobody says whose this one is, or it is another container's: it may be at work.
    for (const other of [undefined, "pid:[1]"]) {
      writeFileSync(lock, "");
      seconds(5);
      if (other) writeFileSync(running(999_999_999), other);
      expect(await checkpoint(runtime.config, "beside an unknown one")).toBeUndefined();
      rmSync(running(999_999_999), { force: true });
    }
    writeFileSync(lock, "");
    setTimeout(() => rmSync(lock), 300);
    writeFileSync(file("a.md"), "two");
    expect(await checkpoint(runtime.config, "beside another")).toBeString();

    const [old, recent] = ["tmp_pack_old", "tmp_pack_new"].map((name) => path.join(store, "objects", "pack", name));
    for (const name of [old!, recent!]) writeFileSync(name, "half a file");
    const before = new Date(Date.now() - 10 * 60_000);
    utimesSync(old!, before, before);
    await checkpoint(runtime.config, "later");
    expect([old!, recent!].map((name) => existsSync(name))).toEqual([false, true]);
  }, 20_000);

  it("says that a folder to search does not exist, instead of that nothing matches", async () => {
    const [found] = await results(call("search_files", { pattern: "x", path: "srcc" }));
    expect(found).toContain("there is no file or folder srcc");
  });
});

describe("an approved command", () => {
  it("shows the run the end of a long output, where the error is", async () => {
    let told = "";
    await restart(
      {},
      brainOf(({ messages }) => {
        const last = messages.at(-1)?.content ?? "";
        if (!last.includes("approval_result"))
          return {
            type: "tool_calls",
            toolCalls: [call("run_command", { command: "seq 1 9000; echo 'BUILD FAILED: no input' >&2; exit 3" })],
          };
        told = last;
        return { type: "message", content: "" };
      }),
    );
    insertEvent(runtime.db, { source: "cli", sourceId: "long", sessionKey: "s", payload: { text: "build it" } });
    await runtime.runOnce();
    const asked = runtime.db.query<{ id: string }, []>("SELECT id FROM deferred_calls").get();
    submitApproval(runtime.db, asked?.id ?? "", "approved");
    await runtime.runOnce();
    expect(told).toContain("exit: 3");
    expect(told).toMatch(/\[\d+ characters left out here\]/);
    expect(told).toContain("BUILD FAILED: no input");
    expect(told).not.toContain("[cut:");
  });
});

describe("failures are retried or reported", () => {
  it("tells outages, terminal failures and other errors apart", () => {
    expect(failureKind(Object.assign(new Error("x"), { status: 529 }))).toBe("outage");
    expect(failureKind(new Error("wrapped", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) }))).toBe(
      "outage",
    );
    expect(failureKind(Object.assign(new Error("bad key"), { status: 401 }))).toBe("error");
    expect(failureKind("claude-agent-sdk: API Error: 529 overloaded_error")).toBe("outage");
    expect(failureKind("claude-agent-sdk: error_max_turns")).toBe("terminal");
    expect(failureKind("token budget exceeded")).toBe("terminal");
    expect(failureKind("line 500 is wrong")).toBe("error");
  });

  it("keeps an event through an outage without using its attempts or the day's runs", async () => {
    let down = true;
    await restart(
      {},
      brainOf(() => {
        if (down) throw Object.assign(new Error("overloaded"), { status: 529 });
        return { type: "tool_calls", toolCalls: [call("notify_user", { text: "back" })] };
      }),
    );
    insertEvent(runtime.db, { source: "chat", sourceId: "o1", sessionKey: "chat:discord:1", payload: { text: "hi" } });
    for (let i = 0; i < 6; i++) await runDue();
    const [event] = events();
    expect(event).toMatchObject({ status: "pending", attempts: 0 });
    expect(Date.parse(event?.next_attempt_at ?? "") - Date.now()).toBeGreaterThan(300_000);
    expect(getRunsToday(runtime.db, "default")).toBe(0);
    expect(outbox().filter((row) => row.body.includes("cannot reach the model provider"))).toHaveLength(1);
    down = false;
    await runDue();
    expect(events()[0]?.status).toBe("done");
    expect(outbox().some((row) => row.body === "back")).toBe(true);
  });

  it("gives up on an outage after about thirty tries and says so", () => {
    const { event } = insertEvent(runtime.db, { source: "email", sourceId: "e1", sessionKey: "email:1", payload: {} });
    const id = event?.id ?? 0;
    for (let i = 0; i < 30; i++) {
      runtime.db.run("UPDATE events SET status = 'running', attempts = attempts + 1 WHERE id = ?", [id]);
      markEventsFailed(runtime.db, [id], "ENOTFOUND", "outage");
    }
    expect(events()[0]?.status).toBe("dead");
    expect(outbox().at(-1)?.body).toContain("I could not handle an email");
  });

  it("does not repeat a run that spent its token budget", async () => {
    await restart(
      { maxTokensPerRun: 10 },
      brainOf(() => ({ type: "message", content: "x", usage: { inputTokens: 50, outputTokens: 5 } })),
    );
    insertEvent(runtime.db, { source: "cli", sourceId: "b1", sessionKey: "main", payload: { text: "hi" } });
    await runtime.runOnce();
    expect(events()[0]).toMatchObject({ status: "dead", attempts: 1 });
    expect(outbox()[0]?.body).toContain("token budget exceeded");
  });

  it("reports a run that hits the turn limit", async () => {
    await restart(
      { maxTurnsPerRun: 3, stallRepeatLimit: 50 },
      brainOf(() => ({ type: "tool_calls", content: "still looking", toolCalls: [call("list_dir", { path: "." })] })),
    );
    insertEvent(runtime.db, { source: "cli", sourceId: "m1", sessionKey: "main", payload: { text: "hi" } });
    insertEvent(runtime.db, {
      source: "task",
      sourceId: "t1",
      sessionKey: "task:t1",
      payload: { taskId: "t1", goal: "x", parentSessionKey: "parent" },
    });
    await runtime.runOnce();
    expect(outbox()[0]?.body).toMatch(/stopped after 3 steps.*still looking/);
    const report = events().find((event) => event.source === "task_result");
    expect(report?.payload).toContain("stopped after 3 steps");
  });

  it("wakes the session when an approval expires", async () => {
    let seen = "";
    await restart(
      {},
      brainOf((input) => {
        seen = `${input.messages[0]?.content}\n${input.messages.at(-1)?.content}`;
        return { type: "tool_calls", toolCalls: [call("notify_user", { text: "that request expired" })] };
      }),
    );
    const deferred = createDeferredCall(runtime.db, {
      sessionKey: "main",
      toolName: "run_command",
      args: { command: "x" },
      ttlMs: -1,
    });
    expect(expireDeferredCalls(runtime.db)).toBe(1);
    expect(expireDeferredCalls(runtime.db)).toBe(0);
    await runtime.runOnce();
    expect(getDeferredCall(runtime.db, deferred.id)?.status).toBe("expired");
    expect(seen).toContain("did not answer an approval request in time");
    expect(seen).toContain("run_command");
    expect(outbox().some((row) => row.body === "that request expired")).toBe(true);
  });

  it("delivers the report of a task that worked on a retry after it was dead", async () => {
    let broken = true;
    await restart(
      {},
      brainOf((input) => {
        if (!input.messages[0]?.content.includes("background task"))
          return { type: "tool_calls", toolCalls: [call("record_silence", { reason: "ok" })] };
        if (broken) throw new Error("boom");
        return { type: "message", content: "it worked" };
      }),
    );
    const { event } = insertEvent(runtime.db, {
      source: "task",
      sourceId: "t1",
      sessionKey: "task:t1",
      maxAttempts: 1,
      payload: { taskId: "t1", goal: "x", parentSessionKey: "parent" },
    });
    await runtime.runOnce();
    broken = false;
    expect(reopenDead(runtime.db, event?.id ?? 0)).toBe(true);
    await runtime.runOnce();
    const reports = events()
      .filter((row) => row.source === "task_result")
      .map((row) => row.payload);
    expect(reports).toHaveLength(2);
    expect(reports[1]).toContain("it worked");
  });
});

describe("delivery", () => {
  it("retries when the receiver was never reached and holds when the connection dropped midway", async () => {
    enqueueOutbox(runtime.db, { body: "hello" });
    await runDispatcher({
      db: runtime.db,
      config: runtime.config,
      once: true,
      deliver: createWebhookDelivery("http://127.0.0.1:1/"),
    });
    expect(outbox()[0]?.status).toBe("pending");
    expect(outbox()[0]?.meta).not.toContain("uncertain");

    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket) {
          socket.terminate();
        },
      },
    });
    try {
      runtime.db.run("UPDATE outbox SET updated_at = '2000-01-01T00:00:00.000Z'");
      await runDispatcher({
        db: runtime.db,
        config: runtime.config,
        once: true,
        deliver: createWebhookDelivery(`http://127.0.0.1:${server.port}/`),
      });
      expect(outbox()[0]?.status).toBe("failed");
      expect(outbox()[0]?.meta).toContain("uncertain");
    } finally {
      server.stop(true);
    }
    expect(claimPendingOutbox(runtime.db)).toHaveLength(0);
  });

  it("does not follow a redirect, and says that the address has to change", async () => {
    const asked: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        asked.push(new URL(req.url).pathname);
        return new Response(null, { status: 308, headers: { location: "/hook/" } });
      },
    });
    enqueueOutbox(runtime.db, { body: "hello" });
    try {
      const deliver = createWebhookDelivery(`http://127.0.0.1:${server.port}/hook`);
      await runDispatcher({ db: runtime.db, config: runtime.config, once: true, deliver });
    } finally {
      await server.stop(true);
    }
    expect(asked).toEqual(["/hook"]);
    expect(outbox()[0]?.status).toBe("pending");
    expect(outbox()[0]?.meta).toContain("set DELIVERY_WEBHOOK_URL to the address it leads to");
  });

  it("does not send again after an answer that a receiver also gives when it took the message", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response(null, { status: 303, headers: { location: "/thanks" } }),
    });
    enqueueOutbox(runtime.db, { body: "hello" });
    try {
      const deliver = createWebhookDelivery(`http://127.0.0.1:${server.port}/`);
      await runDispatcher({ db: runtime.db, config: runtime.config, once: true, deliver });
    } finally {
      await server.stop(true);
    }
    expect(outbox()[0]).toMatchObject({ status: "failed" });
    expect(outbox()[0]?.meta).toContain("uncertain");
    expect(outbox()[0]?.meta).toContain("set DELIVERY_WEBHOOK_URL to the address it leads to");
  });

  it("holds an email back only behind earlier ones to the same people", () => {
    const mail = (body: string, to: string) =>
      enqueueOutbox(runtime.db, {
        channel: "external",
        body,
        meta: { sessionKey: "main", external: { to: [to], cc: [], subject: "s", body } },
      }).id;
    const first = mail("one", "bad@example.test");
    runtime.db.run("UPDATE outbox SET attempts = 1, updated_at = ? WHERE id = ?", [
      new Date(Date.now() + 1_000).toISOString(),
      first,
    ]);
    mail("two", "bad@example.test");
    const other = mail("three", "good@example.test");
    expect(claimPendingOutbox(runtime.db).map((row) => row.id)).toEqual([other]);
  });
});

describe("web_fetch", () => {
  it("connects to the address that was checked and keeps the name", async () => {
    const saved = { ...process.env };
    for (const name of ["HTTP_PROXY", "http_proxy"]) Reflect.deleteProperty(process.env, name);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new Response(req.headers.get("host")) });
    try {
      // The name does not resolve, so an answer proves that it was not looked up again.
      const url = new URL(`http://pinned.invalid:${server.port}/`);
      const response = await fetchChecked(url, ["127.0.0.1"], {});
      expect(await response.text()).toBe(`pinned.invalid:${server.port}`);
    } finally {
      Object.assign(process.env, saved);
      await server.stop(true);
    }
  });
});

describe("stdio MCP servers", () => {
  it("starts a server again after it exits", async () => {
    const file = path.join(root, "server.ts");
    const sdk = path.join(
      import.meta.dir,
      "..",
      "node_modules",
      "@modelcontextprotocol",
      "sdk",
      "dist",
      "esm",
      "server",
    );
    writeFileSync(
      file,
      `
      import { McpServer } from ${JSON.stringify(path.join(sdk, "mcp.js"))};
      import { StdioServerTransport } from ${JSON.stringify(path.join(sdk, "stdio.js"))};
      const server = new McpServer({ name: "t", version: "1" });
      server.tool("pid", async () => ({ content: [{ type: "text", text: String(process.pid) }] }));
      await server.connect(new StdioServerTransport());
    `,
    );
    chmodSync(file, 0o644);
    const manager = new McpManager({ servers: { t: { command: process.execPath, args: [file] } } });
    try {
      const first = Number((await manager.callTool("mcp__t__pid", {})).content);
      process.kill(first);
      let second = first;
      for (let i = 0; i < 40 && second === first; i++) {
        await Bun.sleep(50);
        second = await manager.callTool("mcp__t__pid", {}).then(
          (result) => Number(result.content),
          () => first,
        );
      }
      expect(second).not.toBe(first);
    } finally {
      await manager.close();
    }
  });
});

describe("wallet", () => {
  it("debits what a run cost beyond its hold, down to an empty wallet", () => {
    const { db } = runtime;
    const accountId = inboxAccount("default");
    fundAccount(db, { accountId, amount: 100, idempotencyKey: "seed", reason: "seed", actor: "operator" });
    const hold = (key: string, amount: number, ttlMs = 60_000) =>
      placeHold(db, { accountId, amount, idempotencyKey: key, reason: "run", actor: "runtime", ttlMs }).id;
    const over = hold("h1", 20);
    settleHold(db, over, 50);
    settleHold(db, over, 50);
    expect(walletTotals(db, accountId)).toMatchObject({ spentMicros: 50, heldMicros: 0, availableMicros: 50 });
    const late = hold("h2", 10, 1);
    releaseExpiredHolds(db, new Date(Date.now() + 1000).toISOString());
    settleHold(db, late, 5);
    expect(walletTotals(db, accountId).spentMicros).toBe(55);
    settleHold(db, hold("h3", 10), 500);
    expect(walletTotals(db, accountId)).toMatchObject({ spentMicros: 100, availableMicros: 0 });
  });
});

describe("daily limits", () => {
  it("says once that queued work waits for tomorrow", async () => {
    await restart({ maxRunsPerDay: 1 });
    runtime.db.run("INSERT INTO daily_budget (day, inbox_id, runs, tokens) VALUES (?, 'default', 1, 0)", [
      new Date().toISOString().slice(0, 10),
    ]);
    await runtime.runOnce();
    expect(outbox()).toEqual([]);
    insertEvent(runtime.db, { source: "operator", sourceId: "late", sessionKey: "ui:late", payload: { text: "hi" } });
    await runtime.runOnce();
    await runtime.runOnce();
    expect(outbox().map((row) => row.body.includes("midnight UTC"))).toEqual([true]);
    expect(getBacklogMetrics(runtime.db, runtime.config)).toMatchObject({ runsLimit: 1, budgetReached: true });
  });
});

describe("MCP credentials", () => {
  const stored = () =>
    JSON.stringify([
      runtime.db.query("SELECT secrets_json FROM mcp_secrets").all(),
      runtime.db.query("SELECT * FROM mcp_tokens").all(),
    ]);

  it("are sealed in the database, and an unsealed value reads as not set", async () => {
    const server = saveMcpServer(runtime.db, {
      name: "tracker",
      url: "https://mcp.example.com/mcp",
      authType: "bearer",
      token: "plain-bearer-value",
    });
    saveMcpToken(runtime.db, server.id, {
      accessToken: "plain-access-value",
      refreshToken: "plain-refresh-value",
      scope: "",
      issuer: "https://auth.example.com",
    });
    expect(stored()).not.toContain("plain-");
    expect(loadMcpRuntime(runtime.db, server.id)?.secretsMaterial.token).toBe("plain-bearer-value");

    runtime.db.run("UPDATE mcp_secrets SET secrets_json = ?", [
      JSON.stringify({ token: "plain-unsealed-value", clientSecret: "", privateKeyPem: "" }),
    ]);
    runtime.db.run("UPDATE mcp_tokens SET access_token = 'plain-unsealed-access'");
    expect(loadMcpRuntime(runtime.db, server.id)).toMatchObject({ secretsMaterial: { token: "" }, token: null });
  });
});

describe("retention", () => {
  it("prunes settled approvals and one-off sessions, not conversations", () => {
    const { db } = runtime;
    const at = "2020-01-01T00:00:00.000Z";
    for (const key of ["task:1", "ephemeral:2", "chat:discord:1", "task:waiting"]) {
      db.run("INSERT INTO sessions (session_key, inbox_id, updated_at) VALUES (?, 'default', ?)", [key, at]);
    }
    const denied = createDeferredCall(db, { sessionKey: "chat:discord:1", toolName: "run_command", args: {} });
    const waiting = createDeferredCall(db, { sessionKey: "task:waiting", toolName: "run_command", args: {} });
    submitApproval(db, denied.id, "denied", "discord:42");
    expect(getDeferredCall(db, denied.id)?.resolved_by).toBe("discord:42");
    db.run("UPDATE deferred_calls SET resolved_at = ? WHERE id = ?", [at, denied.id]);
    db.run("INSERT INTO deferred_execution_attempts (deferred_id) VALUES (?)", [denied.id]);
    const result = pruneHistory(db, { ...runtime.config, retentionDays: 30 });
    expect(result).toMatchObject({ sessions: 2, approvals: 1 });
    expect(getDeferredCall(db, waiting.id)).not.toBeNull();
    expect(
      db
        .query<{ session_key: string }, []>("SELECT session_key FROM sessions ORDER BY 1")
        .all()
        .map((row) => row.session_key),
    ).toEqual(["chat:discord:1", "task:waiting"]);
  });
});
