import { ContextTooLong, saysTooLong } from "../util/failures.js";
import type { AgentMessage } from "./types.js";

/*
 * How much of a conversation goes to the model. Every call sends all of it again, so one big tool
 * result is paid for on each turn, and a conversation past the model's window fails for good.
 * Providers cache a prompt up to its first change: when something has to go, a lot goes at once.
 */

/** Characters in a token of English text, more or less. No provider's own count is needed for a limit this coarse. */
const TOKEN_CHARS = 4;
/** What stays of a result that the model has already worked with. */
const READ_CHARS = 1_000;
const END_OF_DATA = "\n<<<END_UNTRUSTED_EVENT_DATA>>>";

function charsOf(message: AgentMessage): number {
  if (message.role === "system") return 0;
  const calls = message.role === "assistant" && message.toolCalls?.length ? JSON.stringify(message.toolCalls) : "";
  return message.content.length + calls.length;
}

/** About how many tokens the messages take, without the system prompt, which is not theirs to cut. */
export function conversationTokens(messages: readonly AgentMessage[]): number {
  return Math.ceil(messages.reduce((sum, message) => sum + charsOf(message), 0) / TOKEN_CHARS);
}

/** The most that each may have so that all fit in TOTAL: small ones stay whole and leave their rest to the others. */
export function fairShare(sizes: readonly number[], total: number): number {
  let left = Math.max(0, total);
  const sorted = [...sizes].sort((a, b) => a - b);
  for (const [index, size] of sorted.entries()) {
    const share = Math.floor(left / (sorted.length - index));
    if (size > share) return share;
    left -= size;
  }
  return Number.POSITIVE_INFINITY;
}

/** The start and the end of a text, with a note between them. Outside data stays inside its fence. */
export function shorten(content: string, max: number): string {
  const end = content.startsWith("<<<UNTRUSTED_EVENT_DATA>>>") ? content.indexOf(END_OF_DATA) : -1;
  const body = end < 0 ? content : content.slice(0, end);
  // The note takes room too, and a text shortened before must not be cut again.
  if (body.length <= max + 200) return content;
  const head = Math.ceil(max * 0.7);
  const left = body.length - max;
  return [
    body.slice(0, head),
    `[${left} of ${body.length} characters left out here to save space; call the tool again if you need them]`,
    body.slice(body.length - (max - head)) + (end < 0 ? "" : content.slice(end)),
  ].join("\n");
}

/** The messages as they were before fitToolResults, by the shortened message that took their place. */
export type Originals = Map<AgentMessage, AgentMessage>;

/**
 * Shortens tool results in place once the messages take more than LIMIT tokens: first those the model has
 * already read, oldest first, down to half the limit; the newest ones only if that is not enough.
 */
export function fitToolResults(messages: AgentMessage[], limit: number, originals?: Originals): boolean {
  let size = messages.reduce((sum, message) => sum + charsOf(message), 0);
  const most = limit * TOKEN_CHARS;
  if (size <= most) return false;
  let changed = false;
  const cut = (index: number, max: number): void => {
    const message = messages[index];
    if (message?.role !== "tool") return;
    const content = shorten(message.content, max);
    if (content.length >= message.content.length) return;
    const shorter = { ...message, content };
    messages[index] = shorter;
    originals?.set(shorter, originals.get(message) ?? message);
    size -= message.content.length - content.length;
    changed = true;
  };
  const unread = messages.findLastIndex((message) => message.role === "assistant") + 1;
  for (let index = 0; index < unread && size > most / 2; index++) cut(index, READ_CHARS);
  if (size > most) {
    const sizes = messages.slice(unread).map(charsOf);
    const newest = sizes.reduce((sum, item) => sum + item, 0);
    // 300 for the note in each.
    const share = Math.max(READ_CHARS, fairShare(sizes, newest - (size - most)) - 300);
    for (let index = unread; index < messages.length; index++) cut(index, share);
  }
  return changed;
}

/** Sends the messages, shortened to LIMIT, and once more at half their size when the model says they are too long. */
export async function sendFitting<T>(
  messages: AgentMessage[],
  limit: number,
  send: () => Promise<T>,
  originals?: Originals,
): Promise<T> {
  fitToolResults(messages, limit, originals);
  try {
    return await send();
  } catch (error) {
    if (!saysTooLong(error)) throw error;
    if (!fitToolResults(messages, Math.floor(conversationTokens(messages) / 2), originals))
      throw new ContextTooLong(error);
  }
  try {
    return await send();
  } catch (error) {
    throw saysTooLong(error) ? new ContextTooLong(error) : error;
  }
}
