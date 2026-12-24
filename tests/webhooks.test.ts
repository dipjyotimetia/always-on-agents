import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import type { Config } from "../src/core/config.js";
import { createIngressServer } from "../src/http/server.js";
import { setPassword } from "../src/operator/sessions.js";
import { saveRoutine } from "../src/timers/routines.js";
import { listVault, putVault, revealVault } from "../src/vault/store.js";
import { loadWebhooks, parseWebhook, writeWebhook } from "../src/webhooks/config.js";
import { listWebhooks, removeWebhook, saveWebhook } from "../src/webhooks/manage.js";
import { readWebhook, verifyWebhook, wantsEvent } from "../src/webhooks/verify.js";
import type { TailscaleClient } from "../src/ops/tailscale.js";

const SECRET = "a webhook secret 0123456789";
const STANDARD = `whsec_${Buffer.from("standard-webhooks-key-24b").toString("base64")}`;
let root: string;
let runtime: Runtime;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-hooks-"));
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      browser: false,
      approvalSecret: "test-operator-secret-0123456789",
    },
  });
  putVault(runtime.db, runtime.config, { name: "hook", kind: "secret", label: "test", secret: SECRET });
  putVault(runtime.db, runtime.config, { name: "standard", kind: "secret", label: "test", secret: STANDARD });
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

async function serve(overrides: Partial<Config> = {}, serveListener = false, tailscale?: TailscaleClient) {
  const server = createIngressServer({
    db: runtime.db,
    config: { ...runtime.config, ...overrides },
    secrets: runtime.secrets,
    serveListener,
    ...(tailscale ? { tailscale } : {}),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  const { port } = address;
  return {
    /** node:http, because fetch does not let a test choose Host. */
    post: (route: string, body: string, headers: Record<string, string> = {}) =>
      new Promise<{ status: number; body: Record<string, unknown>; retryAfter?: string }>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: route,
            method: "POST",
            headers: { "content-type": "application/json", ...headers },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () =>
              resolve({
                status: res.statusCode ?? 0,
                body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
                ...(res.headers["retry-after"] ? { retryAfter: res.headers["retry-after"] } : {}),
              }),
            );
          },
        );
        req.on("error", reject);
        req.end(body);
      }),
    close: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const mac = (key: string | Buffer, text: string, encoding: "hex" | "base64" = "hex") =>
  createHmac("sha256", key).update(text).digest(encoding);
const now = () => String(Math.floor(Date.now() / 1000));
const configure = (name: string, entry: Record<string, unknown>) =>
  writeWebhook(runtime.config.webhooksConfigPath, name, entry);
const stored = () =>
  runtime.db
    .query<{ source: string; source_id: string; payload: string; routine: string | null }, []>(
      "SELECT source, source_id, payload, routine FROM events ORDER BY id",
    )
    .all();

