import { describe, expect, it } from "bun:test";
import { eventsPrompt } from "../src/agent/injection.js";
import type {
  ActiveRun,
  LiveEvent,
  LiveEventType,
  ModelProviderStatus,
  PublicMcpServer,
} from "../src/http/ui/types.js";
import { noteServerTime } from "../ui/src/lib/server-time.js";
import { attention, blockers, type AttentionSource } from "../ui/src/lib/attention.js";
import { decidedBy, describeCall, eventSummary, summaryText } from "../ui/src/lib/describe-call.js";
import {
  draftFrom,
  elicitationAnswers,
  fromLocalTime,
  inputLimits,
  limitsText,
  saveBody,
  startingAnswers,
  toLocalTime,
  webUrl,
} from "../ui/src/lib/mcp-form.js";
import { actorName, auditWords } from "../ui/src/lib/audit.js";
import { addCondition, routineBody, routineDraft, startsWhen } from "../ui/src/lib/routine-form.js";
import { createBackoff } from "../ui/src/lib/backoff.js";
import { createBatcher, type BatchSchedulers } from "../ui/src/lib/batch.js";
import { splitPatch } from "../ui/src/lib/patch.js";
import { secretWays, webhookBody, webhookDraft, withType } from "../ui/src/lib/webhook-form.js";
import {
  ago,
  bytes,
  cronWords,
  dur,
  eventStatus,
  outcomeWord,
  prettyJson,
  schedule,
  tokens,
  tone,
  usd,
  usdExact,
} from "../ui/src/lib/format.js";
import {
  FEED_CAP,
  initialLiveState,
  isLiveEvent,
  liveReducer,
  parseHello,
  toolStarts,
  visibleFeed,
  type LiveState,
} from "../ui/src/lib/live-reducer.js";
import { formatRoute, parseHash, sessionHref, VIEWS, withQuery, type Route } from "../ui/src/lib/route.js";
import { needsSignIn, wayLabel } from "../ui/src/lib/models.js";
import { createSseParser, parseSseFrame } from "../ui/src/lib/sse.js";
import { clearDrafts, readDraft, writeDraft } from "../ui/src/lib/drafts.js";
import { createLiveStore } from "../ui/src/lib/live-store.js";
import { buildTranscript, countMessage, messageText, sameItem } from "../ui/src/lib/transcript.js";

function event(
  seq: number,
  type: LiveEventType,
  data: Record<string, unknown> = {},
  extra: Partial<LiveEvent> = {},
): LiveEvent {
  return {
    seq,
    at: `2026-12-20T10:00:${String(seq % 60).padStart(2, "0")}.000Z`,
    runId: "r1",
    sessionKey: "ui:a",
    type,
    depth: 0,
    agent: "main",
    data,
    ...extra,
  };
}

describe("SSE parser", () => {
  it("parses frames split across chunks, with CRLF and comments", () => {
    const parser = createSseParser();
    expect(parser.push("event: hel")).toEqual([]);
    expect(parser.push("lo\r")).toEqual([]);
    // The CR at the end of the last chunk and the LF here are one line break, not two.
    expect(parser.push('\ndata: {"epoch":"e1"}\r\n\r\n: ping\n\nid: 7\nevent: live\ndata: a\ndata: b\n')).toEqual([
      { event: "hello", data: '{"epoch":"e1"}' },
    ]);
    expect(parser.push("\n")).toEqual([{ event: "live", data: "a\nb", id: "7" }]);
  });

  it("ignores frames without data and keeps a bare CR as a line break", () => {
    expect(parseSseFrame(": just a comment")).toBeUndefined();
    expect(parseSseFrame("event: x")).toBeUndefined();
    expect(parseSseFrame("data:no-space")).toEqual({ event: "message", data: "no-space" });
    const parser = createSseParser();
    expect(parser.push("data: one\r\rdata: two\n\n")).toEqual([
      { event: "message", data: "one" },
      { event: "message", data: "two" },
    ]);
  });
});

