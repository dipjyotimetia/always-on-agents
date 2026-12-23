import { isDeepStrictEqual } from "node:util";
import type { Db } from "../core/db.js";
import { findTaskEvent, type InboxEvent } from "../inbox/store.js";
import { log } from "../ops/log.js";
import { enqueueOutbox } from "../outbox/store.js";
import type { BundleHooks, HookContext, HookReason } from "../plugins/bundle/run-hooks.js";
import { wrapUntrusted } from "../policy/untrusted.js";
import { recordOrEmpty, tryParseJson } from "../util/json.js";
import type { RunAgentOptions } from "./run.js";
import type { RunOutcome } from "./types.js";

/** Where the hooks of Agent Plugins meet a run, the same for both engines. */

/** What the runtime or the model writes. Everything else is a request that somebody sent. */
const NOT_SUBMITTED = new Set(["timer", "routine", "task", "task_result", "approval"]);
/** Sources whose sender reads the agent's messages, so a refusal can be answered. */
const ANSWERED = new Set(["operator", "chat", "cli"]);

/** How often in one run plugins may keep the agent from stopping. */
const MAX_CONTINUATIONS = 3;

/**
 * Ask the plugins about each request before a model sees it, and about a conversation that begins. The
 * run goes on without the requests that were refused, or not at all when none is left.
 */
export async function withPromptHooks<Options extends RunAgentOptions>(
  opts: Options,
  startsAfresh: boolean,
): Promise<{ opts: Options; refused?: RunOutcome }> {
  const { db, inboxId, sessionKey, events, signal } = opts;
  const hooks = opts.services?.plugins?.bundles.hooks;
  if (!hooks || (!hooks.has("UserPromptSubmit") && !hooks.has("SessionStart"))) return { opts };
  if (events.some((event) => event.source === "task") || findTaskEvent(db, inboxId, sessionKey)) return { opts };
  const session = { sessionKey, signal };
  const kept: InboxEvent[] = [];
  const context: HookContext[] = [];
  const refusals: string[] = [];
  for (const event of events) {
    const answer = NOT_SUBMITTED.has(event.source)
      ? { denied: [], context: [] }
      : await hooks.promptSubmitted(session, promptOf(event));
    if (answer.denied.length === 0) {
      kept.push(event);
      context.push(...answer.context);
      continue;
    }
    refusals.push(reasons(answer.denied));
    refuse(opts, event, reasons(answer.denied));
  }
  if (events.length > 0 && kept.length === 0)
    return { opts, refused: { type: "silence", reason: `refused by a plugin: ${refusals.join("; ")}`.slice(0, 500) } };
  if (startsAfresh || !hasConversation(db, inboxId, sessionKey)) {
    context.unshift(...(await hooks.sessionStart(session)));
  }
  return { opts: { ...opts, events: kept, hookContext: context } };
}

/** What the sender wrote. A payload with more than a text goes to the plugin whole, as it does to the model. */
function promptOf(event: InboxEvent): string {
  const payload = tryParseJson(event.payload);
  if (typeof payload === "string") return payload;
  const { text } = recordOrEmpty(payload);
  const plain =
    event.source === "operator" ||
    event.source === "chat" ||
    isDeepStrictEqual(Object.keys(recordOrEmpty(payload)), ["text"]);
  return plain && typeof text === "string" ? text : event.payload;
}

function refuse(opts: RunAgentOptions, event: InboxEvent, reason: string): void {
  log.info("plugin.prompt_refused", { eventId: event.id, source: event.source, reason });
  if (!ANSWERED.has(event.source)) return;
  const guard = opts.guard ?? (<T>(work: () => T): T => work());
  guard(() =>
    enqueueOutbox(opts.db, {
      inboxId: opts.inboxId,
      channel: "notification",
      body: `Your message was not handled, because a plugin refused it: ${reason}`,
      meta: { sessionKey: opts.sessionKey },
      idempotencyKey: `prompt-refused:${event.id}`,
    }),
  );
}

function reasons(list: readonly HookReason[]): string {
  return list.map(({ plugin, reason }) => `${reason} (${plugin})`).join("; ");
}

function hasConversation(db: Db, inboxId: string, sessionKey: string): boolean {
  const row = db
    .query<{ transcript_json: string; sdk_session_id: string | null }, [string, string]>(
      "SELECT transcript_json, sdk_session_id FROM sessions WHERE session_key = ? AND inbox_id = ?",
    )
    .get(sessionKey, inboxId);
  return row !== null && (row.sdk_session_id !== null || row.transcript_json !== "[]");
}

/**
 * What plugins add to the conversation. A hook may repeat what it was given, so in an untrusted
 * session its words are data like the rest.
 */
export function contextNote(context: readonly HookContext[] | undefined, tainted: boolean): string {
  return (context ?? [])
    .map(({ plugin, text }) =>
      tainted ? wrapUntrusted({ type: "plugin_context", plugin, text }) : `Context from the ${plugin} plugin:\n${text}`,
    )
    .join("\n\n");
}

/** The message that sends the agent back to work, or undefined when it may stop. */
export async function continuation(
  hooks: BundleHooks | undefined,
  session: { sessionKey: string; signal?: AbortSignal | undefined },
  rounds: number,
  tainted: boolean,
): Promise<string | undefined> {
  if (!hooks?.has("Stop")) return undefined;
  const asked = await hooks.stopping(session, rounds > 0);
  if (asked.length === 0 || rounds >= MAX_CONTINUATIONS) return undefined;
  const list = contextNote(
    asked.map(({ plugin, reason }) => ({ plugin, text: reason })),
    tainted,
  );
  return `Do not finish yet. There is more to do first.\n\n${list}`;
}
