# Control UI design (React)

Status: built. Sections 1 to 3 give the decisions and their reasons, sections 4 to 12 describe the UI as it is, and sections 14 to 17 the rules for its look and behaviour. Where a later section differs from an earlier one, the later one wins. It replaced one page of HTML, CSS and JS embedded in a string.

The rules every change has to meet, as a checklist, are in the [`control-ui` skill](../.claude/skills/control-ui/SKILL.md), which coding agents load by themselves.

## 1. Decision: React + Vite SPA, not Next.js

The control UI is a private operator console for one person, served by the
agent's own HTTP server on loopback or a Tailscale unix socket.

| Need | React + Vite (static SPA) | Next.js |
| --- | --- | --- |
| Runs inside the existing `node:http` server, one process, one port | Yes: static files in `dist/ui` | No: needs its own Node server, or `output: export` which gives up everything Next adds |
| Strict CSP with no inline script or style | Yes: `script-src 'self'; style-src 'self'` | App Router streams inline scripts; needs per-request nonces through middleware |
| Operator session cookie or Tailscale identity | Same-origin fetch | Server components would need to forward operator identity |
| SEO, SSR, image optimisation, edge routes | Not needed | The main reasons to pick Next, none apply |
| Runtime dependency weight in the Docker image | Zero (build-time only) | `next` + React at runtime, larger attack surface next to an agent with shell access |
| Live feed over a `fetch` stream | Plain client code | Plain client code |

So: **React 19 + Vite + TypeScript, built to static assets and served by the
existing server.** React and Vite are `devDependencies`; the runtime image
gains only files.

## 2. Goals and non-goals

Goals

1. Feature parity with the page it replaced: every view, action and keyboard shortcut.
2. Add **Goals** (goals, heartbeat, offers and the outreach budget from PR 15).
3. Real components, typed end to end against the server's read models.
4. Keep the security posture: no inline code, no third-party origins, same auth and CSRF header, data rendered as text.
5. Better phone use over Tailscale: bottom tab bar, large approve/deny targets, no horizontal scroll.

Non-goals: changing auth, changing existing API response shapes, adding a
component library or CSS framework, server-side rendering, i18n.

## 3. Stack

| Concern | Choice | Why |
| --- | --- | --- |
| View | React 19, function components, hooks | |
| Build | Vite + `@vitejs/plugin-react` | Hashed assets, fast dev server with an `/api` proxy |
| Server state | `@tanstack/react-query` | Cache, polling, invalidation after writes and on live events |
| Routing | Hash routes with a small `useRoute()` hook (no router dependency) | Works at `/` and `/ui` with no server fallback; keeps today's `#/sessions/<key>` links |
| Styling | Plain CSS files with design tokens as custom properties | No runtime style injection, so `style-src 'self'` holds. Dynamic sizes (chart bars) are set through the `style` prop, which React writes through the CSSOM and CSP allows |
| Icons | Inline SVG React components in `ui/src/components/icons.tsx` | No icon font or CDN |
| Types | `src/http/ui/types.ts` (response shapes, no code) and `contract.ts` (the route table) | One definition for server, UI and remote CLI |
| Tests | `bun test` for pure logic; a Playwright smoke script for the built app | No second test runner |

No other runtime packages. Fonts are bundled (section 16).

## 4. Repository layout