describe("live reducer", () => {
  const hello = (epoch: string, active: ActiveRun[] = []) => ({
    type: "hello" as const,
    hello: { epoch, seq: 0, active },
  });

  it("tracks active runs from events and drops them on run.end", () => {
    let state: LiveState = liveReducer(initialLiveState, hello("e1"));
    expect(state.status).toBe("live");
    state = liveReducer(state, {
      type: "events",
      events: [
        event(1, "run.start", { sources: ["operator"] }),
        event(2, "turn", { turn: 1, tokens: 120 }),
        event(3, "tool.start", { id: "c1", name: "read_memory", arguments: "{}" }),
        event(4, "run.agent", { agent: "researcher" }),
      ],
    });
    const run = state.active.get("r1");
    expect(run).toMatchObject({
      turns: 1,
      tokens: 120,
      toolCalls: 1,
      current: "read_memory",
      agent: "researcher",
      sources: ["operator"],
    });
    state = liveReducer(state, {
      type: "events",
      events: [event(5, "tool.end", { id: "c1", name: "read_memory", ok: true })],
    });
    expect(state.active.get("r1")?.current).toBeUndefined();
    state = liveReducer(state, { type: "events", events: [event(6, "run.end", { outcome: "notified" })] });
    expect(state.active.size).toBe(0);
    expect(state.lastSeq).toBe(6);
    expect(state.feed.map((item) => item.seq)).toEqual([6, 5, 4, 3, 2, 1]);
  });

  it("does not count replayed events again on top of the server's totals", () => {
    const active: ActiveRun = {
      id: "r1",
      sessionKey: "ui:a",
      agent: "main",
      sources: [],
      startedAt: "x",
      turns: 1,
      tokens: 50,
      toolCalls: 2,
      lastActivityAt: "x",
    };
    let state = liveReducer(initialLiveState, { type: "hello", hello: { epoch: "e1", seq: 3, active: [active] } });
    const replay = [
      event(1, "tool.start", { id: "c1", name: "a" }),
      event(2, "tool.start", { id: "c2", name: "b" }),
      event(3, "turn", { turn: 1, tokens: 50 }),
    ];
    state = liveReducer(state, { type: "events", events: replay });
    expect(state.active.get("r1")).toMatchObject({ toolCalls: 2, turns: 1, tokens: 50 });
    state = liveReducer(state, { type: "events", events: [event(4, "tool.start", { id: "c3", name: "c" })] });
    expect(state.active.get("r1")?.toolCalls).toBe(3);
  });

  it("ignores replays, resets on a new epoch and caps the feed", () => {
    let state = liveReducer(liveReducer(initialLiveState, hello("e1")), {
      type: "events",
      events: [event(1, "text", { text: "hi" })],
    });
    const same = liveReducer(state, { type: "events", events: [event(1, "text", { text: "hi" })] });
    expect(same).toBe(state);
    state = liveReducer(
      state,
      hello("e1", [
        {
          id: "r9",
          sessionKey: "ui:b",
          agent: "main",
          sources: [],
          startedAt: "x",
          turns: 0,
          tokens: 0,
          toolCalls: 0,
          lastActivityAt: "x",
        },
      ]),
    );
    expect(state.feed.length).toBe(1);
    expect([...state.active.keys()]).toEqual(["r9"]);
    state = liveReducer(state, hello("e2"));
    expect(state.feed).toEqual([]);
    expect(state.lastSeq).toBe(0);
    const many = Array.from({ length: FEED_CAP + 20 }, (_, index) => event(index + 1, "text", { text: String(index) }));
    state = liveReducer(state, { type: "events", events: many });
    expect(state.feed.length).toBe(FEED_CAP);
    expect(state.feed[0]?.seq).toBe(FEED_CAP + 20);
    expect(liveReducer(state, { type: "clear" }).feed).toEqual([]);
  });

  it("folds tool.start into tool.end, hides turns and filters", () => {
    const feed = [
      event(6, "run.end", { outcome: "error" }),
      event(5, "tool.end", { id: "c1", name: "web_fetch", ok: false }),
      event(4, "text", { text: "thinking" }, { sessionKey: "ui:b" }),
      event(3, "tool.start", { id: "c1", name: "web_fetch", arguments: '{"url":"x"}' }),
      event(2, "turn", { turn: 1, tokens: 3 }),
      event(1, "run.start"),
    ];
    expect(visibleFeed(feed).map((item) => item.seq)).toEqual([6, 5, 4, 1]);
    expect(visibleFeed(feed, { filter: "tools" }).map((item) => item.seq)).toEqual([5]);
    expect(visibleFeed(feed, { filter: "text" }).map((item) => item.seq)).toEqual([4]);
    expect(visibleFeed(feed, { filter: "errors" }).map((item) => item.seq)).toEqual([6, 5]);
    expect(visibleFeed(feed, { session: "ui:b" }).map((item) => item.seq)).toEqual([4]);
    expect(visibleFeed(feed, { limit: 2 }).length).toBe(2);
    const end = feed[1];
    if (!end) throw new Error("fixture");
    expect(toolStarts(feed)(end)?.seq).toBe(3);
  });

  it("validates stream payloads", () => {
    expect(isLiveEvent(event(1, "text"))).toBe(true);
    expect(isLiveEvent({ ...event(1, "text"), type: "bogus" })).toBe(false);
    expect(isLiveEvent({ seq: "1" })).toBe(false);
    expect(
      parseHello({ epoch: "e", seq: 3, active: [{ id: "r", sessionKey: "k", startedAt: "t" }, { nope: 1 }] })?.active
        .length,
    ).toBe(1);
    expect(parseHello("x")).toBeUndefined();
  });
});

describe("hash routes", () => {
  it("round-trips every view and awkward parameters", () => {
    const routes: Route[] = [
      ...VIEWS.map((view) => ({ view: view.id, param: null })),
      { view: "sessions", param: "ui:abc" },
      { view: "sessions", param: "discord:123/thread#4 with spaces" },
      { view: "sessions", param: "a//b/" },
      { view: "memory", param: "notes/2026/today.md" },
      { view: "goals", param: "tidy-downloads" },
      { view: "sessions", param: "100%/done?x=1" },
    ];
    for (const route of routes) expect(parseHash(formatRoute(route))).toEqual(route);
    expect(formatRoute({ view: "memory", param: "notes/a b.md" })).toBe("#/memory/notes/a%20b.md");
    expect(sessionHref("x#1")).toBe("#/sessions/x%231");
  });

  it("keeps tabs, filters and searches in the address", () => {
    const route: Route = { view: "live", param: null, query: { show: "errors", q: "a&b=c #1 ü" } };
    expect(parseHash(formatRoute(route))).toEqual(route);
    expect(formatRoute({ view: "logs", param: "outbox", query: { q: "mail" } })).toBe("#/logs/outbox?q=mail");
    // A "?" that belongs to a parameter is escaped, so it never starts a query.
    expect(parseHash(formatRoute({ view: "sessions", param: "a?b=c", query: { tab: "runs" } }))).toEqual({
      view: "sessions",
      param: "a?b=c",
      query: { tab: "runs" },
    });
    expect(parseHash("#/live?")).toEqual({ view: "live", param: null });
  });

  it("changes one part of the address, and leaves out what is empty", () => {
    const live: Route = { view: "live", param: null };
    const filtered = withQuery(live, "show", "errors");
    expect(filtered).toEqual({ ...live, query: { show: "errors" } });
    expect(live).toEqual({ view: "live", param: null });
    expect(withQuery(filtered, "q", "x").query).toEqual({ show: "errors", q: "x" });
    expect(withQuery(filtered, "show", "")).toEqual(live);
  });

  it("sends unknown views to the overview and survives bad escapes", () => {
    expect(parseHash("")).toEqual({ view: "overview", param: null });
    expect(parseHash("#/nope/x")).toEqual({ view: "overview", param: null });
    expect(parseHash("#/sessions/%E0%A4%A")).toEqual({ view: "sessions", param: null });
    expect(parseHash("#sessions/ui%3Aa")).toEqual({ view: "sessions", param: "ui:a" });
    expect(parseHash("#/sessions/")).toEqual({ view: "sessions", param: null });
  });

  it("gives every view a unique shortcut letter", () => {
    expect(new Set(VIEWS.map((view) => view.key)).size).toBe(VIEWS.length);
    expect(VIEWS.length).toBe(20);
  });
});

