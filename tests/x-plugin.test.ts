import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { loadPluginConfig } from "../src/plugins/config.js";
import { createXPlugin } from "../src/plugins/builtin/x/plugin.js";
import { oauthHeader } from "../src/plugins/builtin/x/client.js";

/** A stand-in for X's API: accounts with posts, newest first, in pages. */
type FakePost = { id: string; author: string; text: string; long?: string };
const USERS: Record<string, string> = { "11": "alice", "22": "Bob" };

let root: string;
let runtime: Runtime | undefined;
let posts: FakePost[];
let requests: URL[];
let headers: string[];
/** Answers instead of the fake when it returns a response. */
let intercept: (url: URL, authorization: string) => Response | undefined;
let clock: number;

const fetchImpl = Object.assign(
  async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get("authorization") ?? "";
    requests.push(url);
    headers.push(authorization);
    const special = intercept(url, authorization);
    if (special) return special;
    const { searchParams: query, pathname } = url;
    if (pathname === "/2/users/me") return Response.json({ data: { id: "99", username: "me" } });
    const byName = query.get("usernames")?.split(",");
    const byId = query.get("ids")?.split(",");
    if (byName || byId) {
      return Response.json({
        data: Object.entries(USERS)
          .filter(([id, name]) => byName?.includes(name.toLowerCase()) || byId?.includes(id))
          .map(([id, username]) => ({ id, username })),
      });
    }
    const own = /^\/2\/users\/(\d+)\/tweets$/.exec(pathname)?.[1];
    const since = query.get("since_id");
    const found = posts
      .filter((post) => (own === undefined || post.author === own) && (!since || BigInt(post.id) > BigInt(since)))
      .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1));
    const at = Number(query.get("pagination_token") ?? 0);
    const size = Number(query.get("max_results"));
    const page = found.slice(at, at + size);
    return Response.json({
      ...(page.length
        ? {
            data: page.map((post) => ({
              id: post.id,
              text: post.text,
              author_id: post.author,
              created_at: "2026-12-22T00:00:00.000Z",
              ...(post.long ? { note_tweet: { text: post.long } } : {}),
            })),
          }
        : {}),
      meta: { result_count: page.length, ...(at + size < found.length ? { next_token: String(at + size) } : {}) },
    });
  },
  { preconnect: () => undefined },
);

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-x-"));
  mkdirSync(path.join(root, "data"), { recursive: true, mode: 0o700 });
  posts = [{ id: "100", author: "11", text: "old news" }];
  requests = [];
  headers = [];
  intercept = () => undefined;
  clock = Date.parse("2026-12-22T10:00:00Z");
  process.env["TEST_X_TOKEN"] = "bearer-token-value-1";
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  delete process.env["TEST_X_TOKEN"];
  rmSync(root, { recursive: true, force: true });
});

function start(settings: Record<string, unknown>): Runtime {
  writeFileSync(path.join(root, "data", "plugins.json"), JSON.stringify({ plugins: { x: { settings } } }));
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      browser: false,
    },
    plugins: [createXPlugin({ fetchImpl, now: () => clock })],
  });
  expect(runtime.plugins.problems).toEqual([]);
  return runtime;
}

const named = (extra: Record<string, unknown> = {}) => ({
  accounts: ["@Alice"],
  bearerToken: "env:TEST_X_TOKEN",
  ...extra,
});
const ref = "env:TEST_X_TOKEN";
const home = (extra: Record<string, unknown> = {}) => ({
  homeTimeline: true,
  user: { apiKey: ref, apiKeySecret: ref, accessToken: ref, accessTokenSecret: ref },
  ...extra,
});

type Reported = { title: string; data: { posts: { author: string; text: string; url: string }[]; note?: string } };
const events = (rt: Runtime): Reported[] =>
  rt.db
    .query<{ payload: string }, []>("SELECT payload FROM events ORDER BY id")
    .all()
    .map((row): Reported => JSON.parse(row.payload));
const texts = (rt: Runtime) => events(rt).flatMap((event) => event.data.posts.map((post) => post.text));
const fact = (rt: Runtime, label: string) =>
  rt.plugins
    .status()
    .find((item) => item.name === "x")
    ?.facts.find((item) => item.label === label);

