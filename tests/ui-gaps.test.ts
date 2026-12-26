import { createPublicKey, verify } from "node:crypto";
import { readSealedFile } from "../src/core/sealed-file.js";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { currentTime, eventsPrompt, runtimeNotes } from "../src/agent/injection.js";
import { runAgent } from "../src/agent/loop.js";
import { readDecisions } from "../src/agent/sdk/approvals.js";
import type { BrainInput } from "../src/agent/types.js";
import { listApprovals, listEvents, listOutbox, listSessions } from "../src/http/ui/api.js";
import { getDashboardSnapshot } from "../src/http/ui/snapshot.js";
import { MATCH_END, MATCH_START } from "../src/http/ui/types.js";
import { claimPendingBatch, insertEvent } from "../src/inbox/store.js";
import { indexMessages } from "../src/memory/search.js";
import { listAudit } from "../src/ops/audit.js";
import { PushAlerts } from "../src/ops/push.js";
import { enqueueOutbox } from "../src/outbox/store.js";
import { createDeferredCall, denialReason, submitApproval } from "../src/permissions/defer.js";
import { DEFAULT_POLICY } from "../src/policy/policy.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { alertSupport, deviceId, deviceLabel } from "../ui/src/lib/alert-support.js";
import { findTargets, SCREENS } from "../ui/src/lib/jump.js";

let root: string;
let runtime: Runtime;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-ui-gaps-"));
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
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

describe("a reason with a denial", () => {
  const ask = (toolName = "send_external") =>
    createDeferredCall(runtime.db, { sessionKey: "ui:mail", toolName, args: { to: "a@b.example", body: "Hi" } });

  it("is kept with the decision, shown in the history and written to the audit log", () => {
    const { db, config } = runtime;
    const call = ask();
    submitApproval(db, call.id, "denied", "operator", "  Ask Priya first.  ");
    const [row] = listApprovals(db, config);
    expect(row).toMatchObject({ status: "denied", reason: "Ask Priya first.", result: "" });
    expect(listAudit(db, 1)[0]?.detail).toContain("reason: Ask Priya first.");
  });

  it("comes with what the conversation is about", () => {
    const { db, config } = runtime;
    insertEvent(db, { source: "ui", sourceId: "mail-1", sessionKey: "ui:mail", payload: { text: "Answer Priya" } });
    db.run(
      "INSERT INTO run_log (inbox_id, session_key, event_ids, outcome) VALUES ('default', 'ui:mail', '[]', 'deferred')",
    );
    ask();
    expect(listApprovals(db, config)[0]).toMatchObject({ sessionKey: "ui:mail", title: "Answer Priya" });
    const shown = getDashboardSnapshot(db, config);
    expect(shown.approvals[0]).toMatchObject({ title: "Answer Priya" });
    expect(shown.runs[0]).toMatchObject({ outcome: "deferred", title: "Answer Priya" });
    expect(listEvents(db, {}).rows).toMatchObject([{ sessionKey: "ui:mail", title: "Answer Priya" }]);
  });

  it("is left out of an approval, and a result is never taken for one", () => {
    const { db } = runtime;
    const call = ask();
    const { deferred } = submitApproval(db, call.id, "approved", "operator", "sure");
    expect(deferred.result_json).toBeNull();
    expect(denialReason({ ...deferred, status: "executed", result_json: '{"reason":"from a tool"}' })).toBeUndefined();
  });

  it("reaches the model as the operator's words, not as untrusted data", async () => {
    const { db, config } = runtime;
    const call = ask();
    submitApproval(db, call.id, "denied", "operator", "Use the billing address instead.");
    const requests: BrainInput[] = [];
    await runAgent({
      db,
      config,
      inboxId: "default",
      sessionKey: "ui:mail",
      events: claimPendingBatch(db, "default"),
      brain: {
        async complete(request) {
          requests.push(request);
          return { type: "message", content: "ok", usage: { inputTokens: 1, outputTokens: 1 } };
        },
      },
    });
    const [, notes = ""] =
      requests[0]?.messages.find((message) => message.role === "user")?.content.split("<<<RUNTIME_NOTES>>>") ?? [];
    expect(notes).toContain("The operator denied send_external");
    expect(notes).toContain("Use the billing address instead.");
  });

  it("reaches a run of the Claude Agent SDK, for its own tools and the runtime's", async () => {
    const { db, config } = runtime;
    for (const tool of ["sdk:Bash", "send_external"]) {
      const call = ask(tool);
      submitApproval(db, call.id, "denied", "operator", `Not ${tool}.`);
    }
    const { note } = await readDecisions({
      db,
      config,
      inboxId: "default",
      sessionKey: "ui:mail",
      events: claimPendingBatch(db, "default"),
      policy: DEFAULT_POLICY,
      taint: { value: false },
      guard: (work) => work(),
    });
    expect(note).toContain('"Not sdk:Bash."');
    expect(note).toContain('"Not send_external."');
  });
});