describe("formatters", () => {
  it("say how a run ended without words from the code", () => {
    expect(["done", "silence", "deferred", "executed_approval", "failed_approval", "error"].map(outcomeWord)).toEqual([
      "done",
      "nothing to report",
      "asked for approval",
      "did the approved action",
      "approved action failed",
      "failed",
    ]);
    // An outcome this page does not know yet is shown rather than hidden.
    expect(outcomeWord("held_back")).toBe("held back");
  });

  const now = Date.parse("2026-12-20T12:00:00.000Z");
  it("formats times, money, tokens and sizes", () => {
    expect(ago("2026-12-20T11:59:58.000Z", now)).toBe("just now");
    expect(ago("2026-12-20T11:55:00.000Z", now)).toBe("5m ago");
    expect(ago("2026-12-20T15:00:00.000Z", now)).toBe("in 3h");
    expect(ago(null, now)).toBe("");
    expect(ago("not a date", now)).toBe("not a date");
    expect(dur(90_000)).toBe("1d");
    expect(tokens(999)).toBe("999");
    expect(tokens(1_250)).toBe("1.3k");
    expect(tokens(2_500_000)).toBe("2.5M");
    expect(usd(0.1234)).toBe("$0.123");
    expect(usd(12.5)).toBe("$12.50");
    expect(usdExact(0.000123)).toBe("$0.000123");
    expect(bytes(2048)).toBe("2.0 KB");
    expect(schedule(null, 3600)).toBe("every 1h");
    expect(schedule("0 9 * * *", null)).toBe("every day at 09:00");
    expect(schedule("0 9 1 1 *", null)).toBe("0 9 1 1 *");
    expect(schedule(null, null)).toBe("once");
  });

  it("goes by the agent's clock when this device's is wrong", () => {
    const now = Date.now();
    const at = new Date(now + 600_000).toUTCString();
    try {
      noteServerTime(at, now);
      expect(ago(new Date(now + 599_000).toISOString())).toBe("just now");
      // A header without one, as some proxies leave it, changes nothing.
      noteServerTime(null, now);
      expect(ago(new Date(now + 300_000).toISOString())).toBe("5m ago");
    } finally {
      noteServerTime(new Date(now).toUTCString(), now);
    }
    expect(ago(new Date(now - 60_000).toISOString())).toBe("1m ago");
  });

  it("pretty-prints JSON and maps statuses to tones", () => {
    expect(prettyJson('{"a":1}')).toBe('{\n  "a": 1\n}');
    expect(prettyJson("plain text")).toBe("plain text");
    expect(prettyJson({ b: [1] })).toBe('{\n  "b": [\n    1\n  ]\n}');
    expect(tone("dead")).toBe("bad");
    expect(tone("uncertain")).toBe("warn");
    // Normal states, and what the operator decided, need no badge.
    for (const word of ["approved", "pending", "declined", "paused", "whatever"]) expect(tone(word)).toBe("neutral");
  });
});

