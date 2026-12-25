import { execFile } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import type { Config } from "../core/config.js";
import type { CheckpointDetail, CheckpointFile, CheckpointRow } from "../http/ui/types.js";
import { InputError } from "../util/errors.js";
import { processAlive } from "../util/process-alive.js";
import { isJobCopy } from "./workspace.js";

const storeDir = (config: Config) => path.join(config.checkpointsDir, "store.git");

/**
 * Shadow-git checkpoints of the workspace, taken before the agent writes a file or runs a command.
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
    // git takes "." and the names it lists from here. Someone may call it from a folder inside the workspace.
    cwd: existsSync(config.workspaceDir) ? config.workspaceDir : "/",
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
async function git(config: Config, args: string[], input = ""): Promise<GitResult> {
  const until = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    const result = await runGit(config, gitArgs(config, args), args, input);
    if (result.ok || !LOCKED.test(result.out) || Date.now() > until) return result;
    await Bun.sleep(100);
  }
}

/** Another process is at work in the store, such as `nightporter checkpoint diff` beside the service: it soon ends. */
const LOCKED = /\.lock': File exists|cannot lock ref/;
const LOCK_WAIT_MS = 3_000;

function runGit(config: Config, argv: string[], args: string[], input = ""): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile("git", argv, gitOptions(config, bufferFor(args)), (error, stdout, stderr) => {
      if (mark) rmSync(mark, { force: true });
      resolve({
        ok: !error,
        code: error?.code ?? null,
        stdout,
        out: `${stdout}${stderr}`.trim() || (error ? error.message : ""),
      });
    });
    const mark = markRunning(config, child.pid);
    child.stdin?.on("error", () => undefined); // git may exit before it reads; its status says why
    child.stdin?.end(input);
  });
}

const RUNNING = /^running-(\d+)$/;

/** Names the git at work in the store, so that a lock of one that was killed is known at once (see clearLeftovers). */
function markRunning(config: Config, pid: number | undefined): string | undefined {
  if (pid === undefined || !existsSync(storeDir(config))) return undefined;
  const mark = path.join(storeDir(config), `running-${pid}`);
  try {
    writeFileSync(mark, processSpace());
    return mark;
  } catch {
    return undefined; // a full disk: git says so itself
  }
}

/** Where a process id means the same process: another container on the same volume counts its own. */
function processSpace(): string {
  try {
    return readlinkSync("/proc/self/ns/pid");
  } catch {
    return hostname();
  }
}

/**
 * Whether every git named in the store was started here and has ended. No name at all proves nothing: an
 * earlier version names none, and it may still be at work.
 */
