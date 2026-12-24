import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { api } from "../../../src/http/ui/contract.js";
import { call } from "../lib/api.js";
import { plural } from "../lib/format.js";
import { blockers, deadEvents, streamNotice } from "../lib/attention.js";
import { clearAlerts, onAlertTapped } from "../lib/alerts.js";
import { useSession } from "../lib/auth.js";
import { DENIAL_FORM, forgetFormsBut, hasUnsaved, QUESTION_FORM } from "../lib/drafts.js";
import { selectRunning, useLiveState } from "../lib/live.js";
import { useStreamStatus } from "../lib/stream-status.js";
import { useAction, useDashboard } from "../lib/queries.js";
import { formatRoute, VIEW_GROUPS, VIEWS, viewMeta, type Route, type ViewId } from "../lib/route.js";
import { nextTheme, readTheme, storeTheme, type ThemeChoice } from "../lib/theme.js";
import { useConfirm } from "./ConfirmDialog.js";
import {
  IconHelp,
  IconMoon,
  IconMore,
  IconPause,
  IconPlay,
  IconSearch,
  IconSignOut,
  IconSun,
  IconSystem,
  VIEW_ICONS,
} from "./icons.js";
import { JumpBox } from "./JumpBox.js";
import { NoticeList } from "./Notices.js";
import { Button } from "./primitives.js";

const MOBILE_TABS: readonly ViewId[] = ["overview", "live", "sessions", "approvals"];

function Brand({ name }: { name: string }) {
  return (
    <div className="brand">
      <span className="mark" aria-hidden="true" />
      <span className="brand-text">
        <b title={name}>{name}</b>
        <small>control</small>
      </span>
    </div>
  );
}

function Identity() {
  const { operator, signOut } = useSession();
  return (
    <div className="identity">
      {operator.via === "tailscale" ? (
        <p>
          Signed in with Tailscale
          <br />
          <b className="wrap">{operator.login}</b>
          {operator.node ? (
            <>
              <br />
              <span className="muted">on {operator.node}</span>
            </>
          ) : null}
        </p>
      ) : (
        <p>Signed in with {operator.via === "password" ? "a password" : "the operator secret"}</p>
      )}
      {operator.via !== "tailscale" ? (
        <Button variant="ghost" size="small" className="sign-out" icon={<IconSignOut />} onClick={signOut}>
          Sign out
        </Button>
      ) : null}
    </div>
  );
}

function NavLink({
  id,
  current,
  badge,
  onNavigate,
}: {
  id: ViewId;
  current: ViewId;
  badge: number;
  onNavigate?: () => void;
}) {
  const meta = viewMeta(id);
  const Icon = VIEW_ICONS[id];
  const index = VIEWS.findIndex((view) => view.id === id);
  const digit = index < 10 ? String((index + 1) % 10) : "";
  return (
    <a
      href={formatRoute({ view: id, param: null })}
      className="nav-link"
      aria-current={id === current ? "page" : undefined}
      title={`${meta.label}${digit ? ` (${digit})` : ""}`}
      onClick={onNavigate}
    >
      <Icon />
      <span className="nav-label">{meta.label}</span>
      <span className="nav-short">{meta.short}</span>
      {badge > 0 ? (
        <span className="nav-badge">
          {badge}
          <span className="sr-only"> waiting</span>
        </span>
      ) : null}
    </a>
  );
}

/** What runs, and whether there is something newer. */
function Version({ onNavigate }: { onNavigate?: () => void }) {
  const data = useDashboard().data;
  if (!data) return null;
  return (
    <a className="version" href={formatRoute({ view: "system", param: "updates" })} onClick={onNavigate}>
      <span className="mono">v{data.version}</span>
      {data.update ? <span className="version-new">Update available</span> : null}
    </a>
  );
}

/** What waits in each view, shown as a count beside it. */
type Waiting = Partial<Record<ViewId, number>>;

function Sidebar({ view, waiting, name }: { view: ViewId; waiting: Waiting; name: string }) {
  const nav = useRef<HTMLElement>(null);
  // The list scrolls on short screens: keep the current view in sight.
  // Re-run when the view changes.
  useEffect(() => {
    nav.current?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
  }, [view]);
  return (
    <aside className="sidebar" aria-label="Main">
      <Brand name={name} />
      <nav ref={nav} className="nav" aria-label="Views">
        {VIEW_GROUPS.map((group) => (
          <div key={group} className="nav-group">
            <p className="nav-group-label">{group}</p>
            {VIEWS.filter((meta) => meta.group === group).map((meta) => (
              <NavLink key={meta.id} id={meta.id} current={view} badge={waiting[meta.id] ?? 0} />
            ))}
          </div>
        ))}
      </nav>
      <Identity />
      <Version />
    </aside>
  );
}