describe("new posts from named accounts", () => {
  it("are reported once, starting from the first check", async () => {
    const rt = start(named());
    await rt.plugins.checkNow("x");
    expect(events(rt)).toEqual([]);
    posts.push(
      { id: "101", author: "11", text: "hello" },
      { id: "102", author: "11", text: "short", long: "the whole long post" },
    );
    intercept = (url) => {
      // What the real API does with start_time.
      if (url.searchParams.has("start_time")) posts = posts.filter((post) => post.id !== "100");
      return undefined;
    };
    await rt.plugins.checkNow("x");
    await rt.plugins.checkNow("x");
    expect(events(rt)).toHaveLength(1);
    expect(events(rt)[0]).toMatchObject({
      title: "2 new posts on X",
      data: {
        posts: [
          { author: "@alice", text: "hello", url: "https://x.com/alice/status/101" },
          { text: "the whole long post" },
        ],
      },
    });
    expect(headers[0]).toBe("Bearer bearer-token-value-1");
    const reads = requests.filter((url) => url.pathname.endsWith("/tweets"));
    expect(reads[0]?.searchParams.get("start_time")).toBe("2026-12-22T10:00:00Z");
    expect(reads[1]?.searchParams.get("since_id")).toBe("102");
    expect(reads[0]?.searchParams.get("exclude")).toBe("replies,retweets");
    // The handle is looked up once, however often it is checked.
    expect(requests.filter((url) => url.pathname === "/2/users/by")).toHaveLength(1);
    expect(fact(rt, "Posts read today")?.value).toBe("2 of 300");
  });

  it("survive a restart and a failure half way without repeats or gaps", async () => {
    let rt = start(named({ accounts: ["alice", "bob"] }));
    await rt.plugins.checkNow("x");
    posts = [
      { id: "201", author: "11", text: "from alice" },
      { id: "202", author: "22", text: "from bob" },
    ];
    intercept = (url) => (url.pathname === "/2/users/22/tweets" ? new Response("oops", { status: 503 }) : undefined);
    await expect(rt.plugins.checkNow("x")).rejects.toThrow("HTTP 503");
    expect(texts(rt)).toEqual(["from alice"]);
    await rt.close();
    rt = start(named({ accounts: ["alice", "bob"] }));
    intercept = () => undefined;
    await rt.plugins.checkNow("x");
    expect(texts(rt)).toEqual(["from alice", "from bob"]);
  });

  it("keep coming when one account is private or gone", async () => {
    const rt = start(named({ accounts: ["bob", "nobody", "alice"] }));
    await rt.plugins.checkNow("x");
    posts = [{ id: "201", author: "11", text: "from alice" }];
    intercept = (url) =>
      url.pathname === "/2/users/22/tweets"
        ? Response.json({ title: "Forbidden", detail: "protected" }, { status: 403 })
        : undefined;
    await rt.plugins.checkNow("x");
    expect(texts(rt)).toEqual(["from alice"]);
    expect(fact(rt, "@bob")).toMatchObject({ problem: true });
    expect(fact(rt, "@nobody")).toMatchObject({ value: "no such account", problem: true });
  });
});

describe("the home timeline", () => {
  it("is read with the operator's own keys and shares posts with named accounts", async () => {
    const rt = start(home({ accounts: ["alice"] }));
    await rt.plugins.checkNow("x");
    posts = [
      { id: "301", author: "11", text: "in both" },
      { id: "302", author: "22", text: "home only" },
    ];
    await rt.plugins.checkNow("x");
    expect(texts(rt)).toEqual(["in both", "home only"]);
    expect(events(rt)[0]?.data.posts[1]?.author).toBe("@Bob");
    expect(requests.some((url) => url.pathname === "/2/users/99/timelines/reverse_chronological")).toBe(true);
    expect(headers.every((value) => value.startsWith("OAuth oauth_consumer_key="))).toBe(true);
  });
});

