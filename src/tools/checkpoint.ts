import { execFile } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import type { CheckpointDetail, CheckpointFile, CheckpointRow } from "../http/ui/types.js";
import { InputError } from "../util/errors.js";

const storeDir = (config: Config) => path.join(config.checkpointsDir, "store.git");

/**
 * Shadow-git checkpoints of the workspace, taken before the agent writes a file.
 * The snapshots live in DATA_DIR/checkpoints, so the agent cannot rewrite them,
 * and the workspace's own .git is never touched.
 */
function gitArgs(config: Config, args: string[]): string[] {
  return ["-c", "core.quotePath=false", `--git-dir=${storeDir(config)}`, `--work-tree=${config.workspaceDir}`, ...args];
}

function gitOptions(config: Config, maxBuffer = 16_000_000) {
  const { PATH: systemPath = "/usr/bin:/bin" } = process.env;
  return {
    encoding: "utf8" as const,
    timeout: 60_000,
    maxBuffer,
    env: {
      PATH: systemPath,
      GIT_AUTHOR_NAME: "nightporter",
      GIT_AUTHOR_EMAIL: "checkpoints@localhost",
      GIT_COMMITTER_NAME: "nightporter",
      GIT_COMMITTER_EMAIL: "checkpoints@localhost",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: config.checkpointsDir,
    },
  };
}

type GitResult = { ok: boolean; code: number | string | null; out: string; stdout: string };

/** Never synchronous: a large workspace can take seconds, and a blocked event loop would miss lease renewals. */
function git(config: Config, args: string[], input = ""): Promise<GitResult> {
  return runGit(config, gitArgs(config, args), args, input);
}

function runGit(config: Config, argv: string[], args: string[], input = ""): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile("git", argv, gitOptions(config, bufferFor(args)), (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error?.code ?? null,
        stdout,
        out: `${stdout}${stderr}`.trim() || (error ? error.message : ""),
      });
    });
    child.stdin?.on("error", () => undefined); // git may exit before it reads; its status says why
    child.stdin?.end(input);
  });
}

/**
 * git keeps one lock on the store's index, and a second command that needs it fails.
 * One at a time, so looking at a checkpoint never costs the agent the one before its next change.
 */
const queues = new Map<string, Promise<unknown>>();

function exclusive<T>(config: Config, run: () => Promise<T>): Promise<T> {
  const next = (queues.get(config.checkpointsDir) ?? Promise.resolve()).then(run, run);
  const settled = next
    .catch(() => undefined)
    .then(() => {
      if (queues.get(config.checkpointsDir) === settled) queues.delete(config.checkpointsDir);
    });
  queues.set(config.checkpointsDir, settled);
  return next;
}

/** The listing has a line for every file in the workspace. */
const LIST = ["ls-files", "--stage", "-z"];
const bufferFor = (args: string[]) => (args === LIST || args.includes("--name-only") ? 256_000_000 : undefined);

type Staged = "whole" | "partial";

/**
 * Bring the store's index up to date with the workspace, one git call at a time.
 *
 * These git calls run outside the command sandbox. A repository inside the workspace
 * would be recorded as a submodule, and git runs `git status` in a recorded submodule
 * whenever it looks for changes: that reads the nested repository's own settings and
 * starts the programs they name, which a sandboxed command can write. So such entries
 * are dropped from the index before anything compares it with the workspace.
 *
 * A file that git may not read, or a new repository without a commit, is left out: without
 * the rest there would be no checkpoint at all. "partial" says that this happened.
 */
function* updateIndex(): Generator<[args: string[], input?: string], Staged | undefined, GitResult> {
  let staged: Staged = "whole";
  for (const step of ["before", "after"] as const) {
    const listed = yield [LIST];
    if (!listed.ok) return undefined;
    const nested = listed.out.split("\0").flatMap((line) => /^160000 \S+ \d\t([\s\S]+)$/.exec(line)?.[1] ?? []);
    if (
      nested.length > 0 &&
      !(yield [["update-index", "-z", "--force-remove", "--stdin"], `${nested.join("\0")}\0`]).ok
    )
      return undefined;
    if (step === "after") break;
    const added = yield [["add", "--all", "--ignore-errors", "--", "."]];
    // 1 is what git exits with when it added everything else.
    if (added.code === 1) staged = "partial";
    else if (!added.ok) return undefined;
  }
  return staged;
}

/** Longer than any git call here may take (see gitOptions). */
const STALE_LOCK_MS = 90_000;

