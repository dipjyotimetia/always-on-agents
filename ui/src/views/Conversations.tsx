import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  MATCH_END,
  MATCH_START,
  NO_REPLY_SESSION,
  type SendMessageResponse,
  type SessionDetail,
  type SessionListRow,
} from "../../../src/http/ui/types.js";
import { api } from "../../../src/http/ui/contract.js";
import { Ago } from "../components/Ago.js";
import { useConfirm } from "../components/ConfirmDialog.js";
import { CopyButton } from "../components/Copy.js";
import { DataTable } from "../components/DataTable.js";
import { ErrorState, LoadMore, QueryView } from "../components/ErrorState.js";
import { HelpTip } from "../components/HelpTip.js";
import { SaveAsEval } from "../components/EvalDialog.js";
import { Markdown } from "../components/Markdown.js";
import { SearchBox } from "../components/SearchBox.js";
import { canStop, StopRun } from "../components/StopRun.js";
import { IconBack, IconPlus, IconSend } from "../components/icons.js";
import {
  Badge,
  Button,
  Disclosure,
  EmptyState,
  EventStatus,
  JsonBlock,
  Outcome,
  Skeleton,
  Tabs,
} from "../components/primitives.js";
import { ApiError, call } from "../lib/api.js";
import { eventSummary, summaryText } from "../lib/describe-call.js";
import { plural, tokens, tone, usd } from "../lib/format.js";
import {
  moveNewDraft,
  readDraft,
  readQueued,
  subscribeDrafts,
  takeDraft,
  updateQueued,
  writeDraft,
} from "../lib/drafts.js";
import { useWorking } from "../lib/live.js";
import { keys, useAction, useApprovals, useSessionDetail, useSessions } from "../lib/queries.js";
import { formatRoute, NEW_SESSION, sessionHref, type Route, type ViewProps } from "../lib/route.js";
import { useScrollFocus } from "../lib/scroll-focus.js";
import { useChoice, useListScroll, useSearch } from "../lib/use-route.js";
import {
  addQueued,
  buildTranscript,
  failedEvent,
  sameItem,
  stillQueued,
  waitingMessages,
  type Queued,
  type TranscriptItem,
} from "../lib/transcript.js";

const TABS = ["transcript", "runs", "events"] as const;
type DetailTab = (typeof TABS)[number];

const FOUND = new RegExp(`${MATCH_START}([^${MATCH_END}]*)${MATCH_END}([^${MATCH_START}]*)`, "g");

/** The words that were found, marked in the sentence around them. */
function Match({ text }: { text: string }) {
  const line = text.replace(/\s+/g, " ");
  return (
    <span className="list-summary">
      {line.split(MATCH_START, 1)[0]}
      {[...line.matchAll(FOUND)].map((found) => (
        <Fragment key={found.index}>
          <mark>{found[1]}</mark>
          {found[2]}
        </Fragment>
      ))}
    </span>
  );
}

function SessionRow({ row, current }: { row: SessionListRow; current: boolean }) {
  const summary = summaryText(row.summary);
  return (
    <li>
      <a href={sessionHref(row.sessionKey)} className="list-item" aria-current={current ? "true" : undefined}>
        <span className="list-title wrap">{row.title ?? row.sessionKey}</span>
        {row.match ? <Match text={row.match} /> : summary ? <span className="list-summary">{summary}</span> : null}
        <span className="list-meta">
          <Ago at={row.updatedAt} />
          {row.lastOutcome && tone(row.lastOutcome) === "bad" ? <Outcome outcome={row.lastOutcome} /> : null}
          {row.pendingApprovals ? (
            <Badge tone="warn">{plural(row.pendingApprovals, "approval waits", "approvals wait")}</Badge>
          ) : null}
          {row.tainted ? <Badge tone="warn">read untrusted content</Badge> : null}
        </span>
      </a>
    </li>
  );
}

function SessionList({ route, current, onNew }: { route: Route; current: string | null; onNew(): void }) {
  const { typed, settled: q, search } = useSearch(route);
  const sessions = useSessions(q);
  return (
    <section className="panel split-list" aria-label="Conversations">
      <header className="panel-head">
        <SearchBox label="Search conversations" value={typed} onChange={search} />
      </header>
      <Button variant="ghost" className="list-new" icon={<IconPlus />} onClick={onNew}>
        New conversation
      </Button>
      <QueryView query={sessions} skeleton={<Skeleton lines={8} />}>
        {(data) =>
          data.sessions.length ? (
            <ul className="list">
              {data.sessions.map((row) => (
                <SessionRow key={row.sessionKey} row={row} current={row.sessionKey === current} />
              ))}
            </ul>
          ) : (
            <EmptyState>{q ? `No conversation says “${q}”.` : "No conversations yet."}</EmptyState>
          )
        }
      </QueryView>
      <LoadMore query={sessions} />
    </section>
  );
}