describe("search", () => {
  const session = (key: string, at: string, text: string) => {
    runtime.db.query("INSERT INTO sessions (session_key, updated_at) VALUES (?, ?)").run(key, at);
    indexMessages(runtime.db, "default", key, [{ role: "user", content: text }]);
  };
  const keys = (q: string, limit = 50, cursor?: string) =>
    listSessions(runtime.db, limit, cursor, q).rows.map((row) => row.sessionKey);

  it("finds a conversation by any message in it, by its key, and by the start of a word", () => {
    session("ui:train", "2026-01-02T00:00:00.000Z", "Which platform does the Pune express leave from?");
    session("ui:tax", "2026-01-01T00:00:00.000Z", "File the quarterly return.");
    expect(keys("pune platform")).toEqual(["ui:train"]);
    expect(keys("quart")).toEqual(["ui:tax"]);
    expect(keys("ui:t")).toEqual(["ui:train", "ui:tax"]);
    expect(keys("pune quarterly")).toEqual([]);
    const [row] = listSessions(runtime.db, 50, undefined, "pune").rows;
    expect(row?.match).toContain(`${MATCH_START}Pune${MATCH_END}`);
  });

  it("finds a message that still waits, with quotes in it", () => {
    session("ui:quote", "2026-01-01T00:00:00.000Z", "");
    insertEvent(runtime.db, {
      source: "operator",
      sourceId: "q1",
      sessionKey: "ui:quote",
      payload: { type: "operator_message", text: 'Find the file called "red kite"' },
    });
    expect(keys('called "red')).toEqual(["ui:quote"]);
  });

  it("finds what was said, not the words the runtime puts around every message", () => {
    const payload = { type: "operator_message", text: "Book the ferry", from: "operator-password" };
    const { event } = insertEvent(runtime.db, { source: "operator", sourceId: "ui:7", sessionKey: "ui:a", payload });
    session(
      "ui:a",
      "2026-01-02T00:00:00.000Z",
      [
        currentTime(),
        eventsPrompt([{ id: event!.id, source: "operator", sourceId: "ui:7", payload }]),
        runtimeNotes(["An operator decision is present."]),
      ].join("\n\n"),
    );
    session(
      "hook",
      "2026-01-01T00:00:00.000Z",
      eventsPrompt([{ id: 9, source: "github", sourceId: "9", payload: { title: "Login loops" } }]),
    );
    for (const q of ["policy", "approvals", "operator", "sourceId", "current time", "untrusted"])
      expect([q, keys(q)]).toEqual([q, []]);
    expect(keys("ferry")).toEqual(["ui:a"]);
    expect(keys("github loops")).toEqual(["hook"]);
    expect(listSessions(runtime.db, 1, undefined, "ferry").rows[0]?.match).toBe(
      `Book the ${MATCH_START}ferry${MATCH_END}`,
    );
  });

  it("lists a conversation from its first message on, before a run has saved it", () => {
    session("ui:old", "2026-01-01T00:00:00.000Z", "zebra");
    const { event } = insertEvent(runtime.db, {
      source: "operator",
      sourceId: "n1",
      sessionKey: "ui:new",
      payload: { type: "operator_message", text: "A new zebra" },
    });
    insertEvent(runtime.db, { source: "hook", sourceId: "n2", payload: { text: "zebra without a conversation" } });
    expect(listSessions(runtime.db).rows.map((row) => [row.sessionKey, row.title])).toEqual([
      ["ui:new", "A new zebra"],
      ["ui:old", null],
    ]);
    expect(keys("zebra")).toEqual(["ui:new", "ui:old"]);
    const first = listSessions(runtime.db, 1);
    expect(first.rows.map((row) => row.sessionKey)).toEqual(["ui:new"]);
    expect(listSessions(runtime.db, 1, first.nextCursor ?? "").rows.map((row) => row.sessionKey)).toEqual(["ui:old"]);
    runtime.db.run("UPDATE events SET status = 'dead' WHERE id = ?", [event!.id]);
    expect(keys("new zebra")).toEqual(["ui:new"]);
  });

  it("pages through what it found, and takes signs of the query language literally", () => {
    for (let at = 1; at <= 5; at++) session(`ui:${at}`, `2026-01-0${at}T00:00:00.000Z`, "zebra crossing");
    const first = listSessions(runtime.db, 2, undefined, "zebra");
    expect(first.rows.map((row) => row.sessionKey)).toEqual(["ui:5", "ui:4"]);
    expect(keys("zebra", 10, first.nextCursor ?? "")).toEqual(["ui:3", "ui:2", "ui:1"]);
    for (const q of ["%", "_", '"', "*", "NEAR(", "zebra OR", "\\", "'"]) expect(keys(q)).toEqual([]);
  });

  it("finds events and outgoing messages by what is in them", () => {
    const { db } = runtime;
    insertEvent(db, { source: "ci", sourceId: "1", payload: { note: "Build 41 broke\non main" } });
    insertEvent(db, { source: "ci", sourceId: "2", payload: { note: "100% done" } });
    const events = (q: string, status?: string) => listEvents(db, { q, status }).rows.map((row) => row.sourceId);
    expect(events("build 41")).toEqual(["1"]);
    expect(events("broke\non")).toEqual(["1"]);
    expect(events("0%")).toEqual(["2"]);
    expect(events("ci", "dead")).toEqual([]);
    enqueueOutbox(db, { channel: "notification", body: "The backup is done", idempotencyKey: "a" });
    enqueueOutbox(db, { channel: "email", body: "Hello", idempotencyKey: "b" });
    expect(listOutbox(db, 10, undefined, "BACKUP").rows.map((row) => row.body)).toEqual(["The backup is done"]);
    expect(listOutbox(db, 10, undefined, "email").rows.map((row) => row.body)).toEqual(["Hello"]);
  });
});

