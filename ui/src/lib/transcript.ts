import type { SessionDetail, SessionEventRow, TranscriptEntry } from "../../../src/http/ui/types.js";
import { isRecord, records, str } from "./guards.js";

/** Turns a stored transcript into the bubbles the Conversations view shows. Pure. */

export type TranscriptItem =
  | { kind: "user"; key: string; text: string; who: "you" | "event" | "you · queued" }
  | { kind: "assistant"; key: string; text: string; who: "agent" | "agent · notified" }
  | { kind: "tool"; key: string; name: string; arguments: unknown; result: string | undefined }
  | { kind: "compacted"; key: string; title: string; text: string };

const BLOCK = /<<<(UNTRUSTED_EVENT_DATA|OPERATOR_REQUEST)>>>\n[^\n]*\n([\s\S]*?)\n<<<END_\1>>>/g;

/**
 * Events arrive as fenced JSON: the operator's requests, then other data. Show
 * operator messages as typed and approval results as a sentence; anything else as is.
 */
export function messageText(content: string): string {
  try {
    const blocks = [...content.matchAll(BLOCK)].map((match): unknown => JSON.parse(match[2] ?? ""));
    const [parsed, ...rest] = blocks.length > 0 ? blocks : [JSON.parse(content) as unknown];
    if (!isRecord(parsed)) return content;
    const events = [parsed, ...rest].flatMap((block) => (isRecord(block) ? records(block["events"]) : []));
    const payloads = events.map((event) => event["payload"]);
    if (events.length > 0 && payloads.every((payload) => isRecord(payload) && payload["type"] === "operator_message")) {
      return payloads.map((payload) => (isRecord(payload) ? (str(payload, "text") ?? "") : "")).join("\n\n");
    }
    if (parsed["type"] === "approval_result" && parsed["decision"] === "expired")
      return "The approval request expired before you answered.";
    if (parsed["type"] === "approval_result") return `You ${str(parsed, "decision") ?? "decided"} the pending action.`;
  } catch {
    // Not JSON: plain text.
  }
  return content;
}

export function buildTranscript(entries: readonly TranscriptEntry[]): TranscriptItem[] {
  const results = new Map<string, string>();
  for (const entry of entries) {
    const id = str(entry, "toolCallId");
    if (entry["role"] === "tool" && id) results.set(id, entry.content);
  }
  const out: TranscriptItem[] = [];
  entries.forEach((entry, index) => {
    const role = str(entry, "role");
    if (role === "user") {
      if (entry.content.startsWith("[compacted ")) {
        // Older turns folded into a summary when the session grew long.
        out.push({
          kind: "compacted",
          key: `c${index}`,
          title: entry.content.split("\n")[0] ?? "",
          text: entry.content,
        });
        return;
      }
      const text = messageText(entry.content);
      out.push({ kind: "user", key: `u${index}`, text, who: text !== entry.content ? "you" : "event" });
      return;
    }
    if (role !== "assistant") return;
    if (entry.content.trim()) out.push({ kind: "assistant", key: `a${index}`, text: entry.content, who: "agent" });
    records(entry["toolCalls"]).forEach((call, callIndex) => {
      const name = str(call, "name") ?? "tool";
      const id = str(call, "id") ?? `${index}.${callIndex}`;
      const args = call["arguments"];
      // What the agent sent the operator is its reply; show it as one.
      const notified = name === "notify_user" && isRecord(args) ? str(args, "text") : undefined;
      if (notified !== undefined) {
        out.push({ kind: "assistant", key: `n${id}`, text: notified, who: "agent · notified" });
        return;
      }
      out.push({ kind: "tool", key: `t${id}`, name, arguments: args, result: results.get(id) });
    });
  });
  return out;
}

/** The newest event that was tried, when that failed: its text is in no transcript. It waits as "pending" between tries. Newest first. */
export function failedEvent(events: readonly SessionEventRow[]): SessionEventRow | undefined {
  const tried = events.find((event) => event.status === "done" || event.status === "dead" || event.lastError);
  return tried?.status === "done" ? undefined : tried;
}

/** Whether an item shows the same as before. A refetch keeps the objects that did not change, so `===` is enough. */
export function sameItem(a: TranscriptItem, b: TranscriptItem): boolean {
  if (a.kind === "tool")
    return b.kind === "tool" && a.name === b.name && a.arguments === b.arguments && a.result === b.result;
  if (a.kind === "compacted") return b.kind === "compacted" && a.title === b.title && a.text === b.text;
  return a.kind === b.kind && a.who === b.who && a.text === b.text;
}

/** How many user turns hold this text. A queued message is in once the count passes what it was when sent. */
export function countMessage(entries: readonly TranscriptEntry[], text: string): number {
  return entries.filter((entry) => entry["role"] === "user" && messageText(entry.content).includes(text)).length;
}

/**
 * A message that was sent but is not in the transcript yet. `before` is how many
 * copies of the text come first, so repeating "yes" still shows.
 */
export type Queued = { key: string; text: string; before: number; eventId: number | null };

export function addQueued(
  queued: readonly Queued[],
  sent: Omit<Queued, "before">,
  transcript: readonly TranscriptEntry[],
): Queued[] {
  const waiting = queued.filter((item) => item.key === sent.key && item.text.includes(sent.text)).length;
  return [...queued, { ...sent, before: countMessage(transcript, sent.text) + waiting }];
}

/** The messages that still wait. Those of other conversations are kept: only their own transcript can tell. */
export function stillQueued(
  queued: readonly Queued[],
  detail: Pick<SessionDetail, "sessionKey" | "transcript" | "events">,
): Queued[] {
  return queued.filter(
    (item) =>
      item.key !== detail.sessionKey ||
      !(
        countMessage(detail.transcript, item.text) > item.before ||
        detail.events.some((event) => event.id === item.eventId && event.status === "done")
      ),
  );
}
