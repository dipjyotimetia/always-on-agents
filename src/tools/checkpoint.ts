import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";

/**
 * Shadow-git checkpoints of the workspace, taken before the agent writes a file.
 * The snapshots live in DATA_DIR/checkpoints, so the agent cannot rewrite them,
 * and the workspace's own .git is never touched.
 */
function gitArgs(config: Config, args: string[]): string[] {
  return [`--git-dir=${path.join(config.checkpointsDir, "store.git")}`, `--work-tree=${config.workspaceDir}`, ...args];
}

function gitOptions(config: Config, maxBuffer = 16_000_000) {
  const { PATH: systemPath = "/usr/bin:/bin" } = process.env;
  return {
    encoding: "utf8" as const,
    timeout: 60_000,
    maxBuffer,
    env: {
      PATH: systemPath,
      GIT_AUTHOR_NAME: "always-on-agents",
      GIT_AUTHOR_EMAIL: "checkpoints@localhost",
      GIT_COMMITTER_NAME: "always-on-agents",
      GIT_COMMITTER_EMAIL: "checkpoints@localhost",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: config.checkpointsDir,
    },
  };
}

type GitResult = { ok: boolean; out: string };

function git(config: Config, args: string[], input = ""): GitResult {
  const result = spawnSync("git", gitArgs(config, args), { ...gitOptions(config, bufferFor(args)), input });
  if (result.error) return { ok: false, out: result.error.message };
  return { ok: result.status === 0, out: `${result.stdout}${result.stderr}`.trim() };
}

/** Like git(), without blocking the event loop (lease renewal, HTTP) while it runs. */
function gitAsync(config: Config, args: string[], input = ""): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile("git", gitArgs(config, args), gitOptions(config, bufferFor(args)), (error, stdout, stderr) => {
      resolve({ ok: !error, out: `${stdout}${stderr}`.trim() || (error ? error.message : "") });
    });
    child.stdin?.on("error", () => undefined); // git may exit before it reads; its status says why
    child.stdin?.end(input);
  });
}

/** The listing has a line for every file in the workspace. */
const LIST = ["ls-files", "--stage", "-z"];
const bufferFor = (args: string[]) => (args === LIST ? 256_000_000 : undefined);

/**
 * Bring the store's index up to date with the workspace, one git call at a time.
 *
 * These git calls run outside the command sandbox. A repository inside the workspace
 * would be recorded as a submodule, and git runs `git status` in a recorded submodule
 * whenever it looks for changes: that reads the nested repository's own settings and
 * starts the programs they name, which a sandboxed command can write. So such entries
 * are dropped from the index before anything compares it with the workspace.
 */
function* updateIndex(): Generator<[args: string[], input?: string], boolean, GitResult> {
  for (const step of ["before", "after"] as const) {
    const listed = yield [LIST];
    if (!listed.ok) return false;
    const nested = listed.out.split("\0").flatMap((line) => /^160000 \S+ \d\t([\s\S]+)$/.exec(line)?.[1] ?? []);
    if (nested.length > 0 && !(yield [["update-index", "-z", "--force-remove", "--stdin"], `${nested.join("\0")}\0`]).ok) return false;
    if (step === "before" && !(yield [["add", "--all", "--", "."]]).ok) return false;
  }
  return true;
}

function stage(config: Config): boolean {
  const steps = updateIndex();
  let next = steps.next();
  while (!next.done) next = steps.next(git(config, ...next.value));
  return next.value;
}

async function stageAsync(config: Config): Promise<boolean> {
  const steps = updateIndex();
  let next = steps.next();
  while (!next.done) next = steps.next(await gitAsync(config, ...next.value));
  return next.value;
}

