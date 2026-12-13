# Development

## Layout

```text
src/
  cli.ts            CLI entry point (built to dist/cli.js, the `always-on` binary)
  index.ts          library exports
  core/             config, SQLite schema, runtime wiring, STOP switch, budgets
  agent/            native loop, Agent SDK engine, dispatch, tool registry, custom agents, brains/
  inbox/ outbox/ timers/ worker/ permissions/ policy/ secrets/ memory/ ops/
  gateway/          Discord adapter and AgentMail connector
  http/             server, control API, auth, rate limits, tailscaled client, ui/
  tools/            files, bubblewrap sandbox, web fetch, browser, checkpoints, MCP
  util/             error, JSON type guard, lock and abort helpers
tests/              bun:test suites
examples/           sample policy, MCP config, secrets catalog, agents and skills
deploy/             systemd unit, env template, Tailscale serve config for Docker
docs/               this documentation
```

One line per module is in the [module map](architecture.md#module-map).

## Scripts

```bash
bun install --frozen-lockfile
bun run typecheck    # tsc over src and tests (tsconfig.test.json), no output
bun run lint         # Biome, lint rules only (formatting is off)
bun run test         # bun test
bun run check        # typecheck, lint and test, in that order
bun run build        # tsc to dist/
bun run dev <cmd>    # run src/cli.ts directly, without building
bun run start <cmd>  # run dist/cli.js
```

Run `bun run check` and `bun run build` before opening a pull request.

## TypeScript rules

The code targets ES2024 with `strict` plus:

- `noUncheckedIndexedAccess`: indexing an array or record gives `T | undefined`, so check before use;
- `exactOptionalPropertyTypes`: an optional property cannot be set to `undefined` unless its type says so; spread conditionally (`...(value ? { key: value } : {})`) instead;
- `noPropertyAccessFromIndexSignature`: read index-signature keys with brackets or destructuring, not dots;
- `verbatimModuleSyntax`: type-only imports must use `import type`;
- `erasableSyntaxOnly`: the code runs unchanged under Bun's type stripping, so no enums, namespaces or constructor parameter properties;

Object contracts that code or tests implement, and context or config objects that extend another contract, are `interface`s (`Brain`, `ChatAdapter`, `Connector`, `Config` and its slices). Unions, function signatures, constructors and plain data records stay `type` aliases. `Config` stays a flat object: slices such as `HttpConfig` and `ModelConfig` are extended, not nested, so call sites keep reading `config.port`.
- `noUnusedLocals`, `noUnusedParameters`, `noImplicitReturns`, `noImplicitOverride` and `noFallthroughCasesInSwitch`.

Imports use `.js` extensions (`NodeNext` resolution).

## Lint rules

[Biome](../biome.json) runs its recommended rules over `src` and `tests`, with these as errors:

- `noExplicitAny`: use `unknown` and narrow it;
- `noNonNullAssertion` (allowed in tests): no `value!`;
- `noUnsafeTypeAssertion` and `noUselessTypeAssertion`: no `as` casts that widen or lie about a type. Parse unknown data with zod schemas or the guards in [`src/util/json.ts`](../src/util/json.ts) (`isRecord`, `asRecord`, `recordOrEmpty`, `stringField`, `parseJson`);
- `noFloatingPromises` and `noMisusedPromises`: await every promise, or mark a deliberate fire-and-forget with `void`;
- `useImportType`, `useExportType`, `useNodejsImportProtocol` (`node:fs`, not `fs`), `noParameterAssign`, `noUnusedImports` and `noUnusedVariables`.

## Tests

Tests live in `tests/` and run with `bun test`. They create a runtime over a temporary `DATA_DIR` with the mock brain or a scripted fake, and inject fakes for providers, Discord and AgentMail sockets, tailscaled and 1Password, so they need no network or keys.

| File | Covers |
| --- | --- |
| `architecture.test.ts` | Inbox deduplication and retries, timers, batching, leases, approvals, outbox claims, compaction, silence, STOP, HMAC ingest, injection screening, progress verification, the UI routes |
| `runtime-reliability.test.ts` | Lease renewal and takeover, STOP during a call, provider timeouts, credential scoping, routines, connector delivery retries |
| `system-agent.test.ts` | Policy, hardened ingest, file tools, checkpoints, sandbox, web fetch, cron, Discord, SDK permission gate, agents and skills |
| `brains.test.ts` | Anthropic, OpenAI and Gemini request mapping, `BRAIN=auto` selection, usage accounting |
| `control-ui.test.ts` | Control API and Tailscale sign-in |
| `secrets.test.ts` | Secret catalog, broker, redaction and use in runs |
| `email.test.ts` | `send_external` arguments and the AgentMail connector |

## Add a tool

1. Add its definition (name, description, JSON schema) to `TOOL_DEFS` in [`src/agent/tool-registry.ts`](../src/agent/tool-registry.ts) and its implementation to the switch in `executeToolInner`. Host tools that read or run things go in `SYSTEM_TOOLS` and `executeSystemTool` in [`src/agent/dispatch.ts`](../src/agent/dispatch.ts) instead, with the implementation under `src/tools/`.
2. Give it a default in `DEFAULT_POLICY` in [`src/policy/policy.ts`](../src/policy/policy.ts). Without one it defaults to `ask`. If untrusted sessions should need approval, add it to `escalateWhenTainted`.
3. If its output comes from outside (the web, a third party), set the run's taint and wrap the content with `wrapUntrusted` as `web_fetch` does in `dispatch.ts`.
4. If subagents must not have it, add it to `PARENT_ONLY` in `dispatch.ts`.
5. To offer it under the Claude Agent SDK engine, add it to the in-process `runtime` MCP server in [`src/agent/sdk-engine.ts`](../src/agent/sdk-engine.ts).
6. Add tests and document it in [Tools, agents and skills](tools-and-agents.md).

## Add a model provider

1. Implement the `Brain` interface from [`src/agent/types.ts`](../src/agent/types.ts) (`complete(input): Promise<BrainOutput>`) in `src/agent/brains/<provider>.ts`, using the provider's official SDK. [`anthropic.ts`](../src/agent/brains/anthropic.ts) is a good reference.
2. Add the kind to `BrainKind` and wire it into `resolveBrainKind`, `brainLabel`, `createBrainOfKind` and `providerForModel` in [`factory.ts`](../src/agent/brains/factory.ts).
3. Add its key, model and base URL to `Config` and `loadConfig` in [`src/core/config.ts`](../src/core/config.ts), and to the `BRAINS` and `RESOLVED_BRAINS` lists.
4. Document the variables in [Configuration](configuration.md) and `.env.example`, and add mapping tests to `tests/brains.test.ts`.

## Add a chat adapter or connector

- A **chat adapter** talks to you: inbound messages become trusted `chat` events, and it delivers notifications and approval requests. Implement the `ChatAdapter` interface from [`src/gateway/types.ts`](../src/gateway/types.ts).
- A **connector** talks to third parties: what it receives becomes untrusted, tainted events, and it delivers only approved `send_external` messages (it decides which with `accepts`). Implement the `Connector` interface.

Register it in `createChatAdapters` or `createConnectors` in [`src/gateway/index.ts`](../src/gateway/index.ts), gated on its configuration, and add that configuration to `src/core/config.ts`. Use outbound connections where you can, so no public endpoint is needed. [`discord.ts`](../src/gateway/discord.ts) and [`agentmail.ts`](../src/gateway/agentmail.ts) are the references, and both accept a fake socket for tests.

## CI

[GitHub Actions](../.github/workflows/ci.yml) runs on pull requests and pushes to `main`:

- **Bun checks:** install with the lockfile, then typecheck, lint, test and build, with `BRAIN=mock`.
- **Docker image:** build the image, start it with hardened settings (read-only, all capabilities dropped, `no-new-privileges`), check `/health`, run `doctor`, check it runs as uid 10001, launch Chromium, and run `doctor` again with the [`compose.sandbox.yaml`](../compose.sandbox.yaml) settings to prove the bubblewrap sandbox works and hides the data directory.
