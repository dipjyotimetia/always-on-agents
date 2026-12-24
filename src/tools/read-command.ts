import path from "node:path";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { evaluatePolicy, type Policy, type PolicyVerdict } from "../policy/policy.js";
import { applyStandingRules, guardedPaths } from "../policy/rules.js";
import { errorMessage } from "../util/errors.js";
import { resolveForSearch } from "./fs.js";
import { unreadableRepository } from "./git-safety.js";

/*
 * Read-only commands of the Claude Agent SDK's Bash. Its sandbox hides only DATA_DIR and
 * SANDBOX_HIDE_PATHS, not the rest of home as the native one does. So a command that runs without
 * approval because of the default rule may read what the Read tool may, and nothing else. What cannot
 * be told for certain from the words of the command waits for the operator.
 */

type Rules = { config: Config; policy: Policy; db?: Db | undefined };

/**
 * The options that only change what a program prints: its short letters, which may be written together,
 * and its long names. Not among them: what reads a file named elsewhere (grep -f, wc --files0-from), follows
 * links that a folder holds (ls -L, grep -R), never ends (tail -f) or hides which file a line is from (grep -h).
 */
const OPTIONS: Readonly<Record<string, { letters: string; names: string }>> = {
  ls: {
    letters: "aAbBcCdDfFgGhiIklmnNopqQrRsStTuUvwxXZ",
    names:
      "all almost-all classify color directory file-type full-time group-directories-first human-readable inode no-group numeric-uid-gid recursive reverse size sort time time-style width",
  },
  pwd: { letters: "P", names: "" },
  cat: {
    letters: "AbeEnstTuv",
    names: "number number-nonblank show-all show-ends show-nonprinting show-tabs squeeze-blank",
  },
  head: { letters: "bcknqvz", names: "bytes lines quiet silent verbose zero-terminated" },
  tail: { letters: "bcknqvz", names: "bytes lines quiet silent verbose zero-terminated" },
  wc: { letters: "clmLw", names: "bytes chars lines max-line-length words" },
  grep: {
    letters: "aABcCeEFGHiIlLmnoPqrsTUvVwxyzZ",
    names:
      "after-context basic-regexp before-context binary-files byte-offset color colour context count exclude exclude-dir extended-regexp files-with-matches files-without-match fixed-strings ignore-case include invert-match line-number line-regexp max-count no-ignore-case no-messages null null-data only-matching perl-regexp quiet recursive regexp silent text with-filename word-regexp",
  },
};

/**
 * The policy refuses git options that write or run something. This leaves the one that reads any file, and those,
 * which git also takes shortened, that make it work in a repository inside this one.
 */
const gitOption = (option: string) => !/^-[a-zA-Z0-9]*O|^--(?:su|rec)/.test(option) && !option.includes("/");

function plainOption(program: string, option: string): boolean {
  if (program === "git") return gitOption(option);
  const { letters, names } = OPTIONS[program] ?? { letters: "", names: "" };
  const long = /^--([a-z-]+)(?:=[^/]*)?$/.exec(option)?.[1];
  return long === undefined ? new RegExp(`^-[0-9${letters}]+$`).test(option) : names.split(" ").includes(long);
}

/** The words of a command as the shell reads them. Undefined when it would make something else of them. */
function shellWords(command: string): string[] | undefined {
  // Printable ASCII, letters and digits: no tab, line break or other space, which programs and shells split differently.
  if (!/^[\x20-\x7e\p{L}\p{M}\p{N}]*$/u.test(command) || /[!\\$`]/.test(command)) return undefined;
  if (!/^(?:[^'"]|'[^']*'|"[^"]*")*$/.test(command)) return undefined;
  // In quotes these are only themselves, as in a pattern for grep.
  if (/[*?[\]]/.test(command.replace(/'[^']*'|"[^"]*"/g, ""))) return undefined;
  const raw = command.match(/(?:[^ '"]|'[^']*'|"[^"]*")+/g) ?? [];
  // `~` and, in zsh, `=` name another path; `#` begins a comment. `HEAD~2` is only itself, and `+2` a line for tail.
  if (raw.some((word) => /^(?:[#=]|\+(?!\d+$))|(?<!\w)~/.test(word))) return undefined;
  return raw.map((word) => word.replace(/'([^']*)'|"([^"]*)"/g, "$1$2"));
}

/** Every word of a read-only command that may be a path. Throws with the reason when that cannot be told. */
function pathWords(command: string): string[] {
  const words = shellWords(command);
  if (!words) throw new Error("what it reads depends on the shell");
  const [program = "", ...rest] = words;
  const found: string[] = [];
  let options = true;
  for (const word of rest) {
    if (word === "--") options = false;
    else if (word.startsWith("-")) {
      if (!options || !plainOption(program, word)) throw new Error(`${word} may read or follow something else`);
    } else if (word.split("/").includes("..")) {
      // The system goes up from where a link leads, which is not where the words say.
      throw new Error(`${word} goes up from its folder`);
    } else found.push(word);
  }
  return found;
}

/** The paths a command names, as far as they can be told. */
export function namedPaths(command: string): string[] {
  try {
    return pathWords(command);
  } catch {
    return [];
  }
}

/** Why the operator's rules may keep a file from the agent that a command could show. */
function keptFiles({ db, policy }: Rules): string | undefined {
  const guarded = ["Read", "Grep", "list_dir", "outline_file"].some((tool) => {
    const input = { tool, args: {} };
    const decided = evaluatePolicy(policy, input);
    const verdict = db ? applyStandingRules(db, decided, input) : decided;
    return verdict.decision !== "allow" || (db !== undefined && guardedPaths(db, policy, tool).length > 0);
  });
  return guarded ? "your rules keep files from the agent, and a command could show them" : undefined;
}

/** Why a command could show more than the file tools may read. */
function readsBeyond(opts: Rules, input: Record<string, unknown>, cwd: string): string | undefined {
  // Its output would be read later, by a tool that does not know what the command was.
  if (input["run_in_background"] || input["dangerouslyDisableSandbox"]) return "it asks to run in another way";
  const { command } = input;
  if (typeof command !== "string") return "it names no command";
  let about = "";
  try {
    const folder = resolveForSearch(opts.config, cwd);
    for (const word of pathWords(command)) {
      about = `of ${word}: `;
      resolveForSearch(opts.config, path.resolve(folder, word));
    }
    return (command.startsWith("git ") ? unreadableRepository(opts.config, folder) : undefined) ?? keptFiles(opts);
  } catch (error) {
    return `${about}${errorMessage(error)}`;
  }
}

/** A verdict that rests on the default rule for read-only commands, raised to ask unless Read could show the same. */
export function holdToReadable(
  opts: Rules,
  verdict: PolicyVerdict,
  input: Record<string, unknown>,
  cwd = opts.config.workspaceDir,
): PolicyVerdict {
  if (verdict.decision !== "allow" || !verdict.readableOnly) return verdict;
  const problem = readsBeyond(opts, input, cwd);
  return problem
    ? { decision: "ask", reason: `${verdict.reason}; raised to ask because ${problem}` }
    : { decision: "allow", reason: verdict.reason };
}