function ThemeButton() {
  const [theme, setTheme] = useState<ThemeChoice>(readTheme);
  const Icon = theme === "light" ? IconSun : theme === "dark" ? IconMoon : IconSystem;
  return (
    <button
      type="button"
      className="icon-btn"
      title={`Theme: ${theme} (click for ${nextTheme(theme)})`}
      aria-label={`Theme: ${theme}. Switch to ${nextTheme(theme)}`}
      onClick={() => {
        const next = nextTheme(theme);
        storeTheme(next);
        setTheme(next);
      }}
    >
      <Icon />
    </button>
  );
}

function TopBar({ view, onHelp, onJump }: { view: ViewId; onHelp(): void; onJump(): void }) {
  const meta = viewMeta(view);
  const status = useStreamStatus();
  const running = useLiveState(selectRunning);
  const dashboard = useDashboard();
  const confirm = useConfirm();
  const stopped = dashboard.data?.metrics.stopped ?? false;
  const toggle = useAction({
    run: (stop: boolean) => call(api.stop, { body: { stop } }),
    success: (result) => (result.stopped ? "Agent paused" : "Agent resumed"),
    invalidates: [],
  });
  const streamLabel = status === "live" ? "Live feed" : status === "offline" ? "Offline" : "Connecting";
  const streamTone = status === "live" ? "ok" : status === "offline" ? "bad" : "neutral";
  return (
    <header className="topbar">
      <div className="topbar-title">
        <h1>
          <span className="title-full">{meta.label}</span>
          <span className="title-short">{meta.short}</span>
        </h1>
        <p className="muted">{meta.description}</p>
      </div>
      <div className="topbar-actions">
        <span className={`pill pill-${streamTone} pill-stream`} title="Live feed connection">
          <span className="pill-text">{streamLabel}</span>
        </span>
        {/* Says nothing while the page cannot know. */}
        {stopped || (status !== "offline" && dashboard.data) ? (
          <span
            className={`pill pill-state ${stopped ? "pill-warn" : running ? "pill-ok pill-pulse" : "pill-neutral"}`}
          >
            {stopped ? "Paused" : running ? `${running} running` : "Idle"}
          </span>
        ) : null}
        <Button
          variant={stopped ? "primary" : "default"}
          className="pause-btn"
          icon={stopped ? <IconPlay /> : <IconPause />}
          disabled={toggle.isPending}
          onClick={async () => {
            if (!stopped) {
              const ok = await confirm({
                title: "Pause the agent?",
                body: "Running work is interrupted and retried after you resume.",
                confirm: "Pause agent",
                tone: "warn",
              });
              if (!ok) return;
            }
            toggle.mutate(!stopped);
          }}
        >
          <span className="hide-narrow">{stopped ? "Resume agent" : "Pause agent"}</span>
          <span className="show-narrow">{stopped ? "Resume" : "Pause"}</span>
        </Button>
        <button
          type="button"
          className="icon-btn"
          aria-label="Jump to"
          title="Jump to a screen, conversation or file (Ctrl+K)"
          onClick={onJump}
        >
          <IconSearch />
        </button>
        <ThemeButton />
        <button
          type="button"
          className="icon-btn hide-mobile"
          aria-label="Keyboard shortcuts"
          title="Keyboard shortcuts (?)"
          onClick={onHelp}
        >
          <IconHelp />
        </button>
      </div>
    </header>
  );
}