const Bubble = memo(
  function MessageBubble({ item }: { item: TranscriptItem }) {
    switch (item.kind) {
      case "user":
        return (
          <div className="msg msg-user">
            <span className={item.who === "event" ? "msg-who" : "sr-only"}>{item.who}</span>
            {item.text}
          </div>
        );
      case "assistant":
        return (
          <div className="msg msg-agent">
            <span className="sr-only">agent</span>
            <Markdown text={item.text} />
            <CopyButton label="this message" value={item.text} />
          </div>
        );
      case "compacted":
        return (
          <div className="msg msg-tool">
            <Disclosure summary={item.title}>
              <pre className="code">{item.text}</pre>
            </Disclosure>
          </div>
        );
      case "tool":
        return (
          <div className="msg msg-tool">
            <Disclosure summary={<span className="mono">{item.name}</span>}>
              <p className="meta">Arguments</p>
              <JsonBlock value={item.arguments} />
              {item.result === undefined ? null : (
                <>
                  <p className="meta">Result</p>
                  <JsonBlock value={item.result} />
                </>
              )}
            </Disclosure>
          </div>
        );
    }
  },
  (before, after) => sameItem(before.item, after.item),
);

/** How many messages a long conversation opens with, and adds with each "Show earlier". */
const MESSAGE_PAGE = 150;

type TranscriptSource = Pick<SessionDetail, "sessionKey" | "transcript">;

const NONE_QUEUED: readonly Queued[] = [];