```text
ui/
  index.html              static shell: <div id="root">, one module script, no inline code
  vite.config.ts          root ui/, base "/ui/", outDir ../dist/ui, dev proxy /api -> 127.0.0.1:8787
  tsconfig.json           DOM libs, jsx react-jsx, strict flags matching the root config, noEmit
  src/
    main.tsx              createRoot, QueryClientProvider, <App/>
    App.tsx               auth gate or shell
    styles/               tokens.css, base.css, components.css, views.css
    sw.ts                 service worker: approval alerts while no page is open
    theme-boot.ts         sets the theme before the first paint
    view-registry.ts      one lazy import per view, fetched ahead
    lib/                  no components; the main ones:
      api.ts              call(api.<route>, ...): headers, 401 handling, typed by the contract
      auth.tsx            AuthProvider: session, whoami, sign in/out
      stream.ts, sse.ts   SSE-over-fetch client (reconnect, watchdog, since=) and its frame parser
      live.tsx            LiveProvider; live-reducer.ts and live-store.ts hold the feed and active runs
      route.ts            the list of views, hash parsing/formatting; use-route.ts is the hook
      format.ts           relative time, tokens, money, bytes, JSON pretty-print
      queries.ts          useQuery/useMutation hooks per endpoint; query-keys.ts names them
      attention.ts        what waits for the operator; describe-call.ts puts a tool call in words
    components/           Shell (sidebar, tab bar, top bar), primitives.tsx (panel, badge, button, ...),
                          form.tsx, DataTable, ConfirmDialog, Toasts, ApprovalCard, RunCard, FeedItem,
                          Markdown, Notices, JumpBox, StopRun, TaskList, ...
    views/                one file for each of the 20 views in section 7
src/http/ui/
  types.ts, contract.ts   response shapes and the route table, shared with the UI
  api.ts                  read models
  snapshot.ts             dashboard snapshot
  static.ts               serves dist/ui with CSP and cache headers
```

## 5. Serving and security

`src/http/ui/static.ts` exports `serveUi(req, res, url): boolean`.

- `GET /` and `GET /ui` return `index.html` with `cache-control: no-store`.
- `GET /ui/assets/<file>` returns a built asset with
  `cache-control: public, max-age=31536000, immutable` (Vite hashes the names).
  `vite.config.ts` uses `base: "/ui/"`, so `index.html` references
  `/ui/assets/...` absolutely and works from both `/` and `/ui`.
- Only files listed in the directory at startup are served: the name is looked
  up in a `Map` built from `readdirSync(dist/ui/assets)`, never joined into a
  path from the request. Anything else is 404. Content types come from a fixed
  table (`.js`, `.css`, `.svg`, `.woff2`, `.map`).
- The UI directory is found relative to the module: `dist/ui` beside the
  compiled server, or `../../dist/ui` when running from `src` with `bun run dev`.
  An optional `UI_DIR` setting overrides it. If no build is present, `/ui`
  answers with a short static page that says to run `bun run build`. The standalone
  executable has the same files embedded.
- CSP for the document:
  `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`.
  `x-frame-options: DENY`, `x-content-type-options: nosniff`
  and `referrer-policy: no-referrer` come from `BASE_HEADERS`.
- Vite settings that keep this true: `build.modulePreload.polyfill: false`,
  `build.assetsInlineLimit: 0`, `build.cssCodeSplit: false`, no
  `dangerouslySetInnerHTML` anywhere, no `eval`-style source maps.
- Static assets are served without authentication, as the page is. They
  contain no operator data.
- Sign-in creates an HttpOnly session cookie. Every write carries `x-nightporter-csrf: 1`.
  `/api/whoami` selects the gate or shell. A 401 returns to the gate.
- The agent name comes from `/api/whoami` and is set as `document.title` in
  code. Nothing is templated into HTML.

## 6. API

Every route is in `src/http/ui/contract.ts`. Goals and outreach use these:

| Route | Returns / does |
| --- | --- |
| `GET /api/goals` | `{ goals: Goal[], maxActive, heartbeat: { cron, routine } }` from `listGoals(config.memoryDir)`; `routine` is the heartbeat routine row with its last run, or null |
| `POST /api/goals/<slug>/status` | body `{ status }`, one of `GOAL_STATUSES`; validates slug with `GOAL_SLUG`; calls `setGoalStatus`; 404 for an unknown goal, 400 for a bad status |
| `GET /api/outreach` | `{ state: OutreachState, config: { maxPerDay, hours, backoffDays }, sentLast24h, offers: Offer[] }` from `outreachState` and `listOffers` |
| `POST /api/outreach/reopen` | body `{ topic }`; calls `reopenTopic`; returns `{ ok, reopened }` |

