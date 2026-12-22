import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type MouseEvent, type PointerEvent, type SubmitEvent } from "react";
import { api } from "../../../src/http/ui/contract.js";
import type { BrowserAction, BrowserFrame, BrowserKey, BrowserPoint, BrowserTab } from "../../../src/http/ui/types.js";
import { ErrorState, QueryView } from "../components/ErrorState.js";
import { Badge, Button, EmptyState, Panel, Skeleton } from "../components/primitives.js";
import { useToast } from "../components/Toasts.js";
import { call, errorText } from "../lib/api.js";
import { invalidate, keys, useAction, useBrowserFrame, useBrowserTabs } from "../lib/queries.js";
import { browserHref, sessionHref, type ViewProps } from "../lib/route.js";
import { addPoint, isDrag, pagePoint, pageSize, pickTab } from "../lib/screen.js";

/** The operator's own tab (OPERATOR_TAB on the server). */
const OWN_TAB = "ui:browser";
const KEYS: readonly { key: BrowserKey; label: string }[] = [
  { key: "Enter", label: "Enter" },
  { key: "Tab", label: "Tab" },
  { key: "Backspace", label: "⌫" },
  { key: "Escape", label: "Esc" },
  { key: "ArrowUp", label: "↑" },
  { key: "ArrowDown", label: "↓" },
];

const tabName = (tab: BrowserTab) => (tab.key === OWN_TAB ? "Your tab" : tab.key);

export function Browser({ route, navigate }: ViewProps) {
  const tabs = useBrowserTabs();
  // Without a page in the address, the one on screen stays: a tab that asks for the operator must not take it away mid-use.
  const [stay, setStay] = useState<string | null>(null);
  const selected = pickTab(tabs.data?.tabs ?? [], route.param, stay);
  const next = route.param === null ? (selected?.key ?? null) : null;
  if (next !== stay) setStay(next);
  return (
    <QueryView query={tabs} skeleton={<Skeleton lines={8} />}>
      {(view) => {
        if (!view.enabled)
          return (
            <Panel title="Browser">
              <EmptyState>Browser control is turned off. Set BROWSER=true to use it.</EmptyState>
            </Panel>
          );
        return (
          <div className="grid">
            <OpenPage onOpened={() => navigate({ view: "browser", param: OWN_TAB })} />
            {view.tabs.length > 1 ? (
              <nav className="chips" aria-label="Open pages">
                {view.tabs.map((tab) => (
                  <a
                    key={tab.key}
                    className="btn"
                    href={browserHref(tab.key)}
                    aria-current={tab === selected ? "page" : undefined}
                  >
                    <span className="browser-tab-name">{tabName(tab)}</span>
                    {tab.handover ? (
                      <Badge tone="warn">your turn</Badge>
                    ) : tab.held ? (
                      <Badge tone="info">yours</Badge>
                    ) : null}
                  </a>
                ))}
              </nav>
            ) : null}
            {selected ? (
              <Screen key={selected.key} tab={selected} />
            ) : (
              <Panel title="Pages">
                <EmptyState>
                  {route.param === null
                    ? "The agent has no page open. Open one above to sign in somewhere: the agent stays signed in there afterwards."
                    : "That page is closed. If the agent still needs you, it will open the page again and ask."}
                </EmptyState>
              </Panel>
            )}
          </div>
        );
      }}
    </QueryView>
  );
}

function OpenPage({ onOpened }: { onOpened(): void }) {
  const [url, setUrl] = useState("");
  const box = useRef<HTMLFormElement>(null);
  const client = useQueryClient();
  const open = useAction({
    run: () => call(api.browserOpen, { body: { url, ...screenSize(box.current) } }),
    success: (shown) => `Opened ${shown.title || shown.url}`,
    invalidates: [keys.browserTabs],
    onSuccess: (shown) => {
      client.setQueryData(keys.browserFrame(OWN_TAB), shown);
      setUrl("");
    },
    next: onOpened,
  });
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (url.trim()) open.mutate();
  };
  return (
    <form ref={box} className="browser-open" onSubmit={submit}>
      <input
        value={url}
        onChange={(event) => setUrl(event.target.value)}
        aria-label="Address to open"
        placeholder="Open a page yourself, such as x.com"
        inputMode="url"
        autoCapitalize="none"
        autoComplete="off"
        spellCheck={false}
      />
      <Button type="submit" disabled={open.isPending || !url.trim()}>
        {open.isPending ? "Opening…" : "Open"}
      </Button>
    </form>
  );
}

