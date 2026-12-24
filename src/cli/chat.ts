import { showHidden } from "../http/ui/text.js";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline/promises";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig, type Config } from "../core/config.js";
import { openDb, type Db } from "../core/db.js";
import { isStopped } from "../core/stop.js";
import { parseTranscript } from "../agent/transcript.js";
import { insertEvent } from "../inbox/store.js";
import { SESSION_KEY } from "../http/ui/types.js";
import { liveLeases } from "../ops/backup/restore.js";
import { getBacklogMetrics } from "../ops/metrics.js";
import { ApprovalConflict, getDeferredCall, submitApproval } from "../permissions/defer.js";
import { parseJson } from "../util/json.js";
import { interactiveTerminal, tell } from "./terminal.js";

/**
 * `nightporter chat`: talk to the running agent through its inbox, as the
 * dashboard does. The worker runs the message, so limits, approvals and memory
 * are the same as everywhere else.
 */
export type Approval = { id: string; tool_name: string; arguments_json: string };

export interface ChatTurn {
  replies: string[];
  approvals: Approval[];
  /** The message was given up on; the reason. */
  error?: string;
}

export interface ChatHooks {
  /** A wait worth mentioning, once per message: the provider is down, or a run failed and is retried. */
  onRetry?: (reason: string) => void;
  /** Why no run starts now, if so. */
  blocked?: () => string | undefined;
  /** Told once per message what `blocked` says. */
  onBlocked?: (reason: string) => void;
  signal?: AbortSignal;
  pollMs?: number;
}

const lastOutboxId = (db: Db) =>
  db.query<{ id: number }, []>("SELECT COALESCE(max(id), 0) AS id FROM outbox").get()?.id ?? 0;

function lastAssistantText(db: Db, sessionKey: string): string {
  const row = db
    .query<{ transcript_json: string }, [string]>(
      "SELECT transcript_json FROM sessions WHERE inbox_id = 'default' AND session_key = ?",
    )
    .get(sessionKey);
  const messages = parseTranscript(row?.transcript_json ?? "[]");
  const from = messages.findLastIndex((message) => message.role === "user");
  return (
    messages
      .slice(from + 1)
      .findLast((message) => message.role === "assistant" && message.content.trim())
      ?.content.trim() ?? ""
  );
}

/** Wait until nothing in the session is queued or running, then collect what the agent said since `since`. */
export async function waitForReply(
  db: Db,
  sessionKey: string,
  since: { outboxId: number; eventId: number },
  hooks: ChatHooks = {},
): Promise<ChatTurn> {
  let warned = false;
  let explained = false;
  for (;;) {
    hooks.signal?.throwIfAborted();
    const open = db
      .query<{ last_error: string | null; attempts: number; outage_attempts: number }, [string]>(
        "SELECT last_error, attempts, outage_attempts FROM events WHERE inbox_id = 'default' AND session_key = ? AND status IN ('pending', 'running')",
      )
      .all(sessionKey);
    if (open.length === 0) break;
    const failing = open.find((event) => event.last_error);
    if (failing?.last_error && !warned) {
      warned = true;
      hooks.onRetry?.(failing.last_error);
    }
    const blocked = explained ? undefined : hooks.blocked?.();
    if (blocked !== undefined) {
      explained = true;
      hooks.onBlocked?.(blocked);
    }
    await delay(hooks.pollMs ?? 300, undefined, hooks.signal ? { signal: hooks.signal } : {});
  }
  const replies = db
    .query<{ body: string }, [number, string]>(
      `SELECT body FROM outbox WHERE id > ? AND inbox_id = 'default' AND channel = 'notification'
       AND json_extract(meta, '$.sessionKey') = ? ORDER BY id`,
    )
    .all(since.outboxId, sessionKey)
    .map((row) => row.body);
  const approvals = db
    .query<Approval, [string]>(
      "SELECT id, tool_name, arguments_json FROM deferred_calls WHERE inbox_id = 'default' AND session_key = ? AND status = 'pending' ORDER BY created_at",
    )
    .all(sessionKey);
  const event = db
    .query<{ status: string; last_error: string | null }, [number]>(
      "SELECT status, last_error FROM events WHERE id = ?",
    )
    .get(since.eventId);
  if (event?.status === "dead") return { replies, approvals, error: event.last_error ?? "the run failed" };
  // A plain final answer stays in the session; notify_user text goes to the outbox.
  // An approval can wait from an earlier message, and does not mean that this one has no answer.
  if (replies.length === 0) {
    const text = lastAssistantText(db, sessionKey);
    if (text) replies.push(text);
  }
  return { replies, approvals };
}

export async function sendMessage(db: Db, sessionKey: string, text: string, hooks: ChatHooks = {}): Promise<ChatTurn> {
  const outboxId = lastOutboxId(db);
  const { event } = insertEvent(db, {
    source: "operator",
    sourceId: `chat-${randomUUID()}`,
    sessionKey,
    payload: { type: "operator_message", text, from: "terminal" },
  });
  if (!event) throw new Error("the message could not be queued");
  return waitForReply(db, sessionKey, { outboxId, eventId: event.id }, hooks);
}

/** Answer one approval. The dashboard or a chat app may have decided it, or it expired, while the question was on screen. */
export async function decide(
  db: Db,
  sessionKey: string,
  id: string,
  decision: "approved" | "denied",
  outboxId: number,
  hooks: ChatHooks = {},
): Promise<ChatTurn> {
  let eventId = 0;
  try {
    eventId = submitApproval(db, id, decision, "cli").eventId ?? 0;
  } catch (error) {
    if (!(error instanceof ApprovalConflict)) throw error;
    const status = getDeferredCall(db, id)?.status;
    console.error(
      `Not applied: the request ${status === undefined || status === "pending" ? "has expired" : `is already ${status}`}.`,
    );
  }
  return waitForReply(db, sessionKey, { outboxId, eventId }, hooks);
}

