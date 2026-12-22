import { execFile } from "node:child_process";
import {
  existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync,
} from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Config } from "../core/config.js";

function within(child: string, parent: string): boolean {
  return child === parent || parent === path.sep || child.startsWith(parent + path.sep);
}

/** Resolve through symlinks as far as the path exists, so links cannot escape a root. */
export function realResolve(target: string): string {
  let existing = target;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    rest.unshift(path.basename(existing));
    const parent = path.dirname(existing);
    if (parent === existing) break;
    existing = parent;
  }
  return path.join(realpathSync(existing), ...rest);
}

export function resolveForRead(config: Config, requested: string): string {
  const absolute = path.resolve(config.workspaceDir, requested);
  const real = realResolve(absolute);
  const dataReal = realResolve(config.dataDir);
  if (within(real, dataReal)) throw new Error("path is inside the runtime data directory");
  for (const hidden of config.sandboxHidePaths) {
    if (within(real, realResolve(hidden))) throw new Error("path is a protected credential location");
  }
  if (!config.readRoots.some((root) => within(real, realResolve(root)))) {
    throw new Error(`path is outside the readable roots (${config.readRoots.join(", ")})`);
  }
  return real;
}

/** Resolve a folder that a search walks: refused when a protected location lies inside it, which the search would read. */
export function resolveForSearch(config: Config, requested: string): string {
  const real = resolveForRead(config, requested);
  if ([config.dataDir, ...config.sandboxHidePaths].some((item) => existsSync(item) && within(realResolve(item), real))) {
    throw new Error("this folder contains protected files; search a folder below it");
  }
  return real;
}

export function resolveForWrite(config: Config, requested: string): string {
  const absolute = path.resolve(config.workspaceDir, requested);
  const real = realResolve(absolute);
  if (!within(real, realResolve(config.workspaceDir))) {
    throw new Error("writes are limited to the workspace");
  }
  if (within(real, realResolve(config.dataDir))) throw new Error("path is inside the runtime data directory");
  for (const hidden of config.sandboxHidePaths) {
    if (within(real, realResolve(hidden))) throw new Error("path is a protected credential location");
  }
  return real;
}

export function readFileTool(
  config: Config, requested: string, opts: { offset?: number; limit?: number } = {},
): string {
  const file = resolveForRead(config, requested);
  const stat = statSync(file);
  if (stat.isDirectory()) throw new Error("path is a directory; use list_dir");
  // A FIFO or device would block the whole process on read.
  if (!stat.isFile()) throw new Error("path is not a regular file");
  if (stat.size > 10_000_000) throw new Error("file is larger than 10 MB");
  const lines = readFileSync(file, "utf8").split("\n");
  const offset = Math.max(1, Math.floor(opts.offset ?? 1));
  const limit = Math.max(1, Math.min(Math.floor(opts.limit ?? 2000), 5000));
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const body = slice.map((line, index) => `${offset + index}\t${line}`).join("\n");
  const more = offset - 1 + limit < lines.length ? `\n[${lines.length - (offset - 1 + limit)} more lines]` : "";
  return truncate(body, config.maxToolOutputBytes) + more;
}

export function writeFileTool(config: Config, requested: string, content: string): string {
  const file = resolveForWrite(config, requested);
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(path.dirname(file), `.aoa-${randomUUID()}.tmp`);
  writeFileSync(temp, content, { encoding: "utf8", flag: "wx" });
  renameSync(temp, file);
  return `wrote ${path.relative(config.workspaceDir, file) || file} (${Buffer.byteLength(content)} bytes)`;
}

export function editFileTool(
  config: Config, requested: string, oldText: string, newText: string, replaceAll = false,
): string {
  const file = resolveForWrite(config, requested);
  const current = readFileSync(file, "utf8");
  if (!oldText) throw new Error("old_text must not be empty");
  const count = current.split(oldText).length - 1;
  if (count === 0) throw new Error("old_text not found");
  if (count > 1 && !replaceAll) throw new Error(`old_text occurs ${count} times; add context or set replace_all`);
  const next = replaceAll ? current.split(oldText).join(newText) : current.replace(oldText, () => newText);
  return writeFileTool(config, requested, next).replace(/^wrote/, "edited");
}

export function listDirTool(config: Config, requested: string): string {
  const dir = resolveForRead(config, requested || ".");
  const entries = readdirSync(dir, { withFileTypes: true })
    .slice(0, 500)
    .map((entry) => `${entry.isDirectory() ? "d" : entry.isSymbolicLink() ? "l" : "f"} ${entry.name}`);
  return entries.join("\n") || "(empty)";
}

export async function searchFilesTool(config: Config, pattern: string, requested = "."): Promise<string> {
  const dir = resolveForRead(config, requested);
  if (!pattern) throw new Error("pattern is required");
  const hidden = [config.dataDir, ...config.sandboxHidePaths]
    .flatMap((item) => ["--glob", `!${item}/**`]);
  // Asynchronous, so a slow search does not stall lease renewal and HTTP.
  const rg = await new Promise<{ status: number | null; stdout: string; stderr: string; missing: boolean }>((resolve) => {
    execFile("rg", [
      "--line-number", "--max-count", "20", "--max-columns", "300", "--no-follow",
      ...hidden, "--regexp", pattern, dir,
    ], { encoding: "utf8", timeout: 30_000, maxBuffer: 4_000_000 }, (error, stdout, stderr) => {
      const code = error && "code" in error ? error.code : 0;
      resolve({
        status: typeof code === "number" ? code : error ? null : 0,
        stdout, stderr, missing: code === "ENOENT",
      });
    });
  });
  if (rg.missing) throw new Error("ripgrep (rg) is required for search_files");
  if (rg.status === 1) return "no matches";
  if (rg.status !== 0) throw new Error(rg.stderr.trim() || "search failed");
  // rg's --glob excludes are relative to the search root, so filter hidden paths here too.
  const blocked = [config.dataDir, ...config.sandboxHidePaths].map((item) => realResolve(item));
  const lines = rg.stdout.split("\n").filter((line) => {
    const file = line.split(":")[0] ?? "";
    if (!file) return false;
    const real = realResolve(path.resolve(file));
    return !blocked.some((item) => within(real, item));
  });
  return lines.length ? truncate(lines.join("\n"), config.maxToolOutputBytes) : "no matches";
}

export function truncate(text: string, limit: number): string {
  return text.length > limit ? `${text.slice(0, limit)}\n[truncated ${text.length - limit} characters]` : text;
}
