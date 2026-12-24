import path from "node:path";
import {
  BUFFER_KINDS,
  BUFFER_SOURCES,
  MAX_BUFFER_TEXT,
  appendBufferNote,
  appendUntrustedNote,
  dropBufferNotes,
  isBufferKind,
  isBufferSource,
} from "../../memory/buffer.js";
import {
  GOAL_LIMITS,
  GOAL_STATUSES,
  MAX_ACTIVE_GOALS,
  goalLine,
  isGoalStatus,
  listGoals,
  readGoalText,
  saveGoal,
} from "../../memory/goals.js";
import { isMemorySession } from "../../memory/learning.js";
import { searchNotes, shownHits } from "../../memory/notes.js";
import { messagesAround, searchTranscripts } from "../../memory/search.js";
import { loadSkill } from "../skills.js";
import { proposeSkill } from "../../memory/skills.js";
import {
  type MemoryProvenance,
  PROFILE_FILE,
  PROFILE_LIMIT,
  memoryFileExists,
  memoryVersion,
  readMemoryFile,
  readProvenance,
  replacesTrustedNote,
  writeMemoryFile,
} from "../../memory/store.js";
import { verifyProgressFile } from "../../memory/verify.js";
import { wrapUntrusted } from "../../policy/untrusted.js";
import { isStringArray, stringField } from "../../util/json.js";
import { type CatalogEntry, type ToolContext, argText, defineTool, fail, ok, provenanceOf } from "./define.js";

/** Facts one search returns at most. */
const FOUND_NOTES = 20;

/** The runs that maintain memory stay clean: once one is marked, everything it writes would be untrusted. */
const UNTRUSTED_HERE = "this was written after untrusted content, so memory maintenance cannot read it; leave it alone";

/**
 * Why this run may not replace a file: it holds what this run has not seen, such as what another conversation or
 * the operator wrote after this run read it. Said once for a file that is gone, since there is nothing left to read again.
 */
function changedSinceRead(ctx: ToolContext, rel: string): string | undefined {
  if (!ctx.memoryRead) return undefined;
  const file = path.normalize(rel);
  const read = ctx.memoryRead.get(file);
  const now = memoryFileExists(ctx.config.memoryDir, rel) ? readMemoryFile(ctx.config.memoryDir, rel) : undefined;
  if (read === undefined) {
    // What it read in an earlier run may have been filed anew since. A trusted run need not open an outside note.
    const unseen = file.startsWith("notes/") && now !== undefined && readProvenance(now) !== "inferred_untrusted";
    return unseen
      ? `not written: ${rel} already exists and you have not read it in this run. Read it first, and keep what still holds.`
      : undefined;
  }
  if (now === undefined) {
    ctx.memoryRead.delete(file);
    return `not written: ${rel} was deleted after you read it, so what it said is to be forgotten. Write it again only with what is new.`;
  }
  return memoryVersion(now) === read
    ? undefined
    : `not written: ${rel} changed after you read it. Read it again and make your change to what it says now.`;
}

