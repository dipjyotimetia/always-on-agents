# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

always-on-agents is a single Bun + TypeScript process that runs a personal agent around the clock: a durable SQLite inbox/outbox/timers, a leased worker that executes short bounded model runs, an operator approval policy for risky tool calls, and a React control UI served by the agent itself. Full docs live in `docs/` — `docs/development.md` and `docs/architecture.md` are the authoritative references for anything below.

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
bun scripts/ui-smoke.ts   # Chromium smoke test of the built UI; run `bun run build` first
```

Tests need no network or keys: they build a runtime over a temp `DATA_DIR` with `BRAIN=mock` and inject fakes. CI sets `BRAIN=mock`. `tests/docker-sandbox.test.ts` only exercises Docker when `TEST_DOCKER_SANDBOX=1`.

Quick manual run: `DATA_DIR=$(mktemp -d)/data BRAIN=mock bun run dev ingest '{"sourceId":"demo-1","sessionKey":"demo","payload":{"text":"Hello"}}'`, then `bun run dev once` and `bun run dev metrics`.

UI hot reload: `ALLOWED_HOSTS=localhost:5173 APPROVAL_SECRET=dev-secret-0123456789abcdef bun run dev serve` alongside `bun run dev:ui` (open http://localhost:5173/ui/).

## Architecture

Event flow: ingress (HTTP `POST /events`, CLI, Discord, email, control UI, fired timers, approval decisions) → **inbox** (deduplicated by inbox id + source + sourceId) → **worker** holds a fenced lease, claims events grouped by `sessionKey` (in order within a session, up to `WORKER_CONCURRENCY` sessions in parallel) → **bounded run** (wall time / turns / tokens, plus daily budgets and optional wallet) → results committed in transactions that re-check lease ownership → **outbox** delivered independently by the dispatcher with idempotency keys.

Key cross-cutting ideas:

- **Engines** (`ENGINE`): `native` (`src/agent/loop.ts`, provider-neutral, brains in `src/agent/brains/`) or `claude-agent-sdk` (`src/agent/sdk-engine.ts`, policy enforced via `PreToolUse` hook + `canUseTool`; runtime tools exposed as an in-process `runtime` MCP server).
- **Policy and approvals**: every tool call goes through `src/policy/policy.ts` (allow/ask/deny). `ask` stores the exact arguments, ends the run, and `src/permissions/execute-approved.ts` runs them exactly once after approval.
- **Taint**: sessions that read untrusted content (webhooks, email, web, MCP) are tainted; tools in `escalateWhenTainted` then need approval, and telemetry withholds their content. Wrap external output with `wrapUntrusted` (see `web_fetch` in `src/agent/dispatch.ts`).
- **Secrets**: the model never sees values; `src/secrets/broker.ts` injects, redacts and audits (1Password, env, or local `vault:` entries).
- **Wiring**: `src/core/runtime.ts` constructs and connects every service; `src/core/config.ts` is a flat `Config` built from env.
- **UI/server contract**: `src/http/ui/types.ts` holds every response shape and imports nothing; `src/http/ui/contract.ts` is the route table (method, path, `zod/mini` schemas for params/query/body, response type) that `src/http/control.ts` dispatches through and the UI (`call(api.<route>, …)`) and remote CLI call through. New routes go in the contract first. The UI must never import anything reaching `node:*` or `bun:sqlite`.
- **Plugins**: `src/plugins/types.ts` is the interface, `host.ts` runs what `DATA_DIR/plugins.json` turns on. Events are source `plugin`, always untrusted, one run each.

## Rules that are easy to break

- Strict TS with `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes` (spread conditionally instead of assigning `undefined`), `noPropertyAccessFromIndexSignature`, `verbatimModuleSyntax` (`import type`), and `erasableSyntaxOnly` (no enums, namespaces, or constructor parameter properties). Imports use `.js` extensions.
- `bun lint` errors on `any`, non-null assertions (allowed in tests), unsafe/useless `as` casts, floating promises (await or `void`), and non-`node:` builtin imports, unsafe use of `any`, shadowed names, import cycles, and tests without an assertion. Do not trust `bun lint --fix`: read its diff. Use `textOf`/`asError` instead of `String(value)`, `db.query` instead of `db.prepare`, and `Bun.sleep`. Parse unknown data with zod or guards in `src/util/json.ts`.
- Contracts implemented by code/tests (`Brain`, `ChatAdapter`, `Connector`, `Config` slices) are `interface`s; unions, function types and plain data are `type`. `Config` stays flat — extend slices, don't nest.
- Control UI CSP is `script-src 'self'; style-src 'self'`: no inline `<script>`/`<style>`, `dangerouslySetInnerHTML`, `eval`, third-party origins, or CSS-in-JS that injects `<style>` tags.
- Schema changes: edit `SCHEMA` in `src/core/db.ts` in place and raise `SCHEMA_VERSION` in `src/core/schema-version.ts`. There are no migrations; a build refuses a database with another version. An index that only speeds up a read goes in `READ_INDEXES` instead, with no version change.

## Extension checklists

`docs/development.md` has step-by-step checklists for adding a tool (`TOOL_DEFS` in `tool-registry.ts` or `SYSTEM_TOOLS` in `dispatch.ts`, a `DEFAULT_POLICY` entry, taint handling, `PARENT_ONLY`, SDK engine exposure), a model provider (`Brain` interface, `factory.ts`, config, `BUILTIN_PRICES` in `src/ops/pricing.ts`), a chat adapter or connector (`src/gateway/`), a plugin (`src/plugins/builtin/`), and schema changes. Follow them — each touches several files that are easy to miss.

## Docs

`openwiki/` (if present) is generated; don't hand-edit it. When behavior changes, update the matching page in `docs/` (configuration, tools-and-agents, operations, etc.) and `.env.example` for new variables.