describe("managing webhooks", () => {
  const save = (input: Partial<Parameters<typeof saveWebhook>[1]> = {}) =>
    saveWebhook(runtime, { name: "github", type: "github", events: [], ...input });
  const sealed = () => revealVault(runtime.db, runtime.config, "webhook-github");

  it("makes a secret once, and keeps it through edits", async () => {
    const { secret } = save({ create: true });
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(sealed()).toBe(secret ?? "");
    expect(save({ events: ["issues.opened", " "], enabled: false })).toEqual({ secret: null });
    expect(sealed()).toBe(secret ?? "");
    const { webhooks, problems } = await listWebhooks(runtime);
    expect(problems).toEqual([]);
    expect(webhooks).toEqual([
      {
        name: "github",
        type: "github",
        enabled: false,
        events: ["issues.opened"],
        header: null,
        prefix: null,
        encoding: null,
        secretRef: "vault:webhook-github",
        secretProblem: null,
        url: `http://${runtime.config.host}:${runtime.config.port}/hooks/github`,
        lastEventAt: null,
      },
    ]);
  });

  it("refuses to replace one by adding, a service's own secret left out, and settings that do not fit", () => {
    save();
    expect(() => save({ create: true })).toThrow(/already a webhook/);
    expect(() => save({ name: "stripe", type: "stripe" })).toThrow(/shows you the signing secret/);
    expect(() => save({ name: "shop", type: "hmac" })).toThrow(/needs the header/);
    expect(() => save({ name: "email" })).toThrow(/reserved/);
    expect(() => save({ secret: "a", secretRef: "env:B" })).toThrow(/not both/);
    expect(() => save({ secret: "  " })).toThrow(/empty/);
    // Nothing is sealed for a webhook that was refused.
    expect(
      listVault(runtime.db)
        .map((row) => row.name)
        .filter((name) => name.startsWith("webhook-")),
    ).toEqual(["webhook-github"]);
  });

  it("retires its own secret when it is removed or kept elsewhere, and no other", async () => {
    const status = (name: string) => listVault(runtime.db).find((row) => row.name === name)?.status;
    save();
    save({ secretRef: "vault:hook" });
    expect(status("webhook-github")).toBe("retired");
    removeWebhook(runtime, "github");
    expect(status("hook")).toBe("active");
    expect(() => removeWebhook(runtime, "github")).toThrow(/no webhook/);
    save({ secretRef: "env:NOT_SET_ANYWHERE" });
    save({ name: "lost", secretRef: "vault:nowhere" });
    save({ name: "one", secretRef: "op://a/b/c" });
    const { webhooks } = await listWebhooks(runtime, { onePassword: false });
    expect(webhooks.map((row) => row.secretProblem)).toEqual([
      "NOT_SET_ANYWHERE is not set in the agent's environment",
      "vault:nowhere is not in the vault",
      "1Password is not set up, so this secret cannot be read",
    ]);
  });

  it("removes an entry with a mistake", () => {
    writeFileSync(runtime.config.webhooksConfigPath, JSON.stringify({ webhooks: { bad: { type: "nope" } } }));
    expect(loadWebhooks(runtime.config.webhooksConfigPath).problems).toHaveLength(1);
    removeWebhook(runtime, "bad");
    expect(loadWebhooks(runtime.config.webhooksConfigPath).problems).toEqual([]);
  });
});

