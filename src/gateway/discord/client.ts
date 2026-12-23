import { z } from "zod";
import { expectShape, parseJson } from "../../util/json.js";

const API = "https://discord.com/api/v10";
/** Discord refuses a message over 2,000 characters. */
export const MESSAGE_LENGTH = 1990;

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
        "user-agent": "DiscordBot (https://github.com/dipjyotimetia/always-on-agents, 0.2)",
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
      );
    }
    return text ? parseJson(text) : undefined;
  }

  async send(
    channelId: string,
    content: string,
    extra: Record<string, unknown> = {},
    signal?: AbortSignal,
  ): Promise<void> {
    await this.call(
      "POST",
      `/channels/${channelId}/messages`,
      {
        content: content.slice(0, MESSAGE_LENGTH),
        allowed_mentions: { parse: [] },
        // SUPPRESS_EMBEDS: Discord would otherwise fetch every link in the text for a preview,
        // which lets an injected run send data out in a URL without anyone opening it.
        flags: 4,
        ...extra,
      },
      signal,
    );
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
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Discord rejected the request (4xx, including 429) and posted nothing. A 5xx may have posted. */
export function definitelyRefused(error: unknown): boolean {
  return error instanceof DiscordHttpError && error.status >= 400 && error.status < 500;
}
