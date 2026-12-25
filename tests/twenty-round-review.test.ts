import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOpenAiBrain } from "../src/agent/brains/openai.js";
import { tracedComplete } from "../src/agent/traced.js";
import { chatGptToken } from "../src/agent/brains/chatgpt-auth.js";
import { fundAccount } from "../src/wallet/ledger.js";
import { waitForReply, whyBlocked, whyGone } from "../src/cli/chat.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { openDb, type Db } from "../src/core/db.js";
import { writeSealedFile } from "../src/core/sealed-file.js";
import { createAgentMailConnector } from "../src/gateway/agentmail/connector.js";
import { createDiscordAdapter, type DiscordOptions } from "../src/gateway/discord/adapter.js";
import { claimSessionBatch, insertEvent, markEventsFailed } from "../src/inbox/store.js";
import { listTasks, stopTask } from "../src/inbox/tasks.js";
import { assertFetchableUrl } from "../src/mcp/protocol.js";
import { buildInputResponses, viewsFor } from "../src/mcp/elicitations.js";
import {
  createWebhookDelivery,
  DeliveryRejected,
  DeliveryUnreachable,
  type Delivery,
} from "../src/outbox/dispatcher.js";
import type { WebhookRow } from "../src/http/ui/types.js";
import { hardlineViolation } from "../src/policy/policy.js";
import { listDirTool } from "../src/tools/fs.js";
import { outlineText } from "../src/tools/outline.js";
import { htmlToText } from "../src/tools/web.js";
import { madeSecret } from "../ui/src/lib/webhook-form.js";

/** Problems found in the review of 2026-12-23, one angle at a time. */

let root: string;
let config: Config;
let db: Db;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-twenty-"));
  config = loadConfig({ dataDir: path.join(root, "data"), workspaceDir: path.join(root, "workspace"), brain: "mock" });
  db = openDb(config.dbPath);
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

const fetchOf = (answer: (url: URL, init?: RequestInit) => Response | Promise<Response>): typeof fetch =>
  Object.assign(
    async (input: string | URL | Request, init?: RequestInit) =>
      answer(new URL(input instanceof Request ? input.url : String(input)), init),
    { preconnect: fetch.preconnect },
  );
const signal = () => new AbortController().signal;
const failure = async (work: () => Promise<void> | void): Promise<unknown> => {
  try {
    await work();
  } catch (error) {
    return error;
  }
  return undefined;
};
const delivery = (extra: Partial<Delivery> = {}): Delivery => ({
  id: 1,
  inboxId: "default",
  channel: "notification",
  body: "hi",
  meta: {},
  idempotencyKey: "k",
  ...extra,
});

describe("events of one session", () => {
  it("does not take an event queued after one that waits to be tried again", () => {
    const add = (id: string) =>
      insertEvent(db, { source: "cli", sourceId: id, sessionKey: "s", payload: {} }).event!.id;
    const [first, failing] = [add("1"), add("2")];
    add("3");
    markEventsFailed(db, [failing], "boom");
    expect(claimSessionBatch(db, "default", new Set())?.events.map((event) => event.id)).toEqual([first]);
    expect(claimSessionBatch(db, "default", new Set())).toBeUndefined();
  });

  it("stops the open task of a task that is over, and leaves the finished one as it is", () => {
    const add = (id: string, parentSessionKey: string) =>
      insertEvent(db, {
        source: "task",
        sourceId: id,
        sessionKey: `task:${id}`,
        payload: { type: "task", taskId: id, goal: id, parentSessionKey },
      });
    add("a", "main");
    add("b", "task:a");
    add("c", "task:b");
    db.run("UPDATE events SET status = 'done' WHERE source_id = 'b'");
    stopTask(db, { inboxId: "default", taskId: "a", by: "the operator" });
    const states = Object.fromEntries(listTasks(db, "default").map((task) => [task.id, task.state]));
    expect(states).toEqual({ a: "stopped", b: "done", c: "stopped" });
  });
});

