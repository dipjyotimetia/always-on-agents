import { memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { SendMessageResponse, SessionDetail, SessionListRow } from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { Ago } from "../components/Ago.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { DataTable } from "../components/DataTable.js";
import { ErrorState, LoadMore, QueryView } from "../components/ErrorState.js";
import { IconBack, IconPlus, IconSearch, IconSend, IconTool } from "../components/icons.js";
import { Badge, Button, Disclosure, EmptyState, JsonBlock, Skeleton, StatusBadge, Tabs } from "../components/primitives.js";
import { ApiError, call } from "../lib/api.js";
import { eventSummary, summaryText } from "../lib/describe-call.js";
import { eventStatus, plural, tokens, tone, usd } from "../lib/format.js";
import { readDraft, writeDraft } from "../lib/drafts.js";
import { useWorking } from "../lib/live.js";
import { keys, useAction, useSessionDetail, useSessions } from "../lib/queries.js";
import { sessionHref, type ViewProps } from "../lib/route.js";
import { useListScroll } from "../lib/use-route.js";
import { buildTranscript, countMessage, sameItem, type TranscriptItem } from "../lib/transcript.js";

/** `before` is how many copies of the text the transcript held when it was sent, so repeating "yes" still shows. */
type Queued = { key: string; text: string; before: number; eventId: number | null };

function arrived(queued: Queued, detail: TranscriptSource & Partial<Pick<SessionDetail, "events">>): boolean {
  return countMessage(detail.transcript, queued.text) > queued.before ||
    (detail.events?.some((event) => event.id === queued.eventId && event.status === "done") ?? false);
}
type DetailTab = "transcript" | "runs" | "events";

function SessionList({ sessions, current, onNew, more }: {
  sessions: readonly SessionListRow[]; current: string | null; onNew(): void; more: ReactNode;
}) {
  const [search, setSearch] = useState("");
  const needle = useDeferredValue(search).trim().toLowerCase();
  const shown = needle
    ? sessions.filter((row) => [row.sessionKey, row.title ?? "", row.summary].some((text) => text.toLowerCase().includes(needle)))
    : sessions;
  return (
    <section className="panel split-list" aria-label="Conversations">
      <header className="panel-head">
        <label className="search">
          <IconSearch />
          <span className="sr-only">Search conversations</span>
          <input type="search" placeholder="Search" value={search} data-search onChange={(event) => setSearch(event.target.value)} />
        </label>
        <Button size="small" icon={<IconPlus />} onClick={onNew}>New</Button>
      </header>
      {shown.length === 0 ? (
        <EmptyState>{sessions.length ? "No loaded conversation matches. Load more below to search older ones." : "No conversations yet. Start one with New."}</EmptyState>
      ) : (
        <ul className="list">
          {shown.map((row) => (
            <li key={row.sessionKey}>
              <a href={sessionHref(row.sessionKey)} className="list-item" aria-current={row.sessionKey === current ? "true" : undefined}>
                <span className="list-title wrap">{row.title ?? row.sessionKey}</span>
                {summaryText(row.summary) ? <span className="list-summary">{summaryText(row.summary)}</span> : null}
                <span className="list-meta">
                  {row.title ? <span className="mono wrap">{row.sessionKey}</span> : null}
                  {row.lastOutcome ? <StatusBadge status={row.lastOutcome} /> : null}
                  {row.pendingApprovals ? (
                    <Badge tone="warn">{row.pendingApprovals} {row.pendingApprovals === 1 ? "approval" : "approvals"}</Badge>
                  ) : null}
                  {row.tainted ? <Badge tone="warn">read untrusted content</Badge> : null}
                  <span><Ago at={row.updatedAt} /></span>
                  {row.costUsd ? <span>{usd(row.costUsd)}</span> : null}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {more}
    </section>
  );
}

const Bubble = memo(function Bubble({ item }: { item: TranscriptItem }) {
  switch (item.kind) {
    case "user":
      return <div className={item.who === "event" ? "msg msg-event" : "msg msg-user"}><span className="msg-who">{item.who}</span>{item.text}</div>;
    case "assistant":
      return <div className="msg msg-agent"><span className="msg-who">{item.who}</span>{item.text}</div>;
    case "compacted":
      return (
        <div className="msg msg-tool">
          <Disclosure summary={item.title}><pre className="code">{item.text}</pre></Disclosure>
        </div>
      );
    case "tool":
      return (
        <div className="msg msg-tool">
          <Disclosure summary={<><IconTool /> <span className="mono">{item.name}</span></>}>
            <p className="meta">Arguments</p>
            <JsonBlock value={item.arguments} />
            {item.result === undefined ? null : <><p className="meta">Result</p><JsonBlock value={item.result} /></>}
          </Disclosure>
        </div>
      );
  }
}, (before, after) => sameItem(before.item, after.item));

/** How many messages a long conversation opens with, and adds with each "Show earlier". */
const MESSAGE_PAGE = 150;

type TranscriptSource = Pick<SessionDetail, "sessionKey" | "transcript">;

function Transcript({ detail, queued, failed, working }: {
  detail: TranscriptSource | null; queued: Queued | null; failed: boolean; working: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const entries = detail?.transcript;
  const items = useMemo(() => (entries ? buildTranscript(entries) : []), [entries]);
  // The first message shown. It stays put as messages arrive, so what you read does not move.
  const [from, setFrom] = useState(() => Math.max(0, items.length - MESSAGE_PAGE));
  const first = Math.min(from, Math.max(0, items.length - MESSAGE_PAGE));
  const fromEnd = useRef<number | null>(null);
  const showQueued = queued !== null && detail !== null && queued.key === detail.sessionKey && !arrived(queued, detail);
  const size = items.length + (showQueued ? 1 : 0) + (working ? 1 : 0);
  const sessionKey = detail?.sessionKey ?? "";

  // A conversation opens at its newest message, and follows new ones while scrolled to the end.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the session or message count changes.
  useLayoutEffect(() => {
    pinned.current = true;
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [sessionKey]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when the message count changes.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [size]);
  // Earlier messages go in above what is on screen: keep the distance to the end.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when earlier messages are added.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && fromEnd.current !== null) el.scrollTop = el.scrollHeight - fromEnd.current;
    fromEnd.current = null;
  }, [first]);

  return (
    <div
      className="msgs"
      ref={scroller}
      onScroll={(event) => {
        const el = event.currentTarget;
        pinned.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 32;
      }}
    >
      {items.length === 0 && !showQueued ? (
        <EmptyState>
          {detail ? "No messages stored yet." : "Start a new conversation. The agent answers with tools and memory, the same as on Discord."}
        </EmptyState>
      ) : null}
      {first > 0 ? (
        <Button
          size="small"
          className="msgs-earlier"
          onClick={() => {
            const el = scroller.current;
            fromEnd.current = el ? el.scrollHeight - el.scrollTop : null;
            pinned.current = false;
            setFrom(Math.max(0, first - MESSAGE_PAGE));
          }}
        >
          Show earlier messages ({first})
        </Button>
      ) : null}
      {items.slice(first).map((item) => <Bubble key={item.key} item={item} />)}
      {showQueued ? <div className="msg msg-user msg-queued"><span className="msg-who">{failed ? "you · could not be handled" : "you · queued"}</span>{queued.text}</div> : null}
      {working ? (
        <div className="msg msg-agent msg-working">
          <span className="msg-who">agent</span>
          <span className="typing" aria-hidden="true"><i /><i /><i /></span> Working… see the <a href="#/live">live view</a> for each step.
        </div>
      ) : null}
    </div>
  );
}

/** Touch keyboards have no Ctrl key, so the hint would only crowd the box. */
const SEND_HINT = window.matchMedia("(pointer: coarse)").matches ? "" : " (Ctrl+Enter to send)";

function Composer({ sessionKey, focus, onSent }: {
  sessionKey: string | null; focus: boolean; onSent(result: SendMessageResponse, text: string): void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const [text, setText] = useState(() => readDraft(sessionKey));
  const write = (value: string) => {
    setText(value);
    writeDraft(sessionKey, value);
  };
  useEffect(() => {
    if (focus) box.current?.focus();
  }, [focus]);
  const send = useAction({
    run: (message: string) => call(api.sendMessage, { body: { text: message, ...(sessionKey ? { sessionKey } : {}) } }),
    success: "Sent. The agent picks it up in a moment.",
    invalidates: [keys.sessions, ["session"]],
    onSuccess: (result, message) => {
      write("");
      onSent(result, message);
    },
  });
  const submit = () => {
    const message = text.trim();
    if (message && !send.isPending) send.mutate(message);
  };
  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label className="sr-only" htmlFor="composer">Message</label>
      <textarea
        id="composer"
        ref={box}
        rows={2}
        value={text}
        placeholder={sessionKey ? `Message ${sessionKey}${SEND_HINT}` : `Ask the agent to do something…${SEND_HINT}`}
        onChange={(event) => write(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            submit();
          }
        }}
      />
      <Button type="submit" variant="primary" icon={<IconSend />} disabled={send.isPending || !text.trim()} aria-label="Send">
        <span className="hide-narrow">Send</span>
      </Button>
    </form>
  );
}

function Detail({ sessionKey, composing, onBack, queued, setQueued, navigate }: {
  sessionKey: string | null; composing: boolean; onBack(): void; queued: Queued | null; setQueued(value: Queued | null): void; navigate: ViewProps["navigate"];
}) {
  const detail = useSessionDetail(sessionKey);
  const confirm = useConfirm();
  const [tab, setTab] = useState<DetailTab>("transcript");
  const untaint = useAction({
    run: (key: string) => call(api.untaintSession, { body: { sessionKey: key } }),
    success: "Session marked as trusted",
    invalidates: [keys.sessions, ["session"]],
  });
  const data = detail.data ?? null;
  const missing = detail.error instanceof ApiError && detail.error.status === 404;
  const working = useWorking(sessionKey);
  // Once the sent message is in the transcript, drop the optimistic copy, so
  // it cannot reappear after compaction removes the original from the transcript.
  const seen = queued !== null && data !== null && queued.key === data.sessionKey && arrived(queued, data);
  const failed = queued !== null && (data?.events.some((event) => event.id === queued.eventId && event.status === "dead") ?? false);
  useEffect(() => {
    if (seen) setQueued(null);
  }, [seen, setQueued]);

  return (
    <section className="panel split-detail chat" aria-label={sessionKey ?? "New conversation"}>
      <header className="panel-head chat-head">
        <Button variant="ghost" size="small" className="back" icon={<IconBack />} onClick={onBack}>Back</Button>
        <div className="chat-title">
          <h2 className="wrap">{data?.title ?? sessionKey ?? "New conversation"}</h2>
          {data ? (
            <p className="list-meta">
              {data.title ? <span className="mono wrap">{sessionKey}</span> : null}
              <Badge tone="info">{data.engine}</Badge>
              {data.tainted ? <Badge tone="warn">read untrusted content</Badge> : null}
              <span>{plural(data.runs.length, "run")} · updated <Ago at={data.updatedAt} /></span>
            </p>
          ) : null}
        </div>
        {data?.tainted && sessionKey ? (
          <Button
            size="small"
            title="Clear the untrusted-content flag so normal tools stop asking for approval"
            disabled={untaint.isPending}
            onClick={async () => {
              const ok = await confirm({
                title: "Mark this session as trusted again?",
                body: "Tools that are normally allowed stop asking for approval in this session. Do this only after you have checked what it read.",
                confirm: "Clear taint",
                tone: "danger",
              });
              if (ok) untaint.mutate(sessionKey);
            }}
          >
            Clear taint
          </Button>
        ) : null}
      </header>
      {data?.tainted ? (
        <p className="banner banner-warn" role="note">
          This session read untrusted content (a webhook, email or web page). Tools that are normally allowed ask for your approval here.
        </p>
      ) : null}
      {sessionKey && data ? (
        <div className="chat-tabs">
          <Tabs<DetailTab>
            label="Session detail"
            value={tab}
            onChange={setTab}
            options={[
              { value: "transcript", label: "Transcript" },
              { value: "runs", label: `Runs (${data.runs.length})` },
              { value: "events", label: `Events (${data.events.length})` },
            ]}
          />
        </div>
      ) : null}
      {sessionKey && detail.isPending ? <div className="msgs"><Skeleton lines={5} /></div> : null}
      {sessionKey && detail.isError && !missing && !data ? <div className="msgs"><ErrorState error={detail.error} onRetry={() => void detail.refetch()} /></div> : null}
      {(!sessionKey || data || missing) && (tab === "transcript" || !data) ? (
        <Transcript detail={data ?? (missing && sessionKey ? { sessionKey, transcript: [] } : null)} queued={queued} failed={failed} working={working} />
      ) : null}
      {data && tab === "runs" ? (
        <div className="chat-table">
          <DataTable
            rows={data.runs}
            rowKey={(row) => row.id}
            empty="No runs yet."
            columns={[
              { header: "#", num: true, render: (row) => row.id },
              {
                header: "Outcome",
                className: "cell-status",
                render: (row) => <><StatusBadge status={row.outcome} />{row.silenceReason ? <p className="muted small wrap">{row.silenceReason}</p> : null}</>,
              },
              { header: "Agent", render: (row) => row.agent ?? "main" },
              { header: "Tokens", num: true, render: (row) => tokens((row.tokensIn ?? 0) + (row.tokensOut ?? 0)) },
              { header: "Cost", num: true, render: (row) => (row.costUsd ? usd(row.costUsd) : "—") },
              {
                header: "Trace",
                className: "nowrap",
                render: (row) => {
                  if (!row.traceId) return <span className="muted">—</span>;
                  const short = <span className="mono small" title={row.traceId}>{row.traceId.slice(0, 8)}</span>;
                  return row.traceUrl && /^https?:\/\//.test(row.traceUrl)
                    ? <a href={row.traceUrl} target="_blank" rel="noreferrer">{short}</a>
                    : short;
                },
              },
              { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
            ]}
          />
        </div>
      ) : null}
      {data && tab === "events" ? (
        <div className="chat-table">
          <DataTable
            rows={data.events}
            rowKey={(row) => row.id}
            empty="No events."
            columns={[
              { header: "#", num: true, render: (row) => row.id },
              { header: "Source", render: (row) => <Badge tone="info">{row.source}</Badge> },
              { header: "Status", render: (row) => <Badge tone={tone(row.status)}>{eventStatus(row.status)}</Badge> },
              {
                header: "What",
                render: (row) => (
                  <Disclosure summary={eventSummary(row.payload)}>
                    <JsonBlock value={row.payload} />
                    {row.lastError ? <pre className="code">{row.lastError}</pre> : null}
                  </Disclosure>
                ),
              },
              { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
            ]}
          />
        </div>
      ) : null}
      <Composer
        sessionKey={sessionKey}
        focus={composing && sessionKey === null}
        onSent={(result, text) => {
          setQueued({ key: result.sessionKey, text, eventId: result.eventId, before: data ? countMessage(data.transcript, text) : 0 });
          setTab("transcript");
          if (!sessionKey) navigate({ view: "sessions", param: result.sessionKey });
        }}
      />
    </section>
  );
}

export function Conversations({ route, navigate }: ViewProps) {
  const sessions = useSessions();
  const [composing, setComposing] = useState(false);
  const [queued, setQueued] = useState<Queued | null>(null);
  const key = route.param;
  const showDetail = key !== null || composing;
  useListScroll(showDetail);
  return (
    <div className="split" data-detail={showDetail ? "true" : "false"}>
      <QueryView query={sessions} skeleton={<section className="panel split-list"><Skeleton lines={6} /></section>}>
        {(data) => (
          <SessionList
            sessions={data.sessions}
            current={key}
            more={<LoadMore query={sessions} />}
            onNew={() => {
              setComposing(true);
              navigate({ view: "sessions", param: null });
            }}
          />
        )}
      </QueryView>
      <Detail
        key={key ?? ""}
        sessionKey={key}
        composing={composing}
        queued={queued}
        setQueued={setQueued}
        navigate={navigate}
        onBack={() => {
          setComposing(false);
          navigate({ view: "sessions", param: null });
        }}
      />
    </div>
  );
}
