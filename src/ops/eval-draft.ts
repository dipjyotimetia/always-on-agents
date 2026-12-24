import { homedir } from "node:os";
import { loadSession } from "../agent/saved-session.js";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import type { EvalDraft, EvalSuite } from "../http/ui/types.js";
import { OPERATOR_SOURCES } from "../inbox/store.js";
import { saidIn } from "../memory/learning.js";
import { InputError } from "../util/errors.js";
import { asRecord, stringField, tryParseJson } from "../util/json.js";
import { createMasker, loadRedactPatterns } from "./redact.js";
import { listToolCalls } from "./tool-log.js";

/*
 * A conversation that went wrong as the start of an eval task (evals/cases). What can be known is filled in;
 * the grader and the right answer are left to the author, and the draft fails until they are written.
 */

const MAX_TURNS = 20;
const MAX_CALLS = 40;
const MAX_TEXT = 4_000;

/** What the runtime writes for itself. A trial makes its own. */
const OWN_SOURCES: ReadonlySet<string> = new Set(["routine", "timer", "approval", "task", "task_result"]);
/** The other sources an eval turn can come from; anything else becomes a webhook. */
const OUTSIDE: ReadonlySet<string> = new Set(["email", "github"]);

type Turn = { from: string; text?: string; payload?: unknown };
type Mask = (text: string) => string;

const cut = (text: string) => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)} [cut]` : text);

/** Masks every text in VALUE. A key such as `password` tells what its value is, so the two are looked at together. */
function masked(value: unknown, mask: Mask, key = ""): unknown {
  if (typeof value === "string" || typeof value === "number") {
    const text = String(value);
    const pair = mask(`${key}=${text}`);
    const clean = key && pair.startsWith(`${key}=`) ? pair.slice(key.length + 1) : mask(text);
    return clean === text ? value : clean;
  }
  if (Array.isArray(value)) return value.map((item) => masked(item, mask, key));
  const record = asRecord(value);
  if (!record) return value;
  return Object.fromEntries(Object.entries(record).map(([name, item]) => [mask(name), masked(item, mask, name)]));
}

function turnOf(event: { source: string; payload: string }, mask: Mask): Turn {
  if (OPERATOR_SOURCES.some((source) => source === event.source))
    return { from: "operator", text: cut(mask(saidIn(event.payload))) };
  const payload = masked(tryParseJson(event.payload) ?? event.payload, mask);
  const from = OUTSIDE.has(event.source) ? event.source : "webhook";
  if (!asRecord(payload) || JSON.stringify(payload).length > MAX_TEXT)
    return { from, text: cut(typeof payload === "string" ? payload : JSON.stringify(payload)) };
  return { from, payload };
}

/** The last thing the agent told the operator. */
function lastReply(db: Db, sessionKey: string): string {
  for (const message of loadSession(db, "default", sessionKey).toReversed()) {
    if (message.role !== "assistant") continue;
    const told = message.toolCalls?.findLast((call) => call.name === "notify_user");
    const text = told ? stringField(told.arguments, "text") : message.content.trim();
    if (text) return text;
  }
  return "";
}

/** A line of a comment, which nothing in TEXT can end. */
const comment = (text: string) => `  // ${text.replace(/\s+/g, " ").trim()}`;
const indented = (value: unknown) => JSON.stringify(value, null, 2).replaceAll("\n", "\n  ");

export function draftEval(
  db: Db,
  config: Config,
  request: { sessionKey: string; suite: EvalSuite; problem: string },
  redact: Mask = (text) => text,
): EvalDraft {
  const { sessionKey, suite, problem } = request;
  const masker = createMasker({
    pii: true,
    extra: loadRedactPatterns(config.telemetryRedactPatternsFile).rules,
    hashKey: "",
  });
  const home = homedir();
  // Shortened first, so the patterns never scan a very long text; `cut` then drops an end they may have missed.
  const mask: Mask = (text) => {
    const known = redact(text).slice(0, 2 * MAX_TEXT);
    return masker.text(home.length > 1 ? known.replaceAll(home, "~") : known);
  };
  const events = db
    .query<{ source: string; payload: string }, [string]>(
      "SELECT source, payload FROM events WHERE inbox_id = 'default' AND session_key = ? ORDER BY id",
    )
    .all(sessionKey);
  const given = events.filter((event) => !OWN_SOURCES.has(event.source));
  if (given.length === 0)
    throw new InputError("nothing was sent to the agent in this conversation, so there is nothing to try again", 409);
  const calls = listToolCalls(db, MAX_CALLS, undefined, { sessionKey }).toReversed();
  const reply = lastReply(db, sessionKey);
  const notes = [
    "Drafted from a real conversation. Known secrets, addresses and numbers are masked, but names are not:",
    "read every line before you share it. It fails until `grade` and `reference` are written; see docs/evals.md.",
    ...(given.length > MAX_TURNS ? [`Only the last ${MAX_TURNS} of ${given.length} messages are here.`] : []),
    ...(given.length < events.length
      ? [`Left out: ${events.length - given.length} events of the runtime's own, such as follow-ups and approvals.`]
      : []),
    ...(calls.length > 0 ? ["What the agent did, for what `setup` has to provide:"] : []),
    ...calls.map((call) => `- ${call.tool} ${mask(call.target)} (${call.outcome})`),
  ];
  const text = [
    "{",
    ...notes.map(comment),
    `  id: "${suite}-draft",`,
    `  suite: "${suite}",`,
    `  about: ${JSON.stringify(mask(problem))},`,
    "  setup: {},",
    `  turns: ${indented(given.slice(-MAX_TURNS).map((event) => turnOf(event, mask)))},`,
    '  grade: (trial) => [check("TODO: what a right answer leaves behind", false, trial.reply)],',
    '  reference: [tell("TODO: a right answer")],',
    `  wrong: { "what it did": [${reply ? `tell(${JSON.stringify(cut(mask(reply)))})` : "stayQuiet()"}] },`,
    "},",
    "",
  ].join("\n");
  return { text, file: `evals/cases/${suite}.ts` };
}