describe("a receiver that cannot take a message now", () => {
  it("is tried for hours by a webhook delivery, and a refusal is not", async () => {
    let status = 503;
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status }) });
    try {
      const deliver = createWebhookDelivery(`http://127.0.0.1:${server.port}/`);
      expect(await failure(() => deliver(delivery(), signal()))).toBeInstanceOf(DeliveryUnreachable);
      status = 400;
      const refused = await failure(() => deliver(delivery(), signal()));
      expect(refused).toBeInstanceOf(DeliveryRejected);
      expect(refused).not.toBeInstanceOf(DeliveryUnreachable);
    } finally {
      await server.stop(true);
    }
  });

  it("is tried for hours by AgentMail and Discord too", async () => {
    const mail = createAgentMailConnector({
      db,
      config,
      apiKey: "k",
      inboxId: "agent@agentmail.to",
      fetchImpl: fetchOf(() => new Response("busy", { status: 503 })),
    });
    const external = delivery({
      channel: "external",
      meta: { external: { to: "ann@example.com", subject: "s", body: "hi" } },
    });
    expect(mail.accepts(external)).toBe(true);
    expect(await failure(() => mail.deliver(external, signal()))).toBeInstanceOf(DeliveryUnreachable);
    const { adapter } = discord({}, () => new Response("slow down", { status: 429 }));
    expect(await failure(() => adapter.deliver(delivery(), signal()))).toBeInstanceOf(DeliveryUnreachable);
  });
});

describe("the fixed command blocklist", () => {
  it.each([
    'git commit -m "Add graceful shutdown"',
    'cd app && git add -A && git commit -m "Say why sudo is refused"',
    "grep -rn reboot src",
    "cat docs/shutdown.md",
  ])("leaves %j to the policy", (command) => expect(hardlineViolation(command)).toBeUndefined());

  it.each([
    "shutdown -h now",
    "systemctl reboot",
    "cat a && sudo ls",
    "cat a; reboot",
    "cat a | sudo tee /etc/hosts",
    "git commit -m x\nreboot",
    'git commit -m "$(reboot)"',
    "git commit -m x & reboot",
    'grep "a && reboot',
    "bash -c 'reboot'",
    "git -c alias.x=!reboot x",
  ])("still refuses %j", (command) => expect(hardlineViolation(command)).toBeTruthy());
});

function discord(
  extra: Partial<DiscordOptions> = {},
  answer: (url: URL, init?: RequestInit) => Response = () => Response.json({ id: "1", url: "wss://fresh" }),
) {
  const posted: string[] = [];
  const adapter = createDiscordAdapter({
    db,
    config,
    token: "t",
    allowedUserIds: ["111"],
    defaultChannelId: "5",
    retryMs: 1,
    fetchImpl: fetchOf((url, init) => {
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (body !== null && typeof body === "object" && "content" in body) posted.push(String(body.content));
      return answer(url, init);
    }),
    ...extra,
  });
  return { adapter, posted };
}

/** A gateway whose sockets run `script` with their address once they are open. */
function gateway(script: (socket: FakeSocket, url: string) => void) {
  return class extends FakeSocket {
    constructor(url: string) {
      super();
      queueMicrotask(() => script(this, url));
    }
  };
}
class FakeSocket extends EventTarget {
  readonly sent: Array<{ op: number; d: Record<string, unknown> }> = [];
  say(packet: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(packet) }));
  }
  send(data: string): void {
    this.sent.push(JSON.parse(data));
  }
  private closed = false;
  close(): void {
    if (this.closed) return;
    this.closed = true;
    queueMicrotask(() => this.dispatchEvent(new Event("close")));
  }
}