function MobileNav({ view, waiting }: { view: ViewId; waiting: Waiting }) {
  const sheet = useRef<HTMLDialogElement>(null);
  const moreActive = !MOBILE_TABS.includes(view);
  const elsewhere = VIEWS.reduce((sum, meta) => sum + (MOBILE_TABS.includes(meta.id) ? 0 : (waiting[meta.id] ?? 0)), 0);
  const close = () => sheet.current?.close();
  return (
    <>
      <nav className="mobile-nav" aria-label="Views">
        {MOBILE_TABS.map((id) => {
          const Icon = VIEW_ICONS[id];
          const badge = waiting[id] ?? 0;
          return (
            <a
              key={id}
              href={formatRoute({ view: id, param: null })}
              className="tab"
              aria-current={id === view ? "page" : undefined}
            >
              <span className="tab-icon">
                <Icon />
                {badge > 0 ? (
                  <span className="tab-badge">
                    {badge}
                    <span className="sr-only"> waiting</span>
                  </span>
                ) : null}
              </span>
              <span>{viewMeta(id).short}</span>
            </a>
          );
        })}
        <button
          type="button"
          className="tab"
          aria-current={moreActive ? "page" : undefined}
          aria-haspopup="dialog"
          onClick={() => sheet.current?.showModal()}
        >
          <span className="tab-icon">
            <IconMore />
            {elsewhere > 0 ? (
              <span className="tab-badge">
                {elsewhere}
                <span className="sr-only"> waiting</span>
              </span>
            ) : null}
          </span>
          <span>More</span>
        </button>
      </nav>
      <dialog ref={sheet} className="sheet" aria-label="More views">
        <div className="sheet-body">
          <div className="sheet-grip" aria-hidden="true" />
          {VIEW_GROUPS.map((group) => {
            const items = VIEWS.filter((meta) => meta.group === group && !MOBILE_TABS.includes(meta.id));
            if (items.length === 0) return null;
            return (
              <div key={group} className="nav-group">
                <p className="nav-group-label">{group}</p>
                {items.map((meta) => (
                  <NavLink key={meta.id} id={meta.id} current={view} badge={waiting[meta.id] ?? 0} onNavigate={close} />
                ))}
              </div>
            );
          })}
          <Identity />
          <Version onNavigate={close} />
          <Button className="sheet-close" onClick={close}>
            Close
          </Button>
        </div>
      </dialog>
    </>
  );
}

function HelpDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (open && !el.open) el.showModal();
    if (!open && el.open) el.close();
  }, [open]);
  return (
    <dialog
      ref={dialog}
      className="dialog"
      aria-labelledby="help-title"
      // The browser sends this a moment after closing, when the help may be open again.
      onClose={(event) => (event.currentTarget.open ? undefined : onClose())}
    >
      <div className="dialog-body">
        <h2 id="help-title">Keyboard shortcuts</h2>
        <table className="table shortcuts">
          <tbody>
            {VIEWS.map((meta, index) => (
              <tr key={meta.id}>
                <td>{meta.label}</td>
                <td>
                  <kbd>g</kbd> <kbd>{meta.key}</kbd>
                  {index < 10 ? (
                    <>
                      {" "}
                      or <kbd>{(index + 1) % 10}</kbd>
                    </>
                  ) : null}
                </td>
              </tr>
            ))}
            <tr>
              <td>Jump to anything</td>
              <td>
                <kbd>Ctrl</kbd> or <kbd>⌘</kbd> <kbd>k</kbd>
              </td>
            </tr>
            <tr>
              <td>Focus search</td>
              <td>
                <kbd>/</kbd>
              </td>
            </tr>
            <tr>
              <td>Send a message</td>
              <td>
                <kbd>Ctrl</kbd> <kbd>Enter</kbd>
              </td>
            </tr>
            <tr>
              <td>Close a dialog</td>
              <td>
                <kbd>Esc</kbd>
              </td>
            </tr>
            <tr>
              <td>This help</td>
              <td>
                <kbd>?</kbd>
              </td>
            </tr>
          </tbody>
        </table>
        <div className="dialog-actions">
          <Button variant="primary" onClick={onClose}>
            Close
          </Button>
        </div>
      </div>
    </dialog>
  );
}

function isTyping(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement && (target.isContentEditable || Boolean(target.closest("input, textarea, select")))
  );
}

/** Ctrl or Command with K opens the jump box, also while typing. Digits jump to the first ten views, `g` then a letter to any, `/` to search, `?` to help. */
function useShortcuts(navigate: (route: Route) => void, onHelp: () => void, onJump: () => void) {
  useEffect(() => {
    let leader = 0;
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k") {
        event.preventDefault();
        if (!document.querySelector("dialog[open]")) onJump();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) return;
      if (document.querySelector("dialog[open]")) return;
      const now = Date.now();
      if (now - leader < 1_500) {
        leader = 0;
        const target = VIEWS.find((meta) => meta.key === event.key.toLowerCase());
        if (target) {
          event.preventDefault();
          navigate({ view: target.id, param: null });
        }
        return;
      }
      if (event.key === "g") {
        leader = now;
        return;
      }
      if (event.key === "?") {
        event.preventDefault();
        onHelp();
        return;
      }
      if (event.key === "/") {
        const search = document.querySelector<HTMLInputElement>("[data-search]");
        if (search) {
          event.preventDefault();
          search.focus();
        }
        return;
      }
      const index = "1234567890".indexOf(event.key);
      const target = index >= 0 ? VIEWS[index] : undefined;
      if (target) navigate({ view: target.id, param: null });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [navigate, onHelp, onJump]);
}