function screenSize(element: HTMLElement | null): { width: number; height: number } {
  return pageSize({ width: element?.clientWidth ?? 1_280, height: window.innerHeight - 220 });
}

function Screen({ tab }: { tab: BrowserTab }) {
  const box = useRef<HTMLDivElement>(null);
  const client = useQueryClient();
  const toast = useToast();
  const query = useBrowserFrame(tab.key);
  const shown = query.data;
  const show = (next: BrowserFrame) => {
    client.setQueryData(keys.browserFrame(tab.key), next);
    invalidate(client, [keys.browserTabs]);
  };
  const failed = (error: Error) => {
    toast(errorText(error), true);
    invalidate(client, [["browser"]]);
  };
  const control = useMutation({
    mutationFn: (take: boolean) =>
      call(api.browserControl, { body: { key: tab.key, take, ...screenSize(box.current) } }),
    onSuccess: show,
    onError: failed,
  });
  const input = useMutation({
    // One at a time and in order, so quick taps and text arrive as they were made.
    scope: { id: `browser:${tab.key}` },
    mutationFn: (action: BrowserAction) => call(api.browserInput, { body: { key: tab.key, action } }),
    onMutate: () => client.cancelQueries({ queryKey: keys.browserFrame(tab.key) }),
    onSuccess: show,
    onError: failed,
  });
  const close = useAction({
    run: () => call(api.browserClose, { body: { key: tab.key } }),
    success: "Closed the page",
    invalidates: [["browser"]],
  });
  const answer = useAction({
    run: async (decision: "approved" | "denied") => {
      if (decision === "denied") await call(api.browserControl, { body: { key: tab.key, take: false } });
      return await call(api.decideApproval, { params: { id: tab.handover?.approvalId ?? "" }, body: { decision } });
    },
    success: (_result, decision) =>
      decision === "approved" ? "Handed back; the agent carries on" : "The agent carries on without it",
    invalidates: [["browser"], keys.approvals],
  });
  const held = shown?.held ?? tab.held;
  /** With a finger, a swipe scrolls this page unless the operator says it is meant for the picture. */
  const [dragging, setDragging] = useState(false);
  const press = useRef<{ start: number; points: BrowserPoint[] } | null>(null);
  /** The browser also reports a click at the end of a drag. */
  const dragged = useRef(false);
  const point = (event: MouseEvent<HTMLButtonElement>, page: BrowserFrame) =>
    pagePoint({ x: event.clientX, y: event.clientY }, event.currentTarget.getBoundingClientRect(), page);
  const down = (event: PointerEvent<HTMLButtonElement>) => {
    dragged.current = false;
    if (!shown || !event.isPrimary || event.button !== 0 || (event.pointerType !== "mouse" && !dragging)) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    press.current = { start: event.timeStamp, points: [{ ...point(event, shown), at: 0 }] };
  };
  const move = (event: PointerEvent<HTMLButtonElement>) => {
    if (!shown || !press.current) return;
    press.current.points = addPoint(press.current.points, {
      ...point(event, shown),
      at: event.timeStamp - press.current.start,
    });
  };
  const up = (event: PointerEvent<HTMLButtonElement>) => {
    if (!shown || !press.current) return;
    const points = addPoint(
      press.current.points,
      { ...point(event, shown), at: event.timeStamp - press.current.start },
      true,
    );
    press.current = null;
    if (!isDrag(points)) return;
    dragged.current = true;
    input.mutate({ type: "drag", points });
  };
  const click = (event: MouseEvent<HTMLButtonElement>) => {
    // A click made with the keyboard has no place on the page.
    if (!shown || event.detail === 0 || dragged.current) return;
    input.mutate({ type: "click", ...point(event, shown) });
  };
  return (
    <Panel
      title={
        tab.key === OWN_TAB ? (
          "Your tab"
        ) : (
          <a className="wrap" href={sessionHref(tab.key)}>
            {tab.key}
          </a>
        )
      }
      actions={
        <>
          {held ? (
            <Button disabled={control.isPending} onClick={() => control.mutate(false)}>
              {tab.key === OWN_TAB ? "Stop" : "Hand back"}
            </Button>
          ) : (
            <Button variant="primary" disabled={control.isPending} onClick={() => control.mutate(true)}>
              Take over
            </Button>
          )}
          <Button variant="ghost" disabled={close.isPending} onClick={() => close.mutate(undefined)}>
            Close page
          </Button>
        </>
      }
    >
      <div className="stack" ref={box}>
        {tab.handover ? (
          <div className="banner banner-warn browser-ask">
            <p className="wrap">
              <b>The agent needs you:</b> {tab.handover.reason || "do a step on this page"}
            </p>
            <div className="actions">
              <Button
                variant={held ? "primary" : "default"}
                disabled={answer.isPending}
                onClick={() => answer.mutate("approved")}
              >
                I did it
              </Button>
              <Button disabled={answer.isPending} onClick={() => answer.mutate("denied")}>
                Skip it
              </Button>
            </div>
          </div>
        ) : null}
        {query.isError && !shown ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : null}
        {shown ? (
          <>
            <p className="browser-address mono wrap">{shown.url}</p>
            {shown.pages.length > 1 ? (
              <div className="chips">
                {shown.pages.map((page) => (
                  <Button
                    key={page.index}
                    disabled={!held || page.active}
                    onClick={() => input.mutate({ type: "page", index: page.index })}
                  >
                    {page.title.slice(0, 40) || `Page ${page.index + 1}`}
                  </Button>
                ))}
              </div>
            ) : null}
            <button
              type="button"
              className={`screen${held ? " screen-held" : ""}${dragging ? " screen-drag" : ""}`}
              disabled={!held}
              onClick={click}
              onPointerDown={down}
              onPointerMove={move}
              onPointerUp={up}
              onPointerCancel={() => {
                press.current = null;
              }}
              onContextMenu={(event) => event.preventDefault()}
              aria-label={held ? "The page. Tap where you want to click" : "The page"}
            >
              <img
                src={`data:image/jpeg;base64,${shown.image}`}
                width={shown.width}
                height={shown.height}
                alt={shown.title || "The page as it looks now"}
                draggable={false}
              />
            </button>
            {shown.note ? <p className="hint">{shown.note}</p> : null}
            {held ? (
              <Controls
                act={input.mutate}
                type={(text) => input.mutateAsync({ type: "text", text })}
                busy={input.isPending}
                dragging={dragging}
                onDragging={setDragging}
              />
            ) : (
              <p className="hint">
                You are watching. Take over to click and type; the agent leaves the page alone until you hand it back.
              </p>
            )}
          </>
        ) : query.isError ? null : (
          <Skeleton lines={6} />
        )}
      </div>
    </Panel>
  );
}

