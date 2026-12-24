import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { errorMessage } from "../util/errors.js";
import { repositoryAbove } from "../util/git-folder.js";
import { realResolve } from "../util/paths.js";
import { resolveForSearch } from "./fs.js";
import { workspaceCwd } from "./sandbox.js";

/**
 * Git reads its config, and so the programs it runs (diff.external, textconv,
 * fsmonitor, filters), from the repository it finds by walking up from the
 * working directory. Policy makes writes inside a `.git` directory wait for the
 * operator, but the workspace can hold a repository in other shapes: a `.git`
 * file that points at an ordinary folder, or a folder laid out like a bare
 * repository. Git also takes a folder that holds only HEAD and a `commondir` file
 * naming the folder with the rest. Returns why such a repository must not be used without approval.
 */
export function untrustedGitDir(config: Config, requestedCwd?: string): string | undefined {
  const root = realResolve(config.workspaceDir);
  let dir: string;
  try {
    dir = realResolve(workspaceCwd(config, requestedCwd));
  } catch (error) {
    return errorMessage(error);
  }
  while (dir === root || dir.startsWith(root + path.sep)) {
    const marker = path.join(dir, ".git");
    const stat = lstatSync(marker, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) {
      const target = stat.isFile()
        ? /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(marker, "utf8").slice(0, 4096))?.[1]
        : marker;
      const gitDir = realResolve(path.resolve(dir, target ?? ""));
      const inside = gitDir === root || gitDir.startsWith(root + path.sep);
      // Real submodules and worktrees point into another repository's .git directory.
      if (inside && !path.relative(root, gitDir).split(path.sep).includes(".git")) {
        return "this repository's settings are in a folder the agent can write";
      }
      return undefined;
    }
    if (stat && existsSync(path.join(marker, "HEAD"))) return undefined;
    const has = (name: string) => existsSync(path.join(dir, name));
    if (has("HEAD") && (has("commondir") || (has("objects") && has("refs")))) {
      return "this folder is laid out as a git repository the agent can write";
    }
    dir = path.dirname(dir);
  }
  return undefined;
}

/** Whether a command starts git, so its repository needs checking before it runs unapproved. */
export function startsGit(command: string): boolean {
  return /(^|[\s;&|(/])git(\s|$)/.test(command);
}

/** What a repository's settings may hold for git to do nothing but read its own folder. Any other may run a program or name a path. */
const PLAIN_SETTINGS = new Set(
  (
    "core.repositoryformatversion core.filemode core.bare core.logallrefupdates core.ignorecase core.precomposeunicode " +
    "core.symlinks core.autocrlf core.eol remote.url remote.pushurl remote.fetch remote.tagopt branch.remote branch.merge " +
    "branch.rebase branch.vscode-merge-base user.name user.email init.defaultbranch pull.rebase pull.ff " +
    "push.default push.autosetupremote fetch.prune submodule.url submodule.active"
  ).split(" "),
);

function hasOnlyPlainSettings(file: string): boolean {
  let section = "";
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .every((raw) => {
      const line = raw.trim();
      if (!line || /^[#;]/.test(line)) return true;
      const head = /^\[([\w.-]+)(?:\s+"[^"\\]*")?\]$/.exec(line)?.[1];
      if (head !== undefined) {
        section = head.toLowerCase();
        return true;
      }
      const key = /^([\w-]+)\s*(?:=.*[^\\]|=)?$/.exec(line)?.[1];
      return key !== undefined && PLAIN_SETTINGS.has(`${section}.${key.toLowerCase()}`);
    });
}

/**
 * Whether the index lists another repository, such as a submodule. For `status` and `diff` git starts itself in each
 * and runs the programs that its settings name. The mode of such an entry, 160000, is looked for in the bytes: every
 * version of the format writes it out, and up to version 3 only at every eighth byte from the fourth.
 */
function listsRepositories(gitDir: string): boolean {
  const mode = Buffer.from([0x00, 0x00, 0xe0, 0x00]);
  return readdirSync(gitDir)
    .filter((name) => name === "index" || name.startsWith("sharedindex."))
    .some((name) => {
      const index = readFileSync(path.join(gitDir, name));
      const aligned = index.length >= 8 && index.readUInt32BE(4) < 4;
      for (let at = index.indexOf(mode, 12); at !== -1; at = index.indexOf(mode, at + 1))
        if (!aligned || at % 8 === 4) return true;
      return false;
    });
}

/**
 * Why git could show or run more, from this folder, than the files the agent may read. The native sandbox holds only
 * those files; this is for the Claude Agent SDK's, which also shows a repository around the workspace, for example.
 */
export function unreadableRepository(config: Config, folder: string): string | undefined {
  try {
    const found = repositoryAbove(folder);
    if (!found) return undefined;
    const gitDir = resolveForSearch(config, found.gitDir);
    resolveForSearch(config, found.folder);
    const shared = path.join(gitDir, "commondir");
    const common = existsSync(shared)
      ? resolveForSearch(config, path.resolve(gitDir, readFileSync(shared, "utf8").trim()))
      : gitDir;
    // An empty one says nothing. The SDK's sandbox leaves it behind, so that a command cannot write another.
    const alternates = path.join(resolveForSearch(config, path.join(common, "objects")), "info", "alternates");
    if (existsSync(alternates) && !(statSync(alternates).isFile() && readFileSync(alternates).length === 0))
      return "this repository takes objects from another one";
    const settings = path.join(common, "config");
    if (existsSync(settings) && !hasOnlyPlainSettings(settings))
      return "this repository has settings that can make git run a program or read elsewhere";
    const hooks = path.join(common, "hooks");
    if (existsSync(hooks) && readdirSync(hooks).some((name) => !name.endsWith(".sample")))
      return "this repository has hooks that git may run";
    if (listsRepositories(gitDir)) return "this repository holds others, whose settings git also follows";
    return undefined;
  } catch (error) {
    return `git could use a repository outside the folders the agent may read: ${errorMessage(error)}`;
  }
}
