import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { InputError } from "../util/errors.js";

const DEFAULT_INSTRUCTIONS = `# Agent instructions (user-owned — agent must not edit)

- Prefer silence unless a decision is needed or something changed that the user would act on today.
- Consider recent confirmed deliveries before notifying again.
- Store only what you cannot look up again; prefer pointers to external systems.
- For high-risk side effects (emailing others, spending money, deleting data), use request_approval.
- Cap proactive follow-ups; do not schedule tight loops.
- When writing notes inferred from untrusted inbox content, mark provenance as inferred_untrusted.
- Offer unsolicited suggestions only through offer_help. Recurring work belongs in routines; long-horizon outcomes belong in goals.
`;

const DEFAULT_INDEX = `# Memory index

- notes/preferences.md — preferences you wrote yourself (loaded in every run)
- notes/profile.md — what the agent learned about you (loaded in every run)
- notes/inferred.md — agent-inferred notes (lower trust)
- progress/ — per-task progress files
- goals/ — long-horizon goals (managed by set_goal)
- buffer.md — notes waiting for the dream routine (managed by buffer_note)
`;

const DEFAULT_REPORTED = `# Already reported to the user

(empty)
`;

const DEFAULT_PREFERENCES = `# Preferences
provenance: user

(none yet)
`;

const DEFAULT_INFERRED = `# Inferred notes
provenance: inferred_untrusted

(none yet)
`;

export const BUFFER_FILE = "buffer.md";
export const PREFERENCES_FILE = "notes/preferences.md";
/** What the agent has learned about the operator. It is part of every prompt, so it has a size limit. */
export const PROFILE_FILE = "notes/profile.md";
export const PROFILE_LIMIT = 4_000;
export const GOALS_DIR = "goals";

const DEFAULT_BUFFER = `# Dreaming buffer
Append-only notes for the dream routine. Managed by buffer_note and drop_buffer_notes; do not edit by hand while the service runs.

`;

const PROVENANCES = ["user", "agent", "inferred_untrusted", "verified"] as const;

export type MemoryProvenance = (typeof PROVENANCES)[number];

function isMemoryProvenance(value: string): value is MemoryProvenance {
  return PROVENANCES.some((item) => item === value);
}

export type MemorySnapshot = {
  instructions: string;
  index: string;
  reported: string;
  /** Stable prefix for prompt caching: instructions + index */
  stablePrefix: string;
};

export function ensureMemoryLayout(memoryDir: string): void {
  mkdirSync(memoryDir, { recursive: true });
  mkdirSync(path.join(memoryDir, "notes"), { recursive: true });
  mkdirSync(path.join(memoryDir, "progress"), { recursive: true });
  mkdirSync(path.join(memoryDir, GOALS_DIR), { recursive: true });

  const files: Array<[string, string]> = [
    ["instructions.md", DEFAULT_INSTRUCTIONS],
    ["index.md", DEFAULT_INDEX],
    ["reported.md", DEFAULT_REPORTED],
    [path.join("notes", "preferences.md"), DEFAULT_PREFERENCES],
    [path.join("notes", "inferred.md"), DEFAULT_INFERRED],
    [BUFFER_FILE, DEFAULT_BUFFER],
  ];
  for (const [rel, content] of files) {
    const full = path.join(memoryDir, rel);
    if (!existsSync(full)) writeFileSync(full, content, "utf8");
  }
}

export function loadMemorySnapshot(memoryDir: string): MemorySnapshot {
  ensureMemoryLayout(memoryDir);
  const instructions = readFileSync(path.join(memoryDir, "instructions.md"), "utf8");
  const index = readFileSync(path.join(memoryDir, "index.md"), "utf8");
  const reported = readFileSync(path.join(memoryDir, "reported.md"), "utf8");
  return {
    instructions,
    index,
    reported,
    stablePrefix: `${instructions}\n\n---\n\n${index}`,
  };
}

/** One name for a memory file, however a path to it is written: what memory versions are kept under. */
export const memoryKey = (relPath: string) => path.posix.normalize(relPath.replaceAll("\\", "/"));

/** Counts a file as read in the version it has now. */
export function markRead(read: Map<string, string>, memoryDir: string, relPath: string): void {
  const key = memoryKey(relPath);
  if (memoryFileExists(memoryDir, key)) read.set(key, memoryVersion(readMemoryFile(memoryDir, key)));
}

export function memoryFileExists(memoryDir: string, relPath: string): boolean {
  return existsSync(resolveSafe(memoryDir, relPath));
}

export function readMemoryFile(memoryDir: string, relPath: string): string {
  const resolved = resolveSafe(memoryDir, relPath);
  if (!existsSync(resolved)) throw new InputError(`memory file not found: ${relPath}`);
  return readFileSync(resolved, "utf8");
}