describe("webhook signatures", () => {
  const check = (entry: Record<string, unknown>, secret: string, headers: Record<string, string>, body: string) =>
    verifyWebhook(parseWebhook("test", { secret: "vault:hook", ...entry }), secret, {
      headers,
      raw: Buffer.from(body),
    });

  it("accepts GitHub's published example", () => {
    const signature = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    const secret = "It's a Secret to Everybody";
    expect(check({ type: "github" }, secret, { "x-hub-signature-256": signature }, "Hello, World!")).toBe(true);
    expect(check({ type: "github" }, secret, { "x-hub-signature-256": signature }, "Hello, World")).toBe(false);
    expect(check({ type: "github" }, secret, {}, "Hello, World!")).toBe(false);
    expect(check({ type: "github" }, "", { "x-hub-signature-256": `sha256=${mac("", "x")}` }, "x")).toBe(false);
  });

  const body = '{"a":1}';
  const stale = String(Number(now()) - 3_600);
  const standardHeaders = (t: string) => ({
    "webhook-id": "msg_1",
    "webhook-timestamp": t,
    "webhook-signature": `v1,bm90IHRoaXM= v1,${mac(Buffer.from("standard-webhooks-key-24b"), `msg_1.${t}.${body}`, "base64")}`,
  });
  const svixHeaders = (t: string) =>
    Object.fromEntries(
      Object.entries(standardHeaders(t)).map(([name, value]) => [name.replace("webhook", "svix"), value]),
    );
  const cases: [string, Record<string, unknown>, string, (t: string) => Record<string, string>, timed: boolean][] = [
    ["GitLab secret token", { type: "gitlab" }, SECRET, () => ({ "x-gitlab-token": SECRET }), false],
    ["GitLab signing token", { type: "gitlab" }, STANDARD, standardHeaders, true],
    ["Standard Webhooks", { type: "standard" }, STANDARD, standardHeaders, true],
    ["Svix, with its own header names", { type: "standard" }, STANDARD, svixHeaders, true],
    [
      "Stripe, with an old secret's signature first",
      { type: "stripe" },
      SECRET,
      (t) => ({
        "stripe-signature": `t=${t},v1=${mac("old", `${t}.${body}`)},v1=${mac(SECRET, `${t}.${body}`)},v0=x,payload=1234`,
      }),
      true,
    ],
    [
      "Slack",
      { type: "slack" },
      SECRET,
      (t) => ({ "x-slack-request-timestamp": t, "x-slack-signature": `v0=${mac(SECRET, `v0:${t}:${body}`)}` }),
      true,
    ],
    ["Linear", { type: "linear" }, SECRET, () => ({ "linear-signature": mac(SECRET, body) }), false],
    ["Sentry", { type: "sentry" }, SECRET, () => ({ "sentry-hook-signature": mac(SECRET, body) }), false],
    [
      "generic HMAC",
      { type: "hmac", header: "X-Shopify-Hmac-SHA256", encoding: "base64" },
      SECRET,
      () => ({ "x-shopify-hmac-sha256": mac(SECRET, body, "base64") }),
      false,
    ],
    [
      "generic token",
      { type: "token", header: "Authorization" },
      SECRET,
      () => ({ authorization: `Bearer ${SECRET}` }),
      false,
    ],
  ];
  for (const [name, entry, secret, headers, timed] of cases) {
    it(`checks ${name}`, () => {
      expect(check(entry, secret, headers(now()), body)).toBe(true);
      expect(
        check(
          entry,
          entry["type"] === "standard" || secret === STANDARD
            ? `whsec_${Buffer.from("another").toString("base64")}`
            : "another",
          headers(now()),
          body,
        ),
      ).toBe(false);
      expect(check(entry, secret, {}, body)).toBe(false);
      if (entry["type"] !== "token" && !(entry["type"] === "gitlab" && secret === SECRET)) {
        expect(check(entry, secret, headers(now()), `${body} `)).toBe(false);
      }
      if (timed) expect(check(entry, secret, headers(stale), body)).toBe(false);
    });
  }

  it("keeps the signed id of a Svix delivery, which repeats it when it tries again", () => {
    const hook = parseWebhook("test", { type: "standard", secret: "vault:hook" });
    const request = { headers: svixHeaders(now()), raw: Buffer.from(body) };
    expect(readWebhook(hook, request, { type: "user.created" })).toMatchObject({
      event: { id: "msg_1", event: "user.created" },
    });
  });

  it("ignores Stripe's test scheme", () => {
    const t = now();
    expect(
      check({ type: "stripe" }, SECRET, { "stripe-signature": `t=${t},v0=${mac(SECRET, `${t}.${body}`)}` }, body),
    ).toBe(false);
  });

  it("refuses an old Linear delivery", () => {
    const hook = parseWebhook("linear", { type: "linear", secret: "vault:hook" });
    const read = (webhookTimestamp: number) =>
      readWebhook(hook, { headers: {}, raw: Buffer.from("x") }, { type: "Issue", action: "create", webhookTimestamp });
    expect(read(Date.now())).toMatchObject({ event: { event: "Issue.create" } });
    expect(read(Date.now() - 3_600_000)).toEqual({ refuse: "stale or missing webhookTimestamp" });
  });

  it("matches event names whole or by their first part", () => {
    const hook = parseWebhook("github", {
      type: "github",
      secret: "vault:hook",
      events: ["issues.opened", "pull_request"],
    });
    expect(
      [
        "issues.opened",
        "pull_request.closed",
        "pull_request",
        "issues.closed",
        "pull_request_review.submitted",
        null,
      ].map((event) => wantsEvent(hook, event)),
    ).toEqual([true, true, true, false, false, false]);
  });
});