describe("Discord", () => {
  it("asks for server messages when only DISCORD_ALLOWED_CHANNEL_IDS names a channel", async () => {
    const stop = new AbortController();
    const intents = new Promise<unknown>((resolve) => {
      const webSocketImpl = gateway((socket) => {
        socket.say({ op: 10, d: { heartbeat_interval: 60_000 } });
        resolve(socket.sent[0]?.d["intents"]);
      });
      const { defaultChannelId: _none, ...options } = { defaultChannelId: "", allowedChannelIds: ["7"], webSocketImpl };
      const adapter = createDiscordAdapter({
        db,
        config,
        token: "t",
        allowedUserIds: ["111"],
        fetchImpl: fetchOf(() => Response.json({ url: "wss://fresh" })),
        ...options,
      });
      void adapter.start(stop.signal);
    });
    expect(Number(await intents) & (1 << 9)).toBe(1 << 9);
    stop.abort();
  });

  it("starts a new session when the address for resuming stays dead, but not while the network is down", async () => {
    const stop = new AbortController();
    const seen: string[] = [];
    let apiCalls = 0;
    const { adapter } = discord(
      {
        webSocketImpl: gateway((socket, url) => {
          seen.push(url.replace("/?v=10&encoding=json", ""));
          if (url.startsWith("wss://resume")) return socket.close();
          socket.say({ op: 10, d: { heartbeat_interval: 60_000 } });
          if (seen.length > 1) return stop.abort();
          socket.say({ op: 0, t: "READY", s: 1, d: { session_id: "s", resume_gateway_url: "wss://resume" } });
          socket.close();
        }),
      },
      (url) => {
        if (!url.pathname.endsWith("/gateway/bot")) return Response.json([]);
        apiCalls++;
        return apiCalls === 2 ? new Response("down", { status: 503 }) : Response.json({ url: "wss://fresh" });
      },
    );
    await adapter.start(stop.signal);
    expect(seen).toEqual(["wss://fresh", "wss://resume", "wss://resume", "wss://resume", "wss://fresh"]);
    expect(apiCalls).toBe(3);
  });

  it("obeys !stop from a user over the rate limit", async () => {
    const { adapter } = discord({ rateLimitPerMinute: 1 });
    const say = (id: string, content: string) =>
      adapter.handleDispatch("MESSAGE_CREATE", { id, channel_id: "9", content, author: { id: "111" } });
    await say("1", "hello");
    await say("2", "hello again");
    await say("3", "!stop");
    expect(db.query<{ n: number }, []>("SELECT count(*) AS n FROM events").get()?.n).toBe(1);
    expect(whyBlocked(db, config)).toContain("paused");
  });

  it("says when it leaves out the end of a long text, and keeps an emoji whole", async () => {
    const { adapter, posted } = discord();
    await adapter.deliver(delivery({ body: `${"a".repeat(1989)}😀${"b".repeat(30_000)}` }), signal());
    expect(posted[0]).toBe("a".repeat(1989));
    expect(posted[1]?.startsWith("😀b")).toBe(true);
    expect(posted.at(-1)).toContain("more characters");
  });
});

describe("mail that AgentMail withholds", () => {
  it("is found behind many pages of ordinary mail, and what was checked is not read again", async () => {
    const at = (offset: number) => new Date(Date.now() + offset).toISOString();
    const pages = [1, 2, 3].map((page) => [{ message_id: `m${page}`, timestamp: at(0), labels: ["sent"] }]);
    const asked: string[] = [];
    const mail = () =>
      createAgentMailConnector({
        db,
        config,
        apiKey: "k",
        inboxId: "agent@agentmail.to",
        fetchImpl: fetchOf((url) => {
          if (url.searchParams.get("include_spam") !== "true") return Response.json({ messages: [] });
          const page = Number(url.searchParams.get("page_token") ?? 0);
          asked.push(url.searchParams.get("after") ?? "");
          return Response.json({
            messages: pages[page] ?? [],
            ...(page + 1 < pages.length ? { next_page_token: String(page + 1) } : {}),
          });
        }),
      });
    const notices = () => db.query<{ body: string }, []>("SELECT body FROM outbox").all();
    await mail().poll();
    db.run("UPDATE schema_meta SET value = ? WHERE key LIKE 'agentmail_start:%'", [at(-7 * 86_400_000)]);
    await mail().poll();
    expect(asked).toHaveLength(3);
    expect(notices()).toEqual([]);
    pages[2] = [{ message_id: "junk", timestamp: at(0), labels: ["spam"] }];
    await mail().poll();
    expect(Date.parse(asked[3] ?? "")).toBeGreaterThan(Date.now() - 2 * 3_600_000);
    expect(notices()[0]?.body).toContain("1 spam");
  });
});

