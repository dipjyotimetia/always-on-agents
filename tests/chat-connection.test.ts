import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeDiscord } from "./helpers/fake-discord.js";
import { whyBlocked } from "../src/cli/chat.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { openDb, type Db } from "../src/core/db.js";
import { createDiscordAdapter, type DiscordOptions } from "../src/gateway/discord/adapter.js";

/** What happens around a lost connection to Discord: what the operator wrote meanwhile. */

let root: string;
let config: Config;
let db: Db;
let discord: FakeDiscord;
let running: { stop: () => Promise<void> }[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-connection-"));
  config = loadConfig({ dataDir: path.join(root, "data"), workspaceDir: path.join(root, "workspace"), brain: "mock" });
  db = openDb(config.dbPath);
  discord = new FakeDiscord();
  running = [];
});
afterEach(async () => {
  for (const service of running) await service.stop();
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const HOUR = 3_600_000;
const TOKEN = "very-secret-token";
const DM = "9111";

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 4_000;
  while (!check()) {
    if (Date.now() > end) throw new Error("waited too long");
    await Bun.sleep(2);
  }
}
const settle = () => Bun.sleep(40);

/** Runs the adapter as one start of the service; `stop` ends it as a shutdown does. */
function start(extra: Partial<DiscordOptions> = {}) {
  const ended = new AbortController();
  const adapter = createDiscordAdapter({
    db,
    config,
    token: TOKEN,
    allowedUserIds: ["111"],
    defaultChannelId: "5",
    retryMs: 1,
    fetchImpl: discord.fetch,
    webSocketImpl: discord.webSocket,
    ...extra,
  });
  const done = adapter.start(ended.signal);
  const service = {
    done,
    stop: async () => {
      ended.abort();
      await done;
    },
  };
  running.push(service);
  return service;
}

/** Once connected, and past reading what was missed. */
async function online(extra: Partial<DiscordOptions> = {}) {
  const service = start(extra);
  await until(() => discord.connected);
  await settle();
  return service;
}

const events = () =>
  db
    .query<{ payload: string }, []>("SELECT payload FROM events ORDER BY id")
    .all()
    .map((row): { text: string; sentAt?: string } => JSON.parse(row.payload));
const texts = () => events().map((event) => event.text);
const notices = () =>
  db
    .query<{ body: string }, []>("SELECT body FROM outbox ORDER BY id")
    .all()
    .map((row) => row.body);

describe("what was written while the agent was not connected to Discord", () => {
  it("is queued in order at the next start, once, and never on the first start", async () => {
    discord.write("5", "before it was ever started");
    discord.write(DM, "a direct message before");
    const first = await online();
    expect(events()).toEqual([]);
    discord.write("5", "live", { guild: "g" });
    await until(() => texts().length === 1);
    await first.stop();

    discord.write("5", "missed one");
    discord.write(DM, "missed in a direct message");
    discord.write("5", "missed two");
    discord.write("5", "", { file: "photo.png" });
    const second = await online();
    expect(texts()).toEqual(["live", "missed one", "missed in a direct message", "missed two"]);
    // The agent can tell that it reads an old message.
    expect(events()[0]?.sentAt).toBeUndefined();
    expect(Date.parse(events()[1]?.sentAt ?? "")).toBeGreaterThan(Date.now() - 60_000);
    expect(discord.posted).toEqual([{ channel: "5", content: expect.stringContaining("cannot open files") }]);
    await second.stop();

    await online();
    expect(texts()).toHaveLength(4);
    expect(discord.posted).toHaveLength(1);
    expect(notices()).toEqual([]);
  });

  it("is found after a new session in the same process, and not asked for after a resumed one", async () => {
    await online();
    discord.write("5", "one", { guild: "g" });
    discord.resumable = true;
    discord.requests.length = 0;
    discord.hangUp();
    discord.write("5", "two", { guild: "g" });
    await until(() => texts().length === 2);
    expect(discord.requests.filter((item) => item.startsWith("GET /channels"))).toEqual([]);

    discord.resumable = false;
    discord.hangUp();
    discord.write("5", "three", { guild: "g" });
    // Discord asks for a pause of one to five seconds before a new session.
    const asked = Math.random;
    Math.random = () => 0;
    try {
      await until(() => texts().length === 3);
    } finally {
      Math.random = asked;
    }
    expect(texts()).toEqual(["one", "two", "three"]);
  });

  it("goes through the checks of a live message, and is not cut by the limit per minute", async () => {
    await (await online({ rateLimitPerMinute: 2 })).stop();
    discord.write("5", "from a stranger", { by: "666" });
    discord.write("5", "from a bot", { bot: true });
    discord.write("8", "in a channel it does not read");
    discord.write("9666", "a stranger's direct message", { by: "666" });
    for (const n of [1, 2, 3, 4]) discord.write("5", `mine ${n}`);
    await online({ rateLimitPerMinute: 2 });
    expect(texts()).toEqual(["mine 1", "mine 2", "mine 3", "mine 4"]);
    expect(discord.requests.some((item) => item.includes("/channels/8/") || item.includes("/9666/"))).toBe(false);
  });

  it("does not bring back a live message that was dropped or ignored", async () => {
    const first = await online({ rateLimitPerMinute: 1 });
    discord.write("5", "kept", { guild: "g" });
    discord.write("5", "over the limit", { guild: "g" });
    await until(() => texts().length === 1);
    await settle();
    await first.stop();
    await online();
    expect(texts()).toEqual(["kept"]);
  });

  it("leaves out what is older than a day, and says so once", async () => {
    await (await online()).stop();
    db.run("UPDATE schema_meta SET value = '1' WHERE key = 'discord_seen:5'");
    discord.write("5", "two days old", { ageMs: 48 * HOUR });
    discord.write("5", "an hour old", { ageMs: HOUR });
    await (await online()).stop();
    expect(texts()).toEqual(["an hour old"]);
    expect(notices()).toEqual([expect.stringContaining("left out the older ones")]);
    await online();
    expect(notices()).toHaveLength(1);
  });

  it("reads at most two pages of a channel, the newest ones, and says that it left some out", async () => {
    await (await online()).stop();
    for (let n = 1; n <= 230; n++) discord.write("5", `m${n}`);
    discord.requests.length = 0;
    await online();
    expect(texts()).toHaveLength(200);
    expect([texts()[0], texts().at(-1)]).toEqual(["m31", "m230"]);
    expect(discord.requests.filter((item) => item === "GET /channels/5/messages")).toHaveLength(2);
    expect(notices()).toHaveLength(1);
  });

  it("does not obey old commands, but keeps back what !stop and !cancel took back", async () => {
    await (await online()).stop();
    discord.write(DM, "delete the old backups");
    discord.write("5", "!stop");
    discord.write("5", "clean up the inbox");
    discord.write("5", "!cancel");
    discord.write("5", "good morning");
    await online();
    expect(whyBlocked(db, config) ?? "").not.toContain("paused");
    expect(texts()).toEqual(["good morning"]);
    expect(notices()).toEqual([
      expect.stringMatching(/^You sent !stop while I was not connected.*I left out what you/),
    ]);
    expect(discord.posted).toEqual([]);
  });

  it("obeys a live !stop at once while older messages are still being read, and queues live words after them", async () => {
    await (await online()).stop();
    discord.write("5", "older");
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow: typeof fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        if (init?.method === "GET" && String(input).includes("/messages")) await gate;
        return await discord.fetch(input, init);
      },
      { preconnect: fetch.preconnect },
    );
    start({ fetchImpl: slow });
    await until(() => discord.connected);
    discord.write("5", "newer", { guild: "g" });
    discord.write("5", "!stop", { guild: "g" });
    await until(() => (whyBlocked(db, config) ?? "").includes("paused"));
    expect(texts()).toEqual([]);
    release();
    await until(() => texts().length === 2);
    expect(texts()).toEqual(["older", "newer"]);
    // It was obeyed, so it is not reported as missed.
    expect(notices()).toEqual([]);
  });

  it("waits as long as Discord asks, and gets over a passing failure", async () => {
    await (await online()).stop();
    discord.write("5", "missed");
    let calls = 0;
    discord.answer = (method, route) => {
      if (method !== "GET" || route !== "/channels/5/messages") return undefined;
      calls++;
      if (calls === 1) return Response.json({ message: "slow down", retry_after: 0.15 }, { status: 429 });
      return calls === 2 ? new Response("down", { status: 503 }) : undefined;
    };
    const begun = Date.now();
    start();
    await until(() => texts().length === 1);
    expect(Date.now() - begun).toBeGreaterThanOrEqual(150);
    expect(calls).toBe(3);
  });

  it("keeps its place while a channel cannot be read, so that the next start still finds the message", async () => {
    await (await online()).stop();
    discord.write("5", "missed");
    discord.answer = (method, route) =>
      method === "GET" && route.startsWith("/channels/") ? new Response("down", { status: 500 }) : undefined;
    const broken = await online();
    discord.write("5", "live", { guild: "g" });
    await until(() => texts().length === 1);
    await settle();
    await broken.stop();
    discord.answer = () => undefined;
    await online();
    expect(texts()).toEqual(["live", "missed"]);
  });

  it("does not read a channel taken off the list, also while it cannot look up its direct messages", async () => {
    await (await online({ allowedChannelIds: ["7"] })).stop();
    discord.write("7", "no longer for the agent");
    discord.write("5", "missed");
    discord.answer = (_method, route) =>
      route === "/users/@me/channels" ? new Response("down", { status: 500 }) : undefined;
    await online();
    expect(texts()).toEqual(["missed"]);
    expect(discord.requests).not.toContain("GET /channels/7/messages");
  });

  it("carries on when the bot may not read the history", async () => {
    await (await online()).stop();
    discord.write("5", "missed and out of reach");
    discord.write(DM, "missed in a direct message");
    discord.answer = (method, route) =>
      method === "GET" && route === "/channels/5/messages"
        ? Response.json({ message: "Missing Access", code: 50001 }, { status: 403 })
        : undefined;
    await online();
    discord.write("5", "live", { guild: "g" });
    await until(() => texts().length === 2);
    expect(texts()).toEqual(["missed in a direct message", "live"]);
    expect(discord.requests.filter((item) => item === "GET /channels/5/messages")).toHaveLength(1);
  });
});
