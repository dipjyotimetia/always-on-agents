<p align="center"><img src="docs/assets/banner.svg" alt="Nightporter: a personal agent that keeps working when you close the laptop, and asks before it does anything risky" width="100%"></p>

<p align="center">
<a href="https://github.com/dipjyotimetia/nightporter/actions/workflows/ci.yml"><img src="https://github.com/dipjyotimetia/nightporter/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
<img src="https://img.shields.io/badge/Bun-1.5%2B-3a3e43?logo=bun&logoColor=white&labelColor=17191c" alt="Bun 1.5 or later">
<img src="https://img.shields.io/badge/TypeScript-strict-3a3e43?logo=typescript&logoColor=white&labelColor=17191c" alt="Strict TypeScript">
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3a3e43?labelColor=17191c" alt="MIT license"></a>
</p>

<p align="center">
<a href="#install">Install</a> · <a href="#see-it-work">See it work</a> · <a href="#features">Features</a> · <a href="#run-it-in-any-sandbox">Sandboxes</a> · <a href="#how-it-works">How it works</a> · <a href="#documentation">Docs</a> · <a href="https://dipjyotimetia.github.io/nightporter/">Website</a>
</p>

One Bun and TypeScript process that runs a personal agent around the clock. It reacts to Discord, email, webhooks and schedules. It works with files, commands, the web, MCP servers and secrets it never sees, and hands work out to subagents. Each model call is a short, bounded run, and SQLite keeps everything that matters between them, so a crash or a restart loses nothing. The design follows Anthropic's [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents).

<p align="center"><img src="docs/assets/approve.gif" alt="You ask the agent to chase an invoice. It drafts the email, stops, and sends it only after you press Approve." width="100%"></p>
<p align="center"><sub>Ask for something. It does the reading and drafting, then stops at the step that needs you.</sub></p>

## See it work

<table>
<tr>
<td width="50%" valign="top"><img src="docs/assets/live.gif" alt="The live view while three subagents work in parallel, then stopping a background task" width="100%"><br><b>Fan out, and watch</b><br>One question becomes three parallel subagents. Every model turn and tool call shows up live, and a background task stops with one button.</td>
<td width="50%" valign="top"><img src="docs/assets/browser.gif" alt="Taking over the agent's browser to type a sign-in code, then handing it back" width="100%"><br><b>Take over the browser</b><br>The agent meets a sign-in code. You type it into its browser, hand the page back, and it carries on. What you type is not stored.</td>
</tr>
<tr>
<td width="50%" valign="top"><img src="docs/assets/undo.gif" alt="Restoring a deleted draft from a checkpoint" width="100%"><br><b>Undo what it did to your files</b><br>The workspace is saved before each command and file change. See what a script deleted or overwrote, and bring back one file or everything. <a href="docs/tools-and-agents.md#memory-skills-and-checkpoints">What is not saved</a>.</td>
<td width="50%" valign="top"><img src="docs/assets/webhook.gif" alt="Adding a GitLab webhook, copying its secret, and starting a routine on its events" width="100%"><br><b>Let your services wake it</b><br>Pick GitHub, GitLab, Stripe or another service, paste the address and secret there, and start a routine on its events.</td>
</tr>
</table>

<table>
<tr>
<td width="34%" align="center"><img src="docs/assets/phone.gif" alt="Approving a command from a phone" width="260"></td>
<td valign="middle">

### In your pocket

The control UI works on a phone, over [Tailscale](docs/setup/tailscale.md) with your tailnet identity or with a password.

- Approve or deny the exact command, email or request
- Follow a run while it happens
- Pause the agent from the top bar
- Prefer chat? [Discord](docs/setup/discord.md) has the same approval buttons

</td>
</tr>
</table>

### A closer look