describe("nightporter chat", () => {
  it("says once why nothing answers", async () => {
    insertEvent(db, { source: "operator", sourceId: "1", sessionKey: "cli", payload: {} });
    const reasons: string[] = [];
    const stop = new AbortController();
    const waiting = waitForReply(
      db,
      "cli",
      { outboxId: 0, eventId: 1 },
      {
        pollMs: 1,
        signal: stop.signal,
        blocked: () => whyBlocked(db, { ...config, maxRunsPerDay: 0 }),
        onBlocked: (reason) => reasons.push(reason),
      },
    ).catch(() => undefined);
    await Bun.sleep(30);
    stop.abort();
    await waiting;
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("MAX_RUNS_PER_DAY");
    expect(whyBlocked(db, config)).toBeUndefined();
    // Not empty, and still too little for the reserve that every run takes.
    fundAccount(db, {
      accountId: "inbox:default",
      amount: 1_930_000,
      idempotencyKey: "k",
      reason: "",
      actor: "operator",
    });
    expect(whyBlocked(db, { ...config, maxBudgetUsdPerRun: 2 })).toContain("$1.93 left, and each run reserves $2.00");
    expect(whyBlocked(db, { ...config, maxBudgetUsdPerRun: 1 })).toBeUndefined();
  });

  it("says when the agent is gone while a message waits", () => {
    expect(whyGone(config)).toContain("no longer running");
    db.run("INSERT INTO leases (inbox_id, owner, heartbeat_at, expires_at) VALUES ('default', 'w', '', ?)", [
      new Date(Date.now() + 30_000).toISOString(),
    ]);
    expect(whyGone(config)).toBeUndefined();
  });
});

describe("model providers", () => {
  it("shows why OpenAI refused instead of nothing", async () => {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        Response.json({
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: null, refusal: "No." } }],
        }),
    });
    try {
      const brain = createOpenAiBrain({ apiKey: "k", model: "m", baseUrl: `http://127.0.0.1:${server.port}/v1` });
      const output = await brain.complete({ messages: [{ role: "user", content: "x" }], tools: [] });
      expect(output).toMatchObject({ type: "message", content: "No." });
    } finally {
      await server.stop(true);
    }
  });

  it("says when an answer was cut off at the output limit", async () => {
    const client = {
      chat: {
        completions: {
          create: () =>
            Promise.resolve({
              id: "1",
              created: 0,
              model: "m",
              object: "chat.completion" as const,
              choices: [
                {
                  index: 0,
                  finish_reason: "length" as const,
                  logprobs: null,
                  message: { role: "assistant" as const, content: "Half an ans", refusal: null },
                },
              ],
            }),
        },
      },
    };
    const brain = createOpenAiBrain({ model: "m", client });
    const input = { messages: [{ role: "user" as const, content: "x" }], tools: [] };
    const say = async (purpose: "turn" | "compaction") =>
      (await tracedComplete(brain, input, { config, agent: "main", purpose })).output.content;
    expect(await say("turn")).toBe("Half an ans\n\n[This answer was cut off at the model's output limit.]");
    expect(await say("compaction")).toBe("Half an ans");
  });

  it("uses a ChatGPT token that is still good while its renewal fails, unless it was refused", async () => {
    const store = loadConfig({ dataDir: path.join(root, "plan"), workspaceDir: path.join(root, "workspace") });
    const tokens = { access: "good", refresh: "r", expiresAt: Date.now() + 60_000 };
    writeSealedFile(store, store.chatgptAuthPath, { hostId: "h", account: { clientId: "c", subject: "a" }, tokens });
    const down = fetchOf(() => new Response("down", { status: 503 }));
    const offline = fetchOf(() => Promise.reject(new Error("offline")));
    expect(await chatGptToken(store, down)).toBe("good");
    expect(await chatGptToken(store, offline)).toBe("good");
    expect(
      await failure(async () => {
        await chatGptToken(store, down, "good");
      }),
    ).toBeInstanceOf(Error);
  });
});

