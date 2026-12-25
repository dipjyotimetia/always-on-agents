import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FakeDiscord } from "./helpers/fake-discord.js";
import { whyBlocked } from "../src/cli/chat.js";
import { databaseSummary } from "../src/cli/data.js";
import { healthChecks } from "../src/cli/doctor.js";
import { installationDoctor } from "../src/cli/installation.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { openDb, type Db } from "../src/core/db.js";
import { createAgentMailConnector } from "../src/gateway/agentmail/connector.js";
import { createDiscordAdapter, type DiscordOptions } from "../src/gateway/discord/adapter.js";
import { brokenLinks, linkStates } from "../src/gateway/links.js";
import { getDashboardSnapshot } from "../src/http/ui/snapshot.js";
import { ChangeWatcher } from "../src/ops/changes.js";
import { assessExposure } from "../src/ops/exposure.js";
import { Health } from "../src/ops/health.js";
import { pricingDoctor } from "../src/ops/pricing-report.js";
import { runDispatcher } from "../src/outbox/dispatcher.js";
import { enqueueOutbox } from "../src/outbox/store.js";
import { createDeferredCall, getDeferredCall, submitApproval } from "../src/permissions/defer.js";
import { acquireLease } from "../src/worker/lease.js";
import { attention } from "../ui/src/lib/attention.js";
import { topicKeys } from "../ui/src/lib/query-keys.js";