describe("transcript", () => {
  const wrapped = (inner: unknown) =>
    `<<<UNTRUSTED_EVENT_DATA>>>\nsource: operator\n${JSON.stringify(inner)}\n<<<END_UNTRUSTED_EVENT_DATA>>>`;

  it("unwraps operator messages and approval results", () => {
    expect(messageText(wrapped({ events: [{ payload: { type: "operator_message", text: "check the disk" } }] }))).toBe(
      "check the disk",
    );
    const request = eventsPrompt(
      [{ id: 1, source: "operator", sourceId: "a", payload: { type: "operator_message", text: "check the disk" } }],
      ["Earlier report"],
    );
    expect(messageText(request)).toBe("check the disk");
    expect(messageText(JSON.stringify({ type: "approval_result", decision: "approved" }))).toBe(
      "You approved the pending action.",
    );
    expect(messageText("hello")).toBe("hello");
    expect(messageText(wrapped({ events: [{ payload: { type: "webhook" } }] }))).toContain("UNTRUSTED");
  });

  it("builds bubbles, folds tool results and shows notify_user as a reply", () => {
    const items = buildTranscript([
      { role: "user", content: "[compacted 12 messages]\nsummary" },
      { role: "user", content: wrapped({ events: [{ payload: { type: "operator_message", text: "hi" } }] }) },
      {
        role: "assistant",
        content: "Looking.",
        toolCalls: [
          { id: "c1", name: "read_memory", arguments: { path: "index.md" } },
          { id: "c2", name: "notify_user", arguments: { text: "All good." } },
        ],
      },
      { role: "tool", toolCallId: "c1", content: "# index" },
      { role: "user", content: '{"source":"webhook"}' },
    ]);
    expect(items.map((item) => item.kind)).toEqual(["compacted", "user", "assistant", "tool", "assistant", "user"]);
    expect(items[1]).toMatchObject({ who: "you", text: "hi" });
    expect(items[3]).toMatchObject({ name: "read_memory", result: "# index" });
    expect(items[4]).toMatchObject({ kind: "assistant", text: "All good." });
    expect(items[5]).toMatchObject({ who: "event" });
    const sent = {
      role: "user",
      content: wrapped({ events: [{ payload: { type: "operator_message", text: "yes" } }] }),
    };
    expect(countMessage([sent], "yes")).toBe(1);
    expect(countMessage([sent, { role: "assistant", content: "yes" }, sent], "yes")).toBe(2);
    expect(messageText(wrapped({ type: "approval_result", decision: "expired" }))).toContain("expired");
  });

  it("shows why a call was denied, and what an approved one gave", () => {
    const decided = (result: object) => ({ role: "user", content: wrapped({ type: "approval_result", ...result }) });
    const asked = (id: string, deferred: string) => [
      { role: "assistant", content: "", toolCalls: [{ id, name: "run_command", arguments: { command: "ls" } }] },
      { role: "tool", toolCallId: id, content: `deferred:${deferred} (waiting for operator approval; end this run)` },
    ];
    const items = buildTranscript([
      ...asked("c1", "a1"),
      decided({ deferredId: "a1", decision: "denied", reason: "Use printf" }),
      ...asked("c2", "a2"),
      decided({
        deferredId: "a2",
        decision: "approved",
        ok: true,
        result: { tool: "run_command", output: "exit: 0\nstdout:\nhi" },
      }),
      ...asked("c3", "a3"),
      decided({ deferredId: "a3", decision: "approved", ok: false, result: { error: "no such folder" } }),
      ...asked("c4", "a4"),
    ]);
    expect(items.map((item) => (item.kind === "tool" ? item.result : item.text))).toEqual([
      "Not run: the approval was denied.",
      "You denied the pending action: Use printf",
      "exit: 0\nstdout:\nhi",
      "You approved the pending action.",
      "no such folder",
      "You approved the pending action, but it failed: no such folder",
      expect.stringContaining("waiting for operator approval"),
    ]);
  });
});

describe("reconnect backoff", () => {
  it("doubles to the cap and starts again from the minimum after a reset", () => {
    const backoff = createBackoff(1_000, 15_000);
    expect([backoff.next(), backoff.next(), backoff.next(), backoff.next(), backoff.next(), backoff.next()]).toEqual([
      1_000, 2_000, 4_000, 8_000, 15_000, 15_000,
    ]);
    backoff.reset();
    expect(backoff.next()).toBe(1_000);
  });
});

describe("event batcher", () => {
  function fakeSchedulers() {
    const frames = new Set<() => void>();
    const timers = new Set<() => void>();
    const schedulers: BatchSchedulers = {
      frame: (callback) => {
        frames.add(callback);
        return () => frames.delete(callback);
      },
      timer: (callback) => {
        timers.add(callback);
        return () => timers.delete(callback);
      },
    };
    const fire = (set: Set<() => void>) => {
      // eslint-disable-next-line unicorn/no-useless-spread -- a callback may schedule another, which waits for the next round
      for (const callback of [...set]) callback();
    };
    return { schedulers, frames, timers, fire };
  }

  it("flushes on the first frame and cancels the timer", () => {
    const fake = fakeSchedulers();
    const flushed: number[][] = [];
    const batch = createBatcher<number>((items) => flushed.push(items), fake.schedulers, {
      fallbackMs: 250,
      maxQueued: 100,
    });
    batch.push(1);
    batch.push(2);
    expect(fake.frames.size).toBe(1);
    expect(fake.timers.size).toBe(1);
    fake.fire(fake.frames);
    expect(flushed).toEqual([[1, 2]]);
    expect(fake.timers.size).toBe(0);
  });

  it("flushes on the timer when frames do not fire, as in a hidden tab", () => {
    const fake = fakeSchedulers();
    const flushed: number[][] = [];
    const batch = createBatcher<number>((items) => flushed.push(items), fake.schedulers, {
      fallbackMs: 250,
      maxQueued: 100,
    });
    batch.push(1);
    fake.fire(fake.timers);
    expect(flushed).toEqual([[1]]);
    expect(fake.frames.size).toBe(0);
    batch.push(2);
    fake.fire(fake.timers);
    expect(flushed).toEqual([[1], [2]]);
  });

  it("stays bounded when nothing fires, and drops the queue on cancel", () => {
    const fake = fakeSchedulers();
    const flushed: number[][] = [];
    const batch = createBatcher<number>((items) => flushed.push(items), fake.schedulers, {
      fallbackMs: 250,
      maxQueued: 3,
    });
    for (let i = 0; i < 7; i++) batch.push(i);
    expect(flushed).toEqual([
      [0, 1, 2],
      [3, 4, 5],
    ]);
    expect(batch.size()).toBe(1);
    batch.cancel();
    expect(batch.size()).toBe(0);
    expect(fake.frames.size + fake.timers.size).toBe(0);
  });
});

