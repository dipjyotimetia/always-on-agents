import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { freemem, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { z } from "zod";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { runningInContainer } from "../src/core/hosts.js";
import { createIngressServer } from "../src/http/server.js";
import { freshTimestamp } from "../src/webhooks/verify.js";
import { nodeAllowed } from "../src/http/auth.js";
import { clientKey } from "../src/http/operator.js";
import { setPassword } from "../src/operator/sessions.js";
import { parseServeConfig, type TailnetIdentity, type TailscaleClient } from "../src/ops/tailscale.js";
import { assessExposure } from "../src/ops/exposure.js";
import { parseMeminfo, SystemMonitor } from "../src/ops/system.js";
import { createDiscordAdapter } from "../src/gateway/discord/adapter.js";
import { createDeferredCall, getDeferredCall } from "../src/permissions/defer.js";

const SECRET = "test-operator-secret-0123456789";
const HOOK = "hook-secret-0123456789";
let root: string;
let runtime: Runtime;

function config(extra: Partial<Config> = {}): Partial<Config> {
  return {
    dataDir: path.join(root, "data"),
    workspaceDir: path.join(root, "workspace"),
    brain: "mock",
    sandbox: "none",
    compactWithModel: false,
    browser: false,
    approvalSecret: SECRET,
    webhookSecret: HOOK,
    ...extra,
  };
}

const PEERS: Record<string, TailnetIdentity> = {
  "100.101.2.3": {
    login: "me@example.com",
    displayName: "Me",
    node: "laptop.tail1234.ts.net",
    nodeId: "nLaptop",
    tagged: false,
  },
  "100.101.2.6": {
    login: "me@example.com",
    displayName: "Me",
    node: "tablet.tail1234.ts.net",
    nodeId: "nTablet",
    tagged: false,
  },
};
const fakeTailscale: TailscaleClient = {
  async whois(address) {
    return PEERS[address];
  },
  async self() {
    return { nodeId: "self", dnsName: "atlas.tail1234.ts.net", ips: ["100.100.1.1"] };
  },
  async serve() {
    return {
      funnel: ["atlas.tail1234.ts.net:443"],
      web: ["atlas.tail1234.ts.net:443"],
      targets: ["http://127.0.0.1:8787"],
    };
  },
};

async function serve(overrides: Partial<Config> = {}, serveListener = false, tailscale?: TailscaleClient) {
  const server = createIngressServer({
    db: runtime.db,
    config: { ...runtime.config, ...overrides },
    serveListener,
    health: runtime.health,
    ...(tailscale ? { tailscale } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return {
    base: `http://127.0.0.1:${address.port}`,
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function signed(body: string, timestamp?: string): Record<string, string> {
  const material = timestamp === undefined ? body : `${timestamp}.${body}`;
  return {
    "content-type": "application/json",
    "x-signature": `sha256=${createHmac("sha256", HOOK).update(material).digest("hex")}`,
    ...(timestamp === undefined ? {} : { "x-timestamp": timestamp }),
  };
}

const now = () => String(Math.floor(Date.now() / 1000));

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-remote-"));
  mkdirSync(path.join(root, "data"), { recursive: true });
  runtime = createRuntime({ config: config() });
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

describe("bind checks", () => {
  it.skipIf(runningInContainer())("refuses a wildcard bind outside a container unless allowed", () => {
    expect(() => loadConfig({ ...config(), host: "0.0.0.0" })).toThrow(/every interface/);
    expect(loadConfig({ ...config(), host: "0.0.0.0", allowPublicBind: true }).host).toBe("0.0.0.0");
    expect(loadConfig({ ...config(), host: "0.0.0.0", dockerLoopback: true }).host).toBe("0.0.0.0");
  });

  it("validates the Discord settings", () => {
    expect(() => loadConfig({ ...config(), discordRateLimitPerMinute: 0 })).toThrow(/discordRateLimit/);
  });
});

describe("Tailscale device allow-list", () => {
  it("matches full names, short names and node ids", () => {
    const laptop = { node: "laptop.tail1234.ts.net", nodeId: "nLaptop" };
    expect(nodeAllowed({ tailscaleNodes: [] }, laptop)).toBe(true);
    expect(nodeAllowed({ tailscaleNodes: ["laptop"] }, laptop)).toBe(true);
    expect(nodeAllowed({ tailscaleNodes: ["laptop.tail1234.ts.net"] }, laptop)).toBe(true);
    expect(nodeAllowed({ tailscaleNodes: ["nlaptop"] }, laptop)).toBe(true);
    expect(nodeAllowed({ tailscaleNodes: ["phone"] }, laptop)).toBe(false);
    expect(nodeAllowed({ tailscaleNodes: [""] }, { node: "", nodeId: "" })).toBe(false);
  });

  it("admits only listed devices over the serve socket", async () => {
    const tailnet = {
      tailscaleUsers: ["me@example.com"],
      tailscaleNodes: ["laptop"],
      tailscaleHostname: "atlas.tail1234.ts.net",
      tailscaleServeSocket: "/run/nightporter/ui.sock",
    };
    const { base, close } = await serve(tailnet, true, fakeTailscale);
    try {
      const from = (ip: string) => ({
        host: "atlas.tail1234.ts.net",
        "tailscale-user-login": "me@example.com",
        "x-forwarded-for": ip,
      });
      expect((await fetch(`${base}/api/dashboard`, { headers: from("100.101.2.3") })).status).toBe(200);
      expect((await fetch(`${base}/api/dashboard`, { headers: from("100.101.2.6") })).status).toBe(401);
    } finally {
      await close();
    }
  });
});

describe("Tailscale Funnel", () => {
  const funnel = { host: "atlas.tail1234.ts.net", "tailscale-funnel-request": "?1", "x-forwarded-for": "203.0.113.9" };
  const tailnet = { tailscaleHostname: "atlas.tail1234.ts.net" };

  it("refuses everything that arrives through Funnel by default", async () => {
    const { base, close } = await serve(tailnet, true);
    try {
      for (const route of ["/health", "/ready", "/ui", "/api/whoami"]) {
        expect((await fetch(`${base}${route}`, { headers: funnel })).status).toBe(403);
      }
      const body = JSON.stringify({ sourceId: "f-1", payload: { text: "hi" } });
      const res = await fetch(`${base}/events`, {
        method: "POST",
        headers: { ...funnel, ...signed(body, now()) },
        body,
      });
      expect(res.status).toBe(403);
    } finally {
      await close();
    }
  });

  it("accepts only signed, timestamped events with ALLOW_FUNNEL_EVENTS", async () => {
    const { base, close } = await serve({ ...tailnet, allowFunnelEvents: true }, true);
    try {
      const body = JSON.stringify({ sourceId: "f-2", payload: { text: "hi" } });
      const ok = await fetch(`${base}/events`, {
        method: "POST",
        headers: { ...funnel, ...signed(body, now()) },
        body,
      });
      expect(ok.status).toBe(200);
      const untimed = await fetch(`${base}/events`, { method: "POST", headers: { ...funnel, ...signed(body) }, body });
      expect(untimed.status).toBe(401);
      const secretOnly = await fetch(`${base}/events`, {
        method: "POST",
        headers: { ...funnel, "content-type": "application/json", "x-approval-secret": SECRET },
        body,
      });
      expect(secretOnly.status).toBe(401);
      expect(
        (await fetch(`${base}/api/dashboard`, { headers: { ...funnel, "x-approval-secret": SECRET } })).status,
      ).toBe(403);
    } finally {
      await close();
    }
  });
});

describe("webhook replay window", () => {
  it("checks the timestamp when one is sent and can require it", async () => {
    const { base, close } = await serve();
    try {
      const body = JSON.stringify({ sourceId: "w-1", payload: { text: "hi" } });
      const post = (headers: Record<string, string>) => fetch(`${base}/events`, { method: "POST", headers, body });
      expect((await post(signed(body))).status).toBe(200);
      expect((await post(signed(body, now()))).status).toBe(200);
      const stale = String(Math.floor(Date.now() / 1000) - 3_600);
      expect((await post(signed(body, stale))).status).toBe(401);
      // A timestamp the signature does not cover is refused.
      expect((await post({ ...signed(body), "x-timestamp": now() })).status).toBe(401);
    } finally {
      await close();
    }
    const strict = await serve({ webhookRequireTimestamp: true });
    try {
      const body = JSON.stringify({ sourceId: "w-2", payload: { text: "hi" } });
      expect((await fetch(`${strict.base}/events`, { method: "POST", headers: signed(body), body })).status).toBe(401);
      expect(
        (await fetch(`${strict.base}/events`, { method: "POST", headers: signed(body, now()), body })).status,
      ).toBe(200);
    } finally {
      await strict.close();
    }
  });

  it("allows five minutes of clock skew", () => {
    const at = 1_800_000_000_000;
    expect(freshTimestamp("1800000000", at)).toBe(true);
    expect(freshTimestamp("1800000299", at)).toBe(true);
    expect(freshTimestamp("1799999600", at)).toBe(false);
    expect(freshTimestamp("18e8", at)).toBe(false);
  });
});

describe("readiness detail", () => {
  it("shows loop detail on loopback and only ok to tailnet callers", async () => {
    const local = await serve();
    try {
      const body = z
        .object({ ok: z.boolean(), checks: z.record(z.string(), z.unknown()) })
        .parse(await (await fetch(`${local.base}/ready`)).json());
      expect(body.checks["database"]).toBeDefined();
    } finally {
      await local.close();
    }
    const tailnet = await serve({ tailscaleHostname: "atlas.tail1234.ts.net" }, true);
    try {
      const res = await fetch(`${tailnet.base}/ready`, { headers: { host: "atlas.tail1234.ts.net" } });
      expect(Object.keys(z.record(z.string(), z.unknown()).parse(await res.json()))).toEqual(["ok"]);
    } finally {
      await tailnet.close();
    }
  });
});

describe("webhook inbox", () => {
  it("refuses an inbox no worker reads instead of storing the event for nobody", async () => {
    const { base, close } = await serve({ webhookSecret: HOOK });
    try {
      const post = (body: string) => fetch(`${base}/events`, { method: "POST", headers: signed(body), body });
      expect(
        (await post(JSON.stringify({ source: "hook", sourceId: "a", inboxId: "other", payload: {} }))).status,
      ).toBe(400);
      expect((await post(JSON.stringify({ source: "hook", sourceId: "b", inboxId: "default", payload: {} }))).ok).toBe(
        true,
      );
      expect(runtime.db.query("SELECT source_id FROM events").all()).toEqual([{ source_id: "b" }]);
    } finally {
      await close();
    }
  });
});

describe("behind a reverse proxy", () => {
  const PASSWORD = "a long enough test password";
  const signIn = (base: string, extra: Record<string, string> = {}) =>
    new Promise<{ status: number; cookie: string }>((resolve, reject) => {
      const body = JSON.stringify({ password: PASSWORD });
      const req = httpRequest(
        `${base}/api/auth/login`,
        {
          method: "POST",
          headers: {
            host: "agent.example.com",
            origin: "https://agent.example.com",
            "content-type": "application/json",
            "x-nightporter-csrf": "1",
            "content-length": String(body.length),
            "x-forwarded-proto": "https",
            "x-forwarded-for": "203.0.113.9",
            ...extra,
          },
        },
        (res) => {
          res.resume();
          resolve({ status: res.statusCode ?? 0, cookie: String(res.headers["set-cookie"] ?? "") });
        },
      );
      req.on("error", reject);
      req.end(body);
    });

  it("signs in with a secure cookie, only through a trusted proxy over HTTPS", async () => {
    await setPassword(runtime.db, runtime.config, "setup", PASSWORD);
    const proxied = await serve({ trustedProxies: ["127.0.0.1"], publicOrigin: "https://agent.example.com" });
    try {
      const good = await signIn(proxied.base);
      expect(good.status).toBe(200);
      expect(good.cookie).toContain("Secure");
      expect((await signIn(proxied.base, { "x-forwarded-proto": "http" })).status).toBeGreaterThanOrEqual(400);
    } finally {
      await proxied.close();
    }
    const untrusted = await serve({ trustedProxies: ["10.0.0.1"], publicOrigin: "https://agent.example.com" });
    try {
      expect((await signIn(untrusted.base)).status).toBeGreaterThanOrEqual(400);
    } finally {
      await untrusted.close();
    }
  });
});

describe("rate-limit keys", () => {
  const req = (headers: Record<string, string>, remoteAddress?: string) => ({ headers, socket: { remoteAddress } });

  it("names the tailnet device behind the serve socket", () => {
    const settings = loadConfig(config());
    expect(
      clientKey({ config: settings, serveListener: true }, req({ "x-forwarded-for": "1.2.3.4, 100.101.2.3" })),
    ).toBe("tailnet:100.101.2.3");
    expect(
      clientKey(
        { config: settings, serveListener: true },
        req({ "x-forwarded-for": "203.0.113.9", "tailscale-funnel-request": "?1" }),
      ),
    ).toBe("funnel:203.0.113.9");
    expect(clientKey({ config: settings, serveListener: true }, req({ "x-forwarded-for": "203.0.113.9" }))).toBe(
      "serve",
    );
    expect(
      clientKey({ config: settings, serveListener: false }, req({ "x-forwarded-for": "100.101.2.3" }, "127.0.0.1")),
    ).toBe("127.0.0.1");
  });
});

describe("exposure check", () => {
  const ids = (cfg: Partial<Config>, context: Parameters<typeof assessExposure>[1] = {}) =>
    assessExposure(loadConfig({ ...config(), ...cfg }), context).findings.map((item) => `${item.severity}:${item.id}`);

  it("is quiet for the recommended loopback setup", () => {
    const report = assessExposure(loadConfig({ ...config(), webhookRequireTimestamp: true }), { runningAsRoot: false });
    expect(report.posture).toBe("ok");
    expect(report.listeners).toEqual([{ kind: "tcp", address: "127.0.0.1:8787", scope: "local" }]);
  });

  it("flags public binds, LAN binds, Funnel, open email, Discord approvals and root", () => {
    expect(ids({ host: "0.0.0.0", allowPublicBind: true })).toContain("high:bind.public");
    expect(ids({ host: "0.0.0.0", dockerLoopback: true })).toContain("info:bind.docker");
    expect(ids({ host: "192.168.1.20" })).toContain("warn:bind.lan");
    expect(ids({ host: "100.100.1.1" })).toContain("info:bind.tailnet");
    expect(ids({}, { tailscale: { reachable: true, serve: { funnel: ["a:443"], web: [], targets: [] } } })).toContain(
      "high:tailscale.funnel",
    );
    expect(
      ids(
        { allowFunnelEvents: true },
        { tailscale: { reachable: true, serve: { funnel: ["a:443"], web: [], targets: [] } } },
      ),
    ).toContain("warn:tailscale.funnel");
    expect(ids({ agentmailApiKey: "k", agentmailInboxId: "a@agentmail.to" })).toContain("warn:email.senders");
    expect(ids({ discordBotToken: "t", discordAllowedUserIds: ["1"] })).toContain("warn:discord.approvals");
    expect(ids({ discordBotToken: "t", discordAllowedUserIds: ["1"], discordApprovals: "deny-only" })).not.toContain(
      "warn:discord.approvals",
    );
    expect(ids({}, { runningAsRoot: true })).toContain("high:process.root");
    expect(ids({ tailscaleUsers: ["me@example.com"] })).toEqual(
      expect.arrayContaining(["warn:tailscale.serve_socket", "info:tailscale.devices"]),
    );
    const socket = { tailscaleUsers: ["me@example.com"], tailscaleServeSocket: "/run/nightporter/ui.sock" };
    const served = (target: string) => ({
      tailscale: { reachable: true, serve: { funnel: [], web: [], targets: [target] } },
    });
    expect(ids(socket, served("http://127.0.0.1:8787"))).toEqual(
      expect.arrayContaining(["warn:tailscale.serve_target", "warn:tailscale.hostname"]),
    );
    const right = ids({ ...socket, tailscaleHostname: "auto" }, served("unix:/run/nightporter/ui.sock"));
    expect(right.filter((id) => id.startsWith("warn:tailscale"))).toEqual([]);
    const report = assessExposure(loadConfig({ ...config(), host: "0.0.0.0", allowPublicBind: true }));
    expect(report.posture).toBe("exposed");
    expect(report.findings[0]?.severity).toBe("high");
  });

  it("reads Funnel and proxy targets from the serve config", () => {
    const parsed = parseServeConfig({
      TCP: { "443": { HTTPS: true } },
      Web: { "atlas.ts.net:443": { Handlers: { "/": { Proxy: "http://127.0.0.1:8787" } } } },
      AllowFunnel: { "atlas.ts.net:443": true, "atlas.ts.net:8443": false },
    });
    expect(parsed).toEqual({
      funnel: ["atlas.ts.net:443"],
      web: ["atlas.ts.net:443"],
      targets: ["http://127.0.0.1:8787"],
    });
    // `tailscale funnel` without --bg, a Tailscale Service, and a TCP forward.
    expect(
      parseServeConfig({
        Foreground: {
          session1: {
            AllowFunnel: { "atlas.ts.net:8443": true },
            Web: { "atlas.ts.net:8443": { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } },
          },
        },
        Services: {
          "svc:agent": { Web: { "agent.ts.net:443": { Handlers: { "/": { Proxy: "unix:/run/a.sock" } } } } },
        },
        TCP: { "2222": { TCPForward: "127.0.0.1:22" } },
      }),
    ).toEqual({
      funnel: ["atlas.ts.net:8443"],
      web: ["agent.ts.net:443", "atlas.ts.net:8443"],
      targets: ["127.0.0.1:22", "http://127.0.0.1:3000", "unix:/run/a.sock"],
    });
    expect(parseServeConfig(null)).toEqual({ funnel: [], web: [], targets: [] });
  });
});

describe("system status", () => {
  it("is operator-only and reports host, process, storage and posture", async () => {
    const { base, close } = await serve({}, false, fakeTailscale);
    try {
      expect((await fetch(`${base}/api/system`)).status).toBe(401);
      const res = await fetch(`${base}/api/system`, { headers: { "x-approval-secret": SECRET } });
      expect(res.status).toBe(200);
      const body = z
        .object({
          host: z.object({
            cpuCount: z.number().positive(),
            memory: z.object({ totalBytes: z.number().positive() }),
            loadAverage: z.array(z.number()).length(3),
          }),
          process: z.object({ pid: z.number(), rssBytes: z.number().positive(), appVersion: z.string() }),
          storage: z.array(z.object({ label: z.string(), totalBytes: z.number() })),
          database: z.object({ bytes: z.number() }),
          loops: z.array(z.object({ name: z.string(), ok: z.boolean() })),
          queue: z.object({ stopped: z.boolean(), activeRuns: z.number() }),
          exposure: z.object({ posture: z.string(), tailscale: z.object({ funnel: z.array(z.string()).nullable() }) }),
        })
        .parse(await res.json());
      expect(body.process.pid).toBe(process.pid);
      expect(body.storage[0]?.label).toBe("data");
      expect(body.loops.map((loop) => loop.name)).toContain("database");
      expect(body.exposure.tailscale.funnel).toEqual(["atlas.tail1234.ts.net:443"]);
      expect(body.exposure.posture).toBe("exposed");
      const security = await fetch(`${base}/api/security`, { headers: { "x-approval-secret": SECRET } });
      expect(security.status).toBe(200);
    } finally {
      await close();
    }
  });

  it("measures CPU as a share between samples", async () => {
    const monitor = new SystemMonitor();
    try {
      const host = monitor.host();
      expect(host.cpuPercent).toBeGreaterThanOrEqual(0);
      expect(host.cpuPercent).toBeLessThanOrEqual(100);
      const proc = monitor.process();
      expect(proc.cpuPercent).toBeGreaterThanOrEqual(0);
    } finally {
      monitor.close();
    }
  });

  // GitHub's Macs have most of their memory in caches, which are not in use.
  it.if(process.platform === "darwin")("counts the caches of macOS as available memory", () => {
    const monitor = new SystemMonitor();
    try {
      const { memory } = monitor.host();
      expect(memory.availableBytes).toBeGreaterThan(freemem());
      expect(memory.availableBytes).toBeLessThanOrEqual(memory.totalBytes);
    } finally {
      monitor.close();
    }
  });

  it("parses /proc/meminfo", () => {
    expect(parseMeminfo("MemTotal: 100 kB\nMemAvailable:  40 kB\nSwapTotal: 8 kB\nSwapFree: 2 kB\n")).toEqual({
      available: 40 * 1024,
      swapTotal: 8 * 1024,
      swapFree: 2 * 1024,
    });
    expect(parseMeminfo("")).toEqual({});
  });
});

describe("Discord limits", () => {
  type Sent = { route: string; body: Record<string, unknown> };
  function adapter(extra: Partial<Parameters<typeof createDiscordAdapter>[0]> = {}) {
    const sent: Sent[] = [];
    const impl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const route = String(url).replace(/^https:\/\/discord\.com\/api\/v10/, "");
      const body = z.record(z.string(), z.unknown()).parse(JSON.parse(String(init?.body ?? "{}")));
      sent.push({ route, body });
      if (route.endsWith("/users/@me/channels")) return Response.json({ id: "dm-1" });
      return Response.json({ id: "m" });
    };
    const discord = createDiscordAdapter({
      db: runtime.db,
      config: runtime.config,
      token: "t",
      allowedUserIds: ["111"],
      fetchImpl: Object.assign(impl, { preconnect: fetch.preconnect }),
      ...extra,
    });
    return { discord, sent };
  }
  const events = () =>
    runtime.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM events WHERE source = 'chat'").get()?.n ?? 0;
  const message = (id: string, channel: string, guild?: string) => ({
    id,
    channel_id: channel,
    content: "hello",
    author: { id: "111", username: "me" },
    ...(guild ? { guild_id: guild } : {}),
  });

  it("listens in DMs and listed guild channels only", async () => {
    const { discord } = adapter({ defaultChannelId: "222", allowedChannelIds: ["333"] });
    await discord.handleDispatch("MESSAGE_CREATE", message("1", "dm-9"));
    await discord.handleDispatch("MESSAGE_CREATE", message("2", "222", "g"));
    await discord.handleDispatch("MESSAGE_CREATE", message("3", "333", "g"));
    await discord.handleDispatch("MESSAGE_CREATE", message("4", "444", "g"));
    expect(events()).toBe(3);
  });

  it("drops messages past the per-user rate limit", async () => {
    const { discord } = adapter({ rateLimitPerMinute: 2 });
    for (const id of ["1", "2", "3", "4"]) await discord.handleDispatch("MESSAGE_CREATE", message(id, "dm-9"));
    expect(events()).toBe(2);
  });

  it("offers only Deny in deny-only mode and refuses stale Approve buttons", async () => {
    const { discord, sent } = adapter({ approvals: "deny-only" });
    const deferred = createDeferredCall(runtime.db, {
      sessionKey: "s",
      toolName: "run_command",
      args: { command: "ls" },
    });
    await discord.deliver(
      {
        id: 1,
        inboxId: "default",
        channel: "approval",
        body: "Approve run_command?",
        meta: { deferredId: deferred.id },
        idempotencyKey: "k",
      },
      new AbortController().signal,
    );
    const posted = sent.find((item) => item.route.endsWith("/messages"));
    expect(JSON.stringify(posted?.body["components"])).not.toContain("Approve");
    expect(JSON.stringify(posted?.body["components"])).toContain("Deny");
    await discord.handleDispatch("INTERACTION_CREATE", {
      id: "i1",
      token: "tok",
      type: 3,
      data: { custom_id: `a:${deferred.id}` },
      user: { id: "111" },
    });
    expect(getDeferredCall(runtime.db, deferred.id)?.status).toBe("pending");
    await discord.handleDispatch("INTERACTION_CREATE", {
      id: "i2",
      token: "tok",
      type: 3,
      data: { custom_id: `d:${deferred.id}` },
      user: { id: "111" },
    });
    expect(getDeferredCall(runtime.db, deferred.id)?.status).toBe("denied");
  });
});