describe("webhooks.json", () => {
  it("keeps good entries when others are wrong", () => {
    writeFileSync(
      runtime.config.webhooksConfigPath,
      JSON.stringify({
        webhooks: {
          github: { type: "github", secret: "vault:hook" },
          email: { type: "github", secret: "vault:hook" },
          plain: { type: "github", secret: "hunter2-plain-value" },
          shop: { type: "hmac", secret: "vault:hook" },
        },
      }),
    );
    const { webhooks, problems } = loadWebhooks(runtime.config.webhooksConfigPath);
    expect([...webhooks.keys()]).toEqual(["github"]);
    expect(problems.join("\n")).toMatch(
      /email is reserved[\s\S]*plain: secret: must be a reference[\s\S]*shop: header/,
    );
    expect(problems.join("\n")).not.toContain("hunter2-plain-value");
    writeFileSync(runtime.config.webhooksConfigPath, "{");
    expect(loadWebhooks(runtime.config.webhooksConfigPath).problems).toHaveLength(1);
    expect(() => configure("github", { type: "github", secret: "vault:hook" })).toThrow();
    expect(readFileSync(runtime.config.webhooksConfigPath, "utf8")).toBe("{");
  });

  it("is written for the owner alone and matches the example", () => {
    configure("github", { type: "github", secret: "vault:hook" });
    configure("stripe", { type: "stripe", secret: "vault:hook" });
    configure("github", { type: "github", secret: "vault:standard" });
    expect(statSync(runtime.config.webhooksConfigPath).mode & 0o777).toBe(0o600);
    expect(loadWebhooks(runtime.config.webhooksConfigPath).webhooks.get("github")?.secret).toBe("vault:standard");
    writeWebhook(runtime.config.webhooksConfigPath, "github", undefined);
    expect([...loadWebhooks(runtime.config.webhooksConfigPath).webhooks.keys()]).toEqual(["stripe"]);
    expect(loadWebhooks(path.join(import.meta.dir, "..", "examples", "webhooks.json")).problems).toEqual([]);
  });
});