export function writeMemoryFile(
  memoryDir: string,
  relPath: string,
  content: string,
  opts: {
    allowInstructions?: boolean;
    /** Set by the goal and buffer modules, which own the format of those files. */
    allowManaged?: boolean;
    provenance?: MemoryProvenance;
  } = {},
): void {
  // Check reserved names before filesystem casing can change the diagnostic.
  const requested = relPath.replaceAll("\\", "/");
  const normalized = path
    .relative(path.resolve(memoryDir), path.resolve(memoryDir, requested))
    .split(path.sep)
    .join("/");
  if (
    !opts.allowInstructions &&
    ["instructions.md", "index.md", "reported.md", PREFERENCES_FILE].includes(normalized)
  ) {
    throw new Error("operator-owned memory cannot be modified by the agent");
  }
  if (!opts.allowManaged && isManagedMemoryPath(normalized)) {
    throw new Error(
      normalized === BUFFER_FILE
        ? "buffer.md is managed by code; use buffer_note and drop_buffer_notes"
        : "goals/ is managed by code; use set_goal",
    );
  }
  const resolved = resolveSafe(memoryDir, requested);
  if (normalized.toLowerCase() === PROFILE_FILE && content.length > PROFILE_LIMIT) {
    throw new Error(
      `${PROFILE_FILE} is part of every prompt and is limited to ${PROFILE_LIMIT} characters (this is ${content.length}); keep the essentials and move the rest to topic notes`,
    );
  }
  const provenance = opts.provenance ?? "agent";
  // notes/ always carry a header. Elsewhere only untrusted writes are stamped, so
  // a later reader of the file learns it came from a tainted session.
  const stamp = normalized.startsWith("notes/") || provenance === "inferred_untrusted";
  const body = stamp
    ? `provenance: ${provenance}\nupdated: ${new Date().toISOString()}\n\n${withoutHeader(content)}`
    : content;
  mkdirSync(path.dirname(resolved), { recursive: true });
  replaceFile(resolved, body);
}

/** A model that rewrites a note sends the header it read back; code writes a new one. */
function withoutHeader(content: string): string {
  return content.replace(/^(\s*(provenance|updated):.*\n)+\s*/, "").replace(/^provenance:.*$/gm, "");
}

/** True when writing here from an untrusted session would push out what the agent trusts, or what every prompt shows. */
export function replacesTrustedNote(memoryDir: string, relPath: string): boolean {
  const file = resolveSafe(memoryDir, relPath);
  if (path.relative(path.resolve(memoryDir), file).toLowerCase() === path.normalize(PROFILE_FILE)) return true;
  return existsSync(file) && readProvenance(readFileSync(file, "utf8")) !== "inferred_untrusted";
}

/** Files whose format code owns: goals/ (set_goal) and buffer.md (buffer_note). */
function isManagedMemoryPath(normalized: string): boolean {
  const lower = normalized.toLowerCase();
  return lower === BUFFER_FILE || lower === GOALS_DIR || lower.startsWith(`${GOALS_DIR}/`);
}

export function readProvenance(content: string): MemoryProvenance | null {
  const value = content.match(/^provenance:\s*(\S+)/m)?.[1];
  return value !== undefined && isMemoryProvenance(value) ? value : null;
}

function resolveSafe(root: string, relPath: string): string {
  const resolved = path.resolve(root, relPath);
  const rootResolved = path.resolve(root);
  if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
    throw new InputError("path escapes memory directory");
  }
  const rootReal = realpathSync(rootResolved);
  let ancestor = resolved;
  while (!existsSync(ancestor)) ancestor = path.dirname(ancestor);
  const ancestorReal = realpathSync(ancestor);
  if (ancestorReal !== rootReal && !ancestorReal.startsWith(rootReal + path.sep)) {
    throw new InputError("memory path escapes through a symlink");
  }
  if (ancestorReal !== path.join(rootReal, path.relative(rootResolved, ancestor))) {
    throw new InputError("memory paths cannot contain symlinks");
  }
  return resolved;
}

/** Names one version of a file's text, so that a save can tell whether it changed since it was read. */
export function memoryVersion(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 16);
}

function assertUnchanged(memoryDir: string, relPath: string, version: string): string {
  const file = path.relative(path.resolve(memoryDir), path.resolve(memoryDir, relPath)).split(path.sep).join("/");
  if (file.toLowerCase().startsWith(`${GOALS_DIR}/`)) throw new InputError("change a goal under Goals", 409);
  if (memoryVersion(readMemoryFile(memoryDir, relPath)) !== version)
    throw new InputError("this file changed since you opened it; reload it and make your change again", 409);
  return resolveSafe(memoryDir, relPath);
}

/** The operator's own edit of a memory file, kept exactly as written. */
export function editMemoryFile(memoryDir: string, relPath: string, content: string, version: string): void {
  replaceFile(assertUnchanged(memoryDir, relPath, version), content);
}

/** The operator's removal of a memory file. A file the runtime needs comes back empty on the next run. */
export function removeMemoryFile(memoryDir: string, relPath: string, version: string): void {
  rmSync(assertUnchanged(memoryDir, relPath, version));
}

/** Written beside the file and moved over it, so that a reader never sees half of it. */
function replaceFile(resolved: string, body: string): void {
  const temp = path.join(path.dirname(resolved), `.memory-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
    renameSync(temp, resolved);
  } finally {
    rmSync(temp, { force: true });
  }
}