/** A git killed with the runtime, or by a power cut, leaves its lock files, and every later checkpoint would fail on them. */
function clearStaleLocks(config: Config): void {
  for (const dir of [storeDir(config), checkpointRefs(config)]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).filter((item) => item.endsWith(".lock"))) {
      const file = path.join(dir, name);
      const stat = statSync(file, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > STALE_LOCK_MS) rmSync(file, { force: true });
    }
  }
}

async function stage(config: Config): Promise<Staged | undefined> {
  clearStaleLocks(config);
  const steps = updateIndex();
  let next = steps.next();
  while (!next.done) next = steps.next(await git(config, ...next.value));
  return next.value;
}

/** Changes with every checkpoint; the control UI watches it. */
export const checkpointRefs = (config: Config) => path.join(storeDir(config), "refs", "heads");

async function ensureStore(config: Config): Promise<boolean> {
  mkdirSync(config.checkpointsDir, { recursive: true });
  if ((await git(config, ["rev-parse", "--git-dir"])).ok) return true;
  if (!(await runGit(config, ["init", "--bare", "--quiet", storeDir(config)], [])).ok) return false;
  // Never descend into the workspace's own repositories or huge build folders.
  await git(config, ["config", "core.excludesFile", "/dev/null"]);
  mkdirSync(path.join(storeDir(config), "info"), { recursive: true });
  writeFileSync(path.join(storeDir(config), "info", "exclude"), ".git/\nnode_modules/\n");
  return true;
}

/** Snapshot the workspace. Returns the commit id, or undefined when checkpoints are off or git fails. */
export function checkpoint(config: Config, label: string): Promise<string | undefined> {
  return config.checkpoints
    ? exclusive(config, async () => (await snapshot(config, label))?.id)
    : Promise.resolve(undefined);
}

async function snapshot(config: Config, label: string): Promise<{ id: string; staged: Staged } | undefined> {
  const staged = (await ensureStore(config)) ? await stage(config) : undefined;
  if (!staged) return undefined;
  const commit = await git(config, ["commit", "--quiet", "--allow-empty", "--no-verify", "-m", label.slice(0, 200)]);
  if (!commit.ok) return undefined;
  const head = await git(config, ["rev-parse", "--short", "HEAD"]);
  return head.ok ? { id: head.out, staged } : undefined;
}

const FORMAT = "--format=%h%x09%cI%x09%s";

function readRow(line: string): CheckpointRow {
  const [id = "", at = "", ...label] = line.split("\t");
  return { id, at, label: label.join("\t") };
}

/** Newest first. Empty before the first one; throws when git itself does not run. */
export async function listCheckpoints(config: Config, limit = 20): Promise<CheckpointRow[]> {
  if (!existsSync(storeDir(config))) return [];
  const log = await git(config, ["log", `-${limit}`, FORMAT]);
  if (log.ok) return log.stdout.split("\n").filter(Boolean).map(readRow);
  if (/ENOENT/.test(log.out)) throw new Error("git is not installed, so the workspace cannot be checkpointed");
  return [];
}

function assertId(id: string): void {
  if (!/^[0-9a-f]{4,40}$/i.test(id)) throw new InputError("checkpoint id must be a commit hash");
}

async function findCheckpoint(config: Config, id: string): Promise<CheckpointRow> {
  assertId(id);
  const found = existsSync(storeDir(config)) ? await git(config, ["log", "-1", FORMAT, id, "--"]) : undefined;
  if (!found?.ok || !found.stdout.trim()) throw new InputError(`there is no checkpoint ${id}`, 404);
  return readRow(found.stdout.trim());
}

/**
 * Files that a restore would replace although the checkpoint just taken does not hold them as they are: git may
 * not read them, or they are in a repository of their own. That copy is the only one.
 */
async function unsavedFiles(config: Config, id: string, file: string | undefined): Promise<string[]> {
  const only = file === undefined ? [] : ["--", file];
  const changed = await git(config, ["--literal-pathspecs", "ls-files", "--modified", "-z", ...only]);
  const restored = await git(config, ["ls-tree", "-r", "--name-only", "-z", id, ...only]);
  const listed = await git(config, LIST);
  if (!changed.ok || !restored.ok || !listed.ok) throw new InputError("the workspace could not be compared", 409);
  const saved = new Set(listed.stdout.split("\0").map((line) => line.slice(line.indexOf("\t") + 1)));
  const names = (out: string) => out.split("\0").filter(Boolean);
  // A deleted file counts as modified, and there is nothing of it to lose.
  return [...names(changed.stdout), ...names(restored.stdout).filter((name) => !saved.has(name))].filter((name) =>
    inTheWay(config, name, saved),
  );
}