describe("approval summaries", () => {
  it("says what a call does and keeps the part to read", () => {
    expect(describeCall("run_command", JSON.stringify({ command: "git push", cwd: "app" }))).toEqual({
      title: "Run a command",
      facts: [{ term: "cwd", value: "app" }],
      body: { text: "git push", code: true },
    });
    expect(describeCall("sdk:Bash", { command: "ls" }).title).toBe("Run a command");
    expect(
      describeCall("send_external", { to: ["a@example.com", "b@example.com"], subject: "Hi", body: "Hello" }),
    ).toEqual({
      title: "Send a message to a@example.com, b@example.com",
      facts: [{ term: "subject", value: "Hi" }],
      body: { text: "Hello", code: false },
    });
    const mcp = {
      serverId: "s1",
      prepared: { label: "create_issue", params: { name: "create_issue", arguments: { title: "Bug" } } },
    };
    expect(describeCall("mcp_tool", mcp, new Map([["s1", "tracker"]]))).toEqual({
      title: "Use create_issue on tracker",
      facts: [{ term: "title", value: "Bug" }],
    });
    expect(describeCall("proxied_request", { method: "POST", url: "https://example.com/x" }).title).toBe(
      "POST https://example.com/x",
    );
    expect(describeCall("some_tool", "not json")).toEqual({ title: "Some tool", facts: [] });
  });

  it("shows no argument as missing when several are long", () => {
    const summary = describeCall("some_tool", { first: "a".repeat(400), second: "b".repeat(300) });
    expect(summary.body?.text.startsWith("a")).toBe(true);
    expect(summary.facts.map((fact) => fact.term)).toEqual(["second"]);
    const reversed = describeCall("some_tool", { second: "b".repeat(300), first: "a".repeat(400) });
    expect(reversed.facts.map((fact) => fact.term)).toEqual(["second"]);
  });

  it("names who decided and what an event says", () => {
    expect([decidedBy("discord:42"), decidedBy("tailscale:me@example.com"), decidedBy(null)]).toEqual([
      "Discord user 42",
      "me@example.com",
      "",
    ]);
    expect(eventSummary(JSON.stringify({ type: "operator_message", text: "Hello\n there" }))).toBe("Hello there");
    expect(eventSummary(JSON.stringify({ issue: { title: "Build fails" } }))).toBe("Build fails");
    expect(eventSummary('{"kind":"x"}')).toBe('{"kind":"x"}');
    expect(eventSummary(JSON.stringify({ type: "task", taskId: "t1", goal: "Index the photos" }))).toBe(
      "Index the photos",
    );
    expect(eventSummary(JSON.stringify({ type: "task_result", goal: "Index the photos", outcome: "error" }))).toBe(
      "Task failed: Index the photos",
    );
    expect(eventSummary(JSON.stringify({ timerId: 3, kind: "followup", body: { note: "Check the prices" } }))).toBe(
      "Check the prices",
    );
    expect(
      eventSummary(
        JSON.stringify({
          type: "webhook",
          webhook: "github",
          event: "issues.opened",
          data: { action: "opened", issue: { title: "Build fails" } },
        }),
      ),
    ).toBe("github issues.opened: Build fails");
  });

  it("reads an event whose payload was cut off", () => {
    const long = JSON.stringify({
      type: "webhook",
      webhook: "github",
      event: "issues.opened",
      data: { issue: { title: 'Say "hi"', body: "x".repeat(3_000) } },
    });
    expect(eventSummary(long.slice(0, 1_200))).toBe('github issues.opened: Say "hi"');
    expect(
      eventSummary(JSON.stringify({ type: "email", subject: "Invoice", text: "y".repeat(3_000) }).slice(0, 1_200)),
    ).toMatch(/^y+…$/);
  });

  it("drops the markers from a session summary", () => {
    expect(summaryText("assistant: Two items\nare left.\ntool: enqueued\nassistant: Done.")).toBe(
      "Two items\nare left. Done.",
    );
    expect(summaryText("tool: enqueued")).toBe("");
    expect(summaryText("Written by the model.")).toBe("Written by the model.");
  });
});

