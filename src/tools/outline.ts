import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { resolveForRead, truncate } from "./fs.js";

/**
 * A file's outline: the line numbers and signatures of its declarations, so the
 * agent can find what it needs and read only those lines. Pattern based, not a
 * parser: good enough to navigate, never a substitute for reading the code it edits.
 */
type Language = { name: string; patterns: RegExp[] };

const CONTROL =
  /^\s*(if|else|for|while|switch|catch|return|do|try|with|elif|match|case|await|yield|throw|new|delete|typeof)\b/;

const TS: Language = {
  name: "TypeScript/JavaScript",
  patterns: [
    /^\s{0,2}(export\s+)?(default\s+)?(declare\s+)?(abstract\s+)?(async\s+)?(function\*?|class|interface|type|enum|namespace|module)\s+[\w$]+/,
    /^\s{0,2}(export\s+)?(declare\s+)?(const|let|var)\s+[\w$]+\s*(:[^=]+)?=\s*(async\s+)?(\([^)]*\)|[\w$]+)\s*(:\s*[^=]+)?=>/,
    /^\s{0,2}export\s+(const|let|var)\s+[\w$]+/,
    /^\s{2,4}(public\s+|private\s+|protected\s+|static\s+|readonly\s+|override\s+|abstract\s+|async\s+|get\s+|set\s+|\*\s*)*#?[\w$]+\s*(<[^>]*>)?\s*\([^;]*$/,
  ],
};

const LANGUAGES: Record<string, Language> = {
  ".ts": TS,
  ".tsx": TS,
  ".mts": TS,
  ".cts": TS,
  ".js": TS,
  ".jsx": TS,
  ".mjs": TS,
  ".cjs": TS,
  ".py": { name: "Python", patterns: [/^\s*(async\s+)?def\s+\w+/, /^\s*class\s+\w+/] },
  ".go": { name: "Go", patterns: [/^func\s/, /^type\s+\w+/, /^(var|const)\s+\w+/] },
  ".rs": {
    name: "Rust",
    patterns: [
      /^\s*(pub(\([\w:]+\))?\s+)?(async\s+)?(unsafe\s+)?(const\s+)?(fn|struct|enum|trait|impl|mod|type|union|macro_rules!)\b/,
    ],
  },
  ".sh": { name: "Shell", patterns: [/^\s*(function\s+)?[\w-]+\s*\(\)\s*\{?/, /^\s*function\s+[\w-]+/] },
  ".bash": { name: "Shell", patterns: [/^\s*(function\s+)?[\w-]+\s*\(\)\s*\{?/, /^\s*function\s+[\w-]+/] },
  ".md": { name: "Markdown", patterns: [/^#{1,6}\s+\S/] },
  ".java": {
    name: "Java",
    patterns: [
      /^\s*((public|private|protected|static|final|abstract|sealed)\s+)*(class|interface|enum|record)\s+\w+/,
      /^\s{2,8}(public|private|protected)\s+[\w<>[\], ?]+\s+\w+\s*\(/,
    ],
  },
  ".kt": { name: "Kotlin", patterns: [/^\s*(\w+\s+)*(fun|class|interface|object)\s+[\w.<>]+/] },
  ".rb": { name: "Ruby", patterns: [/^\s*(def|class|module)\s+[\w.:]+/] },
  ".c": { name: "C", patterns: [/^[A-Za-z_][\w\s*]*\s[*]?\w+\s*\([^;]*$/, /^(typedef\s+)?struct\s+\w+/] },
  ".h": { name: "C", patterns: [/^[A-Za-z_][\w\s*]*\s[*]?\w+\s*\(/, /^(typedef\s+)?struct\s+\w+/] },
};

const MAX_ENTRIES = 500;
/** How much of a line is matched. Some patterns take far longer than linear time on a hostile line. */
const MAX_LINE = 1_000;

export function outlineText(fileName: string, text: string): string {
  const language = LANGUAGES[path.extname(fileName).toLowerCase()];
  const lines = text.split("\n");
  if (!language) {
    throw new Error(
      `no outline for ${path.extname(fileName) || "this file type"} (${lines.length} lines); use read_file with offset and limit`,
    );
  }
  const entries: string[] = [];
  let stopped = false;
  let inBlockComment = false;
  for (const [index, full] of lines.entries()) {
    const line = full.slice(0, MAX_LINE);
    const trimmed = line.trim();
    if (language !== LANGUAGES[".md"]) {
      if (inBlockComment) {
        if (trimmed.includes("*/")) inBlockComment = false;
        continue;
      }
      if (trimmed.startsWith("/*") && !trimmed.includes("*/")) {
        inBlockComment = true;
        continue;
      }
      if (
        trimmed.startsWith("//") ||
        trimmed.startsWith("*") ||
        (trimmed.startsWith("#") && language.name !== "Rust")
      ) {
        continue;
      }
      if (CONTROL.test(line)) continue;
    }
    if (!language.patterns.some((pattern) => pattern.test(line))) continue;
    entries.push(
      `${index + 1}\t${line
        .replace(/\s*\{\s*$/, "")
        .trimEnd()
        .slice(0, 200)}`,
    );
    if (entries.length >= MAX_ENTRIES) {
      stopped = true;
      break;
    }
  }
  const header = `${fileName}: ${lines.length} lines, ${language.name}, ${entries.length} declarations`;
  const note = stopped ? `\n[outline stopped at ${MAX_ENTRIES} entries]` : "";
  return entries.length
    ? `${header}\n${entries.join("\n")}${note}`
    : `${header}\n(no declarations found; use read_file)`;
}

export function outlineFileTool(config: Config, requested: string): string {
  const file = resolveForRead(config, requested);
  const stat = statSync(file);
  if (stat.isDirectory()) throw new Error("path is a directory; use list_dir");
  if (stat.size > 10_000_000) throw new Error("file is larger than 10 MB");
  return truncate(outlineText(requested, readFileSync(file, "utf8")), config.maxToolOutputBytes);
}