/** An answer typed here to what somebody else has answered, or nobody waits for, is not something to keep. */
function useForgetAnswered(): void {
  const data = useDashboard().data;
  useEffect(() => {
    if (!data) return;
    forgetFormsBut(
      QUESTION_FORM,
      data.mcp.elicitations.map((item) => item.id),
    );
    // With many approvals the dashboard names only the newest.
    if (data.metrics.deferredPending <= data.approvals.length)
      forgetFormsBut(
        DENIAL_FORM,
        data.approvals.map((item) => item.id),
      );
  }, [data]);
}

export function Shell({
  route,
  navigate,
  loading,
  children,
}: {
  route: Route;
  navigate(route: Route): void;
  loading: boolean;
  children: ReactNode;
}) {
  const { whoami } = useSession();
  const dashboard = useDashboard();
  const [help, setHelp] = useState(false);
  const openHelp = useCallback(() => setHelp(true), []);
  const [jump, setJump] = useState(false);
  const openJump = useCallback(() => setJump(true), []);
  const status = useStreamStatus();
  const data = dashboard.data;
  const pending = data?.metrics.deferredPending ?? 0;
  const waiting: Waiting = data
    ? {
        approvals: pending,
        mcp: data.mcp.elicitations.length,
        logs: deadEvents(data) + data.metrics.outboxFailed,
        agents: data.pendingSkills,
        plugins: data.plugins.length,
        webhooks: data.webhookProblems.length,
        models: data.signInTo ? 1 : 0,
        system: data.update ? 1 : 0,
      }
    : {};
  const stream = streamNotice(status, dashboard.dataUpdatedAt);
  const notices = [...(data ? blockers(data) : []), ...(stream ? [stream] : [])];
  const name = dashboard.data?.agentName ?? whoami.agentName;
  useShortcuts(navigate, openHelp, openJump);

  useEffect(() => onAlertTapped(() => navigate({ view: "approvals", param: null })), [navigate]);
  const settled = data !== undefined && pending === 0;
  useEffect(() => {
    if (settled) void clearAlerts();
  }, [settled]);

  useEffect(() => {
    document.title = `${pending ? `(${pending}) ` : ""}${viewMeta(route.view).label} · ${name}`;
  }, [pending, name, route.view]);

  useForgetAnswered();

  // Drafts live in this page only: ask before a reload or a closed tab drops them.
  useEffect(() => {
    const ask = (event: BeforeUnloadEvent) => {
      if (hasUnsaved()) event.preventDefault();
    };
    window.addEventListener("beforeunload", ask);
    return () => window.removeEventListener("beforeunload", ask);
  }, []);

  // Opening an entry removes the link that had the focus; without this a keyboard would start again at the top of the page.
  const place = formatRoute(route);
  const focusedFor = useRef(place);
  useEffect(() => {
    if (loading || focusedFor.current === place) return;
    focusedFor.current = place;
    if (document.activeElement === document.body) document.getElementById("main")?.focus({ preventScroll: true });
  }, [place, loading]);

  return (
    <div className="shell">
      <button type="button" className="skip-link" onClick={() => document.getElementById("main")?.focus()}>
        Skip to content
      </button>
      <Sidebar view={route.view} waiting={waiting} name={name} />
      <div className="workspace">
        <TopBar view={route.view} onHelp={openHelp} onJump={openJump} />
        <NoticeList label="Status" items={notices} />
        <p className="sr-only" role="status">
          {[
            ...notices.map((notice) => notice.title),
            ...(pending ? [`${plural(pending, "approval waits", "approvals wait")} for you.`] : []),
          ].join(" ")}
        </p>
        <main id="main" className="view" tabIndex={-1} aria-busy={loading}>
          {children}
        </main>
      </div>
      <MobileNav view={route.view} waiting={waiting} />
      <JumpBox open={jump} onClose={() => setJump(false)} navigate={navigate} />
      <HelpDialog open={help} onClose={() => setHelp(false)} />
    </div>
  );
}
