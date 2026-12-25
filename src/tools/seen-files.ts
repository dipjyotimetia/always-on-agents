import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, type Stats, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { recordOrEmpty, stringField } from "../util/json.js";
import { realResolve, within } from "../util/paths.js";

/*
 * An approval can be used hours after it was asked for, and the workspace does not wait. So a call that
 * names files is stored with what those files were when the operator was asked, and is refused when they are
 * something else by the time it runs. This reads the words of a command and not what it does: a script, a
 * variable or a program that finds its own files can still reach one that nobody checked.
 */

/** Kept with the stored arguments, under `seen`. */
export type SeenFiles = {
  /** The files, for the operator to read. */
  files: string;
  /** What they were. Missing when there were too many to check. */
  digest?: string;
};

/** Files and folders looked at for one call, and bytes read of them. A larger file is known by its size and date. */
const MAX_ENTRIES = 5000;
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_NAMED = 8;

/** Folders whose contents are not looked at: large, and rebuilt from a lockfile or kept by git itself. */
const LEFT_OUT = new Set(["node_modules", ".git"]);

/** The tools that act on files as they find them, by either engine's name. An edit names the text it replaces, and fails without it. */
const CHECKED = new Map([
  ["run_command", "command"],
  ["Bash", "command"],
  ["write_file", "path"],
  ["Write", "file_path"],
]);

/** A command made of these alone changes and sends nothing. */
const READERS = new Set(
  "[ cat cd cut diff du echo file grep head ls printf pwd rg stat tail test tr true uniq wc".split(" "),
);
/** Of those, the ones whose words are text, or files that they do not show the contents of. */
const NOTHING_READ = new Set("[ cd du echo file ls printf pwd stat test true".split(" "));
/** Their plain words name tasks and packages: `npm test` is not about a folder called test. */
const RUNNERS = new Set("bun bunx cargo go gradle just make mvn npm npx pnpm task yarn".split(" "));
/** These make the file that their last word names, or replace it. */
const MAKERS = new Set(["cp", "install", "ln", "mv", "rsync", "tee"]);
/** Of those, the ones that put a file into a folder under its own name. */
const INTO_FOLDERS = new Set(["cp", "install", "ln", "mv"]);

const WILD = /[*?]|\[[^[\]]+\]|\{[^{}]*,[^{}]*\}/;

type Word = {
  text: string;
  /** The same with a backslash before what was quoted, for matching file names. */
  pattern: string;
  /** Something in it is known only to the shell. */
  unknown: boolean;
  /** Written after `>`. */
  target: boolean;
};