/** What happens around a lost connection to Discord: what the operator sees, and what they wrote meanwhile. */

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
    expect(notices()).toEqual([expect.stringContaining("did not read all")]);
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

  it("does not report a command as missed that was obeyed while its channel could not be read", async () => {
    await (await online()).stop();
    discord.answer = (method, route) =>
      method === "GET" && route.startsWith("/channels/") ? new Response("down", { status: 500 }) : undefined;
    const broken = await online();
    discord.write("5", "!stop", { guild: "g" });
    await until(() => (whyBlocked(db, config) ?? "").includes("paused"));
    await settle();
    await broken.stop();
    discord.answer = () => undefined;
    discord.write("5", "missed");
    await online();
    expect(texts()).toEqual(["missed"]);
    expect(notices()).toEqual([]);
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

describe("an approval card, when a button is pressed while the agent is not connected to Discord", () => {
  /** Posts the card of a new approval, as the dispatcher does. */
  async function ask() {
    const { id } = createDeferredCall(db, {
      sessionKey: "chat:discord:5",
      toolName: "run_command",
      args: { command: "ls" },
    });
    enqueueOutbox(db, { channel: "approval", body: "Approval required for run_command", meta: { deferredId: id } });
    const { deliver } = createDiscordAdapter({
      db,
      config,
      token: TOKEN,
      allowedUserIds: ["111"],
      defaultChannelId: "5",
      fetchImpl: discord.fetch,
    });
    await runDispatcher({ db, config, once: true, deliver });
    const card = [...discord.shown.values()].at(-1);
    if (!card) throw new Error("no card");
    return { id, card };
  }

  it("says after a restart that the press was lost, and takes a new one", async () => {
    const service = await online();
    const { id, card } = await ask();
    const decided = await ask();
    await service.stop();
    discord.press("Approve");
    submitApproval(db, decided.id, "denied", "cli");
    discord.requests.length = 0;
    let refusals = 1;
    discord.answer = (method) =>
      method === "PATCH" && refusals-- > 0
        ? Response.json({ message: "You are being rate limited.", retry_after: 0.01 }, { status: 429 })
        : undefined;
    await online();
    expect(getDeferredCall(db, id)?.status).toBe("pending");
    expect(card.content).toContain("press it again");
    expect(JSON.stringify(card.components)).toContain(`a:${id}`);
    expect(discord.requests.filter((item) => item.startsWith("PATCH"))).toHaveLength(2);

    discord.shown.delete([...discord.shown.keys()].at(-1) ?? "");
    discord.press("Approve");
    await until(() => card.components.length === 0);
    expect(getDeferredCall(db, id)?.status).toBe("approved");
    expect(card.content).toMatch(/\*\*Approved\*\* by <@111>$/);
    expect(card.content).not.toContain("press it again");
  });

  it("does not get its buttons back when it is decided while Discord makes the bot wait", async () => {
    const service = await online();
    const { id, card } = await ask();
    await service.stop();
    let refusals = 1;
    discord.answer = (method) => {
      if (method !== "PATCH" || refusals-- <= 0) return undefined;
      submitApproval(db, id, "denied", "cli");
      return Response.json({ message: "You are being rate limited.", retry_after: 0.01 }, { status: 429 });
    };
    await online();
    await until(() => card.components.length === 0);
    expect(card.content).toEndWith("Decided: denied.");
    expect(card.content).not.toContain("press it again");
  });

  it("shows a decision that Discord repeats too late to be answered", async () => {
    await online();
    const { id, card } = await ask();
    discord.resumable = true;
    discord.hangUp();
    discord.press("Deny");
    await until(() => card.components.length === 0);
    expect(getDeferredCall(db, id)?.status).toBe("denied");
    expect(card.content).toContain("**Denied** by <@111>");
  });
});

describe("a message without text", () => {
  it("gets an answer when it was forwarded or is a sticker, and a notice of Discord's own gets none", async () => {
    const first = await online();
    // Someone pinned a message.
    discord.write(DM, "", { type: 6 });
    discord.write(DM, "");
    await until(() => discord.posted.length === 1);
    await first.stop();
    discord.write(DM, "", { type: 6 });
    discord.write(DM, "");
    await online();
    const answer = { channel: DM, content: expect.stringContaining("Only text reaches me here") };
    expect(discord.posted).toEqual([answer, answer]);
    expect(events()).toEqual([]);
  });
});

describe("what the agent sends while Discord has trouble", () => {
  const notify = (body: string, sessionKey?: string) =>
    enqueueOutbox(db, { channel: "notification", body, meta: sessionKey ? { sessionKey } : {} });
  const dispatch = () => {
    const adapter = createDiscordAdapter({
      db,
      config,
      token: TOKEN,
      allowedUserIds: ["111"],
      defaultChannelId: "5",
      fetchImpl: discord.fetch,
      retryMs: 1,
    });
    return runDispatcher({ db, config, once: true, deliver: adapter.deliver });
  };
  const refused = { message: "slow down", retry_after: 60 };
  /** As if this many seconds had passed. */
  const wait = (seconds: number) =>
    db.run(
      `UPDATE outbox SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', updated_at, '-${seconds} seconds'),
         created_at = strftime('%Y-%m-%dT%H:%M:%fZ', created_at, '-${seconds} seconds')`,
    );

  it("arrives in the order it was written, also when the first could not go out", async () => {
    discord.answer = (_method, route) =>
      route.startsWith("/channels/5") ? Response.json(refused, { status: 429 }) : undefined;
    notify("one");
    await dispatch();
    wait(1);
    notify("two");
    notify("elsewhere", "chat:discord:77");
    await dispatch();
    expect(discord.posted.map((item) => item.content)).toEqual(["elsewhere"]);
    discord.answer = () => undefined;
    // A pause of four seconds has begun, and nothing goes past the message that waits in it.
    await dispatch();
    expect(discord.posted).toHaveLength(1);
    wait(1);
    // A newer message brings the older ones along.
    notify("three");
    await dispatch();
    expect(discord.posted.map((item) => item.content)).toEqual(["elsewhere", "one", "two", "three"]);
    // The failure that is over does not stay on a message that arrived.
    expect(db.query("SELECT DISTINCT json_extract(meta, '$.error') AS error FROM outbox").all()).toEqual([
      { error: null },
    ]);
  });

  it("does not wait behind a message that Discord refuses", async () => {
    discord.answer = () => Response.json({ message: "Invalid Form Body" }, { status: 400 });
    notify("refused");
    await dispatch();
    discord.answer = () => undefined;
    notify("fine");
    await dispatch();
    expect(discord.posted.map((item) => item.content)).toEqual(["fine"]);
  });

  it("is posted once when Discord fails for a moment, whether or not it had the message", async () => {
    let failures = 1;
    discord.answer = () => (failures-- > 0 ? new Response("down", { status: 503 }) : undefined);
    notify("not posted at first");
    await dispatch();
    discord.losesAnswers = 1;
    notify("posted, but the answer was lost");
    await dispatch();
    expect(discord.posted.map((item) => item.content)).toEqual([
      "not posted at first",
      "posted, but the answer was lost",
    ]);
    expect(db.query("SELECT DISTINCT status FROM outbox").all()).toEqual([{ status: "sent" }]);
  });

  it("is tried again when the proxy opens no connection", async () => {
    discord.answer = () => {
      throw Object.assign(new Error("Proxy refused to open a tunnel: 502"), { code: "ERR_PROXY_TUNNEL" });
    };
    notify("hello");
    await dispatch();
    expect(db.query("SELECT status FROM outbox").all()).toEqual([{ status: "pending" }]);
  });
});

describe("the state of a chat connection", () => {
  const shown = () => attention({ ...getDashboardSnapshot(db, config), brain: "anthropic" });
  const age = (ms: number) =>
    db.run("UPDATE schema_meta SET value = json_set(value, '$.since', ?) WHERE key LIKE 'link:%'", [
      new Date(Date.now() - ms).toISOString(),
    ]);

  it("is kept from the start on, and a short reconnect is no problem", async () => {
    await online();
    expect(linkStates(db)).toEqual([
      { id: "discord", name: "Discord", connected: true, since: expect.any(String), reason: null, refused: false },
    ]);
    discord.answer = (_method, route) =>
      route === "/gateway/bot" ? new Response(`no ${TOKEN}`, { status: 503 }) : undefined;
    // The address for resuming is dead, so that it asks the REST API for a new one.
    discord.refuseWith = 1006;
    discord.hangUp();
    await until(() => (linkStates(db)[0]?.reason ?? "").includes("503"));
    const [down] = linkStates(db);
    expect(down?.connected).toBe(false);
    expect(down?.reason).not.toContain(TOKEN);
    expect(shown()).toEqual([]);

    // Later tries do not start the outage again.
    await settle();
    expect(linkStates(db)[0]?.since).toBe(down?.since ?? "");
    const later = Date.now() + 3 * 60_000;
    expect(brokenLinks(db, later).map((link) => link.id)).toEqual(["discord"]);
  });

  it("reaches the overview when it has been down for a while, without failing /ready", async () => {
    discord.answer = () => new Response("down", { status: 503 });
    const changes = new ChangeWatcher(db, config);
    start();
    await until(() => (linkStates(db)[0]?.reason ?? "").includes("503"));
    changes.check();
    expect(changes.check()).toEqual([]);
    age(3 * 60_000);
    expect(changes.check()).toEqual(["connections"]);
    expect(topicKeys(["connections"])).toEqual([["dashboard"], ["system"]]);
    expect(shown()).toEqual([
      expect.objectContaining({
        id: "connection-discord",
        tone: "warn",
        title: "Discord is not connected",
        detail: expect.stringContaining("503"),
        href: "#/system/connections",
      }),
    ]);
    expect(Object.keys(new Health().report(db, config).checks)).not.toContain("discord");
  });

  it.each([
    [4004, "bot token"],
    [4014, "Message Content"],
    [4013, "code 4013"],
  ])("says at once what to do when Discord refuses for good (%i)", async (code, says) => {
    discord.refuseWith = code;
    await start().done;
    expect(shown()).toEqual([
      expect.objectContaining({ id: "connection-discord", tone: "bad", detail: expect.stringContaining(says) }),
    ]);
  });

  it("stays up while Discord acknowledges each heartbeat", async () => {
    discord.heartbeatMs = 10;
    await online();
    await Bun.sleep(80);
    expect(discord.requests.filter((item) => item === "GET /gateway/bot")).toHaveLength(1);
    expect(linkStates(db)[0]).toMatchObject({ connected: true, reason: null });
  });

  it("calls a token that the REST API refuses a bad token", async () => {
    discord.answer = () => Response.json({ message: "401: Unauthorized" }, { status: 401 });
    start();
    await until(() => linkStates(db)[0]?.refused === true);
    expect(shown()[0]?.detail).toContain("DISCORD_BOT_TOKEN");
    // Discord may have been wrong about it: the next good answer connects.
    discord.answer = () => undefined;
    await until(() => linkStates(db)[0]?.connected === true);
    expect(shown()).toEqual([]);
  });

  it("is in doctor while the agent runs", async () => {
    const installation = await installationDoctor(config);
    const discordCheck = async () => {
      const checks = await healthChecks({
        config,
        db,
        installation,
        database: databaseSummary(config),
        exposure: assessExposure(config),
        pricing: pricingDoctor(config),
        sandbox: "none",
        sandboxProbe: "refused",
        probe: false,
      });
      return checks.filter((check) => check.name === "Discord");
    };
    const service = await online();
    // Without a running agent it is only what the last one saw.
    expect(await discordCheck()).toEqual([]);
    acquireLease(db, "default", { ttlMs: 60_000 });
    expect(await discordCheck()).toEqual([expect.objectContaining({ status: "ok" })]);
    discord.answer = () => new Response("down", { status: 503 });
    discord.hangUp();
    await until(() => linkStates(db)[0]?.connected === false);
    expect(await discordCheck()).toEqual([expect.objectContaining({ status: "ok", detail: "connecting" })]);
    age(3 * 60_000);
    expect(await discordCheck()).toEqual([
      expect.objectContaining({ status: "warn", detail: expect.stringContaining("not connected for 3 minutes") }),
    ]);
    await service.stop();
    discord.answer = () => Response.json({}, { status: 401 });
    start();
    await until(() => linkStates(db)[0]?.refused === true);
    expect(await discordCheck()).toEqual([
      expect.objectContaining({ status: "fail", detail: expect.stringContaining("DISCORD_BOT_TOKEN") }),
    ]);
  });

  it("covers the email connector", async () => {
    let status = 401;
    const connector = createAgentMailConnector({
      db,
      config: { ...config, agentmailWebsocketUrl: "", agentmailPollSeconds: 0.005 },
      apiKey: "k-secret",
      inboxId: "me@agentmail.to",
      fetchImpl: Object.assign(
        async () => (status === 200 ? Response.json({ messages: [] }) : new Response("k-secret", { status })),
        { preconnect: fetch.preconnect },
      ),
    });
    const ended = new AbortController();
    const done = connector.start(ended.signal);
    running.push({
      stop: async () => {
        ended.abort();
        await done;
      },
    });
    await until(() => linkStates(db)[0]?.refused === true);
    expect(shown()[0]).toMatchObject({ id: "connection-agentmail", title: "Email is not connected" });
    status = 503;
    await until(() => linkStates(db)[0]?.refused === false);
    expect(JSON.stringify(linkStates(db))).not.toContain("k-secret");
    status = 200;
    await until(() => linkStates(db)[0]?.connected === true);
  });
});