function Controls({
  act,
  type,
  busy,
  dragging,
  onDragging,
}: {
  act(action: BrowserAction): void;
  type(text: string): Promise<unknown>;
  busy: boolean;
  dragging: boolean;
  onDragging(on: boolean): void;
}) {
  const [text, setText] = useState("");
  const [hidden, setHidden] = useState(false);
  const submit = (event: SubmitEvent) => {
    event.preventDefault();
    if (!text) return;
    // Emptied at once, so a password does not stay in sight; put back when it did not reach the page.
    setText("");
    type(text).catch(() => setText((now) => now || text));
  };
  return (
    <div className="stack">
      <form className="browser-open" onSubmit={submit}>
        <input
          type={hidden ? "password" : "text"}
          value={text}
          onChange={(event) => setText(event.target.value)}
          aria-label="Text to type into the page"
          placeholder="Tap a field on the page, then type here"
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <Button type="submit" disabled={busy || !text}>
          Type
        </Button>
        <Button
          variant="ghost"
          aria-label={hidden ? "Show what you type" : "Hide what you type"}
          onClick={() => setHidden(!hidden)}
        >
          {hidden ? "Show" : "Hide"}
        </Button>
      </form>
      <div className="chips">
        <Button
          variant={dragging ? "primary" : "default"}
          aria-pressed={dragging}
          onClick={() => onDragging(!dragging)}
        >
          Drag or hold
        </Button>
        {KEYS.map(({ key, label }) => (
          <Button key={key} aria-label={key} onClick={() => act({ type: "key", key })}>
            {label}
          </Button>
        ))}
        <Button onClick={() => act({ type: "scroll", by: 500 })}>Scroll down</Button>
        <Button onClick={() => act({ type: "scroll", by: -500 })}>Scroll up</Button>
        <Button onClick={() => act({ type: "back" })}>Back</Button>
        <Button onClick={() => act({ type: "reload" })}>Reload</Button>
      </div>
      {dragging ? (
        <p className="hint">
          Drag or press on the picture. The page gets the same movement once you let go, so hold as long as it asks.
        </p>
      ) : null}
      <p className="hint">
        What you type is not stored. The page goes back to the agent after 10 minutes without a tap.
      </p>
    </div>
  );
}
