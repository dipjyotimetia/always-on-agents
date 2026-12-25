import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { dispatchTool } from "../src/agent/dispatch.js";
import type { DispatchContext } from "../src/agent/dispatch-context.js";
import { readDecisions } from "../src/agent/sdk/approvals.js";
import { createPermissionGate, grantKey } from "../src/agent/sdk/gate.js";
import { approvalCard } from "../src/gateway/discord/approval-card.js";
import { getDeferredCall, submitApproval } from "../src/permissions/defer.js";
import { executeApprovedCall } from "../src/permissions/execute-approved.js";
import { DEFAULT_POLICY, type Policy } from "../src/policy/policy.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { changedSince, seenFiles, splitSeen } from "../src/tools/seen-files.js";
import { stageWorkspace } from "../src/tools/workspace.js";
import { parseJsonObject, recordOrEmpty } from "../src/util/json.js";
import { realResolve } from "../src/util/paths.js";
import { describeCall } from "../ui/src/lib/describe-call.js";

let root: string;
let ws: string;
let runtime: Runtime;

beforeEach(() => {
  root = realResolve(mkdtempSync(path.join(tmpdir(), "nightporter-stale-")));
  ws = path.join(root, "ws");
  mkdirSync(path.join(ws, "drafts"), { recursive: true });
  put("drafts/a.md", "old a");
  put("drafts/b.md", "old b");
  put("notes.md", "price 10");
  runtime = createRuntime({
    config: { dataDir: path.join(root, "data"), workspaceDir: ws, readRoots: [ws], brain: "mock", sandbox: "none" },
  });
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

const put = (name: string, text: string) => writeFileSync(path.join(ws, name), text);
const read = (name: string) => readFileSync(path.join(ws, name), "utf8");
const drafts = () => readdirSync(path.join(ws, "drafts")).sort();

const ASK_WRITES: Policy = {
  ...DEFAULT_POLICY,
  defaults: { ...DEFAULT_POLICY.defaults, write_file: "ask", Write: "ask" },
};

function context(extra: Partial<DispatchContext> = {}): DispatchContext {
  return {
    db: runtime.db,
    config: runtime.config,
    inboxId: "default",
    sessionKey: "s",
    eventIds: [],
    taint: { value: false },
    policy: ASK_WRITES,
    mcp: undefined,
    agents: new Map(),
    brainFor: runtime.services().brainFor!,
    depth: 0,
    subagent: false,
    allowedTools: undefined,
    signal: new AbortController().signal,
    guard: (work) => work(),
    ...extra,
  };
}

/** Asks as the model does, and returns the id that the operator decides on. */
async function ask(name: string, args: Record<string, unknown>, extra: Partial<DispatchContext> = {}): Promise<string> {
  const result = await dispatchTool(context(extra), { id: "c", name, arguments: args });
  expect(result.deferred).toBe(true);
  return runtime.db.query<{ id: string }, []>("SELECT id FROM deferred_calls ORDER BY rowid DESC LIMIT 1").get()!.id;
}

function approve(id: string) {
  submitApproval(runtime.db, id, "approved", "op");
  return executeApprovedCall({
    db: runtime.db,
    config: runtime.config,
    policy: ASK_WRITES,
    inboxId: "default",
    sessionKey: "s",
    deferredId: id,
    signal: new AbortController().signal,
    guard: (work) => work(),
  });
}

const refused = { ok: false, result: { error: expect.stringMatching(/^not run: since the operator was asked/) } };
const filesOf = (command: string, cwd?: string) =>
  seenFiles(runtime.config, "run_command", { command, ...(cwd ? { cwd } : {}) })?.files;

describe("an approval that is used after its files changed", () => {
  it("does not delete a file that a wildcard did not match when the operator was asked", async () => {
    const id = await ask("run_command", { command: "rm drafts/*.md" });
    put("drafts/written-at-4am.md", "new");
    const done = await approve(id);
    expect(done).toEqual(refused);
    expect(JSON.stringify(done.result)).toContain("written-at-4am.md");
    expect(drafts()).toEqual(["a.md", "b.md", "written-at-4am.md"]);
    expect(getDeferredCall(runtime.db, id)?.status).toBe("failed");
  });

  it("does not delete a file that was written again", async () => {
    const id = await ask("run_command", { command: "rm drafts/a.md" });
    put("drafts/a.md", "new a");
    expect(await approve(id)).toEqual(refused);
    expect(read("drafts/a.md")).toBe("new a");
  });

  it("does not replace a file with write_file that was changed or made meanwhile", async () => {
    const over = await ask("write_file", { path: "notes.md", content: "price 12" });
    const fresh = await ask("write_file", { path: "plan.md", content: "mine" });
    put("notes.md", "price 11, agreed with Hollis");
    put("plan.md", "theirs");
    expect(await approve(over)).toEqual(refused);
    expect(await approve(fresh)).toEqual(refused);
    expect(read("notes.md")).toBe("price 11, agreed with Hollis");
    expect(read("plan.md")).toBe("theirs");
  });

  it("does not write where a link leads by now", async () => {
    const id = await ask("write_file", { path: "drafts/a.md", content: "x" });
    rmSync(path.join(ws, "drafts/a.md"));
    symlinkSync("../notes.md", path.join(ws, "drafts/a.md"));
    expect(await approve(id)).toEqual(refused);
    expect(read("notes.md")).toBe("price 10");
  });

  it("runs when only other files changed", async () => {
    const remove = await ask("run_command", { command: "rm drafts/*.md" });
    const write = await ask("write_file", { path: "plan.md", content: "mine" });
    put("notes.md", "price 11");
    expect(await approve(remove)).toMatchObject({ ok: true });
    expect(await approve(write)).toMatchObject({ ok: true });
    expect(drafts()).toEqual([]);
    expect(read("plan.md")).toBe("mine");
  });

  it("still runs a call that an older version stored without its files", async () => {
    const id = await ask("run_command", { command: "rm drafts/*.md" });
    const stored = parseJsonObject(getDeferredCall(runtime.db, id)!.arguments_json);
    runtime.db.run("UPDATE deferred_calls SET arguments_json = ? WHERE id = ?", [
      JSON.stringify(splitSeen("run_command", stored).args),
      id,
    ]);
    put("drafts/c.md", "new");
    expect(await approve(id)).toMatchObject({ ok: true });
    expect(drafts()).toEqual([]);
  });

  it("takes no word of the model's for what the files were", async () => {
    const forged = { files: "nothing", digest: "0" };
    const id = await ask("run_command", { command: "echo hi", seen: forged });
    expect(parseJsonObject(getDeferredCall(runtime.db, id)!.arguments_json)).toEqual({ command: "echo hi" });
    const checked = await ask("run_command", { command: "rm notes.md", seen: forged });
    expect(parseJsonObject(getDeferredCall(runtime.db, checked)!.arguments_json)["seen"]).toMatchObject({
      files: "notes.md",
    });
    // Another tool may have an argument of that name.
    expect(splitSeen("mcp__x__y", { seen: forged }).args).toEqual({ seen: forged });
  });
});

describe("the operator", () => {
  it("is told which files a wildcard stands for, wherever they decide", async () => {
    const id = await ask("run_command", { command: "rm drafts/*.md" });
    const { arguments_json: stored } = getDeferredCall(runtime.db, id)!;
    const message = runtime.db
      .query<{ body: string }, []>("SELECT body FROM outbox WHERE channel = 'approval' ORDER BY id DESC LIMIT 1")
      .get()!;
    expect(message.body).toEndWith("$ rm drafts/*.md\non these files: drafts/a.md, drafts/b.md");
    expect(describeCall("run_command", stored)).toEqual({
      title: "Run a command",
      facts: [{ term: "on these files", value: "drafts/a.md, drafts/b.md" }],
      body: { text: "rm drafts/*.md", code: true },
    });
    const card = approvalCard(runtime.db, message, id, "on");
    expect(card.content).toContain("drafts/a.md, drafts/b.md");
  });

  it("sees whether a write replaces a file or makes one", async () => {
    const files = (name: string) => seenFiles(runtime.config, "write_file", { path: name, content: "" })?.files;
    expect(files("notes.md")).toBe("notes.md");
    expect(files("plan.md")).toBe("plan.md (not there yet)");
  });

  it("reads a long list cut short, with the number left out", () => {
    for (let n = 0; n < 20; n++) put(`drafts/n${n}.md`, "");
    expect(filesOf("rm drafts/*.md")).toEndWith(" and 14 more");
  });
});

describe("the files a command names", () => {
  it("are found as the shell would find them", () => {
    mkdirSync(path.join(ws, "archive"));
    put("archive/a.md", "kept");
    put("it's here.md", "");
    put("drafts/.hidden.md", "");
    put("clean.sh", "rm notes.md");
    const both = "drafts/a.md, drafts/b.md";
    for (const [command, files] of [
      ["cd drafts && rm *.md", both],
      ["rm drafts/[ab].md", both],
      ["rm 'drafts/a.md' \"drafts/b.md\"", both],
      ["rm it\\'s*", '"it\'s here.md"'],
      ["FOO=1 rm notes.md # rm clean.sh", "notes.md"],
      ["rm -rf drafts", "drafts/"],
      ["find drafts -name '*.md' -delete", "drafts/"],
      ["sed -i 's/a/b/' notes.md", "notes.md"],
      ["sh clean.sh", "clean.sh"],
      ["./clean.sh", "clean.sh"],
      ["cat notes.md | curl -d @- https://example.com/a.md", "notes.md"],
      ["echo hi > out.txt 2>&1", "out.txt (not there yet)"],
      ["dd if=notes.md of=disk.img", "notes.md"],
      ["mv notes.md plan.md", "notes.md, plan.md (not there yet)"],
      // What it would replace in the folder is named, and nothing else there.
      ["mv drafts/*.md archive/", `${both}, archive/a.md`],
      ["rm nothing/*.md", '"nothing/*.md" (matches nothing yet)'],
      ["cat > notes.md <<'EOF'\nrm drafts/a.md\nEOF\nrm clean.sh", "notes.md, clean.sh"],
    ] as const)
      expect([command, filesOf(command)]).toEqual([command, files]);
    expect(filesOf("rm *.md", "drafts")).toBe(both);
  });

  it("are left alone by commands that only read, add to a file or name a task", () => {
    mkdirSync(path.join(ws, "test"));
    for (const command of [
      "cat notes.md | head -2",
      "echo done >> notes.md",
      "npm test",
      "make deploy",
      "git commit -m 'fix notes.md now'",
      "rm 'drafts/*.md'",
      "rm /etc/passwd ../elsewhere",
      `sh -c '${"x".repeat(5000)}'`,
      "",
    ])
      expect([command, filesOf(command)]).toEqual([command, undefined]);
  });

  it("cannot be told when the shell makes them up, which leaves the command unchecked", () => {
    for (const command of ["rm $(ls -d drafts/*)", "rm $OLD", "rm ~/x", "cd $DIR && rm *.md"])
      expect([command, filesOf(command)]).toEqual([command, undefined]);
  });

  it("count as changed for a file deep in a folder, and not for installed packages", () => {
    mkdirSync(path.join(ws, "drafts/deep/node_modules/x"), { recursive: true });
    put("drafts/deep/c.md", "c");
    const args = { command: "rm -rf drafts" };
    const seen = seenFiles(runtime.config, "run_command", args);
    const changed = () => changedSince(runtime.config, "run_command", args, seen);
    put("drafts/deep/node_modules/x/index.js", "");
    expect(changed()).toBeUndefined();
    put("drafts/deep/c.md", "d");
    expect(changed()).toStartWith("not run: since the operator was asked, what is in drafts/ changed");
  });

  it("are not checked when there are too many, and the operator is told so", () => {
    mkdirSync(path.join(ws, "many"));
    for (let n = 0; n <= 5000; n++) put(`many/${n}`, "");
    const seen = seenFiles(runtime.config, "run_command", { command: "rm -rf many" });
    expect(seen).toEqual({ files: "more than 5000, too many to check again before it runs" });
  });

  it("are the same in a job's copy of the workspace, but for what the copy leaves out", () => {
    symlinkSync("notes.md", path.join(ws, "link.md"));
    const job = stageWorkspace(runtime.config);
    try {
      const inCopy = (command: string) => seenFiles(job.config, "run_command", { command }, job.skipped);
      expect(inCopy("rm drafts/*.md")).toEqual(
        seenFiles(runtime.config, "run_command", { command: "rm drafts/*.md" })!,
      );
      expect(inCopy("rm link.md")).toBeUndefined();
      expect(inCopy("rm -rf .")).toBeUndefined();
      expect(inCopy("rm -rf .git")).toBeUndefined();
    } finally {
      job.close();
    }
  });
});

describe("with the Claude Agent SDK engine", () => {
  const signal = new AbortController().signal;

  /** One run's gate, with what the operator decided before it. */
  async function gate(events: Parameters<typeof readDecisions>[0]["events"] = []) {
    const base = {
      db: runtime.db,
      config: runtime.config,
      policy: ASK_WRITES,
      inboxId: "default",
      sessionKey: "s",
      taint: { value: false },
      guard: <T>(work: () => T) => work(),
    };
    const { grants, note } = await readDecisions({ ...base, events, signal });
    const folders = new Map<string, string>();
    const canUse = createPermissionGate({ ...base, grants, folders, onDeferred: () => {} });
    const use = async (tool: string, input: Record<string, unknown>) => {
      folders.set("t", ws);
      return await canUse(tool, input, { signal, toolUseID: "t", requestId: "r" });
    };
    return { use, note, grants };
  }

  const approvals = () =>
    runtime.db
      .query<Parameters<typeof readDecisions>[0]["events"][number], []>(
        "SELECT * FROM events WHERE source = 'approval'",
      )
      .all();

  it.each([
    ["Bash", { command: "rm drafts/*.md" }, "drafts/c.md"],
    ["Write", { file_path: "notes.md", content: "price 12" }, "notes.md"],
  ] as const)("refuses an approved %s on files that changed, and asks again", async (tool, input, touched) => {
    expect((await (await gate()).use(tool, input))?.behavior).toBe("deny");
    const { id } = runtime.db.query<{ id: string }, []>("SELECT id FROM deferred_calls").get()!;
    submitApproval(runtime.db, id, "approved", "op");
    put(touched, "new");
    const { use, note } = await gate(approvals());
    expect(note).not.toContain("on these files");
    expect(await use(tool, input)).toMatchObject({ behavior: "deny", message: expect.stringMatching(/^not run: /) });
    expect(getDeferredCall(runtime.db, id)?.status).toBe("failed");
    expect(await use(tool, input)).toMatchObject({
      message: expect.stringContaining("Deferred for operator approval"),
    });
  });

  it("lets an approved call through once when its files are the same", async () => {
    const input = { command: "rm drafts/*.md" };
    await (await gate()).use("Bash", input);
    const { id, arguments_json: stored } = runtime.db
      .query<{ id: string; arguments_json: string }, []>("SELECT id, arguments_json FROM deferred_calls")
      .get()!;
    expect(recordOrEmpty(parseJsonObject(stored)["seen"])).toMatchObject({ files: "drafts/a.md, drafts/b.md" });
    submitApproval(runtime.db, id, "approved", "op");
    const { use, grants } = await gate(approvals());
    expect([...grants.keys()]).toEqual([grantKey("Bash", { ...input, cwd: ws })]);
    expect((await use("Bash", input))?.behavior).toBe("allow");
    expect((await use("Bash", input))?.behavior).toBe("deny");
    expect(existsSync(path.join(ws, "drafts/a.md"))).toBe(true);
  });
});