function allEnded(config: Config): boolean {
  const marks = namesIn(storeDir(config)).filter((name) => RUNNING.test(name));
  const ended = (name: string) => {
    try {
      const space = readFileSync(path.join(storeDir(config), name), "utf8");
      return space === processSpace() && !processAlive(Number(RUNNING.exec(name)?.[1]));
    } catch {
      return true; // it ended just now
    }
  };
  return marks.length > 0 && marks.every(ended);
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

/** These have a line for every file in the workspace. */
const LIST = ["ls-files", "--stage", "-z"];
const NEW_FILES = ["ls-files", "--others", "--exclude-standard", "-z"];
const CHANGED_FILES = ["ls-files", "--modified", "-z"];
const bufferFor = (args: string[]) =>
  [LIST, NEW_FILES, CHANGED_FILES].includes(args) || args.includes("--name-only") ? 256_000_000 : undefined;

/** What one checkpoint takes in from repositories in the workspace: more could outlast the time a git call gets. */
const MAX_NEW = { files: 20_000, bytes: 256 * 1024 * 1024 };
/** One file larger than this can take longer than that by itself, and then nothing at all would be saved. */
const MAX_FILE = 1024 ** 3;
const HUGE = "over 1 GB";
const MAX_NESTING = 10;
/** Never a file: while the index has it, git takes the folder for an ordinary one, and `git add` drops it again. */
const FOLDER_ENTRY = ".nightporter-checkpoint";

/** Repositories whose new files are not saved, and huge files, and why. */
type LeftOut = ReadonlyMap<string, string>;
type Step<T> = Generator<[args: string[], input?: string], T | undefined, GitResult>;

const fields = (out: string) => out.split("\0").filter(Boolean);
const lines = (items: Iterable<string>) => [...items].map((item) => `${item}\0`).join("");

/**
 * Bring the store's index up to date with the workspace, one git call at a time.
 *
 * These git calls run outside the command sandbox. git would record a repository inside the workspace
 * as a submodule, and it runs `git status` in a recorded submodule whenever it looks for changes: that
 * reads the nested repository's own settings and starts the programs they name, which a sandboxed command
 * can write. So such an entry is dropped from the index before anything compares it with the workspace,
 * and the files are saved as those of an ordinary folder: git then looks at nothing in .git but whether
 * it is a repository.
 *
 * A file that git may not read, or a huge one, is left out: without the rest there would be no checkpoint at all.
 */
function* updateIndex(config: Config): Step<LeftOut> {
  if ((yield* dropSubmodules()) === undefined) return undefined;
  if (!(yield* dropGrown(config))) return undefined;
  // Twice at most: a repository that has taken the place of a saved file only shows after the first.
  for (let pass = 1; ; pass++) {
    const files = yield* newFiles();
    if (!files) return undefined;
    const leftOut = new Map([...files.unsaved, ...tooLarge(config, files.names)]);
    const paths = lines([".", ...[...leftOut.keys()].map((repo) => `:(exclude,literal)${repo}`)]);
    const from = ["--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"];
    const steps: [args: string[], input: string][] = [[["add", "--all", ...from], paths]];
    // What is already saved of a repository that is left out stays up to date.
    if (leftOut.size > 0) steps.push([["add", "--update", ...from], lines(["."])]);
    let settled = true;
    for (const step of steps) {
      const added = yield step;
      const dropped = yield* dropSubmodules();
      // 1 is what `git add` exits with when it added everything else.
      if ((!added.ok && added.code !== 1) || dropped === undefined) return undefined;
      settled &&= added.ok && dropped === 0;
    }
    if (settled || pass === 2) return leftOut;
  }
}

/** A saved file that has become huge since: no longer in the index, it is left out like a new one. */
function* dropGrown(config: Config): Step<true> {
  const listed = yield [CHANGED_FILES];
  if (!listed.ok) return undefined;
  const grown = [...new Set(fields(listed.stdout))].filter((name) => (statOf(config, name)?.size ?? 0) > MAX_FILE);
  if (grown.length === 0) return true;
  return (yield [["update-index", "-z", "--force-remove", "--stdin"], lines(grown)]).ok ? true : undefined;
}

function* dropSubmodules(): Step<number> {
  const listed = yield [LIST];
  if (!listed.ok) return undefined;
  const found = fields(listed.stdout).flatMap((line) => /^160000 \S+ \d\t([\s\S]+)$/.exec(line)?.[1] ?? []);
  if (found.length === 0) return 0;
  const dropped = yield [["update-index", "-z", "--force-remove", "--stdin"], lines(found)];
  return dropped.ok ? found.length : undefined;
}

/** Files that are not in the index yet. git lists a repository as one name with a slash until the index has a file in it. */
function* newFiles(): Step<{ names: string[]; unsaved: LeftOut }> {
  const opened = new Set<string>();
  for (let depth = 0; ; depth++) {
    const listed = yield [NEW_FILES];
    if (!listed.ok) return undefined;
    const names = fields(listed.stdout);
    const closed = names.filter((name) => name.endsWith("/"));
    const next = depth < MAX_NESTING ? closed.filter((repo) => !opened.has(repo)) : [];
    if (next.length === 0) {
      const why = (repo: string) => (opened.has(repo) ? "git does not accept its name" : "nested too deeply");
      return { names, unsaved: new Map(closed.map((repo) => [repo.slice(0, -1), why(repo)])) };
    }
    const empty = yield [["hash-object", "-w", "--stdin"]];
    const entries = next.map((repo) => `100644 ${empty.stdout.trim()}\t${repo}${FOLDER_ENTRY}`);
    if (!empty.ok || !(yield [["update-index", "-z", "--index-info"], lines(entries)]).ok) return undefined;
    for (const repo of next) opened.add(repo);
  }
}

function statOf(config: Config, name: string) {
  try {
    return lstatSync(path.join(config.workspaceDir, name), { throwIfNoEntry: false });
  } catch {
    return undefined; // git leaves it out as well
  }
}

/** Huge files, and the repositories whose new files do not fit in what one checkpoint takes in. */
function tooLarge(config: Config, names: string[]): LeftOut {
  const repos = new Map<string, string | undefined>();
  const stat = (name: string) => statOf(config, name);
  const repoOf = (name: string): string | undefined => {
    const folder = path.posix.dirname(name);
    if (folder === ".") return undefined;
    if (!repos.has(folder)) repos.set(folder, stat(`${folder}/.git`) ? folder : repoOf(folder));
    return repos.get(folder);
  };
  const full = new Map<string, string>();
  const used = new Map<string, { files: number; bytes: number }>();
  const total = { files: 0, bytes: 0 };
  for (const name of names) {
    if (name.endsWith("/")) continue;
    const size = stat(name)?.size ?? 0;
    if (size > MAX_FILE) {
      full.set(name, HUGE);
      continue;
    }
    const repo = repoOf(name);
    if (repo === undefined || full.has(repo)) continue;
    const own = used.get(repo) ?? { files: 0, bytes: 0 };
    used.set(repo, { files: own.files + 1, bytes: own.bytes + size });
    total.files += 1;
    total.bytes += size;
    if (total.files <= MAX_NEW.files && total.bytes <= MAX_NEW.bytes) continue;
    full.set(repo, "too large");
    total.files -= own.files + 1;
    total.bytes -= own.bytes + size;
  }
  return full;
}

/** Longer than any git call here may take (see gitOptions). */
const STALE_MS = 90_000;
/** Long enough for a git that just started to be named in the store. */
const DEAD_MS = 1_000;
/** The locks a checkpoint takes. The others belong to git's own housekeeping, which runs on without being named. */
const CHECKPOINT_LOCK = /^(index|HEAD|main|master)\.lock$/;

/**
 * A git killed with the runtime, by a power cut or because it took too long leaves files behind. Every later
 * checkpoint would fail on its locks, and the half-written copy of a large file stays for each try.
 */
function clearLeftovers(config: Config): void {
  const dead = allEnded(config);
  const objects = path.join(storeDir(config), "objects");
  const kinds: [dir: string, leftover: RegExp][] = [
    [storeDir(config), /\.lock$/],
    [checkpointRefs(config), /\.lock$/],
    ...namesIn(objects).map((name): [string, RegExp] => [path.join(objects, name), /^\.?tmp_/]),
  ];
  for (const [dir, leftover] of kinds) {
    for (const name of namesIn(dir).filter((item) => leftover.test(item))) {
      const file = path.join(dir, name);
      const stat = statSync(file, { throwIfNoEntry: false });
      const limit = dead && CHECKPOINT_LOCK.test(name) ? DEAD_MS : STALE_MS;
      if (stat?.isFile() && Date.now() - stat.mtimeMs > limit) rmSync(file, { force: true });
    }
  }
  // Once no lock is left to explain. No git call takes as long as the time limit, wherever it was started.
  const locked = [storeDir(config), checkpointRefs(config)].some((dir) =>
    namesIn(dir).some((n) => CHECKPOINT_LOCK.test(n)),
  );
  for (const name of namesIn(storeDir(config)).filter((item) => RUNNING.test(item))) {
    const file = path.join(storeDir(config), name);
    const old = Date.now() - (statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? Date.now()) > STALE_MS;
    if (old || (dead && !locked)) rmSync(file, { force: true });
  }
}

const namesIn = (dir: string) => (statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(dir) : []);

async function stage(config: Config): Promise<LeftOut | undefined> {
  clearLeftovers(config);
  const steps = updateIndex(config);
  let next = steps.next();
  while (!next.done) next = steps.next(await git(config, ...next.value));
  return next.value;
}

/** Changes with every checkpoint; the control UI watches it. */
export const checkpointRefs = (config: Config) => path.join(storeDir(config), "refs", "heads");

/** Over any .gitattributes, which could have a file saved with other line endings, or make every `git add` fail. */
const AS_THEY_ARE = "* -text -ident -filter !working-tree-encoding\n";

async function ensureStore(config: Config): Promise<boolean> {
  mkdirSync(config.checkpointsDir, { recursive: true });
  const info = path.join(storeDir(config), "info");
  if (!(await git(config, ["rev-parse", "--git-dir"])).ok) {
    if (!(await runGit(config, ["init", "--bare", "--quiet", storeDir(config)], [])).ok) return false;
    // Never descend into .git or huge build folders.
    await git(config, ["config", "core.excludesFile", "/dev/null"]);
    mkdirSync(info, { recursive: true });
    writeFileSync(path.join(info, "exclude"), ".git/\nnode_modules/\n");
    // Only from the start: what was saved under other rules must be restored under them.
    writeFileSync(path.join(info, "attributes"), AS_THEY_ARE);
  }
  return true;
}

type Checkpoint = { id: string; leftOut: LeftOut };

/** Snapshot the workspace. Returns the commit id, or undefined when checkpoints are off or git fails. */
export async function checkpoint(config: Config, label: string): Promise<string | undefined> {
  return (await take(config, label))?.id;
}

/** A checkpoint that failed after this long is not tried before every call: each would wait as long. */
const SLOW_MS = 20_000;
const SLOW_AGAIN_MS = 10 * 60_000;
const slow = new Map<string, number>();

/**
 * Snapshot the workspace before a tool may change it, and say so after its result. A job's copy needs none:
 * it goes away, and the workspace is saved before the job's work reaches it.
 */
export async function checkpointNote(config: Config, label: string): Promise<string> {
  if (!config.checkpoints || isJobCopy(config)) return "";
  const begun = Date.now();
  if (begun >= (slow.get(config.checkpointsDir) ?? 0)) {
    const taken = await take(config, label);
    if (taken) return `(checkpoint ${taken.id}${without(taken.leftOut)})`;
    if (Date.now() - begun > SLOW_MS) slow.set(config.checkpointsDir, Date.now() + SLOW_AGAIN_MS);
  }
  return "(no checkpoint: the workspace could not be saved first, so this cannot be undone)";
}

async function take(config: Config, label: string): Promise<Checkpoint | undefined> {
  return config.checkpoints ? exclusive(config, () => snapshot(config, label)) : undefined;
}

function without(leftOut: LeftOut): string {
  if (leftOut.size === 0) return "";
  const named = [...leftOut].slice(0, 3).map(([left, why]) => {
    const name = `${left.replace(/\s+/g, " ").slice(0, 80)} (${why})`;
    return why === HUGE ? name : `new files in ${name}`;
  });
  return `, without ${named.join(", ")}${leftOut.size > 3 ? ` and ${leftOut.size - 3} more` : ""}`;
}

async function snapshot(config: Config, label: string): Promise<Checkpoint | undefined> {
  const leftOut = (await ensureStore(config)) ? await stage(config) : undefined;
  if (!leftOut) return undefined;
  // One line, so that a list of checkpoints shows what is not in one.
  const message = `${label.slice(0, 200).replace(/\s+/g, " ")}${without(leftOut)}`;
  const commit = await git(config, ["commit", "--quiet", "--allow-empty", "--no-verify", "-m", message]);
  if (!commit.ok) return undefined;
  const head = await git(config, ["rev-parse", "--short", "HEAD"]);
  return head.ok ? { id: head.out, leftOut } : undefined;
}

const FORMAT = "--format=%h%x09%cI%x09%s";
/** How far back a list looks past checkpoints that it leaves out. */
const LOOK_BACK = 2_000;

function readRow(line: string): CheckpointRow {
  const [id = "", at = "", ...label] = line.split("\t");
  return { id, at, label: label.join("\t") };
}

/**
 * Newest first, and only the last of those that hold the same files: nothing changed between them, so the
 * others would only hide which command did. Empty before the first one; throws when git itself does not run.
 */
export async function listCheckpoints(config: Config, limit = 20): Promise<CheckpointRow[]> {
  if (!existsSync(storeDir(config))) return [];
  const log = await git(config, ["log", `-${LOOK_BACK}`, "--format=%T%x09%h%x09%cI%x09%s"]);
  if (log.ok) {
    const all = log.stdout.split("\n").filter(Boolean);
    const files = (line: string | undefined) => line?.slice(0, line.indexOf("\t"));
    return all
      .filter((line, at) => files(line) !== files(all[at - 1]))
      .slice(0, limit)
      .map((line) => readRow(line.slice(line.indexOf("\t") + 1)));
  }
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
 * What a restore would replace although the checkpoint just taken does not hold it as it is: `.gitignore` names it,
 * git may not read it, or it is in a repository that was left out. That copy is the only one.
 */
async function unsavedFiles(config: Config, id: string, file: string | undefined): Promise<string[]> {
  const only = file === undefined ? [] : ["--", file];
  const changed = await git(config, ["--literal-pathspecs", "ls-files", "--modified", "-z", ...only]);
  const restored = await git(config, ["ls-tree", "-r", "--name-only", "-z", id, ...only]);
  const listed = await git(config, LIST);
  if (!changed.ok || !restored.ok || !listed.ok) throw new InputError("the workspace could not be compared", 409);
  const saved = new Set(listed.stdout.split("\0").map((line) => line.slice(line.indexOf("\t") + 1)));
  // A deleted file counts as modified, and there is nothing of it to lose.
  const names = [...fields(changed.stdout), ...fields(restored.stdout).filter((name) => !saved.has(name))];
  return [...new Set(names.flatMap((name) => inTheWay(config, name, saved)))];
}

/** What is at a path, in it, or in place of a folder on the way to it, and is not saved. */
function inTheWay(config: Config, name: string, saved: ReadonlySet<string>): string[] {
  const parts = name.split("/");
  for (let depth = 1; depth <= parts.length; depth++) {
    const at = parts.slice(0, depth).join("/");
    try {
      const stat = lstatSync(path.join(config.workspaceDir, at), { throwIfNoEntry: false });
      if (!stat) return [];
      if (depth === parts.length) return stat.isDirectory() ? unsavedIn(config, at, saved) : [name];
      if (!stat.isDirectory()) return saved.has(at) ? [] : [at];
    } catch {
      return [name]; // a folder that may not be opened
    }
  }
  return [];
}

/** git replaces a folder by a file with all that is in it. */
function unsavedIn(config: Config, folder: string, saved: ReadonlySet<string>): string[] {
  return readdirSync(path.join(config.workspaceDir, folder), { withFileTypes: true }).flatMap((entry) => {
    const name = `${folder}/${entry.name}`;
    // A checkpoint never holds these two, and naming their files would help nobody.
    if (entry.name === ".git" || entry.name === "node_modules" || !entry.isDirectory())
      return saved.has(name) ? [] : [name];
    return unsavedIn(config, name, saved);
  });
}

const NEVER_SAVED = /(^|\/)(\.git|node_modules)$/;

/** Add files that `.gitignore` names to the checkpoint just taken, so that a restore may replace them. */
async function saveAsWell(config: Config, names: string[]): Promise<string | undefined> {
  const from = ["--ignore-errors", "--pathspec-from-file=-", "--pathspec-file-nul"];
  await git(config, ["--literal-pathspecs", "add", "--force", ...from], lines(names));
  const steps = dropSubmodules();
  let next = steps.next();
  while (!next.done) next = steps.next(await git(config, ...next.value));
  if (next.value === undefined) return undefined;
  if (!(await git(config, ["commit", "--quiet", "--amend", "--no-edit", "--allow-empty", "--no-verify"])).ok)
    return undefined;
  const head = await git(config, ["rev-parse", "--short", "HEAD"]);
  return head.ok ? head.out : undefined;
}

/** Later checkpoints leave these out again, as `.gitignore` says; a file it does not name is taken in anew. */
const forget = (config: Config, names: string[]) =>
  git(config, ["update-index", "-z", "--force-remove", "--stdin"], lines(names));

const nothingToRestore = (id: string, file: string | undefined) =>
  file === undefined
    ? `the workspace was empty at checkpoint ${id}, so there is nothing to restore; files made since then stay`
    : `checkpoint ${id} does not hold ${file || "a file without a name"}, so nothing was restored`;

/**
 * Restore the workspace (or one file) to a checkpoint. A new checkpoint is taken first,
 * and without it nothing is changed. Files created since the checkpoint stay.
 */
export function rollback(config: Config, id: string, file?: string): Promise<{ savedAs: string | null }> {
  return exclusive(config, async () => {
    await findCheckpoint(config, id);
    const held = await git(config, ["ls-tree", "-r", "--name-only", "-z", id, "--", file ?? "."]);
    if (!held.stdout) throw new InputError(nothingToRestore(id, file), 409);
    const before = config.checkpoints ? (await snapshot(config, `before rollback to ${id}`))?.id : null;
    let saved = before;
    let unsaved = before ? await unsavedFiles(config, id, file) : [];
    const never = unsaved.filter((name) => NEVER_SAVED.test(name) || (statOf(config, name)?.size ?? 0) > MAX_FILE);
    const added = never.length > 0 ? [] : unsaved;
    if (never.length > 0) unsaved = never;
    if (added.length > 0) {
      saved = await saveAsWell(config, added);
      unsaved = await unsavedFiles(config, id, file);
    }
    const refused = saved === undefined || unsaved.length > 0;
    if (refused && before && added.length > 0) {
      await forget(config, added);
      await git(config, ["update-ref", "HEAD", before]);
    }
    if (refused)
      throw new InputError(
        `the workspace as it is now could not be saved first, so nothing was restored${unsaved.length > 0 ? ` (not in a checkpoint: ${unsaved.join(", ").slice(0, 300)})` : ""}`,
        409,
      );
    const result = await git(config, ["--literal-pathspecs", "checkout", id, "--", file ?? "."]);
    if (added.length > 0) await forget(config, added);
    if (!result.ok)
      throw new InputError(
        `not everything could be restored: ${result.out.slice(0, 500)}${saved ? `\nThe workspace as it was before this is checkpoint ${saved}` : ""}`,
        409,
      );
    return { savedAs: saved ?? null };
  });
}

/** Files that a checkpoint holds and that are huge now. No longer in the index, they would count as deleted. */
async function hugeSince(config: Config, id: string, leftOut: LeftOut): Promise<string[]> {
  const names = [...leftOut].filter(([, why]) => why === HUGE).map(([name]) => name);
  if (names.length === 0) return [];
  const held = await git(config, ["--literal-pathspecs", "ls-tree", "--name-only", "-z", id, "--", ...names]);
  return fields(held.stdout);
}

const butNot = (names: string[]) =>
  names.length === 0 ? [] : ["--", ".", ...names.map((name) => `:(exclude,literal)${name}`)];

/** The size of each change since a checkpoint, as text. */
export function diffCheckpoint(config: Config, id: string): Promise<string> {
  return exclusive(config, async () => {
    await findCheckpoint(config, id);
    const leftOut = await stage(config);
    if (!leftOut) throw new InputError("the workspace could not be compared with this checkpoint", 409);
    const besides = await hugeSince(config, id, leftOut);
    const diff = await git(config, ["diff", ...PLAIN_DIFF, "--stat", id, ...butNot(besides)]);
    if (!diff.ok) throw new InputError("the workspace could not be compared with this checkpoint", 409);
    return [diff.stdout.trimEnd(), ...besides.map((name) => ` ${name} is now ${HUGE}`)].filter(Boolean).join("\n");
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
    const leftOut = await stage(config);
    if (!leftOut) throw new InputError("the workspace could not be compared with this checkpoint", 409);
    const besides = await hugeSince(config, id, leftOut);
    const counts = await git(config, ["diff", ...PLAIN_DIFF, "--numstat", "-z", id]);
    const kinds = await git(config, ["diff", ...PLAIN_DIFF, "--name-status", "-z", id]);
    if (!counts.ok || !kinds.ok) throw new InputError("the workspace could not be compared with this checkpoint", 409);
    const files = readChanges(counts.stdout, kinds.stdout).map((file) =>
      besides.includes(file.path) ? { path: file.path, change: "changed" as const, added: null, removed: null } : file,
    );
    const patch = await git(config, ["diff", ...PLAIN_DIFF, id, ...butNot(besides)]);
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
  const counts = new Map(
    numstat.split("\0").flatMap((entry) => {
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(entry);
      if (!match) return [];
      const [, added = "-", removed = "-", file = ""] = match;
      const count = (text: string) => (text === "-" ? null : Number(text));
      return [[file, { added: count(added), removed: count(removed) }] as const];
    }),
  );
  const entries = nameStatus.split("\0");
  const files: CheckpointFile[] = [];
  for (let at = 0; at + 1 < entries.length; at += 2) {
    const [letter = "", file = ""] = entries.slice(at, at + 2);
    const change = letter === "A" ? "added" : letter === "D" ? "deleted" : "changed";
    files.push({ path: file, change, ...(counts.get(file) ?? { added: null, removed: null }) });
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