describe("notices", () => {
  const metrics = {
    stopped: false,
    budgetReached: false,
    walletOpen: false,
    walletAvailableUsd: 0,
    walletHeldUsd: 0,
    walletPerRunUsd: 2,
    events: { dead: 2 },
    outboxFailed: 1,
    suspiciousCalls: 0,
    backgroundPaused: false,
    hourlyLimitReached: false,
  };
  const snapshot = (
    over: Partial<AttentionSource["metrics"]> = {},
    servers: AttentionSource["mcp"]["servers"] = [],
  ): AttentionSource => ({
    metrics: { ...metrics, ...over },
    mcp: { servers, elicitations: [], local: { servers: [] } },
    pendingSkills: 0,
    plugins: [],
    webhookProblems: [],
    connectionProblems: [],
    signInTo: null,
    policyProblem: null,
    update: null,
    brain: "anthropic",
  });

  it("names a new version last, and warns when it cannot open the data", () => {
    const last = (newDatabase: boolean) =>
      attention({ ...snapshot(), update: { latest: "0.2.0", newDatabase } }).at(-1);
    expect(last(false)).toMatchObject({ title: "Version 0.2.0 is available", tone: "info", href: "#/system/updates" });
    expect(last(true)?.detail).toContain("cannot open your current data");
  });

  it("names a server of mcp.json that could not start", () => {
    const local = {
      servers: [
        { name: "files", problem: null },
        { name: "github", problem: "Connection closed. It wrote: Error: no token" },
      ],
    };
    const [notice, ...others] = attention({
      ...snapshot({ events: {}, outboxFailed: 0 }),
      mcp: { servers: [], elicitations: [], local },
    });
    expect(others).toEqual([]);
    expect(notice).toMatchObject({ title: "MCP server github could not start", href: "#/mcp" });
    expect(notice?.detail).toContain("no token");
  });

  it("lists what waits and links to where it is handled", () => {
    const items = attention(
      snapshot({}, [
        { id: "s1", name: "tracker", enabled: true, lastError: "401" },
        { id: "s2", name: "off", enabled: false, lastError: "x" },
      ]),
    );
    expect(items.map((item) => [item.id, item.href])).toEqual([
      ["dead", "#/logs/dead"],
      ["outbox", "#/logs/outbox"],
      ["mcp-s1", "#/mcp/s1"],
    ]);
    const ids = (over: Partial<AttentionSource["metrics"]>) => attention(snapshot(over)).map((item) => item.id);
    expect(ids({ backgroundPaused: true })).toContain("background");
    // The whole limit is used up: the notice above every view says so.
    expect(ids({ backgroundPaused: true, budgetReached: true })).not.toContain("background");
    expect(ids({ hourlyLimitReached: true })).toContain("background-hour");
    // One notice is enough: the day is over for background work, whatever the hour says.
    expect(ids({ hourlyLimitReached: true, backgroundPaused: true })).not.toContain("background-hour");
    expect(attention(snapshot({ suspiciousCalls: 2 }))[0]).toMatchObject({ id: "suspicious", href: "#/audit/flagged" });
  });

  it("says that a chat connection is lost, and whether it comes back by itself", () => {
    const lost = { id: "discord", name: "Discord", since: "2026-01-02T03:04:05Z", reason: "HTTP 503", refused: false };
    const shown = (over: Partial<typeof lost>) =>
      attention({ ...snapshot(), connectionProblems: [{ ...lost, ...over }] })[0];
    expect(shown({})).toMatchObject({ tone: "warn", detail: expect.stringMatching(/keep trying.*HTTP 503/) });
    expect(shown({ refused: true, reason: "Set DISCORD_BOT_TOKEN." })).toMatchObject({
      tone: "bad",
      detail: "Set DISCORD_BOT_TOKEN.",
      href: "#/system/connections",
    });
  });

  it("names skills, plugins and webhooks that need a look", () => {
    const items = attention({
      ...snapshot({ events: {}, outboxFailed: 0 }),
      pendingSkills: 1,
      webhookProblems: ["shop: secret: must be a reference"],
      policyProblem: "invalid /data/policy.json: rules.0.decision",
      plugins: [
        { name: "x", state: "failing", error: "HTTP 503" },
        { name: "mine", state: "broken", error: "no such file" },
      ],
    });
    expect(items.map((item) => [item.id, item.tone, item.href])).toEqual([
      ["skills", "warn", "#/agents"],
      ["plugin-x", "warn", "#/plugins"],
      ["plugin-mine", "bad", "#/plugins"],
      ["policy", "bad", "#/policy"],
      ["webhooks", "warn", "#/webhooks"],
    ]);
    expect(items[0]?.title).toBe("1 skill waits for your review");
    expect(attention({ ...snapshot(), signInTo: "OpenAI" })[0]).toMatchObject({ id: "sign-in", href: "#/models" });
    expect(attention({ ...snapshot(), brain: "mock" })[0]).toMatchObject({ id: "no-model", href: "#/models" });
  });

  it("tells whether a model provider can answer, and names the ways to use it", () => {
    const signIn = {
      id: "openrouter",
      signedIn: false,
      account: null,
      problem: null,
      pending: null,
    } as const satisfies ModelProviderStatus["signIn"];
    const row: ModelProviderStatus = {
      id: "openrouter",
      name: "OpenRouter",
      inUse: false,
      fallback: false,
      model: "a/b",
      access: "none",
      ways: [],
      keys: [{ kind: "api-key", from: null }],
      signIn,
    };
    const on = { ...signIn, signedIn: true };
    expect(needsSignIn({ ...row, access: "sign-in", inUse: true })).toBe(true);
    // Not a problem for a provider that is not in use, is signed in to, or has a key.
    expect(needsSignIn({ ...row, access: "sign-in" })).toBe(false);
    expect(needsSignIn({ ...row, access: "sign-in", inUse: true, signIn: on })).toBe(false);
    expect(needsSignIn({ ...row, access: "api-key", inUse: true })).toBe(false);
    expect(wayLabel({ access: "sign-in", engine: "native" })).toBe("Your sign-in");
    expect(wayLabel({ access: "plan", engine: "claude-agent-sdk" })).toBe(
      "Claude subscription, with the Claude Agent SDK",
    );
  });

  it("says why nothing runs", () => {
    expect(blockers(snapshot())).toEqual([]);
    expect(blockers(snapshot({ stopped: true, budgetReached: true })).map((item) => item.id)).toEqual([
      "stopped",
      "budget",
    ]);
    expect(blockers(snapshot({ walletOpen: true })).map((item) => item.id)).toEqual(["wallet"]);
    const left = snapshot({ walletOpen: true, walletAvailableUsd: 1.93 });
    expect(blockers(left)[0]?.detail).toContain("reserves $2.00 first, and $1.93 is left");
    // A run is on, and gives back what it does not spend.
    expect(blockers(snapshot({ walletOpen: true, walletHeldUsd: 2 }))).toEqual([]);
  });
});