The operator may pause, resume, complete or abandon a goal and reopen a declined
topic. Creating and editing goal text stays with the agent (code owns the file
format); the UI links to a conversation to ask it in.

## 7. Information architecture

Groups in the sidebar, set apart by space and named only to a screen reader, in order:

- **Operate**: Overview, Live runs, Conversations, Approvals (badge: pending count), Browser
- **Plan**: Goals, Schedules
- **Capabilities**: Agents & skills, Memory, MCP servers (badge: open questions), Models, Plugins, Webhooks (badges: what does not work); Agents & skills has a badge for skills to review
- **Govern**: Usage, Policy, Audit log, Secrets, Logs (badge: given-up events and unconfirmed deliveries), Checkpoints, System

Routes: `#/overview`, `#/live`, `#/sessions[/<key>|/new conversation]`, `#/approvals`, `#/browser[/<page>]`, `#/goals[/<slug>]`,
`#/schedules[/<routine>]`, `#/agents`, `#/memory[/<path>]`, `#/usage`, `#/policy`, `#/audit`, `#/secrets`,
`#/logs[/<status>|/outbox]`, `#/mcp[/<id>|/new]`, `#/models`, `#/plugins`, `#/webhooks[/<name>|/new webhook]`, `#/checkpoints[/<id>]`, `#/system`. Unknown hashes go to Overview. What is selected is part of the route, so the back button works. A tab, a filter and a search follow in a query, as in `#/live?show=errors`; they change the address in place, so Back leaves the view and does not undo each one (`useChoice`, `useFilter` and `useSearch` in `lib/use-route.ts`).

Top bar: view title, a link to the runs at work while there are any (not on the two
screens that list them), Pause/Resume agent button, theme toggle
(system, light, dark; stored in `localStorage` as `nightporter_theme`, applied as
`data-theme` on `<html>`).

Mobile (`max-width: 760px`): the sidebar becomes a fixed bottom tab bar with
Overview, Live, Chat, Approvals (badge) and More. More opens a sheet with the
other views and Sign out. Split views (Conversations, Memory, Goals) show the
list first and the detail as a pushed screen with a Back control. Touch targets
are at least 44px. Tables that do not fit collapse to stacked cards.

## 8. Views

Each view is a component under `views/`, loaded with its own query, and wrapped
in an error boundary that shows the error and a Retry button without taking
down the shell. Loading shows one skeleton in the shape of the screen
(`ScreenSkeleton`), the same one until the data is there. A section with nothing
in it is not shown, unless it is what the screen is about; an empty state has a
button only when the operator can add what is missing.