describe("MCP servers", () => {
  it("does not turn a cancelled question into an answer, or an untouched optional box into no", () => {
    const requestedSchema = {
      type: "object",
      properties: { must: { type: "boolean" }, may: { type: "boolean" } },
      required: ["must"],
    };
    const manual = { ask: { method: "elicitation/create", params: { message: "?", requestedSchema } } };
    expect(buildInputResponses(manual, { ask: { action: "cancel" } })).toEqual({ ask: { action: "cancel" } });
    expect(buildInputResponses(manual, { ask: {} })).toEqual({ ask: { action: "accept", content: { must: false } } });
  });

  it("may offer choices with names, and several at once", () => {
    const requestedSchema = {
      type: "object",
      properties: {
        size: { type: "string", oneOf: [{ const: "s", title: "Small" }] },
        old: { type: "string", enum: ["a"], enumNames: ["First"] },
        tags: { type: "array", items: { type: "string", enum: ["x", "y"] } },
        named: { type: "array", items: { anyOf: [{ const: "z", title: "Last" }] } },
      },
      required: ["tags"],
    };
    const manual = { ask: { method: "elicitation/create", params: { message: "?", requestedSchema } } };
    expect(viewsFor(manual)[0]?.fields).toMatchObject([
      { enumValues: ["s"], enumTitles: ["Small"] },
      { enumValues: ["a"], enumTitles: ["First"] },
      { enumValues: ["x", "y"], multiple: true },
      { enumValues: ["z"], enumTitles: ["Last"], multiple: true },
    ]);
    const answer = (ask: unknown) => buildInputResponses(manual, { ask });
    expect(answer({ size: "s", tags: ["y"], named: [] })).toEqual({
      ask: { action: "accept", content: { size: "s", tags: ["y"] } },
    });
    expect(() => answer({ tags: ["q"] })).toThrow("not allowed");
    expect(() => answer({ tags: [] })).toThrow("required");
  });

  it("may describe a field, fill it in and limit it, as text and without answering for the operator", () => {
    const requestedSchema = {
      type: "object",
      properties: {
        name: { type: "string", description: `<b>Who</b>\u202e${"x".repeat(900)}`, default: "Ada", minLength: 2 },
        seats: { type: "integer", minimum: 1, maximum: 8, default: 2, minLength: -1 },
        tags: { type: "array", items: { type: "string", enum: ["x", "y", "z"] }, maxItems: 2, default: ["x"] },
        mail: { type: "string", format: "email" },
        on: { type: "string", format: "date" },
        at: { type: "string", format: "date-time" },
        site: { type: "string", format: "uri" },
        other: { type: "string", format: "hostname" },
      },
      required: ["name"],
    };
    const ask = (properties: object) => ({
      ask: { method: "elicitation/create", params: { message: "?", requestedSchema: { type: "object", properties } } },
    });
    const manual = { ask: { method: "elicitation/create", params: { message: "?", requestedSchema } } };
    const [name, seats, tags, mail, , , , other] = viewsFor(manual)[0]?.fields ?? [];
    expect(name).toMatchObject({ default: "Ada", minLength: 2 });
    expect(name?.description).toStartWith("<b>Who</b>\\u202exxx");
    expect(name?.description).toHaveLength(500);
    expect(seats).toEqual({ name: "seats", type: "integer", required: false, default: 2, minimum: 1, maximum: 8 });
    expect(tags).toMatchObject({ default: ["x"], maxItems: 2 });
    expect(mail).toMatchObject({ format: "email" });
    expect(other).not.toHaveProperty("format");

    // A default is a suggestion on the form. Without the operator's own answer there is none.
    expect(() => buildInputResponses(manual, { ask: {} })).toThrow("name is required");
    const answer = (more: object) => buildInputResponses(manual, { ask: { name: "Bo", ...more } });
    expect(answer({})).toEqual({ ask: { action: "accept", content: { name: "Bo" } } });
    expect(() => answer({ tags: ["x", "y", "z"] })).toThrow("at most 2 chosen");
    for (const [field, bad, good] of [
      ["mail", "ada", "ada@example.com"],
      ["on", "2026-02-30", "2026-02-28"],
      ["at", "2026-02-28T09:30", "2026-02-28T09:30:00+11:00"],
      ["site", "example", "https://example.com"],
    ] as const) {
      expect(() => answer({ [field]: bad })).toThrow(`${field} must be a`);
      expect(answer({ [field]: good })).toMatchObject({ ask: { content: { [field]: good } } });
    }

    // One that would be refused, or that the form cannot show as it is, is not filled in.
    const defaults = viewsFor(
      ask({
        a: { type: "integer", maximum: 5, default: 9 },
        b: { type: "string", enum: ["x"], default: "q" },
        c: { type: "string", default: "two\nlines" },
        d: { type: "string", default: "pay\u200bload" },
        e: { type: "boolean", default: "true" },
        f: { type: "string", format: "date", default: "soon" },
        g: { type: "boolean", default: true },
        h: { type: "array", items: { type: "string" }, default: ["not shown"] },
      }),
    )[0]?.fields?.map((field) => field.default);
    expect(defaults).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, true, undefined]);
  });

  it("may be on this machine's IPv6 address", () => {
    expect(assertFetchableUrl("http://[::1]:8080/mcp").port).toBe("8080");
    expect(() => assertFetchableUrl("http://[::2]/mcp")).toThrow("https");
  });
});