describe("cron in words", () => {
  const cases: [string, string | undefined][] = [
    ["0 * * * *", "every hour"],
    ["@hourly", "every hour"],
    ["15,45 * * * *", "every hour at :15 and :45"],
    ["* * * * *", "every minute"],
    ["*/15 * * * *", "every 15 minutes"],
    ["0 */6 * * *", "every 6 hours"],
    ["30 3 * * *", "every day at 03:30"],
    ["0 9,17 * * *", "every day at 09:00 and 17:00"],
    ["0 9 * * 1-5", "weekdays at 09:00"],
    ["0 10 * * 0,6", "weekends at 10:00"],
    ["0 9 * * 1", "every Monday at 09:00"],
    ["@weekly", "every Sunday at 00:00"],
    ["0 8 1 * *", "on day 1 of every month at 08:00"],
    // These restart at each full hour, or say more than a few words can.
    ["*/7 * * * *", undefined],
    ["0 */5 * * *", undefined],
    ["0 9 1 * 1", undefined],
    ["0 9 * 6 *", undefined],
    ["61 9 * * *", undefined],
    ["nonsense", undefined],
    ["", undefined],
  ];
  it.each(cases)("%s", (cron, words) => expect(cronWords(cron)).toBe(words));

  it("words an event's status as the Logs filter does", () => {
    expect(["pending", "failed", "dead", "done"].map(eventStatus)).toEqual([
      "waiting",
      "trying again",
      "gave up",
      "done",
    ]);
  });
});

describe("webhook form", () => {
  it("offers a new secret only where the service takes ours", () => {
    expect(secretWays("github", false)).toEqual(["make", "paste", "reference"]);
    expect(secretWays("stripe", true)).toEqual(["keep", "paste", "reference"]);
    const stripe = withType(webhookDraft(), "stripe");
    expect(stripe).toMatchObject({ name: "stripe", way: "paste" });
    expect(withType({ ...stripe, name: "shop" }, "hmac")).toMatchObject({ name: "shop", way: "paste" });
  });

  it("sends only what the type and the choice need", () => {
    const draft = {
      ...webhookDraft(),
      name: " github ",
      events: "issues.opened,\n push ,",
      header: "x-left-over",
      secret: "typed then changed",
    };
    expect(webhookBody(draft, true)).toEqual({
      name: "github",
      type: "github",
      enabled: true,
      create: true,
      events: ["issues.opened", "push"],
      newSecret: true,
    });
    const saved = webhookDraft({
      name: "shop",
      type: "hmac",
      enabled: false,
      events: [],
      header: "x-sig",
      prefix: null,
      encoding: "base64",
      secretRef: "vault:webhook-shop",
      secretProblem: null,
      url: "",
      lastEventAt: null,
    });
    expect(webhookBody(saved, false)).toEqual({
      name: "shop",
      type: "hmac",
      enabled: false,
      create: false,
      events: [],
      header: "x-sig",
      prefix: "",
      encoding: "base64",
    });
  });
});

describe("checkpoint patches", () => {
  it("splits the lines by file, without the headers", () => {
    const files = splitPatch(
      [
        "diff --git a/notes/a b.md b/notes/a b.md",
        "index 1..2 100644",
        "--- a/notes/a b.md",
        "+++ b/notes/a b.md",
        "@@ -1 +1 @@",
        "-one",
        "+two",
        "diff --git a/logo.png b/logo.png",
        "Binary files a/logo.png and b/logo.png differ",
        "",
      ].join("\n"),
    );
    expect(files.get("notes/a b.md")?.map((line) => [line.kind, line.text])).toEqual([
      ["hunk", "@@ -1 +1 @@"],
      ["remove", "-one"],
      ["add", "+two"],
    ]);
    expect(files.get("logo.png")).toEqual([]);
  });

  it("reads the names that git puts in quotes", () => {
    const header = String.raw`diff --git "a/say \"hi\"\t\\\001é.txt" "b/say \"hi\"\t\\\001é.txt"`;
    const files = splitPatch([header, "@@ -0,0 +1 @@", "+x"].join("\n"));
    expect([...files.keys()]).toEqual(['say "hi"\t\\\x01é.txt']);
  });
});