describe("POST /hooks/<name>", () => {
  const github = (body: string, event = "issues") => ({
    "x-github-event": event,
    "x-github-delivery": crypto.randomUUID(),
    "x-hub-signature-256": `sha256=${mac(SECRET, body)}`,
  });
  const issue = JSON.stringify({
    action: "opened",
    issue: {
      title: "It broke",
      url: "https://api.github.com/x",
      html_url: "https://github.com/a/b/issues/1",
      labels_url: "x",
      user: { login: "sam", avatar_url: "x" },
    },
  });

  it("stores a verified event once, under the webhook's name, and starts its routine", async () => {
    configure("github", { type: "github", secret: "vault:hook", events: ["issues.opened"] });
    saveRoutine(runtime.db, {
      name: "triage",
      instruction: "Triage it",
      trigger: {
        source: "github",
        where: [{ field: "data.issue.title", op: "contains", value: "broke" }],
        maxPerHour: 6,
      },
    });
    const { post, close } = await serve();
    try {
      expect((await post("/hooks/github", issue, github(issue))).body).toMatchObject({ ok: true, inserted: true });
      // A captured request with another delivery id is still the same event.
      expect((await post("/hooks/github", issue, github(issue))).body).toMatchObject({ ok: true, inserted: false });
      const [event, ...rest] = stored();
      expect(rest).toEqual([]);
      expect(event).toMatchObject({ source: "github", routine: "triage" });
      expect(JSON.parse(event?.payload ?? "")).toEqual({
        type: "webhook",
        webhook: "github",
        event: "issues.opened",
        data: {
          action: "opened",
          issue: { title: "It broke", html_url: "https://github.com/a/b/issues/1", user: { login: "sam" } },
        },
      });
    } finally {
      await close();
    }
  });

  it("says when to try again after too many requests", async () => {
    configure("github", { type: "github", secret: "vault:hook" });
    const { post, close } = await serve({ rateLimitPerMinute: 0 });
    try {
      // The first one in a minute always counts as allowed, and the limit is the same for both addresses.
      await post("/hooks/github", issue, github(issue));
      for (const route of ["/hooks/github", "/events"]) {
        const { status, retryAfter } = await post(route, issue, github(issue));
        expect(status).toBe(429);
        expect(Number(retryAfter)).toBeGreaterThan(0);
        expect(Number(retryAfter)).toBeLessThanOrEqual(60);
      }
    } finally {
      await close();
    }
  });

  it("takes a service's own kind of JSON, and form data nowhere", async () => {
    configure("grid", { type: "token", header: "x-token", secret: "vault:hook" });
    const { post, close } = await serve();
    const send = (route: string, type: string) => post(route, "{}", { "content-type": type, "x-token": SECRET });
    try {
      expect((await send("/hooks/grid", "application/cloudevents+json; charset=utf-8")).status).toBe(200);
      for (const type of ["text/plain", "application/x-www-form-urlencoded", "text/x+json", "application/+json"])
        expect((await send("/hooks/grid", type)).status).toBe(415);
      expect((await send("/events/approval", "application/cloudevents+json")).status).toBe(415);
    } finally {
      await close();
    }
  });

  it("answers setup checks and unwanted events without storing anything", async () => {
    configure("github", { type: "github", secret: "vault:hook", events: ["issues.opened"] });
    configure("slack", { type: "slack", secret: "vault:hook" });
    const { post, close } = await serve();
    try {
      expect(await post("/hooks/github", "{}", github("{}", "ping"))).toEqual({ status: 200, body: { pong: true } });
      expect(await post("/hooks/github", "{}", github("{}", "push"))).toEqual({
        status: 200,
        body: { ok: true, ignored: "push" },
      });
      const challenge = JSON.stringify({ type: "url_verification", challenge: "abc", token: "t" });
      const t = now();
      expect(
        await post("/hooks/slack", challenge, {
          "x-slack-request-timestamp": t,
          "x-slack-signature": `v0=${mac(SECRET, `v0:${t}:${challenge}`)}`,
        }),
      ).toEqual({ status: 200, body: { challenge: "abc" } });
      expect(stored()).toEqual([]);
    } finally {
      await close();
    }
  });

  it("refuses bad signatures, the operator secret, unknown and disabled webhooks, and a missing secret", async () => {
    configure("github", { type: "github", secret: "vault:hook" });
    configure("off", { type: "github", secret: "vault:hook", enabled: false });
    configure("lost", { type: "github", secret: "vault:nowhere" });
    const { post, close } = await serve();
    try {
      expect(
        (await post("/hooks/github", issue, { ...github(issue), "x-hub-signature-256": "sha256=00" })).status,
      ).toBe(401);
      expect((await post("/hooks/github", issue, { "x-approval-secret": runtime.config.approvalSecret })).status).toBe(
        401,
      );
      expect((await post("/hooks/other", issue, github(issue))).status).toBe(404);
      expect((await post("/hooks/off", issue, github(issue))).status).toBe(404);
      expect((await post("/hooks/lost", issue, github(issue))).status).toBe(503);
      expect(stored()).toEqual([]);
      // A replaced secret works at once.
      putVault(runtime.db, runtime.config, { name: "hook", kind: "secret", label: "test", secret: "the next secret" });
      expect((await post("/hooks/github", issue, github(issue))).status).toBe(401);
      expect(
        (
          await post("/hooks/github", issue, {
            "x-github-event": "issues",
            "x-hub-signature-256": `sha256=${mac("the next secret", issue)}`,
          })
        ).status,
      ).toBe(200);
    } finally {
      await close();
    }
  });
});