function Transcript({
  detail,
  queued,
  failed,
  working,
}: {
  detail: TranscriptSource | null;
  queued: readonly Queued[];
  failed: ReadonlySet<number>;
  working: boolean;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const entries = detail?.transcript;
  const items = useMemo(() => (entries ? buildTranscript(entries) : []), [entries]);
  // The first message shown. It stays put as messages arrive, so what you read does not move.
  const [from, setFrom] = useState(() => Math.max(0, items.length - MESSAGE_PAGE));
  const first = Math.min(from, Math.max(0, items.length - MESSAGE_PAGE));
  const fromEnd = useRef<number | null>(null);
  const size = items.length + queued.length + (working ? 1 : 0);
  const sessionKey = detail?.sessionKey ?? "";

  useScrollFocus(scroller, size);

  // A conversation opens at its newest message, and follows new ones while scrolled to the end.
  // Re-run when the session or message count changes.
  useLayoutEffect(() => {
    pinned.current = true;
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [sessionKey]);
  // Re-run when the message count changes.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [size]);
  // Earlier messages go in above what is on screen: keep the distance to the end.
  // Re-run when earlier messages are added.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && fromEnd.current !== null) el.scrollTop = el.scrollHeight - fromEnd.current;
    fromEnd.current = null;
  }, [first]);

  return (
    <div
      className="msgs"
      ref={scroller}
      // New messages are read out; earlier ones, added while scrolled up, are not.
      role="log"
      aria-label="Messages"
      onScroll={(event) => {
        const el = event.currentTarget;
        pinned.current = el.scrollTop + el.clientHeight >= el.scrollHeight - 32;
        el.ariaLive = pinned.current ? "polite" : "off";
      }}
    >
      {items.length === 0 && queued.length === 0 ? (
        <EmptyState>{detail ? "No messages yet." : "What should the agent do?"}</EmptyState>
      ) : null}
      {first > 0 ? (
        <Button
          size="small"
          className="msgs-earlier"
          onClick={() => {
            const el = scroller.current;
            fromEnd.current = el ? el.scrollHeight - el.scrollTop : null;
            pinned.current = false;
            if (el) el.ariaLive = "off";
            setFrom(Math.max(0, first - MESSAGE_PAGE));
          }}
        >
          Show earlier messages
        </Button>
      ) : null}
      {items.slice(first).map((item) => (
        <Bubble key={item.key} item={item} />
      ))}
      {queued.map((item, index) => (
        <div key={item.eventId ?? `q${index}`} className="msg msg-user msg-queued">
          <span className="msg-who">
            {item.eventId !== null && failed.has(item.eventId) ? "could not be handled" : "waiting"}
          </span>
          {item.text}
        </div>
      ))}
      {working ? (
        <div className="msg msg-agent msg-working">
          Working. <a href={formatRoute({ view: "live", param: null })}>See each step</a>
          {canStop(sessionKey) ? (
            <span className="msg-stop">
              <StopRun sessionKey={sessionKey} />
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function Composer({
  sessionKey,
  working,
  focus,
  onSent,
  onShow,
}: {
  sessionKey: string | null;
  working: boolean;
  focus: boolean;
  onSent(result: SendMessageResponse, text: string): void;
  onShow(sessionKey: string, typing: boolean): void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const text = useSyncExternalStore(subscribeDrafts, () => readDraft(sessionKey));
  useEffect(() => {
    if (focus) box.current?.focus();
  }, [focus]);
  const send = useAction({
    run: (message: { text: string; id: string; stopRun?: boolean }) =>
      call(api.sendMessage, { body: { ...message, ...(sessionKey ? { sessionKey } : {}) } }),
    success: (result, { stopRun }) =>
      result.stopped
        ? "Stopped. The agent reads your message next."
        : stopRun
          ? "Sent. The run had already ended."
          : "Sent. The agent picks it up in a moment.",
    invalidates: [keys.sessions, ["session"]],
    onSuccess: (result, { text: sent }) => onSent(result, sent),
    next: (result) => {
      if (!sessionKey) moveNewDraft(result.sessionKey);
      onShow(result.sessionKey, document.activeElement === box.current);
    },
  });
  const submit = (stopRun = false) => {
    const message = text.trim();
    if (!message || send.isPending) return;
    const { id, putBack } = takeDraft(sessionKey, message);
    // useAction shows the error.
    send.mutateAsync({ text: message, id, ...(stopRun ? { stopRun } : {}) }).catch(putBack);
  };
  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
    >
      <label className="sr-only" htmlFor="composer">
        Message
      </label>
      <textarea
        id="composer"
        ref={box}
        rows={2}
        value={text}
        placeholder="Message the agent"
        onChange={(event) => writeDraft(sessionKey, event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
            event.preventDefault();
            submit();
          }
        }}
      />
      <Button
        type="submit"
        variant="primary"
        icon={<IconSend />}
        disabled={send.isPending || !text.trim()}
        aria-label="Send"
        title="Send (Ctrl+Enter)"
      >
        <span className="hide-narrow">Send</span>
      </Button>
      {working && canStop(sessionKey) && text.trim() ? (
        <div className="composer-more">
          <Button size="small" disabled={send.isPending} onClick={() => submit(true)}>
            Stop and send now
          </Button>
          <HelpTip about="Stop and send now">Without this, the agent reads your message when this run ends.</HelpTip>
        </div>
      ) : null}
    </form>
  );
}

/** In place of the message box, where a message would be refused. */
function NoReply({ sessionKey }: { sessionKey: string }) {
  return (
    <p className="composer-none">
      {sessionKey.startsWith("task:")
        ? "A background task takes no messages."
        : "What the agent did with one event takes no messages."}{" "}
      <a href={formatRoute({ view: "sessions", param: NEW_SESSION })}>Start a conversation</a>
    </p>
  );
}

/** What this conversation waits for, which its messages do not say. */
function Standing({ detail }: { detail: SessionDetail }) {
  const approvals = useApprovals().data?.approvals ?? [];
  const waiting = approvals.filter((row) => row.status === "pending" && row.sessionKey === detail.sessionKey).length;
  const failed = failedEvent(detail.events);
  return (
    <>
      {waiting ? (
        <p className="banner banner-warn">
          {plural(waiting, "approval waits", "approvals wait")}.{" "}
          <a href={formatRoute({ view: "approvals", param: null })}>Open approvals</a>
        </p>
      ) : null}
      {failed ? (
        <p className="banner banner-bad wrap">
          “{eventSummary(failed.payload)}”{" "}
          {failed.status === "dead" ? "could not be handled" : "failed, and is tried again"}
          {failed.lastError ? ` (${failed.lastError.slice(0, 200)}).` : "."}
          {failed.status === "dead" ? (
            <>
              {" "}
              <a href={formatRoute({ view: "logs", param: "dead" })}>Retry it in Logs</a>
            </>
          ) : null}
        </p>
      ) : null}
    </>
  );
}

function RunsTable({ runs }: { runs: SessionDetail["runs"] }) {
  return (
    <DataTable
      rows={runs}
      rowKey={(row) => row.id}
      empty="No runs yet."
      columns={[
        {
          header: "Outcome",
          className: "cell-status",
          render: (row) => (
            <>
              <Outcome outcome={row.outcome} />
              {row.silenceReason ? <p className="muted small wrap">{row.silenceReason}</p> : null}
            </>
          ),
        },
        { header: "Agent", render: (row) => row.agent ?? "main" },
        { header: "Tokens", num: true, render: (row) => tokens((row.tokensIn ?? 0) + (row.tokensOut ?? 0)) },
        { header: "Cost", num: true, render: (row) => (row.costUsd ? usd(row.costUsd) : "") },
        {
          header: "Trace",
          className: "nowrap",
          render: (row) => {
            if (!row.traceId) return null;
            const short = (
              <span className="mono small" title={row.traceId}>
                {row.traceId.slice(0, 8)}
              </span>
            );
            return row.traceUrl && /^https?:\/\//.test(row.traceUrl) ? (
              <a href={row.traceUrl} target="_blank" rel="noreferrer">
                {short}
              </a>
            ) : (
              short
            );
          },
        },
        { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
      ]}
    />
  );
}

function EventsTable({ events }: { events: SessionDetail["events"] }) {
  return (
    <DataTable
      rows={events}
      rowKey={(row) => row.id}
      empty="No events."
      opens
      columns={[
        {
          header: "What",
          render: (row) => (
            <Disclosure summary={eventSummary(row.payload)}>
              <JsonBlock value={row.payload} />
              {row.lastError ? <pre className="code">{row.lastError}</pre> : null}
            </Disclosure>
          ),
        },
        { header: "Source", render: (row) => row.source },
        { header: "Status", render: (row) => <EventStatus status={row.status} /> },
        { header: "When", className: "nowrap muted", render: (row) => <Ago at={row.createdAt} /> },
      ]}
    />
  );
}

function Newest({ shown, of }: { shown: number; of: number }) {
  return shown < of ? <p className="table-note">Only the newest {shown} are listed.</p> : null;
}

function ClearTaint({ sessionKey }: { sessionKey: string }) {
  const confirm = useConfirm();
  const untaint = useAction({
    run: () => call(api.untaintSession, { body: { sessionKey } }),
    success: "Conversation marked as trusted",
    invalidates: [keys.sessions, ["session"]],
  });
  return (
    <Button
      size="small"
      variant="ghost"
      disabled={untaint.isPending}
      onClick={async () => {
        const ok = await confirm({
          title: "Mark this conversation as trusted again?",
          body: "Tools that are normally allowed stop asking for approval in this conversation. Do this only after you have checked what it read.",
          confirm: "Mark as trusted",
          tone: "danger",
        });
        if (ok) untaint.mutate(undefined);
      }}
    >
      Mark as trusted
    </Button>
  );
}

function DetailHead({
  sessionKey,
  detail,
  onBack,
}: {
  sessionKey: string | null;
  detail: SessionDetail | null;
  onBack(): void;
}) {
  return (
    <>
      <header className="panel-head chat-head">
        <Button variant="ghost" size="small" className="back" icon={<IconBack />} onClick={onBack}>
          Back
        </Button>
        <h2 className="chat-title" title={sessionKey ?? undefined}>
          {detail?.title ?? sessionKey ?? "New conversation"}
        </h2>
        {detail && sessionKey ? <SaveAsEval sessionKey={sessionKey} /> : null}
      </header>
      {detail?.tainted && sessionKey ? (
        <div className="banner banner-warn banner-row" role="note">
          <p>Read untrusted content, so tools ask first.</p>
          <HelpTip about="Untrusted content">
            A webhook, an email or a web page may hold instructions that did not come from you. Tools that are normally
            allowed ask for your approval in this conversation.
          </HelpTip>
          <ClearTaint sessionKey={sessionKey} />
        </div>
      ) : null}
    </>
  );
}

/** The messages sent to this conversation that its transcript does not have yet. */
function useNotArrived(sessionKey: string | null, data: SessionDetail | null) {
  const queued = useSyncExternalStore(subscribeDrafts, readQueued);
  const waiting = data ? stillQueued(queued, data) : queued;
  const mine = sessionKey ? waiting.filter((item) => item.key === sessionKey) : NONE_QUEUED;
  const others = data ? waitingMessages(data, mine) : NONE_QUEUED;
  // Once a sent message is in the transcript, drop the optimistic copy, so
  // it cannot reappear after compaction removes the original from the transcript.
  const arrived = waiting.length < queued.length;
  useEffect(() => {
    if (arrived && data) updateQueued((current) => stillQueued(current, data));
  }, [arrived, data]);
  return others.length ? [...others, ...mine].sort((a, b) => (a.eventId ?? Infinity) - (b.eventId ?? Infinity)) : mine;
}

function Detail({
  route,
  sessionKey,
  focus,
  onBack,
  onStart,
}: {
  route: Route;
  sessionKey: string | null;
  focus: boolean;
  onBack(): void;
  /** The first message made a conversation. `typing`: the operator is still in the message box. */
  onStart(sessionKey: string, typing: boolean): void;
}) {
  const detail = useSessionDetail(sessionKey);
  const [tab, setTab] = useChoice(route, "tab", TABS);
  const data = detail.data ?? null;
  const missing = detail.error instanceof ApiError && detail.error.status === 404;
  const working = useWorking(sessionKey);
  const mine = useNotArrived(sessionKey, data);
  const failed = new Set((data?.events ?? []).filter((event) => event.status === "dead").map((event) => event.id));

  return (
    <section className="panel split-detail chat" aria-label={sessionKey ?? "New conversation"}>
      <DetailHead sessionKey={sessionKey} detail={data} onBack={onBack} />
      {data ? <Standing detail={data} /> : null}
      {sessionKey && !missing ? (
        <div className="chat-tabs">
          <Tabs<DetailTab>
            label="Part of the conversation"
            value={tab}
            onChange={setTab}
            options={[
              { value: "transcript", label: "Messages" },
              { value: "runs", label: "Runs" },
              { value: "events", label: "Events" },
            ]}
          />
        </div>
      ) : null}
      {sessionKey && detail.isPending ? (
        <div className="msgs">
          <Skeleton lines={5} />
        </div>
      ) : null}
      {sessionKey && detail.isError && !missing && !data ? (
        <div className="msgs">
          <ErrorState error={detail.error} onRetry={() => void detail.refetch()} />
        </div>
      ) : null}
      {(!sessionKey || data || missing) && (tab === "transcript" || !data) ? (
        <Transcript
          detail={data ?? (missing && sessionKey ? { sessionKey, transcript: [] } : null)}
          queued={mine}
          failed={failed}
          working={working}
        />
      ) : null}
      {data && tab === "runs" ? (
        <div className="chat-table">
          <RunsTable runs={data.runs} />
          <Newest shown={data.runs.length} of={data.runCount} />
        </div>
      ) : null}
      {data && tab === "events" ? (
        <div className="chat-table">
          <EventsTable events={data.events} />
          <Newest shown={data.events.length} of={data.eventCount} />
        </div>
      ) : null}
      {sessionKey && NO_REPLY_SESSION.test(sessionKey) ? (
        <NoReply sessionKey={sessionKey} />
      ) : (
        <Composer
          sessionKey={sessionKey}
          working={working}
          focus={focus}
          onSent={(result, text) => {
            updateQueued((current) =>
              addQueued(current, { key: result.sessionKey, text, eventId: result.eventId }, data?.transcript ?? []),
            );
          }}
          onShow={(key, typing) => {
            setTab("transcript");
            if (!sessionKey) onStart(key, typing);
          }}
        />
      )}
    </section>
  );
}

export function Conversations({ route, navigate }: ViewProps) {
  const composing = route.param === NEW_SESSION;
  const key = composing ? null : route.param;
  const showDetail = route.param !== null;
  /** The conversation just started from the message box, which keeps the focus. */
  const [started, setStarted] = useState<string | null>(null);
  useListScroll(showDetail);
  return (
    <div className="split" data-detail={showDetail ? "true" : "false"}>
      <SessionList route={route} current={key} onNew={() => navigate({ view: "sessions", param: NEW_SESSION })} />
      <Detail
        key={key ?? ""}
        route={route}
        sessionKey={key}
        focus={composing || (key !== null && key === started)}
        onStart={(next, typing) => {
          setStarted(typing ? next : null);
          navigate({ view: "sessions", param: next });
        }}
        onBack={() => navigate({ view: "sessions", param: null })}
      />
    </div>
  );
}