describe("MCP server form", () => {
  const server: PublicMcpServer = {
    id: "s1",
    name: "tracker",
    url: "https://a.example/mcp",
    enabled: true,
    authType: "bearer",
    headerName: "",
    clientId: "",
    scopes: "",
    issuer: "",
    idpIssuer: "",
    idpClientId: "",
    algorithm: "RS256",
    approval: "writes",
    logLevel: "",
    features: { tools: true, resources: false, prompts: false, skills: false },
    capabilities: { elicitationForm: true, elicitationUrl: false, roots: true, sampling: false, samplingTools: false },
    roots: [{ uri: "file:///srv", name: "My files" }],
    secrets: { bearer: true, clientSecret: false, privateKey: false, idpClientSecret: false },
    hasToken: false,
    discovered: null,
    lastError: null,
    lastCheckedAt: null,
  };

  it("round-trips settings and sends a secret only when one was typed", () => {
    const body = saveBody(draftFrom(server));
    expect(body).toMatchObject({ id: "s1", roots: server.roots, capabilities: server.capabilities });
    expect(body).not.toHaveProperty("token");
    expect(saveBody({ ...draftFrom(server), token: " new " })).toMatchObject({ token: "new" });
    expect(saveBody({ ...draftFrom(server), token: "new", authType: "none" })).not.toHaveProperty("token");
    expect(saveBody(draftFrom(null))).not.toHaveProperty("id");
  });

  it("starts a server's question with its defaults and says its limits", () => {
    const field = { name: "n", type: "string", required: true };
    const fields = [
      { ...field, default: "Ada", minLength: 2, maxLength: 20 },
      { ...field, name: "seats", type: "integer", default: 2, minimum: 0.5, maximum: 8 },
      { ...field, name: "tags", type: "array", multiple: true, enumValues: ["x"], default: ["x"], minItems: 1 },
      { ...field, name: "at", format: "date-time" as const },
      { ...field, name: "empty" },
    ];
    const requests = [{ key: "a", method: "elicitation/create", fields }];
    const start = startingAnswers(requests);
    expect(start).toEqual({ a: { n: "Ada", seats: "2", tags: ["x"] } });
    expect(elicitationAnswers(requests, start, "decline")).toEqual({ a: { action: "decline" } });
    expect(fields.map(limitsText)).toEqual([
      "2 to 20 characters.",
      "A whole number, 0.5 to 8.",
      "At least 1 choice.",
      "A date and time, in this device's time zone.",
      "",
    ]);
    expect(fields.map(inputLimits)).toEqual([{ minLength: 2, maxLength: 20 }, { step: 1, min: 1, max: 8 }, {}, {}, {}]);
    expect(new Date(toLocalTime("2026-01-31T09:30:00+11:00")).getTime()).toBe(Date.UTC(2026, 0, 30, 22, 30));
    expect(fromLocalTime(toLocalTime("2026-01-30T22:30:00Z"))).toBe("2026-01-30T22:30:00.000Z");
    expect(fromLocalTime("")).toBe("");
  });

  it("answers or declines every request, and only links to web addresses", () => {
    const requests = [
      { key: "a", method: "elicitation/create" },
      { key: "b", method: "elicitation/create", mode: "url" },
    ];
    expect(elicitationAnswers(requests, { a: { project: "x" } }, "accept")).toEqual({
      a: { project: "x" },
      b: { action: "accept" },
    });
    expect(elicitationAnswers(requests, {}, "decline")).toEqual({ a: { action: "decline" }, b: { action: "decline" } });
    // eslint-disable-next-line no-script-url -- webUrl must refuse it
    expect([webUrl("https://a.example"), webUrl("javascript:alert(1)"), webUrl(undefined)]).toEqual([
      "https://a.example",
      undefined,
      undefined,
    ]);
  });
});

describe("routine form and audit words", () => {
  it("sends a schedule or an event, never both", () => {
    const draft = { ...routineDraft(), name: " brief ", instruction: "Summarise." };
    expect(routineBody({ ...draft, start: "every", minutes: "30" }, true)).toMatchObject({
      name: "brief",
      schedule: "1800",
      create: true,
    });
    const onEmail = {
      ...draft,
      start: "event" as const,
      where: addCondition([], "email").map((item) => ({ ...item, value: "@acme.example" })),
    };
    const body = routineBody(onEmail, false);
    expect(body).not.toHaveProperty("schedule");
    expect(body.trigger).toEqual({
      source: "email",
      where: [{ field: "from", op: "equals", value: "@acme.example" }],
      maxPerHour: 6,
    });
    expect(
      startsWhen({
        trigger: { source: "email", where: [{ field: "from", op: "equals", value: "@acme.example" }], maxPerHour: 6 },
        cron: null,
        everySeconds: null,
      }),
    ).toBe("on email where from equals “@acme.example”");
  });

  it("spells out an audit entry, also one without words of its own", () => {
    expect(auditWords("rule.add")).toBe("Added a rule");
    expect(auditWords("delivery.mark_sent")).toBe("Delivery mark sent");
    expect(actorName("cli")).not.toBe("");
  });
});

describe("live store", () => {
  it("tells subscribers about real changes only", () => {
    const store = createLiveStore();
    let calls = 0;
    const stop = store.subscribe(() => {
      calls += 1;
    });
    store.dispatch({ type: "events", events: [event(1, "run.start")] });
    expect(store.get().active.size).toBe(1);
    // The same event again, as after a reconnect.
    store.dispatch({ type: "events", events: [event(1, "run.start")] });
    expect(calls).toBe(1);
    stop();
    store.dispatch({ type: "events", events: [event(2, "run.end")] });
    expect(calls).toBe(1);
  });
});

describe("drafts", () => {
  it("keeps one per conversation until sign-out", () => {
    writeDraft("ui:a", "half a thought");
    writeDraft(null, "a new one");
    expect([readDraft("ui:a"), readDraft("ui:b"), readDraft(null)]).toEqual(["half a thought", "", "a new one"]);
    writeDraft("ui:a", "");
    expect(readDraft("ui:a")).toBe("");
    clearDrafts();
    expect(readDraft(null)).toBe("");
  });
});

describe("transcript items", () => {
  it("compares what is shown, so a message renders again only when it changed", () => {
    const args = { command: "ls" };
    const call = (content: string | undefined) =>
      buildTranscript([
        { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "run_command", arguments: args }] },
        ...(content === undefined ? [] : [{ role: "tool", toolCallId: "t1", content }]),
      ])[0]!;
    expect(sameItem(call("ok"), call("ok"))).toBe(true);
    expect(sameItem(call(undefined), call("ok"))).toBe(false);
    const said = (text: string) => buildTranscript([{ role: "assistant", content: text }])[0]!;
    expect(sameItem(said("a"), said("a"))).toBe(true);
    expect(sameItem(said("a"), said("b"))).toBe(false);
    expect(sameItem(said("a"), call("a"))).toBe(false);
  });
});