| View | Content | Actions |
| --- | --- | --- |
| Overview | What waits for the operator, in one list (`WaitingList`): calls to approve, each opening in its row, then the notices of `lib/attention.ts`; Runs: those at work, then the last twelve with their outcome | Approve/Deny, open what a notice points to, stop a run |
| Live runs | Runs at work with their current step; background tasks; full feed with filters (all, tools, text, errors), a button to hold it, subagent items indented by depth | Stop a run or a task, clear the feed, open a conversation |
| Conversations | Session list with search; transcript with user/assistant bubbles and tool calls as disclosures; runs and events tabs; a line when it read untrusted content | Send message (Enter sends, Shift+Enter newline), New conversation, Mark as trusted (confirm dialog) |
| Approvals | The same list as on the Overview, with every waiting call. A row says what the call does (`lib/describe-call.ts`), with the command, message or new text of an edit open (and what it replaces under a label) and the exact arguments in a disclosure; every argument appears, if only cut short; Decided table with who decided; alerts on devices | Approve, Always allow (only when the server offers a rule, with what it covers), Deny (button disabled while its request runs) |
| Browser | The agent's open pages and a picture of the chosen one | Open a page, take over, click and type, hand it back, close it |
| Goals | Goals list grouped by status; detail with Outcome, Done when, Current state and Next step, and a warning when untrusted content shaped it; Heartbeat (schedule, next and last run); offers table with the reason when none is allowed now, and the budget in its help | Pause, Resume, Complete, Abandon (confirm); Reopen topic |
| Schedules | Routines table (when it runs, in words; next due, last run), routine detail with form and recent runs, the heartbeat and dreaming when they are off, timers | New, create, save, Run now, Pause/Resume, Delete (confirm), Turn on, Cancel a timer |
| Agents & skills | Agent cards (model, tools, max turns, prompt disclosure); installed skills; pending skills with content | Install, Reject |
| Memory | File tree; file content as monospace text | Edit, Delete (with the version that was read; refused when it changed) |
| Usage | Today's run and token limits as meters; day range tabs (7, 14, 30, 90); estimated spend, in total, by day as bars and by agent; wallet balance and ledger | Fund wallet (form and idempotency key kept until success, also when you leave the page) |
| Policy | Permission rules with their last use and end date; the rules of the policy, what each tool does when none matches, and the tools that ask after untrusted content | Add rule, Remove |
| Audit log | Decisions in words with who and when, newest first; tool calls (all, suspicious, refused) with outcome and flags; whether both chains are intact | Check the log (optionally against a noted hash) |
| Secrets | Catalog, with a warning when 1Password is needed and not set up; vault entries; access audit | none |
| Logs | Inbox events in words with a status filter and the last error; outbox with the reason a delivery failed | Retry a given-up event; send a failed message again; say whether an uncertain one arrived |
| MCP servers | Server list with state; detail with what the server offers and its settings (stored secrets are never shown); open questions | Add, save, test, sign in, remove (confirm), answer, decline |
| Models | Providers with how each signs in and which one answers | Check, use, change the model, enter or remove a key, sign in with ChatGPT or OpenRouter, sign out |
| Plugins | What is on, its last check and what is wrong with it; what is off | Check now |
| Webhooks | Services with state and last event; detail with the address, how to set it up, the routines that start on it and its settings; a new secret once; entries with a mistake | Add, save, turn off, remove (confirm), new routine |
| Checkpoints | Saved states of the workspace; files that differ from now, with their patch | Restore a file or everything (confirm; saves the current state first) |
| System | Version and updates with release notes; who can reach the service, with findings; connections; CPU, memory, disks and backup, with the rest under Technical details | Check for updates |

Refresh model: the Overview and Approvals queries refetch every 10 seconds and
whenever a `run.end` or `tool.end` with `deferred` arrives on the live stream;
other views refetch on focus and after their own mutations. Mutations
invalidate the affected query keys and show a toast.

## 9. Live stream

`lib/stream.ts` speaks this protocol: `GET /api/stream?since=<seq>&epoch=<epoch>`
read with `fetch` (so the auth header applies; after a restart, which is another
epoch, the server replays its whole feed), `hello` events carry `epoch`, `seq` and
`active`; a changed epoch resets the feed and sequence; a 45 second watchdog
drops a silent connection; reconnect backs off from 1 to 15 seconds; 401 signs
out. `lib/sse.ts` is the pure frame parser. `lib/live.tsx` holds a reducer:

```ts
type LiveState = {
  status: "connecting" | "live" | "offline";
  epoch: string;
  lastSeq: number;
  feed: LiveEvent[];              // newest first, capped at 500
  active: Map<string, ActiveRun>; // by run id, updated from events
};
```

Feed items update at most once per animation frame (events are batched) so a
busy run does not re-render the app per token.

## 10. Visual design

