import path from "node:path";
import type { Config } from "../core/config.js";
import { type Db, nowIso } from "../core/db.js";
import { repositoryFolder } from "../util/git-folder.js";
import { isRecord, stringField } from "../util/json.js";
import { realResolve } from "../util/paths.js";

/*
 * Workspace files that an untrusted session wrote. The mark of a session ends with it, but what it saved
 * stays: without a mark of its own, a file would carry a stranger's words into a later, trusted session.
 */

/** A file's path as it is stored: from the workspace, so that it is the same in a job's copy. */
function storedPath(config: Config, file: string): string {
  return path.relative(realResolve(config.workspaceDir), realResolve(path.resolve(config.workspaceDir, file)));
}

/**
 * Note who wrote a file. A trusted session that replaces all of it clears the mark, but not when it works
 * in a copy, which may be thrown away.
 */
export function noteFileWritten(
  db: Db,
  config: Config,
  file: string,
  by: { sessionKey: string; tainted: boolean; replaced: boolean; inCopy?: boolean },
): void {
  const stored = storedPath(config, file);
  if (by.tainted) {
    db.query(
      `INSERT INTO untrusted_files (path, session_key, written_at) VALUES (?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET session_key = excluded.session_key, written_at = excluded.written_at`,
    ).run(stored, by.sessionKey, nowIso());
  } else if (by.replaced && by.inCopy !== true) {
    db.query("DELETE FROM untrusted_files WHERE path = ?").run(stored);
  }
}

/** The operator has checked a session, and with it what it wrote. */
export function trustFilesOf(db: Db, sessionKey: string): boolean {
  return db.query("DELETE FROM untrusted_files WHERE session_key = ?").run(sessionKey).changes > 0;
}

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");

/** What a tool printed, as a person reads it: without the quoting of JSON and without colors. */
function printed(output: string): string {
  const strings = (value: unknown): string[] =>
    typeof value === "string"
      ? [value]
      : Array.isArray(value) || isRecord(value)
        ? Object.values(value).flatMap(strings)
        : [];
  let text = output;
  if (/^\s*["[{]/.test(output)) {
    try {
      text = strings(JSON.parse(output)).join("\n");
    } catch {
      // Not JSON, or cut short.
    }
  }
  return Bun.stripANSI(text);
}

/** A path as git prints one with other than plain letters: in quotes, each byte of those as a number. */
const gitQuoted = (file: string) =>
  file.replace(/[^\x20-\x7e]+/g, (part) =>
    [...Buffer.from(part)].map((byte) => `\\${byte.toString(8).padStart(3, "0")}`).join(""),
  );

/** Whether a text names a path on its own, not as a part of a longer one. Git writes a/ and b/ in front. */
function names(text: string, file: string): boolean {
  return text.includes(file) && new RegExp(`(?<![\\w./-])(?:\\./|[ab]/)?${escaped(file)}(?![\\w/-]|\\.\\w)`).test(text);
}

/**
 * Whether a file tool or command read a file that an untrusted session wrote, going by the paths it named
 * and printed. A command that names the file in neither place goes unnoticed.
 */
export function readsUntrustedFile(
  db: Db,
  config: Config,
  args: Record<string, unknown>,
  output: string,
  cwd = stringField(args, "cwd") ?? ".",
): boolean {
  const marked = db.query<{ path: string }, []>("SELECT path FROM untrusted_files").all();
  if (marked.length === 0) return false;
  const root = realResolve(config.workspaceDir);
  // Programs print the workspace as it is configured, which may lead through a link (/tmp on macOS does).
  const configured = path.resolve(config.workspaceDir);
  const from = realResolve(path.resolve(root, cwd));
  const named = stringField(args, "path") ?? stringField(args, "file_path");
  const target = named === undefined ? undefined : realResolve(path.resolve(from, named));
  const command = stringField(args, "command") ?? "";
  const text = `${command}\n${printed(output)}`;
  // Git prints paths from the top of the repository, whatever folder it runs in.
  const top = command.includes("git") ? repositoryFolder(from) : undefined;
  return marked.some(({ path: stored }) => {
    const file = path.join(root, stored);
    const forms = [file, path.join(configured, stored), stored, path.relative(from, file)];
    if (top !== undefined) forms.push(path.relative(top, file));
    // A program prints what is in a folder by the name it was given, which may be that of a link.
    if (target !== undefined && named !== undefined && file.startsWith(target + path.sep))
      forms.push(path.join(named, path.relative(target, file)));
    return file === target || forms.some((form) => names(text, form) || names(text, gitQuoted(form)));
  });
}
