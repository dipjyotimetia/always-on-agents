import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { expectShape, numberField, parseJson, recordOrEmpty, tryParseJson } from "../../util/json.js";

const API = "https://discord.com/api/v10";
/** Discord refuses a message over 2,000 characters. */
export const MESSAGE_LENGTH = 1990;
/** The longest pause Discord may ask for before a message is given up, and how often it may ask. */
const LONGEST_PAUSE_MS = 10_000;
const MAX_PAUSES = 5;

const channelSchema = z.object({ id: z.string() });
const gatewayBotSchema = z.object({ url: z.string() });

/** The Discord REST API. */
export class DiscordClient {
  private readonly token: string;
  private readonly apiBase: string;
  private readonly doFetch: typeof fetch;

  constructor(opts: { token: string; apiBase?: string | undefined; fetchImpl?: typeof fetch | undefined }) {
    this.token = opts.token;
    this.apiBase = opts.apiBase ?? API;
    this.doFetch = opts.fetchImpl ?? fetch;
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

  async send(
    channelId: string,
    content: string,
    extra: Record<string, unknown> = {},
    signal?: AbortSignal,
    /** Wait as long as Discord asks: for what follows a part that is posted already, and cannot be tried again whole. */
    patient = false,
  ): Promise<void> {
    const body = {
      content: content.slice(0, MESSAGE_LENGTH),
      allowed_mentions: { parse: [] },
      // SUPPRESS_EMBEDS: Discord would otherwise fetch every link in the text for a preview,
      // which lets an injected run send data out in a URL without anyone opening it.
      flags: 4,
      ...extra,
    };
    for (let pauses = 0; ; pauses++) {
      try {
        await this.call("POST", `/channels/${channelId}/messages`, body, signal);
        return;
      } catch (error) {
        // A channel takes about five messages in five seconds, fewer than a long answer has parts.
        const pauseMs = error instanceof DiscordHttpError ? (error.retryAfter ?? Infinity) * 1000 : Infinity;
        if (!patient || pauses >= MAX_PAUSES || pauseMs > LONGEST_PAUSE_MS) throw error;
        await delay(pauseMs, undefined, signal ? { signal } : {}).catch(() => {
          throw error;
        });
      }
    }
  }

  /** The channel for direct messages with one user. */
  async directChannel(userId: string, signal?: AbortSignal): Promise<string> {
    const found = await this.call("POST", "/users/@me/channels", { recipient_id: userId }, signal);
    return expectShape(channelSchema, found, "discord DM channel").id;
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

/** Discord rejected the request (4xx, including 429) and posted nothing. A 5xx may have posted. */
export function definitelyRefused(error: unknown): boolean {
  return error instanceof DiscordHttpError && error.status >= 400 && error.status < 500;
}