describe("behind tailscale serve on a unix socket", () => {
  const NAME = "atlas.tail1234.ts.net";
  const tailnet = {
    tailscaleUsers: ["me@example.com"],
    tailscaleHostname: NAME,
    tailscaleServeSocket: "/run/nightporter/ui.sock",
  };
  const tailscale: TailscaleClient = {
    whois: async () => ({
      login: "me@example.com",
      displayName: "Me",
      node: `laptop.tail1234.ts.net`,
      nodeId: "n1",
      tagged: false,
    }),
    self: async () => ({ nodeId: "self", dnsName: NAME, ips: ["100.100.1.1"] }),
    serve: async () => undefined,
  };
  /** What tailscaled 1.94 and later send to a unix: target (ipn/ipnlocal/serve.go). */
  const proxied = (host = NAME) => ({
    host: "localhost",
    "x-forwarded-host": host,
    "x-forwarded-proto": "https",
    "x-forwarded-for": "100.101.2.3",
  });
  const mine = { ...proxied(), "tailscale-user-login": "me@example.com" };
  const browser = (origin: string) => ({ origin, "sec-fetch-site": "same-origin", "x-nightporter-csrf": "1" });

  it("takes actions and sign-ins from the UI, and still refuses other sites", async () => {
    const { post, close } = await serve(tailnet, true, tailscale);
    try {
      const stop = (headers: Record<string, string>) => post("/api/control/stop", '{"stop":false}', headers);
      expect((await stop({ ...mine, ...browser(`https://${NAME}`) })).status).toBe(200);
      expect(
        (await stop({ ...mine, "x-forwarded-host": `${NAME}:8443`, ...browser(`https://${NAME}:8443`) })).status,
      ).toBe(200);
      expect((await stop({ ...mine, ...browser("https://evil.example") })).status).toBe(403);
      expect((await stop({ ...mine, ...browser("https://localhost") })).status).toBe(403);
      expect(
        (await stop({ ...mine, "x-forwarded-host": "evil.example", ...browser("https://evil.example") })).status,
      ).toBe(403);
      await setPassword(runtime.db, runtime.config, "setup", "a long enough test password");
      expect(
        (
          await post("/api/auth/login", '{"password":"a long enough test password"}', {
            ...proxied(),
            ...browser(`https://${NAME}`),
          })
        ).status,
      ).toBe(200);
    } finally {
      await close();
    }
  });

  it("does not believe the forwarded host on the ordinary listener", async () => {
    const { post, close } = await serve(tailnet, false, tailscale);
    try {
      expect((await post("/api/control/stop", "{}", { host: "evil.example", "x-forwarded-host": NAME })).status).toBe(
        403,
      );
      expect((await post("/api/control/stop", "{}", { ...proxied(), ...browser(`https://${NAME}`) })).status).toBe(403);
    } finally {
      await close();
    }
  });

  it("lets only webhooks in through Funnel, on its own port", async () => {
    configure("github", { type: "github", secret: "vault:hook" });
    const body = '{"action":"opened"}';
    const headers = {
      ...proxied(`${NAME}:8443`),
      "x-forwarded-for": "203.0.113.9",
      "tailscale-funnel-request": "?1",
      "x-github-event": "issues",
      "x-hub-signature-256": `sha256=${mac(SECRET, body)}`,
    };
    const closed = await serve(tailnet, true, tailscale);
    try {
      expect((await closed.post("/hooks/github", body, headers)).status).toBe(403);
    } finally {
      await closed.close();
    }
    const { post, close } = await serve({ ...tailnet, allowFunnelEvents: true }, true, tailscale);
    try {
      expect((await post("/hooks/github", body, headers)).status).toBe(200);
      expect((await post("/hooks/github", body, { ...headers, "x-hub-signature-256": "sha256=00" })).status).toBe(401);
      expect((await post("/hooks/github/extra", body, headers)).status).toBe(403);
      expect(
        (await post("/api/control/stop", "{}", { ...headers, "x-approval-secret": runtime.config.approvalSecret }))
          .status,
      ).toBe(403);
      expect((await post("/events/approval", "{}", headers)).status).toBe(403);
    } finally {
      await close();
    }
  });
});
