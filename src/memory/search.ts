import type { Db } from "../core/db.js";
import { nowIso } from "../core/db.js";
import type { AgentMessage } from "../agent/types.js";

/**
 * Full-text index over transcripts (SQLite FTS5), so the agent can look up
 * what happened in any earlier session instead of keeping it all in memory.
 */
export function indexMessages(db: Db, inboxId: string, sessionKey: string, messages: AgentMessage[]): void {
  const insert = db.prepare("INSERT INTO transcript_fts (session_key, role, content, at) VALUES (?, ?, ?, ?)");
  const at = nowIso();
  for (const message of messages) {
    if (message.role === "system") continue;
    const content =
      message.role === "assistant" && message.toolCalls?.length
        ? `${message.content}\n${message.toolCalls.map((call) => `${call.name} ${JSON.stringify(call.arguments)}`).join("\n")}`
        : message.content;
    if (!content.trim()) continue;
    insert.run(`${inboxId}/${sessionKey}`, message.role, content.slice(0, 20_000), at);
  }
}

/** A match; `tainted` is set when its session has read untrusted content. */
export type SearchHit = { sessionKey: string; role: string; at: string; snippet: string; tainted: boolean };

export function searchTranscripts(db: Db, inboxId: string, query: string, limit = 10): SearchHit[] {
  const terms = query
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 12)
    .map((term) => `"${term.replaceAll('"', '""')}"`);
  if (terms.length === 0) return [];
  const prefix = `${inboxId}/`;
  const isTainted = db.prepare<{ tainted: number }, [string, string]>(
    "SELECT tainted FROM sessions WHERE session_key = ? AND inbox_id = ?",
  );
  return db
    .query<{ session_key: string; role: string; at: string; snippet: string }, [string, string, number]>(
      `SELECT session_key, role, at, snippet(transcript_fts, 2, '[', ']', ' … ', 24) AS snippet
     FROM transcript_fts WHERE transcript_fts MATCH ?1 AND substr(session_key, 1, length(?2)) = ?2
     ORDER BY rank LIMIT ?3`,
    )
    .all(terms.join(" OR "), prefix, limit)
    .map((row) => {
      const sessionKey = row.session_key.slice(prefix.length);
      return {
        sessionKey,
        role: row.role,
        at: row.at,
        snippet: row.snippet,
        tainted: isTainted.get(sessionKey, inboxId)?.tainted === 1,
      };
    });
}