The colours, type and shapes are in [section 16](#16-visual-language), and how the
glass is built is in section 15. They live as tokens in `tokens.css`. What holds
whatever the look:

- One neutral palette in two themes: graphite (`--bg #0b0c0e`) and pale grey
  (`--bg #eceeee`), with semantic `--ok --warn --danger --info`.
- 4px spacing scale (`--s1`..`--s8`), radii 10/18/24, one elevation for overlays and none for anything else.
- Mono for ids, commands and tool names; tabular numerals in tables.
- Status is never colour alone: a dot always has its word.
- Motion: 160ms fades on overlays, toasts and colours only; all disabled under
  `prefers-reduced-motion`. Nothing pulses or shimmers.
- Focus: 2px accent outline on `:focus-visible`; dialogs trap focus (native
  `<dialog>`); the feed is `aria-live="off"` and toasts are `role="status"`.
- Toasts sit at the bottom right, or at the top while a message box is on the
  screen, so they never cover what is typed or its buttons.
- Contrast: text and badge colours meet WCAG AA on their panels in both themes.

Keyboard: `g` then a letter (`key` in `lib/route.ts`) jumps to a view (shown in a `?` help
dialog); `/` focuses the search box where one exists; `Esc` closes overlays.
Shortcuts are ignored while typing in an input.

## 11. Build, scripts, CI, Docker

- `package.json` scripts: `build:server` (`tsc -p tsconfig.json`), `build:ui`
  (`vite build --config ui/vite.config.ts`), `build` runs both, `dev:ui`
  (`vite --config ui/vite.config.ts`), `typecheck` also runs
  `bun check -p ui/tsconfig.json`. `bun lint` and `bun fmt` cover `ui/` too.
- CI runs the build before tests, because the serving test reads `dist/ui`.
- Dockerfile build stage copies `ui/` and runs `bun run build`; the runtime
  stage already copies `dist`, which now includes `dist/ui`.
- Local development: `bun run dev serve` in one terminal, `bun run dev:ui` in
  another; Vite proxies `/api` to the agent.

## 12. Tests

- `tests/control-ui.test.ts`: checks the CSP, that
  `index.html` has no inline script, style or event handler, that a hashed asset
  is served with an immutable cache header, and that traversal and unknown
  names are 404, and the goals and outreach routes with their auth and
  validation.
- `tests/ui-lib.test.ts`: SSE parser (split frames, CRLF, comments), live
  reducer (epoch reset, cap, active-run updates), route parse/format round trip,
  formatters.
- `scripts/ui-smoke.ts`: starts the runtime with `BRAIN=mock`, opens the built
  UI in Chromium through `playwright-core`, signs in, visits every route at
  desktop, tablet and phone sizes, fails on any console error, CSP violation,
  overflow or touch target that is too small, and
  writes screenshots. It also walks through approving, stopping a run, taking over
  the browser and other tasks. CI runs it on every pull request.

## 13. Rollout

Done. The old page was removed in the pull request that added this one.

## 14. Design review amendments

Findings from the design review, checked against the code. These are binding.

Build and types

1. Wire types live in a new import-free `src/http/ui/types.ts` (row types, the
   dashboard snapshot, live events, goals, offers, every response shape). The
   server's read models and the UI both import from it. The UI never imports a
   module that reaches `node:*` or `bun:sqlite`.
2. Logic that tests cover is in pure `.ts` files with no React or DOM types:
   `lib/sse.ts`, `lib/live-reducer.ts`, `lib/route.ts` (parse/format only; the
   hook is in `lib/use-route.ts`), `lib/format.ts`. `tests/ui-lib.test.ts`
   imports only those, so `tsconfig.test.json` needs no DOM lib or JSX.
3. `UI_DIR` becomes `config.uiDir`. The serving test points it at a fixture
   directory it writes itself, so `bun run check` does not need a build. The
   asset map is built per server instance, not at module load.
4. Default UI directory: `../../../dist/ui` from `src/http/ui/static.ts`,
   `../../ui` from `dist/http/ui/static.js`. Take the first that exists.
5. `.dockerignore` gains `!ui/` (and the Vite config and UI tsconfig if they sit
   elsewhere). `devDependencies` gain `react`, `react-dom`, `@types/react`,
   `@types/react-dom`, `vite`, `@vitejs/plugin-react`, `@tanstack/react-query`;
   `bun.lock` is updated. Vite sets `build.emptyOutDir: true`.
6. Static assets are served only when `config.enableUi` is true.
7. Development: start the agent with `ALLOWED_HOSTS=localhost:5173` so the
   Host and Origin checks accept the Vite dev server; document it.

Behaviour

8. Superseded by the change feed (see Development, "Control UI"): `/api/stream`
   sends `changed` frames naming topics, and the client refetches only the
   queries those topics affect. Polling at the old intervals (dashboard and
   open conversation 6 s, approvals 10 s) happens only while the stream is down;
   while it is up they poll once a minute as a safety net.
9. New routes never answer 500 for bad input: unknown goal is 404 (`readGoal`),
   bad status or slug is 400 (`isGoalStatus`, `GOAL_SLUG`), the active-goal cap
   on resume is 409, a topic that does not normalise is 400.
10. `/api/outreach` reports `sentLast24h`, the same rolling count the budget
    uses. Offers are sent as camelCase `OfferView`.
11. Hash routes encode and decode each segment (`encodeURIComponent`); session
    keys may contain `/` and `#`, and memory paths contain `/`.
12. `index.html` keeps the `color-scheme` and `theme-color` metas. A stored
    theme is applied by the first module, with no inline script.

Parity with the current page (all kept)

- Shortcuts: digits `1`-`9`, `0` jump to the first ten views; `g` plus a letter
  covers all twelve. Ctrl/Cmd+Enter sends a message, Enter makes a new line.
- Conversations: operator messages unwrapped, "you approved/denied" entries,
  compacted-summary disclosure, `notify_user` shown as a reply, optimistic
  "waiting" bubble, "Working" line while a run is active, scroll to the
  newest message, list badges (pending approvals, untrusted content).
- Usage: "By agent" table.
- Live: per-session filter, `tool.start` folded into its `tool.end`, `turn`
  events hidden.
- Shell: pending count in the tab title, confirmation before Pause, Sign out
  hidden under Tailscale sign-in, identity panel, gate hint for Tailscale and a
  message for a rejected secret.
- Approvals: result disclosure in history. Policy: load-error state, defaults table, tainted-escalation
  list. Secrets: catalog error and allowed-use column.

Read `src/http/ui/page.ts` at the parent commit as the reference for anything
not spelled out here.

## 15. Performance and glass

These replace the matching parts of sections 9 and 10.

Rendering

1. The live feed lives in a store outside React (`lib/live-store.ts`). A component
   reads one part of it with `useLiveState(select)` and renders only when that
   part changes, so a busy run renders the feed and the run cards and nothing
   else. `select` must return a value or an object the state already holds.
2. Events are applied about eight times a second. Lists of them go through
   `useDeferredValue`, and `FeedItem`, the rows of active runs and `Bubble` are memoized.
3. `Disclosure` renders its content on the first opening. Do not rely on closed
   content being in the page.
4. A conversation opens with its last 150 messages; "Show earlier messages" adds more.
5. Each view is its own file, loaded through `view-registry.ts` and fetched ahead
   once the first view is up. If an update removed a file this page still wants,
   the page reloads once. The old view stays until the next is ready.
6. A `select` for a query is a function outside the hook, or it runs on every render.
7. Relative times use `<Ago at={…} />`, which keeps them true while the page is open.
8. Unsent messages, sent ones that still wait and a deposit being entered are kept
   (`lib/drafts.ts`), in memory only, and dropped at sign-out. A session that
   expires keeps them for the next sign-in.
9. Requests are sent even when the browser says there is no network, so a button
   fails at once with a message; nothing is held back and sent later.
10. `useAction` moves to another page in `next`, not in `onSuccess`: it is skipped
    when the operator has left before the answer came.

The server compresses API answers over 1 KB with gzip and UI files with Brotli
(`src/http/compress.ts`). The event stream is not compressed.

Look

- **Panels** are one flat colour, a step from the page: no border, shadow, gradient
  or blur. **Glass** (`--glass` with `--blur`) is only for what content moves
  under: the phone tab bar, dialogs, the sheet and toasts. The top bar has the
  colour of the page.
- Tokens are `light-dark(light, dark)`, so each colour is written once. This needs
  Chrome or Edge 123, Firefox 121 or Safari 17.5 (`cssTarget` in `vite.config.ts`).
- Something that text scrolls under, such as a sticky table header, uses
  `--solid`. Browsers with scroll-driven animations show that
  colour only once the table has scrolled; the others always do.
- `prefers-reduced-transparency`, `prefers-contrast: more` and a browser without
  `backdrop-filter` get `--solid` for the glass; `prefers-contrast` also strengthens lines and muted text and draws an edge round each panel.
- Body text stays at 4.5:1 or better on every surface.

## 16. Visual language

These rules cover the control UI, the project site (`site/`) and the README banner.

1. **Neutral first.** The page is graphite (dark) or pale grey (light), with no
   light, glow or gradient on it. Surfaces, links and buttons have no hue.
   Lime (`--accent`, `--accent-fill`) is only for the brand mark, focus and what
   is measured: meters and today's bar.
2. **One strong button per screen.** `variant="primary"` is ink on the page's
   opposite. Everything beside it is a quiet fill or a ghost. No outlined buttons.
   A form that is there to edit something fills its Save only once there is
   something to save. A button names its act: "Create routine", not "Save".
3. **No box in a box.** Cards on a page are panes of their own under a plain title
   (`<Panel plain>`). Rows in a panel are split by space or a hairline.
4. **A badge is an exception** (`Badge`, `State`): a dot and a word for what failed
   or needs a look. A normal state, and one the operator chose, is plain text.
5. **Type is Geist and Geist Mono** (SIL Open Font License), built into the page from
   `@fontsource-variable`, so it looks the same on every device and asks no other
   server. Weights are 450 to 550; size and space make the order, not bold. Labels
   are in sentence case, never spaced capitals.
6. **One edge.** A panel's title, text and first table column start at `--pad`.
7. The Overview shows the first three approvals and four notices, with a way to the rest. A table shows its
   first ten rows, unless the server pages it.
8. **A row that opens something is a target as a whole** (`.row-cover`, and `href` or `opens` of `DataTable`), and
   an arrow says so before the pointer is on it.
9. **Bars are square and lines straight.** A bar for a day with nothing keeps a line, so that no day is missing.

## 17. Text from the agent, forms and messages

1. Only replies in a conversation are drawn as Markdown (`lib/markdown.ts`, `components/Markdown.tsx`), as React
   elements. There is no HTML, no picture and no link other than http(s), and a link whose words do not name its site
   shows it. What the operator decides on (an approval, a proposed skill, a memory file, an outgoing message) is
   always shown exactly as stored.
2. A form that saves a whole record uses `useRecordDraft(name, record, secrets)`: edits outlive the view, `Unsaved`
   offers to discard them, and `settle` is called once saved. Name every secret field, so it is not kept.
3. An action whose answer can be a no passes `refused` to `useAction`, so the message is not a green tick.
4. A confirmation with `tone: "danger"` starts on Cancel. Anything that deletes a credential asks first.
5. Say "conversation", not "session", and "read untrusted content", not "tainted". A run's outcome is said with
   `outcomeWord`, and a decision with `DECISIONS`, so each has one name on every screen.
6. A list the server pages is searched on the server (`SearchBox`, `useSearch`), never by filtering the loaded rows.
7. A new screen gets a line in `SCREENS` (`lib/jump.ts`), so that Jump to finds it.
8. A notification on a device says how many wait and never what. The lock screen is not private.
9. A box that scrolls calls `useScrollFocus`, so that the keyboard can reach it in every browser.
10. A field has one label. What only some people need to know about it goes in `help`, behind a "?" (`HelpTip`). An
    error, a warning or a step that has to be done is never in one: those are always on the page. So is what an
    operator needs to judge a request: what it does, on what, and what may have shaped it.
11. Words are not joined with a dot, a bar or a dash. Use a sentence, or two lines.
