# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Nightporter is a single Bun + TypeScript process that runs a personal agent around the clock: a durable SQLite inbox/outbox/timers, a leased worker that executes short bounded model runs, an operator approval policy for risky tool calls, and a React control UI served by the agent itself. Full docs live in `docs/` — `docs/development.md` and `docs/architecture.md` are the authoritative references for anything below.

## Commands

Requires Bun >= 1.5.0.

```bash
bun install --frozen-lockfile
bun run check        # typecheck + lint + fmt:check + test (run this and `bun run build` before a PR)
bun run typecheck    # bun check over src+tests (tsconfig.test.json), then ui/tsconfig.json
bun run lint         # bun lint, rules in bunfig.toml; warnings fail too
bun run fmt          # bun fmt (120 columns, code only); fmt:check only reports
bun run test         # bun test --parallel
bun test tests/mcp.test.ts               # one file
bun test tests/mcp.test.ts -t "pattern"  # one test by name
bun run build        # tsc -> dist/, Vite -> dist/ui
bun run dev <cmd>    # run src/cli.ts without building (e.g. `bun run dev serve`)
bun run evals containment  # scripted attacks, no key; `live` scores a real model and costs money (docs/evals.md)
bun run build:site   # the website, with docs/ as pages, in dist/site (needs `bun install` in site/ once); then `bun scripts/check-site.ts`
bun scripts/ui-smoke.ts   # Chromium smoke test of the built UI; run `bun run build` first
```

Tests need no network or keys: they build a runtime over a temp `DATA_DIR` with `BRAIN=mock` and inject fakes. CI sets `BRAIN=mock`. `tests/docker-sandbox.test.ts` only exercises Docker when `TEST_DOCKER_SANDBOX=1`.

Quick manual run: `DATA_DIR=$(mktemp -d)/data BRAIN=mock bun run dev ingest '{"sourceId":"demo-1","sessionKey":"demo","payload":{"text":"Hello"}}'`, then `bun run dev once` and `bun run dev metrics`.