describe("limits and errors", () => {
  it("stop at the daily limit, say so once, and go on the next day", async () => {
    const rt = start(named({ maxPostsPerDay: 30 }));
    await rt.plugins.checkNow("x");
    posts = Array.from({ length: 50 }, (_, at) => ({ id: String(1000 + at), author: "11", text: `post ${at}` }));
    await expect(rt.plugins.checkNow("x")).rejects.toThrow("limit of 30");
    expect(texts(rt)).toHaveLength(30);
    expect(events(rt)[0]?.data.note).toContain("older posts were not read");
    const before = requests.length;
    await expect(rt.plugins.checkNow("x")).rejects.toThrow("limit of 30");
    expect(requests).toHaveLength(before);
    expect(rt.db.query("SELECT 1 FROM outbox WHERE channel = 'notification'").all()).toHaveLength(1);
    expect(rt.plugins.status().find((item) => item.name === "x")?.state).toBe("waiting");
    clock += 86_400_000;
    posts.push({ id: "2000", author: "11", text: "tomorrow" });
    await rt.plugins.checkNow("x");
    expect(texts(rt).at(-1)).toBe("tomorrow");
  });

  it("read a replaced key again, and never show it", async () => {
    const rt = start(named());
    await rt.plugins.checkNow("x");
    process.env["TEST_X_TOKEN"] = "bearer-token-value-2";
    intercept = (_url, authorization) =>
      authorization.endsWith("-2") ? undefined : new Response("{}", { status: 401 });
    await rt.plugins.checkNow("x");
    intercept = (_url, authorization) => Response.json({ detail: `bad ${authorization}` }, { status: 401 });
    await rt.plugins.checkNow("x").catch(() => undefined);
    const error = rt.plugins.status().find((item) => item.name === "x")?.error ?? "";
    expect(error).toContain("HTTP 401");
    expect(error).not.toContain("bearer-token-value");
  });

  it("wait out a rate limit, and ask with the new field names when the old ones are refused", async () => {
    const rt = start(named());
    await rt.plugins.checkNow("x");
    posts = [{ id: "201", author: "11", text: "hello" }];
    intercept = (url) =>
      url.searchParams.has("tweet.fields")
        ? Response.json(
            { errors: [{ message: "The query parameter [tweet.fields] is not valid" }], title: "Invalid Request" },
            { status: 400 },
          )
        : undefined;
    await rt.plugins.checkNow("x");
    expect(texts(rt)).toEqual(["hello"]);
    expect(requests.at(-1)?.searchParams.get("post.fields")).toContain("note_post");
    intercept = () => new Response("", { status: 429, headers: { "x-rate-limit-reset": String(clock / 1000 + 60) } });
    await expect(rt.plugins.checkNow("x")).rejects.toThrow("rate limit");
    expect(rt.plugins.status().find((item) => item.name === "x")?.state).toBe("waiting");
  });
});

it("reads one account on request, within the same daily limit", async () => {
  const rt = start(named({ maxPostsPerDay: 10 }));
  posts = Array.from({ length: 12 }, (_, at) => ({ id: String(1000 + at), author: "22", text: `post ${at}` }));
  const read = (args: Record<string, unknown>) =>
    rt.plugins.callTool("plugin_x__recent_posts", args, new AbortController().signal);
  const out: unknown = JSON.parse(await read({ account: "@bob", count: 6 }));
  expect(out).toHaveLength(6);
  await expect(read({ account: "@bob", count: 6 })).rejects.toThrow("only 4 posts are left");
  await expect(read({ account: "../me" })).rejects.toThrow("handle");
});

it("accepts the settings in the example file", () => {
  const { entries } = loadPluginConfig(path.join(import.meta.dir, "..", "examples", "plugins.json"));
  expect(createXPlugin().settings.parse(entries.get("x")?.settings)).toMatchObject({
    accounts: ["example"],
    homeTimeline: true,
  });
});

it("signs requests as X's own example does", () => {
  const url = new URL("https://api.x.com/1.1/statuses/update.json");
  url.searchParams.set("status", "Hello Ladies + Gentlemen, a signed OAuth request!");
  url.searchParams.set("include_entities", "true");
  const header = oauthHeader(
    "POST",
    url,
    {
      key: "xvz1evFS4wEEPTGEFPHBog",
      keySecret: "kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw",
      token: "370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb",
      tokenSecret: "LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE",
    },
    { nonce: "kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg", timestamp: "1318622958" },
  );
  expect(header).toContain(`oauth_signature="${encodeURIComponent("Ls93hJiZbQ3akF3HF3x1Bz8/zU4=")}"`);
});
