import { useEffect, useId, useMemo, useRef, useState } from "react";
import { findTargets, SCREENS, type Target } from "../lib/jump.js";
import { useCatalog, useDashboard, useGoals, useMemoryFiles, useSchedules, useSessions } from "../lib/queries.js";
import type { Route } from "../lib/route.js";
import { useDebounced } from "../lib/use-debounced.js";
import { IconSearch } from "./icons.js";
import { Button } from "./primitives.js";

const NAMED = 8;
const CONVERSATIONS = 6;
/** One line fits less. All of a long instruction would be read out for each option. */
const SHOWN_DETAIL = 160;

/** Screens and named things from what is loaded here, then conversations from a search over all of them. */
function useTargets(query: string): { targets: Target[]; searching: boolean } {
  const search = useDebounced(query.trim(), 200);
  const sessions = useSessions(search);
  const routines = useSchedules().data?.routines;
  const files = useMemoryFiles().data?.files;
  const servers = useDashboard().data?.mcp.servers;
  const goals = useGoals().data?.goals;
  const agents = useCatalog().data?.agents;
  const named = useMemo<Target[]>(
    () => [
      ...SCREENS,
      ...(routines ?? []).map(({ name, instruction }) => ({
        id: `routine:${name}`,
        kind: "Routine",
        label: name,
        detail: instruction,
        route: { view: "schedules", param: name } as const,
      })),
      ...(servers ?? []).map(({ id, name, url }) => ({
        id: `mcp:${id}`,
        kind: "MCP server",
        label: name,
        detail: url,
        route: { view: "mcp", param: id } as const,
      })),
      ...(goals ?? []).map(({ slug, outcome }) => ({
        id: `goal:${slug}`,
        kind: "Goal",
        label: slug,
        detail: outcome,
        route: { view: "goals", param: slug } as const,
      })),
      ...(agents ?? []).map(({ name, description }) => ({
        id: `agent:${name}`,
        kind: "Agent",
        label: name,
        detail: description,
        route: { view: "agents", param: null } as const,
      })),
      // The file of a goal would only stand beside the goal.
      ...(files?.filter(({ path }) => !path.startsWith("goals/")) ?? []).map(({ path }) => ({
        id: `memory:${path}`,
        kind: "Memory",
        label: path,
        detail: "",
        route: { view: "memory", param: path } as const,
      })),
    ],
    [routines, servers, goals, agents, files],
  );
  const conversations = (sessions.data?.sessions ?? []).slice(0, CONVERSATIONS).map((row) => ({
    id: `session:${row.sessionKey}`,
    kind: "Conversation",
    label: row.title ?? row.sessionKey,
    detail: row.title ? row.sessionKey : "",
    route: { view: "sessions", param: row.sessionKey } as const,
  }));
  return {
    // Before anything is typed, the latest conversations are the likely goal.
    targets: query.trim() ? [...findTargets(named, query, NAMED), ...conversations] : [...conversations, ...SCREENS],
    searching: query.trim() !== search || sessions.isFetching,
  };
}

function Search({ onPick, onClose }: { onPick(route: Route): void; onClose(): void }) {
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const { targets, searching } = useTargets(query);
  const list = useId();
  const current = Math.min(at, Math.max(0, targets.length - 1));
  const box = useRef<HTMLDivElement>(null);
  // Re-run when the choice moves.
  useEffect(() => {
    box.current?.children[current]?.scrollIntoView({ block: "nearest" });
  }, [current]);
  const move = (by: number) => setAt((current + by + targets.length) % Math.max(1, targets.length));
  return (
    <div className="jump">
      <div className="jump-head">
        <div className="search">
          <IconSearch />
          <input
            type="search"
            role="combobox"
            aria-label="Jump to a screen, conversation, routine, goal or file"
            aria-expanded={targets.length > 0}
            aria-controls={list}
            aria-autocomplete="list"
            aria-activedescendant={targets.length ? `${list}-${current}` : undefined}
            placeholder="Jump to…"
            autoComplete="off"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setAt(0);
            }}
            onKeyDown={(event) => {
              // Enter also ends a word in Japanese, Chinese and Korean input.
              if (event.nativeEvent.isComposing) return;
              const target = targets[current];
              if (event.key === "ArrowDown") move(1);
              else if (event.key === "ArrowUp") move(-1);
              else if (event.key === "Enter" && target) onPick(target.route);
              else return;
              event.preventDefault();
            }}
          />
        </div>
        <Button variant="ghost" onClick={onClose}>
          Close
        </Button>
      </div>
      <div ref={box} id={list} className="jump-list" role="listbox" aria-label="Places">
        {targets.map((target, index) => (
          // The keyboard moves through the options from the input, as aria-activedescendant says.
          <button
            type="button"
            tabIndex={-1}
            key={target.id}
            id={`${list}-${index}`}
            role="option"
            aria-selected={index === current}
            className="jump-item"
            onClick={() => onPick(target.route)}
          >
            <span className="jump-text">
              <span className="jump-label">{target.label}</span>
              {target.detail ? <span className="jump-detail">{target.detail.slice(0, SHOWN_DETAIL)}</span> : null}
            </span>
            <span className="jump-kind">{target.kind}</span>
          </button>
        ))}
      </div>
      <p className="jump-foot" role="status">
        {targets.length === 0 && !searching ? "Nothing matches." : searching ? "Searching conversations…" : ""}
      </p>
    </div>
  );
}

/** One box to get to any screen, conversation, routine, goal, MCP server, agent or memory file. */
export function JumpBox({ open, onClose, navigate }: { open: boolean; onClose(): void; navigate(route: Route): void }) {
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
      className="dialog jump-dialog"
      aria-label="Jump to"
      // The browser sends this a moment after closing, when the box may be open again.
      onClose={(event) => (event.currentTarget.open ? undefined : onClose())}
    >
      {open ? (
        <Search
          onClose={onClose}
          onPick={(route) => {
            onClose();
            navigate(route);
          }}
        />
      ) : null}
    </dialog>
  );
}