UI hot reload: `ALLOWED_HOSTS=localhost:5173 APPROVAL_SECRET=dev-secret-0123456789abcdef bun run dev serve` alongside `bun run dev:ui` (open http://localhost:5173/ui/).

## Architecture

Event flow: ingress (HTTP `POST /events`, CLI, Discord, email, control UI, fired timers, approval decisions) → **inbox** (deduplicated by inbox id + source + sourceId) → **worker** holds a fenced lease, claims events grouped by `sessionKey` (in order within a session, up to `WORKER_CONCURRENCY` sessions in parallel) → **bounded run** (wall time / turns / tokens, plus daily budgets and optional wallet) → results committed in transactions that re-check lease ownership → **outbox** delivered independently by the dispatcher with idempotency keys.

Key cross-cutting ideas:

- **Engines** (`ENGINE`): `native` (`src/agent/loop.ts`, provider-neutral, brains in `src/agent/brains/`) or `claude-agent-sdk` (`src/agent/sdk-engine.ts`, parts in `src/agent/sdk/`; policy enforced via the `PreToolUse` hook + `canUseTool` in `sdk/gate.ts`; runtime tools exposed as an in-process `runtime` MCP server).
- **Policy and approvals**: every tool call goes through `src/policy/policy.ts` (allow/ask/deny). `ask` stores the exact arguments, ends the run, and `src/permissions/execute-approved.ts` runs them at most once after approval, and not when the files the call names have changed since (`src/tools/seen-files.ts`).
- **Taint**: sessions that read untrusted content (webhooks, email, web, MCP) are tainted; tools in `escalateWhenTainted` then need approval, and telemetry withholds their content. A host tool with external output goes in `returnsUntrusted` in `src/agent/system-tools.ts`; dispatch then taints the session and wraps the output. A `defineTool` tool sets `ctx.taint` and calls `wrapUntrusted` (`src/policy/untrusted.ts`) itself, like `search_sessions`.
- **Secrets**: the model never sees values; `src/secrets/broker.ts` injects, redacts and audits (1Password, env, or local `vault:` entries).
- **Layers**: shared → foundation → state → capabilities → engine → operations → http → composition → entry. A file imports only from its own layer or an earlier one. The table is in `docs/architecture.md`; `tests/architecture.test.ts` enforces it.
- **Wiring**: `src/runtime/runtime.ts` constructs and connects every service; `src/core/config.ts` is a flat `Config` built from env (readers in `env.ts`, checks in `config-checks.ts`).
- **UI/server contract**: `src/http/ui/types.ts` holds every response shape (those of the System screen in `system-types.ts`, which it passes on) and imports no code; `src/http/ui/contract.ts` is the route table (method, path, `zod/mini` schemas for params/query/body, response type) that `src/http/control.ts` dispatches through and the UI (`call(api.<route>, …)`) and remote CLI call through. New routes go in the contract first. The UI must never import anything reaching `node:*` or `bun:sqlite`.
- **Plugins**: `src/plugins/types.ts` is the interface, `host.ts` runs what `DATA_DIR/plugins.json` turns on. Events are source `plugin`, always untrusted, one run each.

## Rules that are easy to break

- **Structure.** `bun test tests/architecture.test.ts` takes under a second: run it after adding, moving or exporting anything. It checks layers, which files may use a package, `process.env`, `console` or a child process, who writes each table, dead exports, and that `docs/architecture.md` names every file. The message says what to do. Fix the code, not the rule; when the structure is meant to change, say so in the pull request.
- **Size.** Lint stops a function at complexity 30, 200 lines, 6 parameters or 4 levels of nesting, and a file at 900 lines of code. Split by responsibility; never raise a limit or silence it.
- **One owner.** Before writing a helper or a query, look for the module that owns it (the module map in `docs/architecture.md`). Change a table through its owner's functions.
- Strict TS with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` (spread conditionally instead of assigning `undefined`), `noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax` (`import type`), and `erasableSyntaxOnly` (no enums, namespaces, or constructor parameter properties). Imports use `.js` extensions.
- `bun lint` errors on `any`, non-null assertions (allowed in tests), unsafe/useless `as` casts, floating promises (await or `void`), and non-`node:` builtin imports, unsafe use of `any`, shadowed names, import cycles, and tests without an assertion. Do not trust `bun lint --fix`: read its diff. Use `textOf`/`asError` instead of `String(value)`, `db.query` instead of `db.prepare`, and `Bun.sleep`. Parse unknown data with zod or guards in `src/util/json.ts`.
- Contracts implemented by code/tests (`Brain`, `ChatAdapter`, `Connector`, `Config` slices) are `interface`s; unions, function types and plain data are `type`. `Config` stays flat — extend slices, don't nest.
- Control UI: load the `control-ui` skill (`.claude/skills/control-ui/SKILL.md`) before you change anything an operator sees. It has the rules for text, layout and behaviour, and which component to use.
- Control UI CSP is `script-src 'self'; style-src 'self'`: no inline `<script>`/`<style>`, `dangerouslySetInnerHTML`, `eval`, third-party origins, or CSS-in-JS that injects `<style>` tags.
- Schema changes: edit `SCHEMA` in `src/core/db.ts` in place and raise `SCHEMA_VERSION` in `src/core/schema-version.ts`. There are no migrations yet; a build refuses a database with another version. Released installs hold data, so a new version can't be released until a step moves the old data to it ("Change the schema" in `docs/development.md`). An index that only speeds up a read goes in `READ_INDEXES` instead, with no version change.

## Extension checklists

`docs/development.md` has step-by-step checklists for adding a tool (`src/agent/catalog/`, `tool-sets.ts`, `system-tools.ts`, a `DEFAULT_POLICY` entry, taint handling, `PARENT_ONLY`, SDK engine exposure), a model provider (`Brain` interface, `factory.ts`, config, `BUILTIN_PRICES` in `src/ops/pricing.ts`), a chat adapter or connector (`src/gateway/`), a plugin (`src/plugins/builtin/`), and schema changes. A change to the prompt, the tools or the policy defaults should pass `tests/evals.test.ts`; `docs/evals.md` says how to add a task. Follow them — each touches several files that are easy to miss.

## Docs

Every file in `docs/` is also a page of the website and needs a line in `docs/README.md`, which is the sidebar. `openwiki/` (if present) is generated; don't hand-edit it. When behavior changes, update the matching page in `docs/` (configuration, tools-and-agents, operations, etc.) and `.env.example` for new variables.