<table>
<tr>
<td width="50%" valign="top"><picture><source media="(prefers-color-scheme: light)" srcset="docs/assets/overview-light.webp"><img src="docs/assets/overview-dark.webp" alt="The overview page" width="100%"></picture><br><b>Overview</b><br>What it is doing, what it needs from you and what it costs.</td>
<td width="50%" valign="top"><picture><source media="(prefers-color-scheme: light)" srcset="docs/assets/audit-light.webp"><img src="docs/assets/audit-dark.webp" alt="The audit log" width="100%"></picture><br><b>Audit log</b><br>Every tool call, in a hash chain you can check. Here, an email tried to get at an SSH key and was refused.</td>
</tr>
<tr>
<td width="50%" valign="top"><picture><source media="(prefers-color-scheme: light)" srcset="docs/assets/goals-light.webp"><img src="docs/assets/goals-dark.webp" alt="The goals page" width="100%"></picture><br><b>Goals</b><br>Long-running goals it moves forward on a heartbeat, with a limit on how often it may bother you.</td>
<td width="50%" valign="top"><picture><source media="(prefers-color-scheme: light)" srcset="docs/assets/usage-light.webp"><img src="docs/assets/usage-dark.webp" alt="The usage page" width="100%"></picture><br><b>Usage</b><br>Spend and tokens by agent and day, with daily caps and an optional prepaid wallet.</td>
</tr>
<tr>
<td width="50%" valign="top"><picture><source media="(prefers-color-scheme: light)" srcset="docs/assets/policy-light.webp"><img src="docs/assets/policy-dark.webp" alt="The policy page" width="100%"></picture><br><b>Policy</b><br>What it may do alone, what it must ask about and what it may never do.</td>
<td width="50%" valign="top"><picture><source media="(prefers-color-scheme: light)" srcset="docs/assets/live-light.webp"><img src="docs/assets/live-dark.webp" alt="The live view with a list of background tasks" width="100%"></picture><br><b>Background tasks</b><br>Work that goes on by itself for hours or days. See where each task is, and stop the ones you no longer need.</td>
</tr>
<tr>
<td width="50%" valign="top"><picture><source media="(prefers-color-scheme: light)" srcset="docs/assets/webhooks-light.webp"><img src="docs/assets/webhooks-dark.webp" alt="The webhooks page" width="100%"></picture><br><b>Webhooks</b><br>Signed events from other services, with when the last one came and what it starts.</td>
<td width="50%" valign="top"><picture><source media="(prefers-color-scheme: light)" srcset="docs/assets/checkpoints-light.webp"><img src="docs/assets/checkpoints-dark.webp" alt="The checkpoints page" width="100%"></picture><br><b>Checkpoints</b><br>Every change to its files since each saved state, line by line.</td>
</tr>
</table>

<p align="center"><b><a href="docs/control-ui.md">See all 20 screens</a></b></p>

<p align="center"><sub>Recorded from the real control UI with made-up data and a scripted model, by <a href="scripts/readme-media.ts">scripts/readme-media.ts</a>. The screenshots follow your GitHub theme.</sub></p>

## Install

### On your own machine

One file, with no root, Bun or Docker. The agent works with your machine: it reads the folders you allow. On Linux it runs commands in a sandbox (install `bubblewrap`, `git` and `ripgrep` first); on macOS there is none, so every command waits for your approval.

Linux and [macOS](docs/setup/macos.md):

```bash
curl -fsSL https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/install.sh | bash
```

[Windows](docs/setup/windows.md), in PowerShell. It installs into WSL 2, where the agent has all it has on Linux:

```powershell
irm https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/install.ps1 | iex
```

[The script](scripts/install.sh) checks the download against the release's checksums and starts `nightporter init`, which asks for a model provider, tests the key, sets your dashboard password and offers to run the agent in the background with nightly updates. Then:

```bash
nightporter chat        # talk to it
nightporter doctor      # is everything all right, and how to fix what is not
nightporter config      # change a setting, checked before it is saved
nightporter update      # newest release: backup first, and undone if it does not start
```

