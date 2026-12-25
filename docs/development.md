# Development

## Layout

```text
src/
  cli.ts            CLI entry point (built to dist/cli.js, the `nightporter` binary)
  index.ts          library exports
  core/             config, SQLite schema, STOP switch, budgets
  runtime/          builds and connects every service
  agent/            native loop, Agent SDK engine (sdk/), dispatch, the tool catalog (catalog/), brains/
  cli/              the command tree and each command's work
  inbox/ outbox/ timers/ worker/      durable events, delivery, schedules, the leased worker
  permissions/ policy/ operator/      approvals, rules, operator sessions
  secrets/ vault/ wallet/             secret broker, sealed values, spend ledger
  memory/ ops/                        memory, goals and skills; telemetry, backup, audit, updates
  mcp/              remote MCP servers added in the control UI
  webhooks/         signed events from outside services
  executor.ts       the separate Docker command service
  gateway/          Discord adapter and AgentMail connector
  plugins/          plugin interface, host, built-in plugins and Agent Plugins
  http/             server, control API, auth, ui/
  tools/            files, bubblewrap sandbox, web fetch, browser, checkpoints, MCP
  util/             error, JSON type guard, cron, lock and abort helpers
ui/                 the control UI: React + Vite single-page app, built to dist/ui
  src/lib/          API client, auth, live stream, pure reducer/parser/routes/formatters, query hooks
  src/components/   shell, navigation and shared components
  src/views/        one component per view
tests/              bun:test suites
site/               the project website; its docs pages are built from docs/
evals/              tasks that score the agent, run by promptfoo (evals.md)
scripts/            maintenance scripts, including the UI smoke test (ui-smoke.ts)
examples/           sample policy, MCP config, secrets catalog, plugins, agents and skills
deploy/             systemd units, env template, Tailscale serve config, the Docker Sandboxes kit
docs/               this documentation; assets/ holds the README media
```

