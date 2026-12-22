# always-on-agents

A Bun and TypeScript runtime for a personal agent that lives on your Linux machine. It reacts to Discord messages, email, webhooks, schedules and your approvals. It can read and write files, run sandboxed commands, browse the web, call MCP servers, use secrets from 1Password without seeing them, and fan work out to custom subagents. The service stays available while model calls happen in short, bounded runs. SQLite and a file-backed memory store preserve work across runs and process restarts. The design follows Anthropic's [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents).

Showcase site: <https://dipjyotimetia.github.io/always-on-agents/>

## Install

### On your own machine

One file, for Linux or macOS, with no root, Bun or Docker. The agent works with your machine: it reads the folders you allow and runs commands in a sandbox (install `bubblewrap` and `git` first on Linux).

```bash
curl -fsSL https://raw.githubusercontent.com/dipjyotimetia/always-on-agents/main/scripts/install.sh | bash
```

[The script](scripts/install.sh) checks the download against the release's checksums and starts `always-on init`, which asks for a model provider, tests the key, sets your dashboard password and offers to run the agent in the background with nightly updates. Then:

```bash
always-on chat        # talk to it
always-on doctor      # is everything all right, and how to fix what is not
always-on config      # change a setting, checked before it is saved
always-on update      # newest release: backup first, and undone if it does not start
```