/** Without the lines of here-documents, which are text. */
function withoutDocuments(source: string): string {
  let end: string | undefined;
  const kept = source.split("\n").filter((line) => {
    if (end !== undefined) {
      if (line.trim() === end) end = undefined;
      return false;
    }
    end = /(?<!<)<<-?[ \t]*(['"]?)([\w.-]+)\1/.exec(line)?.[2];
    return true;
  });
  return kept.join("\n").replaceAll("\\\n", "");
}

/** The simple commands in a line of shell, each as its words. */
function commandsIn(source: string): Word[][] {
  const token =
    /([;&|()`\n]+)|(&?\d*>[>|]?&?|<{1,3}&?)|((?:\\[\s\S]|'[^']*'|"(?:\\[\s\S]|[^"\\])*"|[^\s;&|()<>`\\'"])+)|[^\S\n]+(?:#[^\n]*)?/g;
  const commands: Word[][] = [[]];
  let before = "";
  for (const [, ends, redirect, raw] of withoutDocuments(source).matchAll(token)) {
    if (ends !== undefined) commands.push([]);
    if (redirect !== undefined || ends !== undefined) before = redirect ?? "";
    if (raw === undefined) continue;
    // `2>&1` names no file, what follows `<<` and `<<<` is text, and what `>>` adds takes nothing from the file.
    const named = !(before.endsWith("&") && /^[\d-]+$/.test(raw)) && !/<<|>>/.test(before);
    if (named) commands.at(-1)?.push(wordOf(raw, before.includes(">")));
    before = "";
  }
  return commands.filter((words) => words.length > 0);
}

function wordOf(raw: string, target: boolean): Word {
  let text = "";
  let pattern = "";
  const unknown = /\$/.test(raw.replace(/\\[\s\S]|'[^']*'/g, "")) || raw.startsWith("~");
  for (const [part, quoted] of raw.matchAll(/'([^']*)'|"((?:\\[\s\S]|[^"\\])*)"|\\([\s\S])|[^'"\\]+/g)) {
    const plain = quoted ?? (part.startsWith('"') ? part.slice(1, -1).replace(/\\(["\\$`])/g, "$1") : undefined);
    const literal = plain ?? (part.startsWith("\\") ? part.slice(1) : undefined);
    text += literal ?? part;
    pattern += literal === undefined ? part : literal.replace(/[*?[\]{}\\]/g, "\\$&");
  }
  return { text, pattern, unknown, target };
}

type Named = {
  /** The path, or the wildcard, as the command gives it. */
  text: string;
  paths: string[];
  /** Told to the operator also when nothing is there yet. */
  made: boolean;
};

/** The files a wildcard stands for, one folder at a time as the shell does. */
function matching(folder: string, pattern: string): string[] {
  let found = [pattern.startsWith("/") ? "/" : folder];
  for (const part of pattern.split("/").filter(Boolean)) {
    if (!WILD.test(part.replace(/\\./g, ""))) {
      const name = part.replace(/\\(.)/g, "$1");
      found = found.map((dir) => path.join(dir, name)).filter((file) => existsSync(file) || isLink(file));
      continue;
    }
    const glob = new Bun.Glob(part.replaceAll("**", "*"));
    found = found.flatMap((dir) =>
      namesIn(dir)
        .filter((name) => (part.startsWith(".") || !name.startsWith(".")) && glob.match(name))
        .map((name) => path.join(dir, name)),
    );
  }
  return found;
}

/** What is at a path itself, not where a link leads. A word too long to be a name is no file either. */
function entryAt(file: string): Stats | undefined {
  try {
    return lstatSync(file);
  } catch {
    return undefined;
  }
}

const isLink = (file: string) => entryAt(file)?.isSymbolicLink() === true;
const isFolder = (file: string) => existsSync(file) && statSync(file).isDirectory();

function namesIn(folder: string): string[] {
  try {
    return readdirSync(folder).sort();
  } catch {
    return [];
  }
}

type Part = { words: Word[]; at: number; program: string };

/** Whether a word is about something other than a file, by its place and by what the program does with such words. */
function isOther({ words, at, program }: Part, index: number): boolean {
  const word = words[index];
  if (!word || word.unknown) return true;
  if (word.target) return false;
  // A program given as a path is a file too, and what it says may have changed.
  if (index === at) return !word.text.includes("/");
  return NOTHING_READ.has(program) || (RUNNERS.has(program) && !/[./*?[]/.test(word.text));
}

/** The files that the words of one command name, from the folder that it runs in, where that is known. */
function namedByPart(part: Part, folder: string | undefined): Named[] {
  const found: Named[] = [];
  const last = part.words.findLastIndex((word) => !word.target);
  for (const [index, word] of part.words.entries()) {
    if (isOther(part, index)) continue;
    // `of=disk.img` and `--out=report.md` name a file after the sign.
    const sign = /^-{0,2}[\w-]+=/.exec(word.text)?.[0].length ?? 0;
    const text = word.text.slice(sign);
    if (!text || text.startsWith("-") || text.includes("://")) continue;
    if (folder === undefined && !text.startsWith("/")) continue;
    const from = folder ?? "/";
    const wild = WILD.test(word.pattern.replace(/\\./g, ""));
    const file = path.resolve(from, text);
    const made = index === last && found.length > 0 && MAKERS.has(part.program);
    if (made && INTO_FOLDERS.has(part.program) && isFolder(file)) {
      // Only what they would replace in that folder: what else is there stays as it is.
      const moved = found.flatMap((item) => item.paths).map((item) => path.join(file, path.basename(item)));
      if (moved.length > 0) found.push({ text, paths: moved, made: false });
    } else {
      const paths = wild ? matching(from, word.pattern.slice(sign)) : [file];
      found.push({ text, paths, made: made || wild || word.target });
    }
  }
  return found;
}

/** The files that a command names. */
function namedIn(command: string, start: string): Named[] {
  const parts = commandsIn(command).map((words): Part => {
    const at = words.findIndex((word) => !word.target && !/^\w+=/.test(word.text));
    return { words, at, program: path.basename(words[at]?.text ?? "") };
  });
  if (parts.every(({ words, program }) => READERS.has(program) && !words.some((word) => word.target))) return [];
  let folder: string | undefined = start;
  return parts.flatMap((part) => {
    const found = namedByPart(part, folder);
    if (part.program === "cd") {
      const to = part.words[part.at + 1];
      folder = !to || to.unknown || folder === undefined ? undefined : path.resolve(folder, to.text);
    }
    return found;
  });
}

/** Reads files into a digest, up to the limits of one call. */
class Reading {
  private entries = 0;
  private bytes = 0;
  private readonly root: string;
  private readonly kept: string[];
  private readonly hash = createHash("sha256");

  constructor(config: Config, root: string) {
    this.root = root;
    this.kept = [config.dataDir, ...config.sandboxHidePaths].map((item) => realResolve(item));
  }

  add(name: string, file: string): void {
    this.hash.update(`${JSON.stringify([name, this.stateOf(file)])}\n`);
  }

  digest(): string {
    return this.hash.digest("hex").slice(0, 32);
  }

  private stateOf(file: string): string {
    if (++this.entries > MAX_ENTRIES) throw new TooMany();
    const stat = entryAt(file);
    if (!stat) return "nothing";
    if (this.kept.some((item) => within(file, item))) return "kept from the agent";
    if (stat.isSymbolicLink()) return `link to ${readlinkSync(file)}`;
    if (stat.isDirectory()) {
      if (!LEFT_OUT.has(path.basename(file)))
        for (const name of namesIn(file).filter((item) => !LEFT_OUT.has(item))) {
          const inner = path.join(file, name);
          this.add(inner.slice(this.root.length), inner);
        }
      return "folder";
    }
    // Reading a pipe or a device would wait for what never comes.
    if (!stat.isFile()) return "special file";
    if (this.bytes + stat.size > MAX_BYTES) return `${stat.size} bytes of ${stat.mtimeMs}`;
    this.bytes += stat.size;
    try {
      return createHash("sha256").update(readFileSync(file)).digest("hex");
    } catch {
      return `unreadable, ${stat.size} bytes of ${stat.mtimeMs}`;
    }
  }
}

class TooMany extends Error {}

/** A name on one line, with nothing in it that would read as part of the message around it. */
const plainName = (name: string) => (/^[\w./@+ -]+$/.test(name) ? name : JSON.stringify(name));

/** Whether a job's copy lacks a path, or something under it that would be looked at. */
function leftOut(file: string, absent: readonly string[]): boolean {
  if (file.split(path.sep).some((part) => LEFT_OUT.has(part))) return true;
  const holds = (name: string) => file === "" || within(name, file);
  return absent.some((name) => within(file, name) || (!LEFT_OUT.has(path.basename(name)) && holds(name)));
}

/** Every path in the workspace that a call names. Where a link in the middle of one leads may change, so it is followed here. */
function namedInside(root: string, tool: string, args: Record<string, unknown>): Named[] {
  const key = CHECKED.get(tool);
  const value = key && stringField(args, key);
  if (!value) return [];
  const start = realResolve(path.resolve(root, stringField(args, "cwd") ?? "."));
  const named: Named[] =
    key === "command" ? namedIn(value, start) : [{ text: value, paths: [path.resolve(root, value)], made: true }];
  // The last part may itself be a link, which is a thing of its own.
  const real = (file: string) => path.join(realResolve(path.dirname(file)), path.basename(file));
  return named.flatMap((item) => {
    const paths = item.paths.map(real).filter((file) => within(file, root));
    // A wildcard that matches nothing yet is worth knowing; a path outside the workspace is not looked at.
    return paths.length > 0 || item.paths.length === 0 ? [{ ...item, paths }] : [];
  });
}

/** Reads one file into the digest, and says what to call it for the operator. */
function look(reading: Reading, root: string, file: string, made: boolean): string | undefined {
  const name = path.relative(root, file) || ".";
  reading.add(name, file);
  // Through a link given by name, the file it leads to is what is written or read.
  if (isLink(file)) {
    const target = realResolve(file);
    if (within(target, root)) reading.add(`${name} leads to`, target);
  }
  const stat = entryAt(file);
  if (stat) return `${plainName(name)}${stat.isDirectory() ? "/" : ""}`;
  return made ? `${plainName(name)} (not there yet)` : undefined;
}

/**
 * The files that a call names, as they are now, to store with it. Undefined for a call that names none.
 * `absent` are the paths that a job's copy of the workspace leaves out: what they hold cannot be told from there.
 */
export function seenFiles(
  config: Config,
  tool: string,
  args: Record<string, unknown>,
  absent?: readonly string[],
): SeenFiles | undefined {
  try {
    const root = realResolve(config.workspaceDir);
    const named = namedInside(root, tool, args);
    const files = named.flatMap((item) => item.paths);
    if (absent && files.some((file) => leftOut(path.relative(root, file), absent))) return undefined;
    const reading = new Reading(config, root);
    const shown = new Set<string>();
    for (const { text, paths, made } of named) {
      if (paths.length === 0) {
        reading.add(text, "");
        shown.add(`${plainName(text)} (matches nothing yet)`);
      }
      for (const file of paths) shown.add(look(reading, root, file, made) ?? "");
    }
    shown.delete("");
    if (shown.size === 0) return undefined;
    const more = shown.size - MAX_NAMED;
    const list = [...shown].slice(0, MAX_NAMED).join(", ").slice(0, 300);
    return { files: `${list}${more > 0 ? ` and ${more} more` : ""}`, digest: reading.digest() };
  } catch (error) {
    const why =
      error instanceof TooMany ? `more than ${MAX_ENTRIES}, too many` : "some that could not be read, so none";
    return { files: `${why} to check again before it runs` };
  }
}

/** A stored call's own arguments, and what its files were. Only for the tools that are checked: another may have a `seen` of its own. */
export function splitSeen(
  tool: string,
  stored: Record<string, unknown>,
): { args: Record<string, unknown>; seen?: SeenFiles } {
  if (!CHECKED.has(tool)) return { args: stored };
  const { seen, ...args } = stored;
  const files = stringField(recordOrEmpty(seen), "files");
  const digest = stringField(recordOrEmpty(seen), "digest");
  return files === undefined ? { args } : { args, seen: { files, ...(digest === undefined ? {} : { digest }) } };
}

/** A call's arguments as they are stored for the operator, with what its files are now. A `seen` that the model wrote is dropped. */
export function withSeen(
  config: Config,
  tool: string,
  args: Record<string, unknown>,
  absent?: readonly string[],
): Record<string, unknown> {
  const { args: own } = splitSeen(tool, args);
  const seen = seenFiles(config, tool, own, absent);
  return seen ? { ...own, seen } : own;
}

/** How the refusal of a call begins whose files are not what the operator was asked about. */
export const NOT_RUN = "not run: ";

/** Why an approved call may not run on its files as they are now. One stored without them, by an older version, may. */
export function changedSince(
  config: Config,
  tool: string,
  args: Record<string, unknown>,
  seen: SeenFiles | undefined,
): string | undefined {
  if (seen?.digest === undefined) return undefined;
  const now = seenFiles(config, tool, args);
  if (now?.digest === seen.digest) return undefined;
  const files = now?.files ?? "none";
  const change =
    files === seen.files ? `what is in ${files} changed` : `it was about ${seen.files}, and is now about ${files}`;
  return `${NOT_RUN}since the operator was asked, ${change}. Look at the files again, and ask again if it is still needed.`;
}
