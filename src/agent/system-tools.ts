import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { noteFileWritten, readsUntrustedFile } from "../policy/untrusted-files.js";
import { readsAttachments } from "../tools/attachments.js";
import { onlyReads } from "../policy/policy.js";
import { checkpointNote } from "../tools/checkpoint.js";
import {
  editFileTool,
  listDirTool,
  lockWorkspace,
  readFileTool,
  resolveForWrite,
  searchFilesTool,
  writeFileTool,
} from "../tools/fs.js";
import { outlineFileTool } from "../tools/outline.js";
import { changedSince, type SeenFiles } from "../tools/seen-files.js";
import { commandsReachNetwork, formatCommandResult, runCommand, workspaceCwd } from "../tools/sandbox.js";
import { webSearch } from "../tools/search.js";
import { webFetch } from "../tools/web.js";
import { errorMessage } from "../util/errors.js";
import { numberField, stringField } from "../util/json.js";
import { isSystemTool, type SystemToolName } from "./tool-sets.js";
import type { TargetCheck } from "./verdict.js";

/*
 * The host tools: files, commands and the web. They run outside the database guard.
 */

/** Whether a system tool's result holds text from outside. */
export function returnsUntrusted(
  db: Db,
  config: Config,
  name: string,
  args: Record<string, unknown>,
  output: string,
): boolean {
  if (name === "web_fetch" || name === "web_search") return true;
  if (name === "write_file" || name === "edit_file") return false;
  return (
    (name === "run_command" && commandsReachNetwork(config)) ||
    readsAttachments(config, args, output) ||
    // A folder's listing shows no contents.
    (name !== "list_dir" && readsUntrustedFile(db, config, args, output))
  );
}

/** After write_file or edit_file: whether later sessions may trust the file. */
export function noteWrite(
  db: Db,
  config: Config,
  name: string,
  args: Record<string, unknown>,
  by: { sessionKey: string; tainted: boolean; inCopy?: boolean },
): void {
  if (name !== "write_file" && name !== "edit_file") return;
  noteFileWritten(db, config, stringField(args, "path") ?? "", { ...by, replaced: name === "write_file" });
}

/**
 * Execute a system tool with the given arguments. Also used to run approved deferred calls, with what
 * their files were when the operator was asked: nothing of this runtime's changes them between that check and the call.
 */
export async function executeSystemTool(
  config: Config,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  refused?: TargetCheck,
  seen?: SeenFiles,
): Promise<string> {
  if (!isSystemTool(name)) throw new Error(`not a system tool: ${name}`);
  if (name === "web_fetch" || name === "web_search") return runSystemTool(config, name, args, signal, refused);
  return lockWorkspace(config, () => {
    // A stop may have come while this call waited its turn.
    signal?.throwIfAborted();
    const changed = changedSince(config, name, args, seen);
    if (changed) throw new Error(changed);
    return runSystemTool(config, name, args, signal, refused);
  });
}

/** Why a call fails however the operator decides, so that they are not asked about it. */
export function neverRuns(config: Config, name: string, args: Record<string, unknown>): string | undefined {
  const str = (key: string) => stringField(args, key) ?? "";
  try {
    if (name === "write_file" || name === "edit_file") resolveForWrite(config, str("path"));
    if (name === "run_command") {
      if (!str("command").trim()) return "command is required";
      workspaceCwd(config, str("cwd") || ".");
    }
    if (name === "web_fetch" && !/^https?:$/.test(new URL(str("url")).protocol)) return "only http and https URLs";
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

async function runSystemTool(
  config: Config,
  name: SystemToolName,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  refused?: TargetCheck,
): Promise<string> {
  const str = (key: string) => stringField(args, key) ?? "";
  switch (name) {
    case "read_file": {
      const offset = numberField(args, "offset");
      const limit = numberField(args, "limit");
      return readFileTool(config, str("path"), {
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    }
    case "outline_file":
      return outlineFileTool(config, str("path"));
    case "list_dir":
      return listDirTool(config, str("path") || ".");
    case "search_files":
      return await searchFilesTool(
        config,
        str("pattern"),
        str("path") || ".",
        (file) => refused?.({ path: file }) !== undefined,
      );
    case "write_file": {
      const saved = await checkpointNote(config, `before write_file ${str("path")}`);
      return `${writeFileTool(config, str("path"), str("content"))}${saved && ` ${saved}`}`;
    }
    case "edit_file": {
      const { replace_all: replaceAll } = args;
      const saved = await checkpointNote(config, `before edit_file ${str("path")}`);
      return `${editFileTool(config, str("path"), str("old_text"), str("new_text"), replaceAll === true)}${saved && ` ${saved}`}`;
    }
    case "run_command": {
      const command = str("command");
      if (!command.trim()) throw new Error("command is required");
      // What a script or a build does to files does not show in the command that starts it.
      const saved = onlyReads(command)
        ? ""
        : await checkpointNote(config, `before run_command ${command.slice(0, 120)}`);
      const timeoutSeconds = numberField(args, "timeout_seconds");
      const result = await runCommand(config, {
        command,
        ...(str("cwd") ? { cwd: str("cwd") } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutMs: timeoutSeconds * 1000 } : {}),
        ...(signal ? { signal } : {}),
      });
      return `${formatCommandResult(result)}${saved && `\n${saved}`}`;
    }
    case "web_fetch": {
      const page = await webFetch(config, str("url"), signal, numberField(args, "offset"), (url) => refused?.({ url }));
      return JSON.stringify({ url: page.url, status: page.status, contentType: page.contentType, text: page.text });
    }
    case "web_search":
      return await webSearch(config, str("query"), numberField(args, "count"), signal);
  }
}