export const MEMORY_TOOLS: readonly CatalogEntry[] = [
  defineTool(
    "read_memory",
    "Read a memory file relative to the memory directory.",
    {
      path: {
        type: "string",
        description: "Path relative to the memory directory, such as notes/preferences.md.",
      },
    },
    ["path"],
    (ctx, call) => {
      const rel = argText(call.arguments, "path");
      const content = readMemoryFile(ctx.config.memoryDir, rel);
      ctx.memoryRead?.set(path.normalize(rel), memoryVersion(content));
      // A file written by a tainted session carries attacker-shaped text: reading it taints this one.
      if (readProvenance(content) !== "inferred_untrusted") return ok(call.id, content);
      if (isMemorySession(ctx.sessionKey)) return fail(call.id, UNTRUSTED_HERE);
      if (ctx.taint) ctx.taint.value = true;
      return ok(call.id, wrapUntrusted(content));
    },
  ),
  defineTool(
    "write_memory",
    `Write a memory file (not instructions.md), replacing what it held: read a note that exists first, and keep what still holds. Start a note with a # title and one line that says what it covers. ${PROFILE_FILE} holds what you know about the operator and is part of every prompt (max ${PROFILE_LIMIT} characters).`,
    {
      path: { type: "string", description: "Path relative to the memory directory, ending in .md." },
      content: { type: "string", description: "Full file contents to write." },
      provenance: {
        type: "string",
        enum: ["user", "agent", "inferred_untrusted", "verified"],
        description: "Where this memory came from.",
      },
    },
    ["path", "content"],
    (ctx, call) => {
      const rel = argText(call.arguments, "path");
      const content = argText(call.arguments, "content");
      // Only these are listed, recalled and searched.
      if (!rel.endsWith(".md"))
        return fail(call.id, "not written: the path must end in .md, or the note is never found again");
      // After untrusted content, whatever the model writes may be attacker-shaped.
      const { provenance: claimed } = call.arguments;
      const requested = ctx.taint?.value ? "inferred_untrusted" : (claimed ?? "agent");
      if (requested !== "agent" && requested !== "inferred_untrusted") {
        return fail(call.id, "tool may only write agent or inferred_untrusted provenance");
      }
      const provenance: MemoryProvenance = requested;
      if (provenance === "inferred_untrusted" && replacesTrustedNote(ctx.config.memoryDir, rel)) {
        return fail(
          call.id,
          `${rel} is part of trusted memory, and this session read untrusted content; use buffer_note, or write a new file`,
        );
      }
      const changed = changedSinceRead(ctx, rel);
      if (changed) return fail(call.id, changed);
      writeMemoryFile(ctx.config.memoryDir, rel, content, { provenance });
      ctx.memoryRead?.set(path.normalize(rel), memoryVersion(readMemoryFile(ctx.config.memoryDir, rel)));
      return ok(call.id, `wrote ${rel} (provenance=${provenance})`);
    },
  ),
  defineTool(
    "set_goal",
    `Create or update a long-horizon goal (memory/goals/<slug>.md). The heartbeat routine advances active goals on its own schedule; do not add timers for them (set_followup is fine for one specific timed check). Recurring work such as a daily brief is a routine, not a goal. Creating needs outcome and done_when; an update changes only the fields you pass. At most ${MAX_ACTIVE_GOALS} goals can be active. Mark a goal completed only when its done-when criteria are verifiably met.`,
    {
      slug: { type: "string", description: "Goal id: lowercase letters, digits and hyphens, such as move-to-new-isp." },
      outcome: {
        type: "string",
        description: `What the operator wants to be true at the end (max ${GOAL_LIMITS.outcome} chars).`,
      },
      done_when: { type: "string", description: `Checkable completion criteria (max ${GOAL_LIMITS.doneWhen} chars).` },
      state: { type: "string", description: `Where things stand now, with evidence (max ${GOAL_LIMITS.state} chars).` },
      next_step: { type: "string", description: `The next concrete action (max ${GOAL_LIMITS.nextStep} chars).` },
      status: { type: "string", enum: [...GOAL_STATUSES], description: "Defaults to active for a new goal." },
    },
    ["slug"],
    (ctx, call) => {
      const args = call.arguments;
      const { status } = args;
      if (status !== undefined && !isGoalStatus(status)) {
        return fail(call.id, `status must be one of ${GOAL_STATUSES.join(", ")}`);
      }
      const { goal, created } = saveGoal(
        ctx.config.memoryDir,
        {
          slug: argText(args, "slug").trim(),
          outcome: stringField(args, "outcome"),
          doneWhen: stringField(args, "done_when"),
          state: stringField(args, "state"),
          nextStep: stringField(args, "next_step"),
          status,
        },
        { provenance: provenanceOf(ctx) },
      );
      return ok(
        call.id,
        `${created ? "created" : "updated"} goal ${goal.slug} [${goal.status}] (provenance=${goal.provenance})`,
      );
    },
  ),
  defineTool(
    "list_goals",
    "List goals. Active goals are returned in full; others as one line each.",
    { status: { type: "string", enum: [...GOAL_STATUSES], description: "Only goals with this status." } },
    undefined,
    (ctx, call) => {
      const { status } = call.arguments;
      if (status !== undefined && !isGoalStatus(status)) {
        return fail(call.id, `status must be one of ${GOAL_STATUSES.join(", ")}`);
      }
      const goals = listGoals(ctx.config.memoryDir, status);
      if (goals.length === 0) return ok(call.id, "no goals");
      const active = goals
        .filter((goal) => goal.status === "active")
        .map((goal) => readGoalText(ctx.config.memoryDir, goal.slug).trim());
      const others = goals.filter((goal) => goal.status !== "active").map(goalLine);
      return ok(call.id, [...active, ...(others.length ? [others.join("\n")] : [])].join("\n\n---\n\n"));
    },
  ),
  defineTool(
    "buffer_note",
    "Append one durable fact to the dreaming buffer (memory/buffer.md) as it comes up: a preference, decision, correction, lesson or piece of context. The dream routine later merges it into topic notes. Prefer this to rewriting notes mid-conversation.",
    {
      text: { type: "string", description: `One fact, plainly stated (max ${MAX_BUFFER_TEXT} chars).` },
      kind: { type: "string", enum: [...BUFFER_KINDS], description: "What sort of fact it is." },
      source: {
        type: "string",
        enum: [...BUFFER_SOURCES],
        description: "said: the operator said it; inferred: you concluded it.",
      },
    },
    ["text", "kind", "source"],
    (ctx, call) => {
      const { kind, source } = call.arguments;
      if (!isBufferKind(kind)) return fail(call.id, `kind must be one of ${BUFFER_KINDS.join(", ")}`);
      if (!isBufferSource(source)) return fail(call.id, "source must be said or inferred");
      const note = { text: argText(call.arguments, "text"), kind, source };
      if (ctx.taint?.value)
        return ok(
          call.id,
          `saved to ${appendUntrustedNote(ctx.config.memoryDir, note)}, because this session read untrusted content`,
        );
      const id = appendBufferNote(ctx.config.memoryDir, note);
      return ok(call.id, `buffered note ${id}`);
    },
  ),
  defineTool(
    "drop_buffer_notes",
    "Remove notes from the dreaming buffer by id, after their content was written to a topic note. Only the listed ids are removed.",
    { ids: { type: "array", items: { type: "string" }, description: "Note ids, such as a1b2c3." } },
    ["ids"],
    (ctx, call) => {
      if (ctx.taint?.value)
        return fail(call.id, "buffer notes cannot be dropped from a session that read untrusted content");
      const { ids } = call.arguments;
      if (!isStringArray(ids) || ids.length === 0) return fail(call.id, "ids must be a non-empty array of strings");
      const { dropped, missing } = dropBufferNotes(ctx.config.memoryDir, ids);
      return ok(
        call.id,
        `dropped ${dropped.length} note(s)${missing.length ? `; not found: ${missing.join(", ")}` : ""}`,
      );
    },
  ),
  defineTool(
    "mark_progress_complete",
    "Mark a progress file complete only if the verifier passes (evidence required).",
    {
      path: { type: "string", description: "Progress file relative to the memory directory." },
    },
    ["path"],
    (ctx, call) => {
      const rel = argText(call.arguments, "path");
      const verified = verifyProgressFile(ctx.config.memoryDir, rel);
      if (!verified.ok) return fail(call.id, `verifier rejected: ${verified.reasons.join("; ")}`);
      const existing = readMemoryFile(ctx.config.memoryDir, rel);
      writeMemoryFile(
        ctx.config.memoryDir,
        rel,
        `${existing.trimEnd()}\n\nverified: ${new Date().toISOString()}\nstatus: complete\n`,
        { provenance: "verified" },
      );
      ctx.memoryRead?.set(path.normalize(rel), memoryVersion(readMemoryFile(ctx.config.memoryDir, rel)));
      return ok(call.id, `verified complete: ${rel}`);
    },
  ),
  defineTool(
    "search_sessions",
    "Full-text search over past conversations and tool results from every session. Returns matching snippets, each with an id. Call it again with around set to an id to read the messages before and after that one.",
    {
      query: { type: "string", description: "Words to search for. Not needed with around." },
      around: { type: "number", description: "Id of a match: returns that part of its conversation." },
      limit: { type: "number", description: "Maximum results, up to 20." },
    },
    undefined,
    (ctx, call) => {
      const own = isMemorySession(ctx.sessionKey);
      const { around } = call.arguments;
      if (around !== undefined) {
        const part = messagesAround(ctx.db, ctx.inboxId, Number(around));
        if (!part) return fail(call.id, "no message has that id; use the id of a match");
        const shown = JSON.stringify({ sessionKey: part.sessionKey, messages: part.messages }, null, 1);
        if (!part.tainted) return ok(call.id, shown);
        if (own) return fail(call.id, UNTRUSTED_HERE);
        if (ctx.taint) ctx.taint.value = true;
        return ok(call.id, wrapUntrusted(shown));
      }
      const query = (stringField(call.arguments, "query") ?? "").trim();
      if (!query) return fail(call.id, "query is required");
      const { limit: rawLimit } = call.arguments;
      const requestedLimit = Number(rawLimit ?? 10);
      const limit = Number.isFinite(requestedLimit) ? Math.min(20, Math.max(1, Math.floor(requestedLimit))) : 10;
      const hits = searchTranscripts(ctx.db, ctx.inboxId, query, limit, own);
      if (hits.length === 0) return ok(call.id, "no matches");
      const text = JSON.stringify(hits, null, 1);
      // Snippets from sessions that read untrusted content are untrusted here too.
      if (!hits.some((hit) => hit.tainted)) return ok(call.id, text);
      if (ctx.taint) ctx.taint.value = true;
      return ok(call.id, wrapUntrusted(text));
    },
  ),
  defineTool(
    "search_memory",
    "Search your own notes, also those not yet filed, goals and progress files. Returns the matching facts with their file. Try other words when nothing fits: a note may use a different one. Use it before you say you do not know something about the operator, and before you write a new note.",
    { query: { type: "string", description: "Words the note may use." } },
    ["query"],
    (ctx, call) => {
      const query = argText(call.arguments, "query");
      const { hits, untrusted } = searchNotes(ctx.db, ctx.config.memoryDir, query, FOUND_NOTES, ctx.meaning);
      const left = untrusted.length
        ? `\nAlso matching, but written from untrusted content (read_memory opens one and marks this session untrusted): ${untrusted.join(", ")}`
        : "";
      return ok(call.id, `${shownHits(hits) || "no matches"}${left}`);
    },
  ),
  defineTool(
    "read_skill",
    "Load the full instructions of an installed skill listed in the system prompt, or one of the files it refers to.",
    {
      name: { type: "string", description: "Skill name." },
      file: {
        type: "string",
        description: "A file of the skill, by its path from the skill's folder. Leave it out for the instructions.",
      },
    },
    ["name"],
    (ctx, call) =>
      ok(call.id, loadSkill(ctx.config, ctx.plugins, argText(call.arguments, "name"), argText(call.arguments, "file"))),
  ),
  defineTool(
    "propose_skill",
    "Propose a reusable skill (a SKILL.md with name and description frontmatter). An operator reviews it before it is installed. Use the name of an installed skill to propose a better version of it.",
    {
      name: { type: "string", description: "Lowercase skill name with hyphens." },
      content: { type: "string", description: "Full SKILL.md contents, starting with --- frontmatter." },
    },
    ["name", "content"],
    (ctx, call) =>
      ok(
        call.id,
        proposeSkill(ctx.config.skillsPendingDir, argText(call.arguments, "name"), argText(call.arguments, "content"), {
          untrusted: ctx.taint?.value === true,
        }),
      ),
  ),
];