/** Text from the agent can carry control characters; they could redraw the terminal around an approval question. */
export function printable(text: string): string {
  return text.replace(/(?![\n\t])\p{Cc}|\p{Bidi_Control}/gu, "");
}

function assertRunning(config: Config): void {
  if (isStopped(config)) throw new Error("the agent is stopped by the kill switch; clear it with `nightporter resume`");
  if (liveLeases(config.dbPath).length === 0) {
    throw new Error(
      "the agent is not running. Start it with `nightporter service start`, or `nightporter serve` in another terminal",
    );
  }
}

/** What keeps the agent from starting work, in words; undefined when nothing does. */
export function whyBlocked(db: Db, config: Config): string | undefined {
  if (isStopped(config)) return "the agent is paused; `nightporter resume` lets it go on";
  const metrics = getBacklogMetrics(db, config);
  const { budgetReached, walletOpen, walletAvailableUsd, walletHeldUsd, walletPerRunUsd } = metrics;
  if (budgetReached)
    return "today's run or token limit is used up; work goes on at midnight UTC, or after you raise MAX_RUNS_PER_DAY or MAX_TOKENS_PER_DAY";
  // What a run now holds may come back when it ends.
  if (walletOpen && walletAvailableUsd + walletHeldUsd < walletPerRunUsd)
    return `the spend wallet has $${walletAvailableUsd.toFixed(2)} left, and each run reserves $${walletPerRunUsd.toFixed(2)} (MAX_BUDGET_USD_PER_RUN); work goes on once you add funds`;
  return undefined;
}

/** It ran when the message was sent, and has crashed, was stopped or is being updated since. */
export function whyGone(config: Config): string | undefined {
  return liveLeases(config.dbPath).length > 0
    ? undefined
    : "the agent is no longer running; work goes on once it is started again (`nightporter service start`, or `nightporter serve`)";
}

function show(turn: ChatTurn): void {
  for (const reply of turn.replies) console.log(printable(reply));
  if (turn.error) console.error(`The agent gave up on this message: ${printable(turn.error)}`);
  else if (turn.replies.length === 0 && turn.approvals.length === 0) tell("(The agent finished without a reply.)");
}

export async function chatCommand(message: string, options: { session: string }): Promise<void> {
  const config = loadConfig();
  if (/^(routine|ephemeral|task):/.test(options.session))
    throw new Error(`${options.session} belongs to the runtime; choose another session name`);
  // The control UI takes no other names, so it could not continue the conversation or clear its untrusted mark.
  if (!SESSION_KEY.test(options.session))
    throw new Error("a session name starts with a letter or digit and has no spaces, such as holiday-plans");
  assertRunning(config);
  const db = openDb(config.dbPath);
  const abort = new AbortController();
  const hooks: ChatHooks = {
    signal: abort.signal,
    onRetry: (reason) => tell(`Trying again after: ${printable(reason)}`),
    blocked: () => whyBlocked(db, config) ?? whyGone(config),
    onBlocked: (reason) => tell(`Your message is queued, but ${reason}. Ctrl-C leaves; the message stays queued.`),
  };
  const interrupt = () => abort.abort();
  try {
    if (message || !interactiveTerminal()) {
      const text = message || (await Bun.stdin.text()).trim();
      if (!text) throw new Error("nothing to send");
      process.once("SIGINT", interrupt);
      const turn = await sendMessage(db, options.session, text, hooks);
      show(turn);
      for (const approval of turn.approvals) {
        tell(
          `Waiting for your approval: ${approval.tool_name} ${printable(showHidden(approval.arguments_json))}\n  nightporter approval approve ${approval.id}\n  nightporter approval deny ${approval.id}`,
        );
      }
      if (turn.error) process.exitCode = 1;
      return;
    }
    await converse(db, options.session, hooks, abort);
  } catch (error) {
    if (!abort.signal.aborted) throw error;
    tell("\nLeft the chat. Work in progress goes on, and its answer appears in the dashboard.");
  } finally {
    process.off("SIGINT", interrupt);
    db.close();
  }
}

async function converse(db: Db, sessionKey: string, hooks: ChatHooks, abort: AbortController): Promise<void> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl.on("SIGINT", () => abort.abort());
  rl.on("close", () => abort.abort());
  const signal = abort.signal;
  tell("Type a message. Ctrl-D leaves; the agent keeps running.");
  try {
    for (;;) {
      const text = (await rl.question("\nyou> ", { signal })).trim();
      if (!text) continue;
      if (text === "exit" || text === "quit") return;
      let turn = await sendMessage(db, sessionKey, text, hooks);
      show(turn);
      while (turn.approvals.length > 0) {
        const [approval] = turn.approvals;
        if (!approval) break;
        console.log(
          `\nThe agent asks to run ${approval.tool_name}:\n${printable(showHidden(JSON.stringify(parseJson(approval.arguments_json), null, 2)))}`,
        );
        // What the agent says from here on, also when the request is decided elsewhere while this waits.
        const outboxId = lastOutboxId(db);
        const answer = (
          await rl.question("Allow it? Type yes to run it, no to refuse, or press Enter to decide later: ", { signal })
        )
          .trim()
          .toLowerCase();
        if (!answer) {
          console.log("Left waiting. Decide in the dashboard or with `nightporter approval list`.");
          break;
        }
        if (answer !== "yes" && answer !== "no") continue;
        turn = await decide(db, sessionKey, approval.id, answer === "yes" ? "approved" : "denied", outboxId, hooks);
        show(turn);
      }
    }
  } finally {
    rl.close();
  }
}
