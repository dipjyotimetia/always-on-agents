import { z } from "zod";
import { createHmac, randomBytes } from "node:crypto";
import { expectShape, numberField, recordOrEmpty, stringField, tryParseJson } from "../../../util/json.js";
import { type PluginContext, RetryLater } from "../../types.js";
import type { XSettings } from "./settings.js";
const API = "https://api.x.com";
const REQUEST_TIMEOUT_MS = 30_000;

const postSchema = z.object({
  id: z.string().regex(/^\d+$/),
  text: z.string(),
  author_id: z.string().optional(),
  created_at: z.string().optional(),
  // Long posts: `text` is cut, and the full text is under one of these names.
  note_tweet: z.object({ text: z.string() }).optional(),
  note_post: z.object({ text: z.string() }).optional(),
});
const pageSchema = z.object({
  data: z.array(postSchema).optional(),
  meta: z.object({ next_token: z.string().optional() }).optional(),
});
const usersSchema = z.object({ data: z.array(z.object({ id: z.string(), username: z.string() })).optional() });

export type RawPost = z.infer<typeof postSchema>;

export class XHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** X's API as this plugin uses it. Every post read is billed, so it also keeps count of today's. */
export function createXClient(context: PluginContext<XSettings>, doFetch: typeof fetch, now: () => number) {
  const { settings, state } = context;
  /** X is renaming tweet.fields to post.fields; a server that refuses one is asked with the other. */
  let postFields = { name: "tweet.fields", value: "created_at,author_id,note_tweet" };

  const today = () => new Date(now()).toISOString().slice(0, 10);
  const readToday = () => {
    const usage = recordOrEmpty(state.get("usage"));
    return usage["day"] === today() ? (numberField(usage, "posts") ?? 0) : 0;
  };
  const remaining = () => settings.maxPostsPerDay - readToday();
  const midnight = () => Date.parse(`${today()}T00:00:00Z`) + 86_400_000;

  async function authorization(url: URL, fresh: boolean): Promise<string> {
    if (settings.user) {
      const { apiKey, apiKeySecret, accessToken, accessTokenSecret } = settings.user;
      const [key, keySecret, token, tokenSecret] = await Promise.all(
        [apiKey, apiKeySecret, accessToken, accessTokenSecret].map((ref) => context.secret(ref, { fresh })),
      );
      return oauthHeader("GET", url, {
        key: key ?? "",
        keySecret: keySecret ?? "",
        token: token ?? "",
        tokenSecret: tokenSecret ?? "",
      });
    }
    if (!settings.bearerToken) throw new Error("no X credentials are configured");
    return `Bearer ${await context.secret(settings.bearerToken, { fresh })}`;
  }

  async function get(route: string, query: Record<string, string | undefined>, signal: AbortSignal): Promise<unknown> {
    const url = new URL(`${API}${route}`);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, value);
    const send = async (fresh: boolean) =>
      await doFetch(url, {
        headers: { authorization: await authorization(url, fresh), accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
      });
    let response = await send(false);
    if (response.status === 401) {
      // The key may have been replaced since it was read.
      await response.body?.cancel();
      response = await send(true);
    }
    const body = await response.text();
    if (response.ok) return tryParseJson(body);
    if (response.status === 429) {
      const reset = Number(response.headers.get("x-rate-limit-reset")) * 1000;
      throw new RetryLater("X's rate limit is reached", reset > now() ? reset : now() + 15 * 60_000);
    }
    throw new XHttpError(response.status, failure(response.status, body));
  }

  /** One page of posts. Counts what X bills before anything else can fail. */
  async function posts(
    route: string,
    query: Record<string, string | undefined>,
    signal: AbortSignal,
  ): Promise<{ posts: RawPost[]; next?: string }> {
    const ask = () => get(route, { ...query, [postFields.name]: postFields.value }, signal);
    let raw: unknown;
    try {
      raw = await ask();
    } catch (error) {
      if (
        !(error instanceof XHttpError) ||
        error.status !== 400 ||
        !error.message.includes(postFields.name) ||
        postFields.name !== "tweet.fields"
      )
        throw error;
      postFields = { name: "post.fields", value: "created_at,author_id,note_post" };
      raw = await ask();
    }
    const page = expectShape(pageSchema, raw, "X response");
    const found = page.data ?? [];
    if (found.length > 0) state.set("usage", { day: today(), posts: readToday() + found.length });
    return { posts: found, ...(page.meta?.next_token ? { next: page.meta.next_token } : {}) };
  }

  /** User ids by lower-case handle. Lookups are billed, so each is made once. */
  async function resolveHandles(handles: readonly string[], signal: AbortSignal): Promise<void> {
    const unknown = handles.filter((name) => typeof state.get(`id:${name}`) !== "string");
    if (unknown.length === 0) return;
    const users =
      expectShape(usersSchema, await get("/2/users/by", { usernames: unknown.join(",") }, signal), "X user list")
        .data ?? [];
    for (const user of users) {
      state.set(`id:${user.username.toLowerCase()}`, user.id);
      state.set(`name:${user.id}`, user.username);
    }
  }

  async function resolveNames(ids: readonly string[], signal: AbortSignal): Promise<void> {
    const unknown = [...new Set(ids)].filter((id) => typeof state.get(`name:${id}`) !== "string");
    for (let at = 0; at < unknown.length; at += 100) {
      const users =
        expectShape(
          usersSchema,
          await get("/2/users", { ids: unknown.slice(at, at + 100).join(",") }, signal),
          "X user list",
        ).data ?? [];
      for (const user of users) state.set(`name:${user.id}`, user.username);
    }
  }

  async function ownId(signal: AbortSignal): Promise<string> {
    const known = state.get("id:me");
    if (typeof known === "string") return known;
    const me = expectShape(
      z.object({ data: z.object({ id: z.string() }) }),
      await get("/2/users/me", {}, signal),
      "X account",
    );
    state.set("id:me", me.data.id);
    return me.data.id;
  }

  return { remaining, readToday, today, midnight, posts, resolveHandles, resolveNames, ownId };
}