/** Whether something is at a path, or in place of a folder on the way to it, that is not saved. */
function inTheWay(config: Config, name: string, saved: ReadonlySet<string>): boolean {
  const parts = name.split("/");
  for (let depth = 1; depth <= parts.length; depth++) {
    const at = parts.slice(0, depth).join("/");
    try {
      const stat = lstatSync(path.join(config.workspaceDir, at), { throwIfNoEntry: false });
      if (!stat) return false;
      if (depth < parts.length && !stat.isDirectory()) return !saved.has(at);
    } catch {
      return true; // a folder that may not be opened
    }
  }
  return true;
}

/**
 * Restore the workspace (or one file) to a checkpoint. A new checkpoint is taken first,
 * and without it nothing is changed. Files created since the checkpoint stay.
 */
export function rollback(config: Config, id: string, file?: string): Promise<{ savedAs: string | null }> {
  return exclusive(config, async () => {
    await findCheckpoint(config, id);
    const saved = config.checkpoints ? await snapshot(config, `before rollback to ${id}`) : null;
    const unsaved = saved ? await unsavedFiles(config, id, file) : [];
    if (saved === undefined || unsaved.length > 0)
      throw new InputError(
        `the workspace as it is now could not be saved first, so nothing was restored${unsaved.length > 0 ? ` (not in a checkpoint: ${unsaved.join(", ").slice(0, 300)})` : ""}`,
        409,
      );
    const result = await git(config, ["--literal-pathspecs", "checkout", id, "--", file ?? "."]);
    if (!result.ok) throw new InputError(result.out || "the checkpoint could not be restored", 409);
    return { savedAs: saved?.id ?? null };
  });
}

/** The size of each change since a checkpoint, as text. */
export function diffCheckpoint(config: Config, id: string): Promise<string> {
  return exclusive(config, async () => {
    await findCheckpoint(config, id);
    return (await stage(config)) ? (await git(config, ["diff", ...PLAIN_DIFF, "--stat", id])).out : "";
  });
}

/** No program a file in the workspace could name, and no colours. */
const PLAIN_DIFF = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames"];
const MAX_FILES = 300;
const MAX_PATCH = 200_000;

/** What changed since a checkpoint, file by file. */
export function describeCheckpoint(config: Config, id: string): Promise<CheckpointDetail> {
  return exclusive(config, async () => {
    const row = await findCheckpoint(config, id);
    if (!(await stage(config))) throw new InputError("the workspace could not be compared with this checkpoint", 409);
    const counts = await git(config, ["diff", ...PLAIN_DIFF, "--numstat", "-z", id]);
    const kinds = await git(config, ["diff", ...PLAIN_DIFF, "--name-status", "-z", id]);
    if (!counts.ok || !kinds.ok) throw new InputError("the workspace could not be compared with this checkpoint", 409);
    const files = readChanges(counts.stdout, kinds.stdout);
    const patch = await git(config, ["diff", ...PLAIN_DIFF, id]);
    return {
      ...row,
      files: files.slice(0, MAX_FILES),
      moreFiles: Math.max(0, files.length - MAX_FILES),
      patch: patch.ok && patch.stdout.length <= MAX_PATCH ? patch.stdout : null,
    };
  });
}

/** `git diff -z`: "3\t1\tpath" per file, and the letter and the path as fields of their own. */
function readChanges(numstat: string, nameStatus: string): CheckpointFile[] {
  const lines = new Map(
    numstat.split("\0").flatMap((entry) => {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
      if (!match) return [];
      const [, added = "-", removed = "-", file = ""] = match;
      const count = (text: string) => (text === "-" ? null : Number(text));
      return [[file, { added: count(added), removed: count(removed) }] as const];
    }),
  );
  const fields = nameStatus.split("\0");
  const files: CheckpointFile[] = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [letter = "", file = ""] = fields.slice(at, at + 2);
    const change = letter === "A" ? "added" : letter === "D" ? "deleted" : "changed";
    files.push({ path: file, change, ...(lines.get(file) ?? { added: null, removed: null }) });
  }
  return files;
}

/**
 * The full patch from a checkpoint to the workspace as it is now, optionally
 * limited to one folder. Undefined when checkpoints are off or git fails.
 */
export async function diffPatch(config: Config, id: string, folder?: string): Promise<string | undefined> {
  assertId(id);
  if (!config.checkpoints) return undefined;
  return exclusive(config, async () => {
    if (!(await ensureStore(config)) || !(await stage(config))) return undefined;
    const pathspec = folder ? path.relative(config.workspaceDir, folder) || "." : ".";
    const result = await git(config, [
      "--literal-pathspecs",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "-U0",
      id,
      "--",
      pathspec,
    ]);
    return result.ok ? result.out : undefined;
  });
}
