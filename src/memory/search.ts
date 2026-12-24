import { type Db, nowIso } from "../core/db.js";
import type { AgentMessage } from "../agent/types.js";
import { isRecord, recordOrEmpty, tryParseJson } from "../util/json.js";
import { withoutRecall } from "./notes.js";
import { MATCH_END, MATCH_START } from "../http/ui/types.js";

/**
 * Full-text index over transcripts (SQLite FTS5), so the agent can look up
 * what happened in any earlier session instead of keeping it all in memory.
 */
export function indexMessages(db: Db, inboxId: string, sessionKey: string, messages: AgentMessage[]): void {
  const insert = db.query("INSERT INTO transcript_fts (session_key, role, content, at) VALUES (?, ?, ?, ?)");
  const at = nowIso();
  for (const message of messages) {
    if (message.role === "system") continue;
    const content =
      message.role === "assistant" && message.toolCalls?.length
        ? `${message.content}\n${message.toolCalls.map((call) => `${call.name} ${JSON.stringify(call.arguments)}`).join("\n")}`
        : message.role === "user"
          ? wordsOf(message.content)
          : message.content;
    if (!content.trim()) continue;
    insert.run(`${inboxId}/${sessionKey}`, message.role, content.slice(0, 20_000), at);
  }
}

const TIME = /^Current time: [^\n]*\n+/;
const EVENTS = /<<<(OPERATOR_REQUEST|UNTRUSTED_EVENT_DATA)>>>\n[^\n]*\n([\s\S]*?)\n<<<END_\1>>>/g;

/**
 * What a message says, without what the runtime writes around it in every run: a search for "policy" or "approval"
 * must not find every conversation.
 */
function wordsOf(content: string): string {
  return withoutRecall(content)
    .replace(TIME, "")
    .replace(EVENTS, (_block, _kind, body: string) => eventWords(tryParseJson(body)) ?? body);
}

function eventWords(block: unknown): string | undefined {
  if (!isRecord(block)) return undefined;
  const { type, events } = block;
  if (type === "approval_result") {
    const { decision, tool, reason, result } = block;
    return JSON.stringify({ decision, tool, reason, result });
  }
  if (type !== "events" || !Array.isArray(events)) return undefined;
  return events
    .map((event) => {
      const { source, payload } = recordOrEmpty(event);
      const said = isRecord(payload) && payload["type"] === "operator_message" ? payload["text"] : undefined;
      return typeof said === "string" ? said : `${String(source)}: ${JSON.stringify(payload)}`;
    })
    .join("\n\n");
}

const KEY_PREFIX = (inboxId: string) => `${inboxId}/`;
const quoted = (term: string) => `"${term.replaceAll('"', '""')}"`;

/** Every word of QUERY, the last one as the start of a word, since the operator may still be typing it. */
function allWords(query: string): string | undefined {
  const terms = query.split(/\s+/).filter((term) => /[\p{L}\p{N}]/u.test(term));
  return terms.length ? `${terms.slice(0, 12).map(quoted).join(" AND ")}*` : undefined;
}

/** The conversations with a message that has every word of QUERY, each with its newest such message. */
export function conversationsSaying(db: Db, inboxId: string, query: string): Map<string, number> {
  const words = allWords(query);
  if (words === undefined) return new Map();
  const prefix = KEY_PREFIX(inboxId);
  return new Map(
    db
      .query<{ key: string; message: number }, [string, string]>(
        `SELECT session_key AS key, MAX(rowid) AS message FROM transcript_fts
       WHERE transcript_fts MATCH ?1 AND substr(session_key, 1, length(?2)) = ?2 GROUP BY session_key`,
      )
      .all(words, prefix)
      .map((row) => [row.key.slice(prefix.length), row.message]),
  );
}

/** The part of a message found by conversationsSaying that has the words, each between MATCH_START and MATCH_END. */
export function matchingPart(db: Db, query: string, message: number): string | null {
  const words = allWords(query);
  if (words === undefined) return null;
  return (
    db
      .query<{ part: string }, [string, string, string, number]>(
        "SELECT snippet(transcript_fts, 2, ?, ?, '…', 14) AS part FROM transcript_fts WHERE transcript_fts MATCH ? AND rowid = ?",
      )
      .get(MATCH_START, MATCH_END, words, message)?.part ?? null
  );
}

