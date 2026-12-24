import { isRecord } from "./json.js";

/**
 * Why a run failed, which decides what happens to its event:
 *
 * - outage: the model provider or the network is down or overloaded, or the
 *   operator has to sign in to the provider again. The event
 *   did nothing wrong, so it waits and tries again for hours.
 * - terminal: running it again would spend the same budget to end the same way.
 * - error: anything else; a few quick attempts, then the dead-letter list.
 */
export type FailureKind = "outage" | "terminal" | "error";

/** The provider needs the operator to sign in. Work waits for that as it does for an outage, instead of failing. */
export class SignInNeeded extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInNeeded";
  }
}

/** The provider's safety checks declined the request. The same request would most likely be declined again. */
export class RequestDeclined extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestDeclined";
  }
}

/** The conversation does not fit the model, also after shortening it. It would not fit the next time either. */
export class ContextTooLong extends Error {
  constructor(cause: unknown) {
    super(
      "the conversation is too long for the model; set CONTEXT_MAX_TOKENS to about half of what the model can read, or start a new conversation",
      { cause },
    );
    this.name = "ContextTooLong";
  }
}

/** The connection was never made, so the receiver cannot have seen the request. */
const NEVER_CONNECTED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ConnectionRefused",
  "FailedToOpenSocket",
  // The proxy answered, and opened no connection to the receiver.
  "ERR_PROXY_TUNNEL",
]);
const CONNECTION_LOST = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ConnectionClosed"]);
const OUTAGE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522, 524, 529]);

/** An error and its causes, outermost first. */
function chain(error: unknown): unknown[] {
  const out: unknown[] = [];
  for (
    let item = error;
    item !== undefined && item !== null && out.length < 5;
    item = item instanceof Error ? item.cause : undefined
  ) {
    out.push(item);
  }
  return out;
}

function codeOf(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  const { code } = error;
  return typeof code === "string" ? code : undefined;
}

/** Whether an error proves that nothing was sent. */
export function neverConnected(error: unknown): boolean {
  return chain(error).some((item) => NEVER_CONNECTED.has(codeOf(item) ?? ""));
}

const OUTAGE_TEXT =
  /\b(ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|overloaded(_error)?|rate.?limit(ed|_error)?|server_error|service unavailable|connection error|fetch failed|unable to connect|sign-in needed)\b|\b(API Error|status|HTTP):? (429|5\d\d)\b/i;
const OUT_OF_TIME = /the limit in MAX_WALL_MS_PER_RUN/;
const TERMINAL_TEXT = new RegExp(`token budget exceeded|error_max_turns|error_max_budget_usd|${OUT_OF_TIME.source}`);

/** Whether a run ended at its time limit. */
export const ranOutOfTime = (error: string) => OUT_OF_TIME.test(error);

/** Classify a thrown error, or the text of a run that ended with an error outcome. */
export function failureKind(error: unknown): FailureKind {
  if (typeof error === "string") {
    if (TERMINAL_TEXT.test(error)) return "terminal";
    return OUTAGE_TEXT.test(error) ? "outage" : "error";
  }
  for (const item of chain(error)) {
    if (item instanceof SignInNeeded) return "outage";
    if (item instanceof RequestDeclined || item instanceof ContextTooLong) return "terminal";
    const code = codeOf(item);
    if (code !== undefined && (NEVER_CONNECTED.has(code) || CONNECTION_LOST.has(code))) return "outage";
    if (item instanceof Error && /^API(Connection|ConnectionTimeout)Error$/.test(item.constructor.name))
      return "outage";
    if (isRecord(item)) {
      const { status } = item;
      if (typeof status === "number" && OUTAGE_STATUS.has(status)) return "outage";
    }
  }
  return "error";
}

/** How Anthropic, OpenAI, Gemini and the servers that copy them say that a prompt is over the model's limit. */
const TOO_LONG =
  /prompt is too long|context[ _]length|maximum context|exceeds? the (available )?context|input token count.*exceeds|request_too_large/i;

/** Whether a provider refused a request because the conversation is too long for the model. */
export function saysTooLong(error: unknown): boolean {
  if (failureKind(error) === "outage") return false;
  return chain(error).some(
    (item) => TOO_LONG.test(item instanceof Error ? item.message : "") || codeOf(item) === "context_length_exceeded",
  );
}