describe("the webhook form", () => {
  it("stops showing a made secret once another one is in use", () => {
    const webhook: WebhookRow = {
      name: "shop",
      type: "hmac",
      enabled: true,
      events: [],
      header: "X-Signature",
      prefix: null,
      encoding: "hex",
      secretRef: "vault:webhook-shop",
      secretProblem: null,
      url: "https://agent.example/hooks/shop",
      lastEventAt: null,
    };
    const saved = { ok: true as const, webhook, secret: null };
    const made = madeSecret(null, { ...saved, secret: "s1" }, "make");
    expect(made).toEqual({ name: "shop", secret: "s1" });
    expect(madeSecret(made, saved, "keep")).toBe(made);
    expect(madeSecret(made, saved, "paste")).toBeNull();
  });
});

describe("what the agent reads", () => {
  it("keeps links without quotes, line breaks with attributes and hexadecimal characters", () => {
    expect(htmlToText('It&#x27;s<br class="x">a <a href=https://a.example/b>link</a>')).toBe(
      "It's\na link (https://a.example/b)",
    );
  });

  it("is told when a folder listing or an outline stops early", () => {
    mkdirSync(path.join(config.workspaceDir, "many"), { recursive: true });
    for (let i = 0; i < 503; i++) writeFileSync(path.join(config.workspaceDir, "many", `f${i}`), "");
    expect(listDirTool(config, "many")).toEndWith("\n[3 more entries]");
    const outline = outlineText("a.ts", "export function f() {}\n".repeat(600));
    expect(outline).toContain(" 500 declarations");
    expect(outline).toEndWith("[outline stopped at 500 entries]");
  });
});