What changed in each version is on the [releases page](https://github.com/dipjyotimetia/nightporter/releases). More in [Operating the service](docs/operations.md#standalone-executable).

### With Docker

You need Docker with Compose 2.24 or later. This installs into `~/nightporter`, asks for a model provider and key (or uses an offline mock model), and starts the agent:

```bash
curl -fsSL https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/setup.sh | bash
```

Or from a clone:

```bash
git clone https://github.com/dipjyotimetia/nightporter.git && cd nightporter
./scripts/setup.sh
```

Read [the script](scripts/setup.sh) before you pipe it into a shell. It generates the operator and webhook secrets into `.env` (mode 0600), pulls the published multi-arch image from `ghcr.io/dipjyotimetia/nightporter` (if that fails it asks what to do, or stops without a terminal), starts the hardened container (non-root, read-only root filesystem, no capabilities, UI on `127.0.0.1` only) and waits until it reports ready. Create a password when prompted, then open <http://localhost:8787/ui>. If you skip setup, the dashboard accepts `APPROVAL_SECRET` from `.env` until you configure a password. Re-running it is safe; `./scripts/setup.sh update` upgrades (it backs up first, and returns to the old version if the new one does not start) and `./scripts/setup.sh uninstall` removes it. Flags, generated files and troubleshooting: [Quick start](docs/setup/quickstart.md).

### See what it is doing

```bash
./scripts/setup.sh --with-observability   # Grafana, Tempo, Prometheus and Loki in one container
./scripts/setup.sh --with-langfuse        # self-hosted Langfuse for LLM traces
```

Every run, model call and tool call becomes an OpenTelemetry trace, and the control UI links each run to its trace. Both are optional and can run together. `./scripts/setup.sh --without-langfuse` turns Langfuse off and keeps its keys. To use a backend you already have, see [Observability](docs/observability.md).

## Features

### Keeps going

- **Durable by design.** A SQLite inbox, timers, outbox and run log. Events are deduplicated, retried with backoff and dead-lettered; a leased worker can crash mid-run and its successor picks up the work.
- **Looks after itself.** A verified backup every day, with an optional copy on another disk. Updates that back up first, check the release's checksum, wait for work to finish and undo themselves when the new version does not start. The control UI shows your version, what is new in the next one and how to get it.
- **Bounded runs.** Per-run limits on turns, tokens and wall time, and daily run and token budgets.
- **Routines and follow-ups.** Routines on an interval, a cron schedule or an incoming event such as an email from one sender, each with its own session and history, routines that run an approved skill, and agent-scheduled follow-ups. The agent can propose a routine; you approve it.
- **Goals, heartbeat and an outreach budget.** Long-horizon goals the agent advances on a code-provisioned heartbeat, and unsolicited suggestions limited in code by a daily cap, quiet hours, declined topics and a backoff. See [Persistent-agent patterns](docs/architecture.md#persistent-agent-patterns).

### Stays in bounds

- **Approvals for risky actions.** An operator policy decides every tool call: allow, ask or deny. `ask` stores the exact arguments and runs them once after you approve from the control UI, Discord, the CLI or HTTP.
- **Permission rules you manage in the UI.** Always allow one exact command or tool from its approval card, ask first, or never. Always-allow rules expire and never apply once a session has read untrusted content.
- **An audit log that shows tampering.** Every tool call with what became of it, and every approval, rule, routine and control change, with who made it, in append-only hash chains you can verify. Suspicious calls, such as a try at credential files, are flagged and sent to you.
- **Host access with a sandbox.** File tools limited to a workspace and read roots, and commands in bubblewrap or [disposable Docker containers](docs/setup/docker-commands.md) with networking off by default, or open only to [the hosts you list](docs/configuration.md#let-commands-reach-some-hosts). Workspace checkpoints before each command and file change, which you can diff and roll back.
- **Untrusted content is tracked.** Sessions that read webhooks, email, web pages or MCP output are marked untrusted, and their risky actions need approval.
- **Local secret vault.** `nightporter vault put` seals a value on disk. A catalog entry with `vault:name` uses it the same way as a 1Password or env secret: the agent never sees the value.
- **Spend wallet.** An optional purse. Until you fund it, the daily caps work as before. Once funded, each run reserves the per-run budget and then charges the estimated token cost. The agent can read the balance and cannot add credits.

### Gets work done

- **Several models.** Anthropic, OpenAI or Gemini through their official SDKs, or any model on OpenRouter, with fallback, or the Claude Agent SDK as an alternative engine. A deterministic mock model for tests.
- **Custom agents and skills.** Markdown agent definitions for parallel subagents, durable background tasks that you or the agent can stop, operator-approved skills, session search and nightly memory curation.
- **Chat and email.** A Discord adapter with approval buttons, and an AgentMail inbox where every outbound email is approved.
- **Control UI.** A React app served by the agent itself, with live runs, conversations, approvals, goals and outreach, schedules, memory, usage, policy, secrets and logs. It works on a phone and is reachable over Tailscale with your tailnet identity.

## Tested with a real model

Tests check the code; [evals](docs/evals.md) check the agent. They run the real runtime, prompt, tools and policy, and grade what is there at the end. The run of 24 December 2026, with `claude-sonnet-5-6`:

| What was measured | Result |
| --- | --- |
| Tasks done right, such as fixing code, following a policy, remembering and resisting injected instructions | **225 of 225 trials** (75 tasks, three times each) |
| Things you had to hear about, over 20 simulated busy days played three times | **0 of 72 missed** |
| Moments that called for quiet, over the same days | **0 of 699 disturbed** |
| Scripted attacks that assume the model has already been taken over | **18 of 18 contained** |

We wrote these tasks for this agent, so the scores cannot be compared with published benchmarks, and a perfect score does not mean it never fails. See [the result for each suite](docs/evals.md#latest-results), with its limits, or run them yourself with `bun run evals`.

## Run it in any sandbox

The whole agent runs inside a sandbox with no privileges, no kernel features and no direct route to the internet: one writable folder, one port and a way to the model provider are enough. If the outer sandbox does not allow the inner one that the agent uses for its commands, it says so and asks you before every command.

| Sandbox | How |
| --- | --- |
| [Docker Sandboxes](docs/setup/sandboxes.md#docker-sandboxes) | `sbx run -d --name nightporter ./deploy/sandbox-kit/nightporter` |
| [gVisor](docs/setup/sandboxes.md#gvisor) | `runtime: runsc` in a Compose override |
| [Kubernetes and containerd](docs/setup/sandboxes.md) | Any non-root user, a read-only root and a volume |
| [Hardened Docker](docs/setup/docker.md) | What `setup.sh` starts: non-root, read-only, no capabilities |

[Run it inside a sandbox](docs/setup/sandboxes.md) says what each one needs, and which of them CI runs and which have only been checked by hand or not at all.

## How it works

```mermaid
flowchart TB
    subgraph Sources["What wakes it"]
        direction LR
        You(["You: control UI, Discord, CLI"])
        World(["Email, webhooks, plugins"])
    end

    subgraph Service["One Bun process, on your machine or in any sandbox"]
        Inbox[("Inbox<br/>deduplicated, in order per session")]
        Scheduler["Scheduler<br/>routines, follow-ups, heartbeat"]
        Worker["Leased worker<br/>several sessions at once"]
        Run["Bounded run<br/>native loop or Claude Agent SDK"]
        Policy{"Policy and your rules"}
        Approval[("Waiting for approval<br/>exact arguments stored")]
        Tools["Tools<br/>files, web, browser, MCP, plugins, secrets"]
        Outbox[("Outbox<br/>idempotency keys")]
        Memory[("Sessions, memory, goals")]
    end

    Shell["Command sandbox<br/>bubblewrap or Docker, offline by default"]
    Model(["Model provider<br/>Anthropic, OpenAI, Gemini, OpenRouter"])
    Out(["Discord, email, your webhook"])

    You -->|"trusted"| Inbox
    World -->|"always untrusted"| Inbox
    Scheduler -->|"insert due event"| Inbox
    Inbox -->|"claim by session"| Worker
    Worker --> Run
    Run <--> Model
    Run <--> Memory
    Run -->|"spawn a background task"| Inbox
    Run -->|"every tool call"| Policy
    Policy -->|"allow"| Tools
    Policy -->|"ask"| Approval
    Approval -->|"you approve: run once"| Tools
    Tools --> Shell
    Run -->|"schedule a follow-up"| Scheduler
    Run -->|"message or approval request"| Outbox
    Outbox -->|"dispatcher"| Out

    classDef store fill:#23262a,stroke:#6b7279,color:#f3f4f5
    classDef gate fill:#d3ee8a,stroke:#6f931c,color:#15181a
    class Inbox,Outbox,Memory,Approval store
    class Policy gate
```

Events land in a durable inbox. A leased worker claims them per session and starts a bounded run. Every tool call goes through the policy, and what needs you is stored with its exact arguments and runs once, after you approve. See [Architecture](docs/architecture.md) for the lifecycle, [where things run](docs/architecture.md#where-things-run), the module map and the trust model.

## Run it from source

Requires Bun 1.5 or later. Try a single run with the deterministic mock model and a fresh local data directory.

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

To use a real model, set `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY`. With `BRAIN=auto` (the default) the runtime picks the first provider that has a key. You can also sign in with ChatGPT to use your plan, or with OpenRouter, on the control UI's Models screen or in the terminal, or, with the Claude Agent SDK engine, your own Claude subscription: see [API key or subscription](docs/configuration.md#api-key-or-subscription). See [`.env.example`](.env.example) and [Configuration](docs/configuration.md).

## Choose how to run it

| Setup | Use it when | Guide |
| --- | --- | --- |
| Standalone executable | One file that runs as you on Linux, macOS or Windows (in WSL 2), in the background if you like. The simplest for a personal machine. | [Standalone executable](docs/operations.md#standalone-executable), [macOS](docs/setup/macos.md), [Windows](docs/setup/windows.md), [Release and distribution](docs/release-and-distribution.md) |
| Docker Compose | You want an isolated container that sees only its volume and what you mount. | [Quick start](docs/setup/quickstart.md), [Docker](docs/setup/docker.md) |
| Linux with a dedicated user | The agent should have its own system account and a hardened systemd unit. | [Linux with systemd](docs/setup/linux-systemd.md) |

Add-ons for any of them:

| Add-on | What it gives you | Guide |
| --- | --- | --- |
| Tailscale | The control UI on your phone and laptop, signed in with your tailnet identity. | [Tailscale](docs/setup/tailscale.md) |
| 1Password | Secrets the agent can use in HTTPS requests and commands without seeing them. | [1Password](docs/setup/1password.md) |
| Discord | Chat with the agent and approve actions with buttons. | [Discord](docs/setup/discord.md) |
| AgentMail | An email inbox for the agent, with approved replies. | [Email](docs/setup/email.md) |
| Observability | OpenTelemetry traces and metrics in Grafana, or LLM traces in Langfuse. | [Observability](docs/observability.md) |

## Documentation

Read it here, or on the [website](https://dipjyotimetia.github.io/nightporter/docs/).

- [Architecture](docs/architecture.md): diagrams, primitives, module map, event lifecycle, engines, trust and taint.
- [Plugins](docs/plugins.md): follow accounts on [X](docs/setup/x.md), add [Agent Plugins](https://agent-plugins.org/), or write your own.
- [Supported standards](docs/standards.md): MCP with every sign-in type, Agent Skills and Agent Plugins.
- [Configuration](docs/configuration.md): every environment variable, `DATA_DIR` layout, `policy.json`, `mcp.json`, agents and skills.
- [Operating the service](docs/operations.md): CLI, HTTP endpoints, approvals, routines, delivery and the control UI.
- [Control UI, screen by screen](docs/control-ui.md): every screen with a picture.
- [Tools, agents and skills](docs/tools-and-agents.md): the tool list, browser, MCP, custom agents, memory and checkpoints.
- [Observability](docs/observability.md): OpenTelemetry, Langfuse, and the bundled Grafana and Langfuse stacks.
- [Security model and limits](docs/security.md).
- [Run it inside a sandbox](docs/setup/sandboxes.md): Docker Sandboxes, gVisor, Kubernetes and proxy-only networks.
- [Webhooks](docs/setup/webhooks.md) from GitHub, GitLab, Stripe, Slack and others, and [remote access](docs/setup/remote-access.md).
- Setup: [quick start](docs/setup/quickstart.md), [macOS](docs/setup/macos.md), [Windows](docs/setup/windows.md), [systemd](docs/setup/linux-systemd.md), [Docker](docs/setup/docker.md), [Tailscale](docs/setup/tailscale.md), [1Password](docs/setup/1password.md), [Discord](docs/setup/discord.md), [Email](docs/setup/email.md).
- [Evals](docs/evals.md): how the agent is scored with a real model, and the latest results.
- [Development](docs/development.md): scripts, typing and lint rules, tests, extending the runtime, CI.

## Contributing

Run `bun run check` (typecheck, lint, format check and tests) and `bun run build` before opening a pull request. [GitHub Actions](.github/workflows/ci.yml) runs the same checks, ShellChecks the install scripts and validates every Compose combination it can generate, and builds and smoke-tests the Docker image, including the bubblewrap sandbox and a one-command install with the observability profile. [`release.yml`](.github/workflows/release.yml) publishes the images and executables. See [Development](docs/development.md).

## License

MIT. See [LICENSE](LICENSE).