export type XClient = ReturnType<typeof createXClient>;

/** Why X refused, with what to do about the usual causes. */
function failure(status: number, body: string): string {
  const parsed = recordOrEmpty(tryParseJson(body));
  const detail = (
    stringField(parsed, "detail") ??
    stringField(parsed, "message") ??
    stringField(parsed, "title") ??
    body
  ).slice(0, 200);
  const first = Array.isArray(parsed["errors"])
    ? stringField(recordOrEmpty(parsed["errors"][0]), "message")
    : undefined;
  const hint =
    status === 401
      ? " Check the keys in plugins.json."
      : status === 402
        ? " Add credits in the X developer console."
        : "";
  return `X answered HTTP ${status}: ${first ? `${detail} ${first.slice(0, 200)}` : detail}${hint}`;
}

/** Percent-encoding as OAuth 1.0a wants it (RFC 3986). */
function encode(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** An OAuth 1.0a Authorization header (HMAC-SHA1) for a request without a form body. */
export function oauthHeader(
  method: string,
  url: URL,
  keys: { key: string; keySecret: string; token: string; tokenSecret: string },
  fixed: { nonce: string; timestamp: string } = {
    nonce: randomBytes(16).toString("hex"),
    timestamp: String(Math.floor(Date.now() / 1000)),
  },
): string {
  const oauth: [string, string][] = [
    ["oauth_consumer_key", keys.key],
    ["oauth_nonce", fixed.nonce],
    ["oauth_signature_method", "HMAC-SHA1"],
    ["oauth_timestamp", fixed.timestamp],
    ["oauth_token", keys.token],
    ["oauth_version", "1.0"],
  ];
  const parameters = [...oauth, ...url.searchParams]
    .map(([name, value]) => `${encode(name)}=${encode(value)}`)
    .sort()
    .join("&");
  const base = [method, encode(`${url.origin}${url.pathname}`), encode(parameters)].join("&");
  const signature = createHmac("sha1", `${encode(keys.keySecret)}&${encode(keys.tokenSecret)}`)
    .update(base)
    .digest("base64");
  return `OAuth ${[...oauth, ["oauth_signature", signature] as const].map(([name, value]) => `${encode(name)}="${encode(value)}"`).join(", ")}`;
}