function ensureStore(config: Config): boolean {
  mkdirSync(config.checkpointsDir, { recursive: true });
  const probe = git(config, ["rev-parse", "--git-dir"]);
  if (probe.ok) return true;
  const init = spawnSync("git", ["init", "--bare", "--quiet", path.join(config.checkpointsDir, "store.git")], {
    encoding: "utf8",
  });
  if (init.status !== 0) return false;
  // Never descend into the workspace's own repositories or huge build folders.
  git(config, ["config", "core.excludesFile", "/dev/null"]);
  mkdirSync(path.join(config.checkpointsDir, "store.git", "info"), { recursive: true });
  writeFileSync(path.join(config.checkpointsDir, "store.git", "info", "exclude"), ".git/\nnode_modules/\n");
  return true;
}

/** Snapshot the workspace. Returns the commit id, or undefined when nothing changed or git is missing. */
export function checkpoint(config: Config, label: string): string | undefined {
  if (!config.checkpoints || !ensureStore(config)) return undefined;
  if (!stage(config)) return undefined;
  const commit = git(config, ["commit", "--quiet", "--allow-empty", "--no-verify", "-m", label.slice(0, 200)]);
  if (!commit.ok) return undefined;
  const head = git(config, ["rev-parse", "--short", "HEAD"]);
  return head.ok ? head.out : undefined;
}

/**
 * checkpoint() for the agent's tool paths: a large workspace can take seconds to
 * snapshot, and a blocked event loop would miss lease renewals.
 */
export async function checkpointAsync(config: Config, label: string): Promise<string | undefined> {
  if (!config.checkpoints) return undefined;
  mkdirSync(config.checkpointsDir, { recursive: true });
  if (!(await gitAsync(config, ["rev-parse", "--git-dir"])).ok && !ensureStore(config)) return undefined;
  if (!(await stageAsync(config))) return undefined;
  const commit = await gitAsync(config, ["commit", "--quiet", "--allow-empty", "--no-verify", "-m", label.slice(0, 200)]);
  if (!commit.ok) return undefined;
  const head = await gitAsync(config, ["rev-parse", "--short", "HEAD"]);
  return head.ok ? head.out : undefined;
}

export function listCheckpoints(config: Config, limit = 20): Array<{ id: string; at: string; label: string }> {
  if (!ensureStore(config)) return [];
  const log = git(config, ["log", `-${limit}`, "--format=%h%x09%cI%x09%s"]);
  if (!log.ok) return [];
  return log.out.split("\n").filter(Boolean).map((line) => {
    const [id = "", at = "", ...label] = line.split("\t");
    return { id, at, label: label.join("\t") };
  });
}

/** Restore the workspace (or one file) to a checkpoint. A new checkpoint is taken first. */
export function rollback(config: Config, id: string, file?: string): string {
  if (!/^[0-9a-f]{4,40}$/i.test(id)) throw new Error("checkpoint id must be a commit hash");
  if (!ensureStore(config)) throw new Error("checkpoint store unavailable (is git installed?)");
  const safety = checkpoint(config, `before rollback to ${id}`);
  const args = file ? ["checkout", id, "--", file] : ["checkout", id, "--", "."];
  const result = git(config, args);
  if (!result.ok) throw new Error(result.out || "rollback failed");
  return `restored ${file ?? "workspace"} to ${id}${safety ? ` (previous state saved as ${safety})` : ""}`;
}

export function diffCheckpoint(config: Config, id: string): string {
  if (!/^[0-9a-f]{4,40}$/i.test(id)) throw new Error("checkpoint id must be a commit hash");
  if (!ensureStore(config)) return "";
  if (!stage(config)) return "";
  return git(config, ["diff", "--stat", id]).out;
}

/**
 * The full patch from a checkpoint to the workspace as it is now, optionally
 * limited to one folder. Undefined when checkpoints are off or git fails.
 */
export function diffPatch(config: Config, id: string, folder?: string): string | undefined {
  if (!/^[0-9a-f]{4,40}$/i.test(id)) throw new Error("checkpoint id must be a commit hash");
  if (!config.checkpoints || !ensureStore(config)) return undefined;
  if (!stage(config)) return undefined;
  const pathspec = folder ? path.relative(config.workspaceDir, folder) || "." : ".";
  const result = git(config, ["diff", "--no-color", "--no-ext-diff", "-U0", id, "--", pathspec]);
  return result.ok ? result.out : undefined;
}
