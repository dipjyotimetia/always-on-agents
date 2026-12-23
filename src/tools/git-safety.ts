import { existsSync, lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { errorMessage } from "../util/errors.js";
import { realResolve } from "../util/paths.js";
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
