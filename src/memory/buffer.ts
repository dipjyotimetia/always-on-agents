import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { BUFFER_FILE, ensureMemoryLayout, writeMemoryFile, type MemoryProvenance } from "./store.js";

/**
 * The dreaming buffer: memory/buffer.md, an append-only list of short notes the
 * agent takes during conversations. The dream routine merges them into topic
 * notes and drops the ones it handled. One line per note:
 *
 *   - [a1b2c3] 2026-12-20 preference said agent: Prefers replies under five lines.
 *
 * Every change reads the file, edits it and writes it back synchronously, with no
 * await in between, so parallel sessions in this process cannot lose each
 * other's notes.
 */
export const BUFFER_KINDS = ["preference", "decision", "correction", "lesson", "context"] as const;
export type BufferKind = (typeof BUFFER_KINDS)[number];
export const BUFFER_SOURCES = ["said", "inferred"] as const;
export type BufferSource = (typeof BUFFER_SOURCES)[number];

export const MAX_BUFFER_NOTES = 200;
export const MAX_BUFFER_TEXT = 500;

const LINE = /^- \[([a-z0-9]{6})\] /;

export type BufferNote = { id: string; line: string };

function bufferPath(memoryDir: string): string {
  return path.join(memoryDir, BUFFER_FILE);
}

function readBuffer(memoryDir: string): string {
  ensureMemoryLayout(memoryDir);
  return readFileSync(bufferPath(memoryDir), "utf8");
}

export function listBufferNotes(memoryDir: string): BufferNote[] {
  return readBuffer(memoryDir).split("\n").flatMap((line) => {
    const id = line.match(LINE)?.[1];
    return id ? [{ id, line }] : [];
  });
}

export function isBufferKind(value: unknown): value is BufferKind {
  return BUFFER_KINDS.some((kind) => kind === value);
}

export function isBufferSource(value: unknown): value is BufferSource {
  return BUFFER_SOURCES.some((source) => source === value);
}

export function appendBufferNote(
  memoryDir: string,
  note: { text: string; kind: BufferKind; source: BufferSource; provenance: MemoryProvenance; now?: Date },
): string {
  const text = note.text.replace(/\s+/g, " ").trim();
  if (!text) throw new Error("text is required");
  if (text.length > MAX_BUFFER_TEXT) throw new Error(`text is longer than ${MAX_BUFFER_TEXT} characters; keep one fact per note`);
  const current = readBuffer(memoryDir);
  const ids = new Set(current.split("\n").map((line) => line.match(LINE)?.[1]).filter(Boolean));
  if (ids.size >= MAX_BUFFER_NOTES) {
    throw new Error(`the buffer holds ${MAX_BUFFER_NOTES} notes; wait for the dream routine to consolidate them, or write_memory a topic note directly`);
  }
  let id = randomBytes(3).toString("hex");
  while (ids.has(id)) id = randomBytes(3).toString("hex");
  const date = (note.now ?? new Date()).toISOString().slice(0, 10);
  const line = `- [${id}] ${date} ${note.kind} ${note.source} ${note.provenance}: ${text}`;
  writeMemoryFile(memoryDir, BUFFER_FILE, `${current.trimEnd()}\n${line}\n`, { allowManaged: true });
  return id;
}

/** Remove exactly these notes. Notes appended since the caller read the buffer stay. */
export function dropBufferNotes(memoryDir: string, ids: string[]): { dropped: string[]; missing: string[] } {
  const wanted = new Set(ids);
  const dropped: string[] = [];
  const kept = readBuffer(memoryDir).split("\n").filter((line) => {
    const id = line.match(LINE)?.[1];
    if (!id || !wanted.has(id)) return true;
    dropped.push(id);
    return false;
  });
  if (dropped.length > 0) writeMemoryFile(memoryDir, BUFFER_FILE, kept.join("\n"), { allowManaged: true });
  return { dropped, missing: ids.filter((id) => !dropped.includes(id)) };
}