/** A match; `tainted` is set when its session has read untrusted content. */
export type SearchHit = { id: number; sessionKey: string; role: string; at: string; snippet: string; tainted: boolean };

/** True for a row whose session has read untrusted content, or is gone and with it the mark. */
const FROM_TAINTED = `NOT EXISTS (SELECT 1 FROM sessions s
  WHERE s.session_key = substr(transcript_fts.session_key, length(?2) + 1) AND s.tainted = 0)`;

export function searchTranscripts(
  db: Db,
  inboxId: string,
  query: string,
  limit = 10,
  trustedOnly = false,
): SearchHit[] {
  const terms = query.split(/\s+/).filter(Boolean).slice(0, 12).map(quoted);
  if (terms.length === 0) return [];
  const prefix = KEY_PREFIX(inboxId);
  const isTainted = db.query<{ tainted: number }, [string, string]>(
    "SELECT tainted FROM sessions WHERE session_key = ? AND inbox_id = ?",
  );
  return db
    .query<{ id: number; session_key: string; role: string; at: string; snippet: string }, [string, string, number]>(
      `SELECT rowid AS id, session_key, role, at, snippet(transcript_fts, 2, '[', ']', ' … ', 24) AS snippet
     FROM transcript_fts WHERE transcript_fts MATCH ?1 AND substr(session_key, 1, length(?2)) = ?2
       ${trustedOnly ? `AND NOT ${FROM_TAINTED}` : ""}
     ORDER BY rank LIMIT ?3`,
    )
    .all(terms.join(" OR "), prefix, limit)
    .map((row) => {
      const sessionKey = row.session_key.slice(prefix.length);
      return {
        id: row.id,
        sessionKey,
        role: row.role,
        at: row.at,
        snippet: row.snippet,
        tainted: isTainted.get(sessionKey, inboxId)?.tainted === 1,
      };
    });
}

type IndexedMessage = { id: number; role: string; at: string; content: string };

/** The messages just before and after a hit in its conversation, the hit among them. */
export function messagesAround(
  db: Db,
  inboxId: string,
  id: number,
  each = 4,
): { sessionKey: string; tainted: boolean; messages: IndexedMessage[] } | undefined {
  const key = db
    .query<{ key: string }, [number]>("SELECT session_key AS key FROM transcript_fts WHERE rowid = ?")
    .get(id)?.key;
  const prefix = KEY_PREFIX(inboxId);
  if (!key?.startsWith(prefix)) return undefined;
  // Conversations that run at the same time lie between each other's rows, never far apart.
  const near = db
    .query<IndexedMessage, [number, number, string]>(
      `SELECT rowid AS id, role, at, substr(content, 1, 2000) AS content FROM transcript_fts
       WHERE rowid BETWEEN ? AND ? AND session_key = ? ORDER BY rowid`,
    )
    .all(id - 200, id + 200, key);
  const at = near.findIndex((message) => message.id === id);
  const sessionKey = key.slice(prefix.length);
  const session = db
    .query<{ tainted: number }, [string, string]>("SELECT tainted FROM sessions WHERE session_key = ? AND inbox_id = ?")
    .get(sessionKey, inboxId);
  return {
    sessionKey,
    tainted: session?.tainted !== 0,
    messages: near.slice(Math.max(0, at - each), at + each + 1),
  };
}

/** How far back from the newest message replies are looked for: the index has no column to find a conversation by. */
const RECENT_ROWS = 5_000;

/** What the agent said and did in a conversation since a time, oldest first. */
export function repliesSince(db: Db, inboxId: string, sessionKey: string, since: string): IndexedMessage[] {
  return db
    .query<IndexedMessage, [number, string, string]>(
      `SELECT rowid AS id, role, at, content FROM transcript_fts
       WHERE rowid > (SELECT COALESCE(MAX(rowid), 0) FROM transcript_fts) - ?
         AND session_key = ? AND at >= ? AND role = 'assistant' ORDER BY rowid LIMIT 40`,
    )
    .all(RECENT_ROWS, `${KEY_PREFIX(inboxId)}${sessionKey}`, since);
}