It needs a published [release](https://github.com/dipjyotimetia/always-on-agents/releases); until the first one is out, use Docker or [run it from source](#run-it-from-source). More in [Operating the service](docs/operations.md#standalone-executable).

### With Docker

You need Docker with Compose 2.24 or later. This installs into `~/always-on-agents`, asks for a model provider and key (or uses an offline mock model), and starts the agent:

```bash
curl -fsSL https://raw.githubusercontent.com/dipjyotimetia/always-on-agents/main/scripts/setup.sh | bash
```

Or from a clone:

```bash
git clone https://github.com/dipjyotimetia/always-on-agents.git && cd always-on-agents
./scripts/setup.sh
```

Read [the script](scripts/setup.sh) before you pipe it into a shell. It generates the operator and webhook secrets into `.env` (mode 0600), pulls the published multi-arch image from `ghcr.io/dipjyotimetia/always-on-agents` (or builds it if that fails), starts the hardened container (non-root, read-only root filesystem, no capabilities, UI on `127.0.0.1` only) and waits until it reports ready. Create a password when prompted, then open <http://localhost:8787/ui>. If you skip setup, the dashboard accepts `APPROVAL_SECRET` from `.env` until you configure a password. Re-running it is safe; `./scripts/setup.sh update` upgrades (it backs up first, and returns to the old version if the new one does not start) and `./scripts/setup.sh uninstall` removes it. Flags, generated files and troubleshooting: [Quick start](docs/setup/quickstart.md).

### See what it is doing

```bash
./scripts/setup.sh --with-observability   # Grafana, Tempo, Prometheus and Loki in one container
./scripts/setup.sh --with-langfuse        # self-hosted Langfuse for LLM traces
```

Langfuse is optional. Leave its keys unset to skip it. To disable an existing installation, run `./scripts/setup.sh --without-langfuse`. This keeps the keys for reuse and sets `LANGFUSE_ENABLED=false` without affecting Grafana. Run `./scripts/setup.sh --with-langfuse` to re-enable the local stack.

`--with-observability` adds the Compose `observability` profile: every run, model call and tool call becomes an OpenTelemetry trace, with metrics for runs, tokens, cost and queues on a provisioned dashboard at <http://localhost:3000>. `--with-langfuse` adds a self-hosted Langfuse at <http://localhost:3100> with a project, API keys and a login created for you. Both can run together, and the control UI links each run to its trace. To send to a backend you already run (Grafana Cloud, Honeycomb, Langfuse Cloud), set `OTEL_EXPORTER_OTLP_ENDPOINT` or the `LANGFUSE_*` keys instead; see [Observability](docs/observability.md).

## Features

- **Durable by design.** A SQLite inbox, timers, outbox and run log. Events are deduplicated, retried with backoff and dead-lettered; a leased worker can crash mid-run and its successor picks up the work.
- **Looks after itself.** A verified backup every day, with an optional copy on another disk. Updates that back up first, check the release's checksum, wait for work to finish and undo themselves when the new version does not start.
- **Bounded runs.** Per-run limits on turns, tokens and wall time, and daily run and token budgets.
- **Spend wallet.** An optional purse. Until you fund it, the daily caps work as before. Once funded, each run reserves the per-run budget and then charges the estimated token cost. The agent can read the balance and cannot add credits.
- **Local secret vault.** `always-on vault put` seals a value on disk. A catalog entry with `vault:name` uses it the same way as a 1Password or env secret: the agent never sees the value.
- **Approvals for risky actions.** An operator policy decides every tool call: allow, ask or deny. `ask` stores the exact arguments and runs them once after you approve from the control UI, Discord, the CLI or HTTP.
- **Permission rules you manage in the UI.** Always allow one exact command or tool from its approval card, ask first, or never. Always-allow rules expire and never apply once a session has read untrusted content.
- **An audit log that shows tampering.** Every tool call with what became of it, and every approval, rule, routine and control change, with who made it, in append-only hash chains you can verify. Suspicious calls, such as a try at credential files, are flagged and sent to you.
- **Host access with a sandbox.** File tools limited to a workspace and read roots, and commands in bubblewrap or [disposable Docker containers](docs/setup/docker-commands.md) with networking off by default. Workspace checkpoints you can diff and roll back.
- **Untrusted content is tracked.** Sessions that read webhooks, email, web pages or MCP output are marked untrusted, and their risky actions need approval.
- **Several models.** Anthropic, OpenAI or Gemini through their official SDKs, with fallback, or the Claude Agent SDK as an alternative engine. A deterministic mock model for tests.
- **Routines and follow-ups.** Routines on an interval, a cron schedule or an incoming event such as an email from one sender, each with its own session and history, routines that run an approved skill, and agent-scheduled follow-ups. The agent can propose a routine; you approve it.
- **Goals, heartbeat and an outreach budget.** Long-horizon goals the agent advances on a code-provisioned heartbeat, and unsolicited suggestions limited in code by a daily cap, quiet hours, declined topics and a backoff. See [Persistent-agent patterns](docs/architecture.md#persistent-agent-patterns).
- **Custom agents and skills.** Markdown agent definitions for parallel subagents and durable background tasks, operator-approved skills, session search and nightly memory curation.
- **Control UI.** A React app served by the agent itself, with live runs, conversations, approvals, goals and outreach, schedules, memory, usage, policy, secrets and logs. It works on a phone and is reachable over Tailscale with your tailnet identity.
- **Chat and email.** A Discord adapter with approval buttons, and an AgentMail inbox where every outbound email is approved.

## Run it from source

Requires Bun 1.4.5 or later. Try a single run with the deterministic mock model and a fresh local data directory.

```bash
bun install --frozen-lockfile
bun run build

export DATA_DIR="$(mktemp -d)/data"
export BRAIN=mock

bun run start ingest '{"sourceId":"demo-1","sessionKey":"demo","payload":{"text":"Hello"}}'
bun run start once
bun run start metrics
```

Expect one event under `events.done` and one pending message under `outboxPending` when no delivery receiver is configured. Repeating the same ingest with the same `sourceId` deduplicates the event.

Start the HTTP service with `bun run start serve`. It listens on `127.0.0.1:8787`. Run `bun run start auth setup` in another terminal with the same data directory. Use that password at <http://127.0.0.1:8787/ui> or run `bun run start login` followed by `bun run start remote status`. See [operator login](docs/operations.md#operator-login). `bun run start` with no command lists every CLI command; see [Operating the service](docs/operations.md).

To use a real model, set `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY`. With `BRAIN=auto` (the default) the runtime picks the first provider that has a key. See [`.env.example`](.env.example) and [Configuration](docs/configuration.md).

## Choose how to run it

| Setup | Use it when | Guide |
| --- | --- | --- |
| Linux with a dedicated user | As above, with the agent under its own system account and a hardened systemd unit. | [Linux with systemd](docs/setup/linux-systemd.md) |
| Docker Compose | You want an isolated container that sees only its volume and what you mount. | [Quick start](docs/setup/quickstart.md), [Docker](docs/setup/docker.md) |
| Standalone executable | One file for Linux or macOS that runs as you, in the background if you like. The simplest for a personal machine. | [Standalone executable](docs/operations.md#standalone-executable), [Release and distribution](docs/release-and-distribution.md) |

Add-ons for either setup:

| Add-on | What it gives you | Guide |
| --- | --- | --- |
| Tailscale | The control UI on your phone and laptop, signed in with your tailnet identity. | [Tailscale](docs/setup/tailscale.md) |
| 1Password | Secrets the agent can use in HTTPS requests and commands without seeing them. | [1Password](docs/setup/1password.md) |
| Discord | Chat with the agent and approve actions with buttons. | [Discord](docs/setup/discord.md) |
| AgentMail | An email inbox for the agent, with approved replies. | [Email](docs/setup/email.md) |
| Observability | OpenTelemetry traces and metrics in Grafana, or LLM traces in Langfuse. | [Observability](docs/observability.md) |

## How it works

```mermaid
flowchart TD
    Ingress["Webhook, CLI, Discord, email or control UI"] --> Inbox[("SQLite inbox")]
    Timers[("Follow-ups and routines")] --> Scheduler["Scheduler"]
    Scheduler -->|"Insert due event"| Inbox
    Inbox -->|"Claim ready events"| Worker["Leased worker"]
    Worker -->|"Batch by session"| Run["Bounded agent run"]
    Run <-->|"Load and save context"| Memory[("Sessions and file-backed memory")]
    Run <-->|"Messages and tool calls"| Model["Model provider"]
    Run -->|"Schedule a follow-up"| Timers
    Run -->|"Queue a notification or approval request"| Outbox[("SQLite outbox")]
    Outbox --> Dispatcher["Dispatcher"]
    Dispatcher -->|"Deliver with idempotency key"| Receiver["Chat adapter, connector or webhook receiver"]
    Run -->|"Record a quiet outcome"| Silence["Run log"]
```

Events land in a durable inbox. A leased worker claims them per session and starts a bounded run. The run calls the model and tools through the operator policy, and anything that needs you is stored as an approval request and delivered through the outbox. See [Architecture](docs/architecture.md) for the full lifecycle, the module map and the trust model.

## Documentation

- [Architecture](docs/architecture.md): primitives, module map, event lifecycle, engines, trust and taint.
- [Plugins](docs/plugins.md): follow accounts on [X](docs/setup/x.md), or write your own.
- [Configuration](docs/configuration.md): every environment variable, `DATA_DIR` layout, `policy.json`, `mcp.json`, agents and skills.
- [Operating the service](docs/operations.md): CLI, HTTP endpoints, approvals, routines, delivery and the control UI.
- [Tools, agents and skills](docs/tools-and-agents.md): the tool list, browser, MCP, custom agents, memory and checkpoints.
- [Observability](docs/observability.md): OpenTelemetry, Langfuse, and the bundled Grafana and Langfuse stacks.
- [Security model and limits](docs/security.md).
- Setup: [quick start](docs/setup/quickstart.md), [systemd](docs/setup/linux-systemd.md), [Docker](docs/setup/docker.md), [Tailscale](docs/setup/tailscale.md), [1Password](docs/setup/1password.md), [Discord](docs/setup/discord.md), [Email](docs/setup/email.md).
- [Development](docs/development.md): scripts, typing and lint rules, tests, extending the runtime, CI.

## Contributing

Run `bun run check` (typecheck, lint and tests) and `bun run build` before opening a pull request. [GitHub Actions](.github/workflows/ci.yml) runs the same checks, ShellChecks the install scripts and validates every Compose combination it can generate, and builds and smoke-tests the Docker image, including the bubblewrap sandbox and a one-command install with the observability profile. [`release.yml`](.github/workflows/release.yml) publishes the image. See [Development](docs/development.md).

## License

MIT. See [LICENSE](LICENSE).
