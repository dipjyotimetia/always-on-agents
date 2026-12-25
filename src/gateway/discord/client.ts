import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { messageSchema, type DiscordMessage } from "./message.js";
import { neverConnected } from "../../util/failures.js";
import { expectShape, numberField, parseJson, recordOrEmpty, stringField, tryParseJson } from "../../util/json.js";

const API = "https://discord.com/api/v10";
/** Discord refuses a message over 2,000 characters. */
export const MESSAGE_LENGTH = 1990;
/** How long a request may take that nobody else sets a limit for. */
export const REQUEST_MS = 15_000;
/** The longest pause Discord may ask for before a message is given up, and how often it may ask. */
const LONGEST_PAUSE_MS = 10_000;
const MAX_PAUSES = 5;
/** The pauses before a message is sent again whose fate is not known, in `retryMs`. Discord recognises it by its nonce. */
const DOUBT_PAUSES = [0.5, 1.5, 4];
/** The most messages one request for history returns. */
const HISTORY_PAGE = 100;

const channelSchema = z.object({ id: z.string() });
const gatewayBotSchema = z.object({ url: z.string() });

/** The Discord REST API. */
export class DiscordClient {
  private readonly token: string;
  private readonly apiBase: string;
  private readonly doFetch: typeof fetch;
  private readonly retryMs: number;

  constructor(opts: {
    token: string;
    apiBase?: string | undefined;
    fetchImpl?: typeof fetch | undefined;
    retryMs?: number | undefined;
  }) {
    this.token = opts.token;
    this.apiBase = opts.apiBase ?? API;
    this.doFetch = opts.fetchImpl ?? fetch;
    this.retryMs = opts.retryMs ?? 1_000;
  }

  /** Call the REST API; the parsed JSON body is returned unvalidated, so callers check its shape. */
  async call(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await this.doFetch(`${this.apiBase}${route}`, {
      method,
      headers: {
        authorization: `Bot ${this.token}`,
        "content-type": "application/json",
        "user-agent": "DiscordBot (https://github.com/dipjyotimetia/nightporter, 0.2)",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      ...(signal ? { signal } : {}),
    });
    if (response.status === 204) return undefined;
    const text = await response.text();
    if (!response.ok) {
      throw new DiscordHttpError(
        response.status,
        `discord ${method} ${route.replace(/\/[^/]*token[^/]*$/i, "")} returned ${response.status}: ${text.slice(0, 200)}`,
        response.status === 429 ? numberField(recordOrEmpty(tryParseJson(text)), "retry_after") : undefined,
      );
    }
    return text ? parseJson(text) : undefined;
  }

  /** Post one message; gives back its id. */
  async send(
    channelId: string,
    content: string,
    extra: Record<string, unknown> = {},
    signal?: AbortSignal,
    /** Wait as long as Discord asks: for what follows a part that is posted already, and cannot be tried again whole. */
    patient = false,
    /** The same for every try of one message, so that Discord posts it once: at most 25 characters. */
    nonce?: string,
  ): Promise<string> {
    const body = {
      content: content.slice(0, MESSAGE_LENGTH),
      allowed_mentions: { parse: [] },
      // SUPPRESS_EMBEDS: Discord would otherwise fetch every link in the text for a preview,
      // which lets an injected run send data out in a URL without anyone opening it.
      flags: 4,
      ...(nonce === undefined ? {} : { nonce, enforce_nonce: true }),
      ...extra,
    };
    let doubt: unknown;
    let doubts = 0;
    for (let pauses = 0; ; pauses++) {
      try {
        const posted = await this.call("POST", `/channels/${channelId}/messages`, body, signal);
        return stringField(recordOrEmpty(posted), "id") ?? "";
      } catch (error) {
        const unsure = nonce !== undefined && inDoubt(error);
        if (unsure) doubt ??= error;
        // What came after does not say that the first try posted nothing.
        const failure = doubt ?? error;
        // A channel takes about five messages in five seconds, fewer than a long answer has parts.
        const askedMs = error instanceof DiscordHttpError ? (error.retryAfter ?? Infinity) * 1000 : Infinity;
        const pauseMs = unsure ? (DOUBT_PAUSES[doubts++] ?? Infinity) * this.retryMs : askedMs;
        const again = patient || doubt !== undefined;
        if (!again || signal?.aborted || pauses >= MAX_PAUSES || pauseMs > LONGEST_PAUSE_MS) throw failure;
        await delay(pauseMs, undefined, signal ? { signal } : {}).catch(() => {
          throw failure;
        });
      }
    }
  }

  /** Change a message the bot has posted, unless it is no longer wanted by the time Discord takes it. */
  async edit(
    channelId: string,
    messageId: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
    wanted: () => boolean = () => true,
  ): Promise<void> {
    for (let pauses = 0; wanted(); pauses++) {
      try {
        await this.call("PATCH", `/channels/${channelId}/messages/${messageId}`, body, signal);
        return;
      } catch (error) {
        // Several at once are more than a channel takes.
        const pauseMs = error instanceof DiscordHttpError ? (error.retryAfter ?? Infinity) * 1000 : Infinity;
        if (pauses >= MAX_PAUSES || pauseMs > LONGEST_PAUSE_MS) throw error;
        await delay(pauseMs, undefined, { signal });
      }
    }
  }

  /** The channel for direct messages with one user. */
  async directChannel(userId: string, signal?: AbortSignal): Promise<string> {
    const found = await this.call("POST", "/users/@me/channels", { recipient_id: userId }, signal);
    return expectShape(channelSchema, found, "discord DM channel").id;
  }

  /** The newest messages of a channel, or those before one, newest first. */
  async history(
    channelId: string,
    before: string | undefined,
    signal: AbortSignal,
  ): Promise<{ messages: DiscordMessage[]; more: boolean }> {
    const query = new URLSearchParams({ limit: String(HISTORY_PAGE), ...(before === undefined ? {} : { before }) });
    const found = expectShape(
      z.array(z.unknown()),
      await this.call("GET", `/channels/${channelId}/messages?${query.toString()}`, undefined, signal),
      "discord channel history",
    );
    // One message that cannot be read must not hide the others.
    const messages = found.flatMap((item) => {
      const parsed = messageSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    });
    return { messages, more: found.length === HISTORY_PAGE };
  }

  async gatewayUrl(signal: AbortSignal): Promise<string> {
    return expectShape(
      gatewayBotSchema,
      await this.call("GET", "/gateway/bot", undefined, signal),
      "discord gateway response",
    ).url;
  }
}

/** A non-2xx answer from the Discord REST API. */
export class DiscordHttpError extends Error {
  readonly status: number;
  /** With a 429: the seconds Discord asks to wait. */
  readonly retryAfter: number | undefined;
  constructor(status: number, message: string, retryAfter?: number) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

/** The message may have been posted: Discord failed while it had the request, or the answer was lost. */
function inDoubt(error: unknown): boolean {
  return error instanceof DiscordHttpError ? error.status >= 500 : !neverConnected(error);
}

/** Discord rejected the request (4xx, including 429) and posted nothing. A 5xx may have posted. */
export function definitelyRefused(error: unknown): boolean {
  return error instanceof DiscordHttpError && error.status >= 400 && error.status < 500;
}