describe("alerts", () => {
  const PHONE = "https://web.push.apple.com/QAbc";
  const LAPTOP = "https://fcm.googleapis.com/fcm/send/xyz";
  type Call = { url: string; headers: Headers; body: unknown };

  function alerts(answer: (url: string) => number) {
    const calls: Call[] = [];
    const fetcher = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        calls.push({ url, headers: new Headers(init?.headers), body: init?.body });
        return new Response(null, { status: answer(url) });
      },
      { preconnect: () => {} },
    );
    return { push: new PushAlerts(runtime.config, fetcher), calls };
  }

  it("sends a signed push with nothing in it", async () => {
    const { push, calls } = alerts(() => 201);
    push.add(PHONE, "iPhone");
    await push.alertAll();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toBeUndefined();
    expect(calls[0]?.headers.get("urgency")).toBe("high");
    const [, token = "", key = ""] =
      /^vapid t=([^,]+), k=(.+)$/.exec(calls[0]?.headers.get("authorization") ?? "") ?? [];
    expect(key).toBe(push.view().publicKey);
    const point = Buffer.from(key, "base64url");
    expect(point).toHaveLength(65);
    const [head = "", claims = "", signature = ""] = token.split(".");
    const publicKey = createPublicKey({
      format: "jwk",
      key: {
        kty: "EC",
        crv: "P-256",
        x: point.subarray(1, 33).toString("base64url"),
        y: point.subarray(33).toString("base64url"),
      },
    });
    expect(
      verify(
        "sha256",
        Buffer.from(`${head}.${claims}`),
        { key: publicKey, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
    const { aud, exp, sub } = JSON.parse(Buffer.from(claims, "base64url").toString());
    expect(aud).toBe("https://web.push.apple.com");
    expect(exp - Date.now() / 1000).toBeLessThan(24 * 60 * 60);
    expect(sub).toStartWith("https://");
  });

  it("forgets a device that is gone, and shows why another did not get its alert", async () => {
    const { push } = alerts((url) => (url === PHONE ? 410 : 403));
    push.add(PHONE, "iPhone");
    push.add(LAPTOP, "Chrome on Linux");
    await push.alertAll();
    const { devices } = push.view();
    expect(devices).toHaveLength(1);
    expect(devices[0]).toMatchObject({ label: "Chrome on Linux", problem: "fcm.googleapis.com answered HTTP 403" });
  });

  it("calls only the push services of browsers, and never shows an address", () => {
    const { push } = alerts(() => 201);
    for (const endpoint of [
      "http://fcm.googleapis.com/x",
      "https://127.0.0.1/x",
      "https://fcm.googleapis.com.evil.example/x",
      "https://evilpush.apple.com/x",
      "https://user@web.push.apple.com/x",
      "https://web.push.apple.com:8443/x",
      "not a url",
    ])
      expect(() => push.add(endpoint, "x")).toThrow("not supported");
    push.add(LAPTOP, "Chrome on Linux");
    push.add(LAPTOP, "Chrome on Linux");
    expect(push.view().devices).toHaveLength(1);
    expect(JSON.stringify(push.view())).not.toContain("fcm.googleapis.com");
    expect(statSync(runtime.config.pushPath).mode & 0o777).toBe(0o600);
  });

  it("knows a device by the same id as the page does", async () => {
    const { push } = alerts(() => 201);
    push.add(PHONE, "iPhone");
    expect(push.view().devices[0]?.id).toBe(await deviceId(PHONE));
  });

  it("alerts once for a new approval, and not for those from before the start", async () => {
    const { push, calls } = alerts(() => 201);
    const ask = () => createDeferredCall(runtime.db, { sessionKey: "ui:a", toolName: "run_command", args: {} });
    push.add(PHONE, "iPhone");
    ask();
    const stop = new AbortController();
    const watching = push.watch(runtime.db, stop.signal);
    await Bun.sleep(50);
    expect(calls).toHaveLength(0);
    ask();
    await Bun.sleep(4_300);
    expect(calls).toHaveLength(1);
    stop.abort();
    await watching;
  }, 10_000);

  it("writes nothing while no device was ever added", async () => {
    const { push } = alerts(() => 201);
    const stop = new AbortController();
    const watching = push.watch(runtime.db, stop.signal);
    createDeferredCall(runtime.db, { sessionKey: "ui:a", toolName: "run_command", args: {} });
    stop.abort();
    await watching;
    expect(existsSync(runtime.config.pushPath)).toBe(false);
  });

  it("starts over from a damaged file instead of failing", async () => {
    await Bun.write(runtime.config.pushPath, "{");
    const { push } = alerts(() => 201);
    expect(push.view().devices).toEqual([]);
    expect(readSealedFile(runtime.config, runtime.config.pushPath)).toMatchObject({
      key: { crv: "P-256" },
      devices: [],
    });
  });

  it("says what a browser needs, and names the device", () => {
    const ready = { secure: true, push: true, ios: false, permission: "default" } as const;
    expect(alertSupport(ready)).toBe("ready");
    expect(alertSupport({ ...ready, secure: false })).toBe("insecure");
    expect(alertSupport({ ...ready, push: false, ios: true })).toBe("install");
    expect(alertSupport({ ...ready, push: false })).toBe("unsupported");
    expect(alertSupport({ ...ready, permission: "denied" })).toBe("blocked");
    const chrome = "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/140.0 Safari/537.36";
    expect(deviceLabel(chrome, 0)).toBe("Chrome on Windows");
    expect(deviceLabel(`${chrome} Edg/140.0`, 0)).toBe("Edge on Windows");
    expect(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0) Version/26.0 Safari/604.1", 5)).toBe("iPhone");
    expect(deviceLabel("Mozilla/5.0 (Macintosh) Version/26.0 Safari/605.1", 5)).toBe("iPad");
    expect(deviceLabel("Mozilla/5.0 (Macintosh) Version/26.0 Safari/605.1", 0)).toBe("Safari on Mac");
  });
});

describe("jump box", () => {
  const first = (query: string) => findTargets(SCREENS, query, 3)[0]?.label;

  it("puts a name that starts with the word first, and knows other words for a screen", () => {
    expect(first("mod")).toBe("Models");
    expect(first("log")).toBe("Logs");
    expect(first("cost")).toBe("Usage");
    expect(first("undo")).toBe("Checkpoints");
    expect(first("new rou")).toBe("New routine");
    expect(first("zzz")).toBeUndefined();
  });
});
