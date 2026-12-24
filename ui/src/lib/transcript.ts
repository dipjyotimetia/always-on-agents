import type { SessionDetail, SessionEventRow, TranscriptEntry } from "../../../src/http/ui/types.js";
import { readPayload } from "./describe-call.js";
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
    if (parsed["type"] === "approval_result") return decisionText(parsed);
  } catch {
    // Not JSON: plain text.
  }
  return content;
}

function decisionText(result: Record<string, unknown>): string {
  const decision = str(result, "decision") ?? "decided";
  if (decision === "expired") return "The approval request expired before you answered.";
  const reason = str(result, "reason");
  const failure = result["ok"] === false && isRecord(result["result"]) ? str(result["result"], "error") : undefined;
  return `You ${decision} the pending action${reason ? `: ${reason}` : failure ? `, but it failed: ${failure}` : "."}`;
}

/** What calls that waited for approval gave, by approval id. It arrives with the decision, in a later message than the call. */
function decidedResults(entries: readonly TranscriptEntry[]): Map<string, string> {
  const results = new Map<string, string>();
  for (const { role, content } of entries) {
    if (role !== "user" || !content.includes('"approval_result"')) continue;
    for (const match of content.matchAll(BLOCK)) {
      const parsed = tryJson(match[2] ?? "");
      if (!isRecord(parsed) || parsed["type"] !== "approval_result") continue;
      const { deferredId, decision, result } = parsed;
      if (typeof deferredId !== "string") continue;
      if (decision === "denied" || decision === "expired")
        results.set(deferredId, `Not run: the approval ${decision === "denied" ? "was denied" : "expired"}.`);
      else if (isRecord(result))
        results.set(deferredId, str(result, "output") ?? str(result, "error") ?? JSON.stringify(result));
    }
  }
  return results;
}

function tryJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function buildTranscript(entries: readonly TranscriptEntry[]): TranscriptItem[] {
  const results = new Map<string, string>();
  const decided = decidedResults(entries);
  for (const entry of entries) {
    const id = str(entry, "toolCallId");
    // A call that waited for approval holds only a note that it waits, also after it ran.
    const deferred = /^deferred:([0-9a-f-]+)/.exec(entry.content)?.[1];
    if (entry["role"] === "tool" && id) results.set(id, decided.get(deferred ?? "") ?? entry.content);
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

/**
 * Messages the operator sent that wait or are being worked on, and that this page does not know about: it was
 * loaded again, or they came from somewhere else. A run writes them to the transcript only when it ends. Oldest first.
 */
export function waitingMessages(
  detail: Pick<SessionDetail, "sessionKey" | "transcript" | "events" | "updatedAt">,
  queued: readonly Queued[],
): Queued[] {
  const known = new Set(queued.map((item) => item.eventId));
  // Whether the run has just written this message and is not marked done yet. The same words from before do not count.
  const written = (event: SessionEventRow, text: string) =>
    (detail.updatedAt ?? "") > event.createdAt &&
    countMessage(detail.transcript, text) >
      detail.events.filter((other) => {
        const said = other.id < event.id && other.status === "done" ? readPayload(other.payload)["text"] : undefined;
        return typeof said === "string" && said.includes(text);
      }).length;
  return detail.events
    .filter((event) => (event.status === "pending" || event.status === "running") && !known.has(event.id))
    .flatMap((event) => {
      const { type, text } = readPayload(event.payload);
      if (type !== "operator_message" || typeof text !== "string") return [];
      if (event.status === "running" && written(event, text)) return [];
      // The server cuts a long payload, and then it is no longer JSON.
      const shown = tryJson(event.payload) === undefined ? `${text}…` : text;
      return [{ key: detail.sessionKey, text: shown, before: 0, eventId: event.id }];
    })
    .reverse();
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