One line per module is in the [module map](architecture.md#module-map).

## Structure rules

[`tests/architecture.test.ts`](../tests/architecture.test.ts) checks the structure, so that code written by a person or an agent ends up in the right place. It reads the source, needs nothing running and takes under a second:

```bash
bun test tests/architecture.test.ts
```

| Rule | When it fails |
| --- | --- |
| A file imports only from its own [layer](architecture.md#layers) or a lower one, types included | Move the shared part down, or pass it in from above as an argument |
| Every file under `src/` has a layer and a phrase in the [module map](architecture.md#module-map) | Put it in the folder it belongs to and say there what it is for |
| The UI shares only `contract.ts`, `types.ts` and `text.ts` with the server; views use components, and components use `lib` | Move what both need to `types.ts`, or down to `components` or `lib` |
| Outside packages, `bun:sqlite`, child processes, `process.env` and `console` are used only in their own files | Call the module that wraps them; the message names it |
| A table is written only by its owner | Add a function to the owner |
| Every export is used by another file, no code is used only by tests, and no file is left over | Remove the `export`, or the code |
| No lint or type rule is silenced in `src/`; elsewhere a comment gives the reason | Fix what the rule points at |
| Dependencies in `package.json` match what `src/` imports | Add or remove the package |
| Documents link to files that exist, and documents and comments name files that exist | Say where the code is now |

When the structure itself has to change, change the rule in the same pull request, with `docs/architecture.md`, and say why. An exception for one file is usually a sign that the file is in the wrong place.

## Scripts

```bash
bun install --frozen-lockfile
bun run typecheck    # bun check over src and tests (tsconfig.test.json), then over the UI (ui/tsconfig.json)
bun run lint         # bun lint; the rules are in bunfig.toml
bun run fmt          # format the code with bun fmt; fmt:check only reports
bun run test         # bun test --parallel, without your .env: files run at once, each in its own global object
bun run check        # typecheck, lint, fmt:check and test, in that order
bun run build        # build:server (tsc to dist/) and build:ui (Vite to dist/ui)
bun run dev <cmd>    # run src/cli.ts directly, without building
bun run dev:ui       # Vite dev server for the UI on :5173, proxying /api to the agent
bun run start <cmd>  # run dist/cli.js
bun scripts/ui-smoke.ts  # drive the built UI in Chromium (see below)
bun run build:site   # the website with the docs as pages, in dist/site; then `bun scripts/check-site.ts`
bun scripts/readme-media.ts [scene ...]  # record the README GIFs and screenshots again (needs ffmpeg)
bun run build:native     # Vite build, then a standalone executable in dist/native with the UI embedded
bun run smoke:native dist/native/nightporter-linux-arm64   # release checks for an executable
scripts/image-smoke.sh <image> full|nobrowser [version]  # release checks for an image
```

`scripts/build-native.ts` takes `--target bun-linux-x64-baseline|bun-linux-x64|bun-linux-arm64|bun-darwin-x64|bun-darwin-arm64` (default: this machine), `--version`, `--commit` and `--outfile`. It embeds every file in `dist/ui/assets` (source maps excepted) and fails when `index.html`, a stylesheet or a script chunk refers to an asset that is not there. It turns off `.env` and `bunfig.toml` autoloading in the executable, so a service never picks up files from its working directory. It also puts in the files that Playwright and the 1Password SDK read from their own folders, and fails when a library would still look for its folder in `node_modules`. It embeds bytecode, which makes the file about 27 MB larger and lets commands start several times faster.

Use `bun run check`, not `bun check`: Bun runs a script of that name when there is one, so both run everything. For types alone, use `bun run typecheck`. `tsc` is still used by `build:server`, which writes `dist/`.

Run `bun run check` and `bun run build` before opening a pull request. `bun run check` does not need a build: the serving tests write their own stand-in for `dist/ui`.

## CLI commands

The command tree is [`src/cli/program.ts`](../src/cli/program.ts), built with [commander](https://github.com/tj/commander.js). It puts together one file for each group of commands in [`src/cli/commands/`](../src/cli/commands). Each command declares its arguments, options and parsers there, and its action lazily imports a small function that does the work: [`src/cli/store.ts`](../src/cli/store.ts) for commands that only need the settings and the database (each wraps `withStore`), [`src/cli/runtime.ts`](../src/cli/runtime.ts) for commands that need the full runtime (each wraps `withRuntime`; loading the model SDKs makes these start about half a second slower, so use it only when you must), [`src/cli/data.ts`](../src/cli/data.ts) for backup, restore and `db` (they must not open the database for writing first), [`src/cli/local.ts`](../src/cli/local.ts) for local database commands that work while `serve` runs, and [`src/cli/remote.ts`](../src/cli/remote.ts) for `auth`, `login` and `remote`. A list prints with `printRows` from [`src/cli/output.ts`](../src/cli/output.ts): a table on a terminal, JSON when piped or with `--json`. Add a command by writing its function in the matching module and registering it in the matching file of `commands/`; update the CLI reference in [Operations](operations.md#cli-reference).

## Control UI

The UI in [`ui/`](../ui) is React 19 with `@tanstack/react-query`, built by Vite to static files in `dist/ui` that [`src/http/ui/static.ts`](../src/http/ui/static.ts) serves. React, Vite and their types are `devDependencies`: the runtime image gains only the built files.

- **Types.** Every response shape lives in [`src/http/ui/types.ts`](../src/http/ui/types.ts) or, for the System screen, in [`system-types.ts`](../src/http/ui/system-types.ts), which `types.ts` passes on. They import no code. The UI must never import a module that reaches `node:*` or `bun:sqlite`.
- **Contract.** [`src/http/ui/contract.ts`](../src/http/ui/contract.ts) lists every control API route: method, path (`:name` segments are params), `zod/mini` schemas for params, query and body, and the response type. It imports only `zod/mini` and `types.ts`, so the browser bundle can use it. [`src/http/control.ts`](../src/http/control.ts) dispatches through it: each route has one handler that gets the parsed input, and a handler whose return type differs from the contract fails to compile. A failed parse is a 400 with the first problem as `error`. The UI calls routes with `call(api.<route>, { params, query, body })` from [`ui/src/lib/api.ts`](../ui/src/lib/api.ts), and the remote CLI builds its requests from the same table. [`tests/contract.test.ts`](../tests/contract.test.ts) needs an example request for every route.
- **Add a route.** Add the response type to `types.ts`, the route to `controlRoutes` in `contract.ts`, its handler in `control.ts` (the compiler lists missing handlers), for a `POST` its line in `AUDITED` there, and an example in `tests/contract.test.ts`. Every route needs the operator's sign-in. For the UI, add a key to [`query-keys.ts`](../ui/src/lib/query-keys.ts) and a hook to [`queries.ts`](../ui/src/lib/queries.ts), or use `useAction` with the keys it `invalidates` for a change. MCP settings routes (`/api/mcp/*`) are in the same table. Stores signal bad input by throwing `InputError` from [`src/util/errors.ts`](../src/util/errors.ts) with a status; handlers throw `HttpError` for HTTP-only cases.
- **Change feed.** `/api/stream` sends `event: changed` frames (`{ topics }`, `ChangeTopic` in `types.ts`) as well as run progress. Database topics come from triggers (`CHANGE_TRIGGERS` in [`src/core/db.ts`](../src/core/db.ts)) that bump a counter in `change_versions` on every write, from any process; [`src/ops/changes.ts`](../src/ops/changes.ts) reads the counters once a second while a UI is connected and also watches the STOP file, `webhooks.json`, the checkpoint store, the goals directory and the skills directories. `TOPIC_KEYS` in [`ui/src/lib/query-keys.ts`](../ui/src/lib/query-keys.ts) maps topics to query keys. A new table the UI shows needs a `CHANGE_TRIGGERS` entry (and a higher `SCHEMA_VERSION`); a new query needs a `TOPIC_KEYS` entry. Queries poll at their old intervals only while the stream is down (`usePollInterval`).
- **Paged lists.** `/api/sessions`, `/api/events` and `/api/outbox` return newest first with `nextCursor`; pass it back as `?cursor=` (and `?limit=`, 1 to 200, default 50). The UI uses `useInfiniteQuery` and `<LoadMore>`.
- **Wire casing.** Every response field is camelCase, including dashboard, routine and offer rows. Read models alias columns (`created_at AS createdAt`) or map rows (`routineView`).
- **Errors.** Every error body is `{ error, code }`. `code` is one of `ErrorCode` in `types.ts` (`invalid_request`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `rate_limited` and so on); the message is for people and may change.
- **Pure logic is tested.** `ui/src/lib/sse.ts`, `live-reducer.ts`, `route.ts`, `format.ts`, `transcript.ts`, `backoff.ts` and `batch.ts` have no React or DOM types; [`tests/ui-lib.test.ts`](../tests/ui-lib.test.ts) covers them with `bun test`.
- **No inline code.** The page is served with `script-src 'self'; style-src 'self'`. Do not add inline `<script>` or `<style>`, `dangerouslySetInnerHTML`, `eval`, third-party origins or CSS-in-JS that injects `<style>` tags. Dynamic sizes use React's `style` prop, which writes through the CSSOM and is allowed.
- **Same rules as `src`.** `ui/tsconfig.json` uses the same strict flags as the root config, and `bun lint` covers `ui/`.

To work on the UI with hot reload, run the agent and the Vite dev server side by side:

```bash
ALLOWED_HOSTS=localhost:5173 APPROVAL_SECRET=dev-secret-0123456789abcdef bun run dev serve
bun run dev:ui      # open http://localhost:5173/ui/
```

`ALLOWED_HOSTS=localhost:5173` lets the agent's Host and Origin checks accept requests the Vite proxy forwards.

`bun scripts/ui-smoke.ts` builds nothing: run `bun run build` first. It starts the runtime with `BRAIN=mock` on a temporary data directory, seeds sessions, approvals, goals and offers, signs in with Chromium through `playwright-core`, visits every view at desktop (1440x950) and phone (390x844) sizes in both themes and at small-phone, phone-landscape and tablet sizes in dark, exercises the main actions, fails on any console error, CSP violation, sideways overflow or touch target that is too small, and writes screenshots to `SMOKE_OUT` (default `.temp/ui-smoke`). It skips itself when no Chromium is installed.

`bun scripts/readme-media.ts [scene ...]` records the pictures and GIFs in `docs/assets` and `site/assets` the same way, with a scripted model. Run it after a visible change to the UI. A new screen needs a line in its `stills` scene and a section in [Control UI](control-ui.md).

## TypeScript rules

The code targets ES2024 with `strict` plus:

- `noUncheckedIndexedAccess`: indexing an array or record gives `T | undefined`, so check before use;
- `exactOptionalPropertyTypes`: an optional property cannot be set to `undefined` unless its type says so; spread conditionally (`...(value ? { key: value } : {})`) instead;
- `noPropertyAccessFromIndexSignature`: read index-signature keys with brackets or destructuring, not dots;
- `verbatimModuleSyntax`: type-only imports must use `import type`;
- `erasableSyntaxOnly`: the code runs unchanged under Bun's type stripping, so no enums, namespaces or constructor parameter properties;
- `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noImplicitOverride` and `noFallthroughCasesInSwitch`.

Object contracts that code or tests implement, and context or config objects that extend another contract, are `interface`s (`Brain`, `ChatAdapter`, `Connector`, `Config` and its slices). Unions, function signatures, constructors and plain data records stay `type` aliases. `Config` stays a flat object: slices such as `HttpConfig` and `ModelConfig` are extended, not nested, so call sites keep reading `config.port`.

Imports use `.js` extensions (`NodeNext` resolution).

## Lint rules

`bun lint` runs Bun's default rules (ESLint, typescript-eslint and React hooks recommended) over `src`, `tests`, `scripts`, `evals` and `ui`, plus the ones in [`bunfig.toml`](../bunfig.toml). Warnings fail the run too. The ones you will meet most:

- `no-explicit-any`: use `unknown` and narrow it;
- `no-non-null-assertion` (allowed in tests): no `value!`;
- `no-unsafe-type-assertion` and `no-unnecessary-type-assertion`: no `as` casts that widen or lie about a type. Parse unknown data with zod schemas or the guards in [`src/util/json.ts`](../src/util/json.ts) (`isRecord`, `asRecord`, `recordOrEmpty`, `stringField`, `parseJson`);
- `no-floating-promises` and `no-misused-promises`: await every promise, or mark a deliberate fire-and-forget with `void`;
- `consistent-type-imports`, `consistent-type-exports`, `prefer-node-protocol` (`node:fs`, not `fs`), `no-param-reassign` and `no-unused-vars`;
- the `no-unsafe-*` rules (off in tests): a value of type `any`, such as the result of `res.json()` or an untyped `new Map()`, has to be given a type before it is used;
- `no-base-to-string`: use `textOf` from `src/util/json.ts` for a value that may be an object, never `String(value)`;
- `only-throw-error` and `prefer-promise-reject-errors`: use `asError` from [`src/util/errors.ts`](../src/util/errors.ts) for a caught value;
- `return-await`: inside `try`, write `return await`, or the `catch` never sees the failure;
- `no-shadow`: no local name that hides one from an outer scope;
- `import/no-cycle`: no import cycles;
- the `bun:test/*` rules: every test asserts something, and none is focused or commented out;
- the `react-hooks` and `jsx-a11y` rules, for the control UI.

The size rules stop code that does too much: a function at a complexity of 30, 200 lines, 6 parameters, 4 levels of blocks or 4 nested callbacks, and a file at 900 lines, blank lines and comments not counted. Split it by what it does, and give more than 6 arguments as one options object. Tests and the two scripts that walk through the UI are exempt.

Outside `src/`, silence a rule for one line with `// eslint-disable-next-line <rule> -- <reason>`. A comment that silences nothing fails the run.

Read the diff after `bun lint --fix`. Its fixes can change what the code does: on this code it has turned a value import into a type-only import and removed a `return` that ended a `switch` case.

## Bun APIs

- `db.query(sql)`, not `db.prepare(sql)`: Bun keeps the compiled statement for the next call. [`src/core/db.ts`](../src/core/db.ts) raises the number it keeps. Use `prepare` only for a statement that runs once with its own text, such as `VACUUM INTO`, or that is read with `iterate()`: a cached one left half-read would hold its read lock.
- `Bun.sleep(ms)` for a pause and `AbortSignal.timeout(ms)` for a deadline.
- The HTTP server, crypto and child processes use the `node:` modules, which Bun implements natively.
- `minimumReleaseAge` in `bunfig.toml` keeps `bun add` and `bun update` from picking a release younger than 3 days. For an urgent security fix, pass `--minimum-release-age 0`.

`bun fmt` formats TypeScript, CSS, HTML and JSON at 120 columns. Documents, examples and deployment files are left alone. The commit that formatted everything is in `.git-blame-ignore-revs`; run `git config blame.ignoreRevsFile .git-blame-ignore-revs` to skip it in `git blame`.

## Tests

Tests live in `tests/` and run with `bun test`. They create a runtime over a temporary `DATA_DIR` with the mock brain or a scripted fake, and inject fakes for providers, Discord and AgentMail sockets, tailscaled and 1Password, so they need no network or keys.

| File | Covers |
| --- | --- |
| `architecture.test.ts` | The [structure rules](#structure-rules): layers, reserved packages, table owners, dead code, documentation |
| `end-to-end.test.ts` | The program as an operator runs it: the command line and `serve` in processes of their own, with a scripted model provider ([`helpers/scripted-model.ts`](../tests/helpers/scripted-model.ts)), a stand-in for AgentMail ([`helpers/fake-agentmail.ts`](../tests/helpers/fake-agentmail.ts)) and a delivery receiver. Setup, approvals, a signed webhook, a crash, provider errors, background tasks, backup and restore, and the sign-in to an MCP server made with the official SDK ([`helpers/oauth-mcp.ts`](../tests/helpers/oauth-mcp.ts)) |
| `claude-code.test.ts` | The Agent SDK engine with the real Claude Code program from the SDK package and a stand-in for the Anthropic API: what it keeps from one run of a conversation to the next |
| `runtime-core.test.ts` | Inbox deduplication and retries, timers, batching, leases, approvals, outbox claims, compaction, silence, STOP, HMAC ingest, injection screening, progress verification, the UI routes |
| `runtime-reliability.test.ts` | Lease renewal and takeover, STOP during a call, provider timeouts, credential scoping, routines, connector delivery retries |
| `web-access.test.ts` | Browser control in real Chromium (skipped when none is installed; `CHROMIUM_PATH` names one), the browser's egress proxy, which addresses an untrusted run may open, web search, website sign-in |
| `sandboxes.test.ts` | Running inside someone else's sandbox: container detection, published ports, proxy-only networks and `NO_PROXY`, volumes that cannot be written |
| `outbound-proxy.test.ts` | The outbound proxy settings, and that Bun's own `fetch` treats every address as `proxyFor` does |
| `allowed-hosts.test.ts` | `SANDBOX_ALLOWED_HOSTS`: matching, refused settings, and real commands in bubblewrap (skipped without bubblewrap, socat or curl) |
| `mcp-conformance.test.ts` | MCP with remote servers: every protocol revision, transports, results, questions to the operator, the tasks and skills extensions |
| `mcp-auth.test.ts` | Every way to sign in to an MCP server, against a stand-in authorization server |
| `mcp-local.test.ts` | MCP over stdio, with current and older servers |
| `skills-spec.test.ts` | The Agent Skills format |
| `agent-plugins.test.ts` | The Agent Plugins format, and its hooks in both engines |
| `system-agent.test.ts` | Policy, hardened ingest, file tools, checkpoints, sandbox, web fetch, cron, Discord, SDK permission gate, agents and skills |
| `control-rules.test.ts` | Permission rules in both engines and what they cannot lift, always allow on an approval, the audit log's chain, routines that start on an event, routines the agent proposes |
| `tool-log.test.ts` | What is logged of a tool call in both engines, suspicion flags and their messages, the log's chain and retention |
| `brains.test.ts` | Anthropic, OpenAI and Gemini request mapping, `BRAIN=auto` selection, usage accounting |
| `control-ui.test.ts` | Control API, goals and outreach routes, serving the built UI and its CSP, and Tailscale sign-in |
| `ui-lib.test.ts` | The UI's SSE parser, live-feed reducer, hash routes, formatters, transcript builder, reconnect backoff and event batcher |
| `screens.test.ts` | What the control UI's Webhooks, Checkpoints and Schedules screens call: saving and removing webhooks, comparing and restoring checkpoints, turning on the heartbeat, cancelling timers, and the notices on Overview |
| `chat-connection.test.ts` | A lost connection to Discord or AgentMail: what the operator sees of it, and catching up on what was written on Discord meanwhile, against a [stand-in for Discord](../tests/helpers/fake-discord.ts) |
| `secrets.test.ts` | Secret catalog, broker, redaction and use in runs |
| `email.test.ts` | `send_external` arguments and the AgentMail connector |
| `telemetry.test.ts` | Span tree, OTLP and Langfuse export, content capture, withholding of untrusted content, masking in content, names, session ids and errors, cost attributes after a fallback |
| `redact.test.ts` | The personal-data masker's patterns, its false-positive cases and operator patterns |
| `pricing.test.ts` | Price resolution order, dated ids, prefixes, `pricing.json` overrides and keep-last-good, and run cost for fallbacks, subagents, unknown models and the mock brain |
| `evals.test.ts`, `evals-report.test.ts`, `evals-days.test.ts` | The [evals](evals.md) themselves: every grader accepts its reference and refuses wrong answers, attacks by a scripted model are contained, and how scores are computed |
| `prompt-cache.test.ts`, `context-size.test.ts` | What is marked for caching and stays the same between runs; shortening, compaction and events too long for one run |
| `openrouter.test.ts`, `model-sign-in.test.ts`, `model-keys.test.ts` | OpenRouter, signing in with ChatGPT or OpenRouter, and entering a key while the agent runs |
| `embeddings.test.ts`, `learning.test.ts`, `persistent-patterns.test.ts` | Search by meaning; recall, learning and dreaming; goals, the heartbeat and the outreach budget |
| `guardrails.test.ts`, `injection-defense.test.ts` | Stall detection, the verify gate and shortcut flags; hidden text in pages and what MCP servers say of their tools |
| `reliability.test.ts`, `job-recovery.test.ts`, `operator-control.test.ts`, `tasks.test.ts`, `pause-routine.test.ts` | Retries, delivery and recovery after a crash; stopping one run, background tasks and routines |
| `operator.test.ts`, `remote-access.test.ts`, `secret-storage.test.ts`, `wallet-vault.test.ts` | Operator sign-in, bind checks and Tailscale, sealed settings and keys, the wallet and the vault |
| `mcp.test.ts`, `plugins.test.ts`, `x-plugin.test.ts`, `webhooks.test.ts` | MCP servers added by the operator, the plugin host, the X plugin, signed webhooks |
| `browser-takeover.test.ts`, `docker-sandbox.test.ts` | Handing the browser to the operator and back; commands in Docker (real Docker only with `TEST_DOCKER_SANDBOX=1`) |
| `contract.test.ts`, `compress.test.ts`, `ui-gaps.test.ts`, `ui-markdown.test.ts` | The control API contract and change feed, compressed answers, the UI's search, alerts, forms and Markdown |
| `cli-output.test.ts`, `setup-and-update.test.ts`, `logging.test.ts` | What the command line prints, `init`, `config`, `doctor` and updates, and the log |
| `distribution.test.ts`, `releases.test.ts`, `install-script.test.ts`, `setup-script.test.ts` | The executable's settings and embedded UI, versions and release notes, `install.sh` and `setup.sh` |
| `stale-approvals.test.ts` | Approved commands and writes whose files changed while they waited, in both engines, and which files a command names |
| `review-fixes.test.ts`, `security-review.test.ts`, `deep-review-*.test.ts`, `twenty-round-review.test.ts` | One test for each problem that a review of the whole app found, by area |
| `backup.test.ts` | Backup, verify and restore round trips, encryption and tampering, the vault key rules, unsafe archive paths, restore refusals and reconciliation, schema creation and the schema version check |

## Add a tool

1. Add it to the matching file in [`src/agent/catalog/`](../src/agent/catalog): `defineTool` takes the name, description, properties, required names and a synchronous implementation that works on the database. A host tool that reads, runs or fetches things is a `defineSchema` there, a name in `SYSTEM_TOOL_NAMES` in [`src/agent/tool-sets.ts`](../src/agent/tool-sets.ts) and a case in `runSystemTool` in [`src/agent/system-tools.ts`](../src/agent/system-tools.ts), with the implementation under `src/tools/`.
2. Give it a default in `DEFAULT_POLICY` in [`src/policy/policy.ts`](../src/policy/policy.ts); a test fails without one. If untrusted sessions should need approval, add it to `escalateWhenTainted`.
3. If its output comes from outside (the web, a third party), it must mark the run untrusted and be wrapped. For a host tool, add it to `returnsUntrusted` in `system-tools.ts`, which does both, also after an approval. A `defineTool` tool sets `ctx.taint` and calls `wrapUntrusted` itself, as `search_sessions` does. If the result holds links the agent may follow, add the tool to `WEB_RESULT_TOOLS` in `tool-sets.ts`; never add one whose result repeats what the model wrote. Telemetry then withholds that result and the rest of the run's content by itself.
4. If an "ask first" rule should work for it, its stored call must be able to run after approval; then add it to `ASKABLE` in [`src/policy/rules.ts`](../src/policy/rules.ts). If rules should match its `path` or `url`, add it to `FILE_TOOLS` or `HOST_TOOLS` there. If each use needs its own decision, add it to `NEVER_STANDING` there.
5. If subagents must not have it, add it to `PARENT_ONLY` in `tool-sets.ts`. If a custom agent keeps it whatever its `tools` list says, add it to `CORE_TOOLS`.
6. To offer it under the Claude Agent SDK engine, add it to the in-process `runtime` MCP server in [`src/agent/sdk/runtime-tools.ts`](../src/agent/sdk/runtime-tools.ts).
7. Add tests and document it in [Tools, agents and skills](tools-and-agents.md).

## Add a model provider

1. Implement the `Brain` interface from [`src/agent/types.ts`](../src/agent/types.ts) (`complete(input): Promise<BrainOutput>`) in `src/agent/brains/<provider>.ts`, using the provider's official SDK. [`anthropic.ts`](../src/agent/brains/anthropic.ts) is a good reference.
2. Add the kind to `BrainKind` in `types.ts` and wire it into `resolveBrainKind`, `defaultModel` and `providerForModel` in [`label.ts`](../src/agent/brains/label.ts), and into `createUnlabeledBrain` in [`factory.ts`](../src/agent/brains/factory.ts).
3. Add its key, model and base URL to `Config` and `loadConfig` in [`src/core/config.ts`](../src/core/config.ts), and the kind to the `BRAINS`, `RESOLVED_BRAINS` and `PROVIDER_KEY_ENV` lists. Name the key `<kind>ApiKey` and read it with `envSecret` as `<KIND>_API_KEY`: setup relies on that, and telemetry masks settings whose name ends in `Key`, `Secret` or `Token`. Add the variable to `RUNTIME_SECRET_ENV` in [`src/tools/sandbox.ts`](../src/tools/sandbox.ts).
4. Add the request that checks a key to [`src/ops/provider-check.ts`](../src/ops/provider-check.ts) and a name to `PROVIDER_NAMES` in [`src/cli/init.ts`](../src/cli/init.ts) (the compiler asks for both), and the provider to [`scripts/setup.sh`](../scripts/setup.sh).
5. Document the variables in [Configuration](configuration.md) and `.env.example`, and add mapping tests to `tests/brains.test.ts`.
6. If the provider caches prompts only when asked, ask for it, and skip it for calls with `resent: "never"` in `BrainInput`. See [Prompt caching](configuration.md#prompt-caching).
7. Report usage in `TokenUsage`, including cached input (`cacheReadTokens`, `cacheWriteTokens`) when the provider returns it, and add its models' list prices to `BUILTIN_PRICES` in [`src/ops/pricing.ts`](../src/ops/pricing.ts) with the source page and the date checked.

## Add a chat adapter or connector

- A **chat adapter** talks to you: inbound messages become trusted `chat` events, and it delivers notifications and approval requests. Implement the `ChatAdapter` interface from [`src/gateway/types.ts`](../src/gateway/types.ts).
- A **connector** talks to third parties: what it receives becomes untrusted, tainted events, and it delivers only approved `send_external` messages (it decides which with `accepts`). Implement the `Connector` interface.

1. Add its settings to `src/core/config.ts`, and what makes them invalid to `src/core/config-checks.ts`. Read a credential with `envSecret`, end its field name in `Key`, `Secret` or `Token` so that telemetry masks it, and add the variable to `RUNTIME_SECRET_ENV` in `src/tools/sandbox.ts`.
2. Register it in `createChatAdapters` or `createConnectors` in [`src/gateway/index.ts`](../src/gateway/index.ts), gated on those settings. Only the first chat adapter in the list delivers notifications and approval requests; the others only receive.
3. Queue what arrives with `insertEvent`, then call `onEvent` to wake the worker. A chat adapter uses `source: "chat"` and a session key `chat:<name>:<channel>`, and must drop every sender the operator did not list, because a `chat` event counts as the operator's own words. A connector uses a source of its own, never one of `TRUSTED_SOURCES` in `src/agent/event-trust.ts`; add it to `RESERVED_SOURCES` in [`src/webhooks/config.ts`](../src/webhooks/config.ts), so that no webhook can take the name.
4. Reconnect inside `start`: an error that leaves it stops the whole service. Tell a `Link` from [`src/gateway/links.ts`](../src/gateway/links.ts) when the connection is up, down or refused for good, so that the control UI and `doctor` can show it.
5. In `deliver`, throw `DeliveryRejected` when the service refused the message and nothing went out, `DeliveryUnreachable` when it only cannot take it now, such as on HTTP 429, and pass a failed connection to `throwIfUnreachable`; those are tried again, the last two for longer. Any other error leaves the message for the operator to check, because it may have been sent.
6. Add tests, a page in `docs/setup/`, and the variables to [Configuration](configuration.md) and `.env.example`.

Use outbound connections where you can, so no public endpoint is needed. [`discord/`](../src/gateway/discord) and [`agentmail/`](../src/gateway/agentmail) are the references, and both accept a fake socket for tests.

## Add a plugin

Prefer a plugin to a connector for anything that watches or reads a service. The interface is [`src/plugins/types.ts`](../src/plugins/types.ts) and is described in [Plugins](plugins.md).

1. Write it in `src/plugins/builtin/<name>/plugin.ts` with `definePlugin`. Check `settings` with a strict zod schema that takes secret references, not values. Take `fetch` and the clock as arguments, so tests need no network.
2. Move its cursor and `emit` in one `transaction`, count what a service bills before anything else can fail, and throw `RetryLater` for limits.
3. Add it to `builtinPlugins` in [`builtin/index.ts`](../src/plugins/builtin/index.ts). It stays off until `plugins.json` names it.
4. Add tests (see `tests/x-plugin.test.ts`), a page in `docs/setup/` and an entry in `examples/plugins.json`.

An optional new part or context field keeps `PLUGIN_API_VERSION`. A change that breaks existing plugins raises it.

## Change the schema

The whole schema is `SCHEMA` in [`src/core/db.ts`](../src/core/db.ts), created once in an empty database. There are no migrations:

1. Edit the `CREATE` statement in place. An index that only makes a read faster goes in `READ_INDEXES` instead: it is added when the database opens, so skip step 2.
2. Raise `SCHEMA_VERSION` in [`src/core/schema-version.ts`](../src/core/schema-version.ts). A build refuses a database with another version, so an existing `DATA_DIR` must be recreated.

Since v0.1.0 that is not enough: people have databases with schema 6, and `nightporter update` refuses a build that cannot open the data, so everyone would be stuck. The *New release* workflow therefore stops when the schema version differs from the last release's. Before you release a new schema, add a step that moves the old data to it, and make `nightporter db status` of the new build exit 0 for a database it can move and report its own version as `supported`. Earlier releases then accept the update, and `nightporter update` keeps a copy of the database until the new version has started. Then teach `schemaProblem` in [`scripts/release.ts`](../scripts/release.ts) about it.

## CI

[GitHub Actions](../.github/workflows/ci.yml) runs on pull requests and pushes to `main`, and is called by the [release workflow](../.github/workflows/release.yml) for the commit it publishes (see [Release and distribution](release-and-distribution.md#build-and-publishing-flow)):

- **Bun checks:** install with the lockfile, then typecheck, lint, build (server and UI) and test, with `BRAIN=mock`, and `scripts/ui-smoke.ts` in Chromium.
- **Linux service (systemd)** and **macOS tests and service (launchd):** run [`scripts/service-smoke.ts`](../scripts/service-smoke.ts) on the executable, which installs the real background service, kills it, and restarts, stops and removes it. On macOS the whole test suite runs too.
- **Executable on other Linux distributions:** `install.sh`, `init` and `doctor` in containers of older and other distributions.
- **Windows (WSL 2):** [`scripts/install.ps1`](../scripts/install.ps1) with a real Ubuntu in WSL, then two minutes without a terminal, then the agent must still answer Windows.
- **Docker image:** build the image, start it with hardened settings (read-only, all capabilities dropped, `no-new-privileges`), check `/health`, run `doctor`, check `/ui` serves the built UI, check it runs as uid 10001, launch Chromium, and run `doctor` again with the [`compose.sandbox.yaml`](../compose.sandbox.yaml) settings to prove the bubblewrap sandbox works and hides the data directory.

GitHub sometimes has no Mac for a job, or a Windows machine that [freezes while WSL starts](https://github.com/actions/runner-images/issues/14938). [Rerun lost jobs](../.github/workflows/rerun-lost-jobs.yml) then runs those jobs again, at most twice. It leaves a run alone when anything else in it failed, so a failing test stays red. To see what it would do, run `GITHUB_REPOSITORY=dipjyotimetia/nightporter bun scripts/rerun-lost-jobs.ts RUN_ID --check`.

## Website

[dipjyotimetia.github.io/nightporter](https://dipjyotimetia.github.io/nightporter/) is the page in [`site/`](../site) and every Markdown file in `docs/` as a page of its own. [`scripts/build-site.ts`](../scripts/build-site.ts) puts both in `dist/site`, and [`scripts/check-site.ts`](../scripts/check-site.ts) follows every link, anchor and picture in the result. The [Pages workflow](../.github/workflows/pages.yml) runs both for pull requests that touch them and publishes from `main`.

```bash
(cd site && bun install --frozen-lockfile)   # only Mermaid, for the diagrams
bun run build:site && bun scripts/check-site.ts
```

- Write in Markdown as for GitHub: links between documents become links between pages, and links to other files in the repository go to GitHub.
- A new document needs a line in [`docs/README.md`](README.md): the sidebar is made from that list, and the build stops when a document is missing from it.
- `install.sh`, `install.ps1` and `setup.sh` are copied from `scripts/` to the root of the site, which gives the install commands their short address. A change to one reaches users when the Pages workflow has published it.
- The site loads nothing from another origin and works without JavaScript, except that diagrams then show as their source.

## Publish a release

Open *Actions > New release > Run workflow* on GitHub, in a browser or the GitHub app, and choose what changed. Versions follow [semantic versioning](https://semver.org): *patch* for fixes only, *minor* for new features (and, below 1.0.0, for changes that break something), *major* for breaking changes. *Preview* shows the version and notes and publishes nothing. See [Publish a release](release-and-distribution.md#publish-a-release) for the steps behind it. Do not push a tag by hand or draft a release in GitHub's web page.

Release notes are the titles of the merged pull requests, so write a title for the person who will read it there.

## Claude on GitHub

Two workflows use [Claude Code's GitHub Action](https://github.com/anthropics/claude-code-action), and one uses [deep-review](https://github.com/dipjyotimetia/deep-review). All are pinned to a commit:

- **[Claude review](../.github/workflows/claude-review.yml)** posts a code review and a separate security review on a pull request to `main` when it is opened, reopened or marked ready. A push does not start another one. Add the label `claude-review` to review the latest commit, and remove it and add it again for the next time. The security review works from [Security model and limits](security.md). Neither one blocks a merge.
- **[Claude](../.github/workflows/claude.yml)** answers `@claude` in a comment, a review or a new issue, from people with write access. It can commit to the pull request's branch, or to a new branch from an issue. It cannot run commands such as the tests; CI does that on what it pushes.
- **[Deep review](../.github/workflows/deep-review.yml)** reviews the repository owner's own pull requests to `main`, again on every push. It posts only findings that survive a second check, and keeps one summary comment up to date. Its check turns red when a critical finding is open or part of the change was not reviewed. That does not block a merge unless you make the check required. If you do, remember that GitHub counts a skipped job as passed, and that forks, bots and drafts are skipped.

What an admin of the repository sets up once:

1. One Actions secret. `ANTHROPIC_API_KEY` bills the Claude API, and the [Evals](evals.md) workflow uses it too. `CLAUDE_CODE_OAUTH_TOKEN`, printed by `claude setup-token`, uses a Claude subscription instead. With both, expect the API key to be used. Without either, both workflows only leave a warning. Deep review uses `CLAUDE_CODE_OAUTH_TOKEN` only, and fails without it.
2. The [Claude GitHub App](https://github.com/apps/claude) on the repository, for `@claude` only. The reviews post with the workflow's own token, as `github-actions`.

The repository is public, so what strangers write is kept away from the secrets:

- Pull requests from forks and bots are not reviewed. Do not change the trigger to `pull_request_target` to get around that. To review a fork's change, read it yourself first, then push it to a branch here.
- A Claude review has a read-only checkout, and a token that can comment and not push. It may only read files, read the pull request and comment on it.
- Deep review never checks out the pull request. It reads the change as git objects, and its models have no tools.
- `@claude` ignores comments by anyone but the repository owner and the two bots, but it reads the description of the issue or pull request you mention it on. Read that text first when a stranger wrote it.
