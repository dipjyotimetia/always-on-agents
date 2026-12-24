import { type Db, nowIso } from "../core/db.js";
import { buildSummary, parseTranscript } from "./transcript.js";
import type { AgentMessage } from "./types.js";

/** A conversation as the runtime keeps it between runs. The Agent SDK engine adds columns of its own. */

export function loadSession(db: Db, inboxId: string, sessionKey: string): AgentMessage[] {
  const row = db
    .query<{ transcript_json: string }, [string, string]>(
      `SELECT transcript_json FROM sessions WHERE session_key = ? AND inbox_id = ?`,
    )
    .get(sessionKey, inboxId);
  return row ? parseTranscript(row.transcript_json) : [];
}

export function saveSession(db: Db, inboxId: string, sessionKey: string, transcript: AgentMessage[]): void {
  db.query(
    `INSERT INTO sessions (session_key, inbox_id, transcript_json, compact_summary, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(session_key) DO UPDATE SET
       transcript_json = excluded.transcript_json,
       compact_summary = excluded.compact_summary,
       -- The Agent SDK has not seen this run: its next one starts from the transcript.
       sdk_session_id = NULL,
       updated_at = excluded.updated_at
     WHERE sessions.inbox_id = excluded.inbox_id`,
    // The conversation list shows this line, next to what the operator wrote: only the agent's side goes in.
  ).run(
    sessionKey,
    inboxId,
    JSON.stringify(transcript),
    buildSummary(transcript.filter((m) => m.role !== "user")),
    nowIso(),
  );
}
