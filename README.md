# always-on-agents

A Bun and TypeScript runtime for a personal agent that lives on your Linux machine. It reacts to Discord messages, webhooks, schedules and your approvals; it can read and write files, run sandboxed commands, browse the web, call MCP servers, and fan work out to custom subagents. The service stays available while model calls happen in short, bounded runs. SQLite and a file-backed memory store preserve work across runs and process restarts. The design follows Anthropic’s [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents).

## Quick start

Requires Bun 1.4.5 or later, or Docker (see [Run it in Docker](#run-it-in-docker)). Try a single run with the deterministic mock model and a fresh local data directory.

```bash
bun install --frozen-lockfile
bun run build

export DATA_DIR="$(mktemp -d)"
export BRAIN=mock

bun run start ingest '{"sourceId":"demo-1","sessionKey":"demo","payload":{"text":"Hello"}}'
bun run start once
bun run start metrics
```

Expect one event under `events.done` and one pending message under `outboxPending` when no delivery receiver is configured. Repeating the same ingest with the same `sourceId` deduplicates the event.

Start the HTTP service with `bun run start serve`. It defaults to `127.0.0.1:8787`. Use `serve` for continuous processing or `once` for a single scheduler, worker, and dispatcher pass. Stop a running service before running `once` against the same database, since both commands acquire the worker lease.

## How the runtime works

```mermaid
flowchart TD
    Ingress["Webhook or CLI ingest"] --> Inbox[("SQLite inbox")]
    Timers[("Follow-ups and routines")] --> Scheduler["Scheduler"]
    Scheduler -->|"Insert due event"| Inbox
    Inbox -->|"Claim ready events"| Worker["Leased worker"]
    Worker -->|"Batch by session"| Run["Bounded agent run"]
    Run <-->|"Load and save context"| Memory[("Sessions and file-backed memory")]
    Run <-->|"Messages and tool calls"| Model["Model provider"]
    Run -->|"Schedule a follow-up"| Timers
    Run -->|"Queue a notification or approval request"| Outbox[("SQLite outbox")]
    Outbox --> Dispatcher["Dispatcher"]
    Dispatcher -->|"POST with idempotency key"| Receiver["Configured webhook receiver"]
    Run -->|"Record a quiet outcome"| Silence["Run log"]
```

| Primitive | What it does |
| --- | --- |
| Inbox | Stores events before processing. The inbox ID, source, and source ID identify a delivery. Events with the same `sessionKey` share conversation history. An event with no session key starts its own session. |
| Timers | The scheduler inserts a due event and updates its timer in one transaction. One-shot follow-ups finish after firing. Recurring timers skip missed intervals and advance to the next slot. |
| Memory | SQLite holds session transcripts. The memory directory holds operator instructions, notes, and task progress. Old conversation messages can be compacted while preserving complete tool exchanges. |
| Permissions | External sends and credentialed requests wait for an operator decision. The runtime stores the proposed arguments before approval and uses them when executing the action. |
| Outbox | Stores notifications separately from agent runs. A dispatcher sends them when a receiver is configured. Runs can finish quietly when there is nothing to report. |

The worker renews its lease while a model call is active and checks its ownership before writing results. If the worker exits mid-run, its successor can reclaim the event. Processing failures back off before retrying and eventually move to the dead-letter state. Runs are bounded by time, turns, and token budgets. Daily budgets are tracked in UTC.

### Data and model configuration

The default data directory is `./data`. Set `DATA_DIR` to a persistent local directory for a long-running service.

| Path under `DATA_DIR` | Contents |
| --- | --- |
| `runtime.db` | Events, timers, routines, sessions, approvals, outbox, and run history |
| `memory/` | `instructions.md`, memory index, notes, and progress files |
| `transcripts/` | Per-run transcript snapshots |
| `STOP` | Presence of this file pauses processing and signals active calls to stop |
| `policy.json` | Operator tool policy (optional; defaults are built in) |
| `agents/`, `skills/`, `skills-pending/` | Custom agent definitions, approved skills, skills the agent proposed |
| `mcp.json` | MCP servers to connect |
| `checkpoints/` | Shadow git store of workspace snapshots |

`BRAIN=auto` selects Anthropic, OpenAI, or Gemini in that order when the corresponding API key is configured. It falls back to the mock model when no key is available. Set `BRAIN=mock|anthropic|openai|gemini` to select explicitly. A live provider requires its API key. Anthropic uses prompt caching for the stable memory prefix. See [`.env.example`](.env.example) for settings.

When upgrading from the earlier Node runtime, stop the old process and point Bun at the existing data directory. The existing SQLite database opens in place.

## Ingest events and review approvals

With `serve` running, send an event to the inbox over HTTP.

```bash
body='{"source":"webhook","sourceId":"deliv-1","sessionKey":"thread-1","payload":{"text":"hello"}}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl --fail-with-body http://127.0.0.1:8787/events \
  -H 'content-type: application/json' -H "x-signature: $sig" -d "$body"
```

Events must carry `x-signature`, a hex HMAC-SHA256 over the exact request bytes, or the operator's `x-approval-secret`. The endpoint also refuses non-JSON bodies, any cross-site `Origin`, and `Host` headers other than loopback or `ALLOWED_HOSTS`, so a web page open in your browser cannot post events to the agent. Webhook events are untrusted: in those runs, writes, commands and fetches need approval. The response reports whether the event was inserted. Processing and delivery happen independently after ingestion.

When a run requests approval, it saves the proposed action, queues an approval notification, and ends. Other events can continue while the operator reviews the request.

```mermaid
sequenceDiagram
    participant Run as Agent worker
    participant DB as SQLite
    actor Operator
    participant API as Approval endpoint

    Run->>DB: Store action and arguments
    Run->>DB: Queue approval notification and save session
    Note over Run,Operator: The worker can process other events while approval is pending
    Operator->>API: Submit approve or deny decision
    API->>DB: Save decision and inbox event in one transaction
    DB-->>Run: Claim approval event
    alt Approved
        Run->>Run: Execute stored action
        Run->>DB: Save execution result
    else Denied
        Run->>Run: Continue with denial and skip the action
    end
    Run->>DB: Save resumed session and mark event done
```

Open [the dashboard](http://127.0.0.1:8787/ui) and enter the configured `APPROVAL_SECRET` to review the stored arguments. The same secret authorizes the approval endpoint.

```bash
curl --fail-with-body http://127.0.0.1:8787/events/approval \
  -H 'content-type: application/json' \
  -H "x-approval-secret: ${APPROVAL_SECRET}" \
  -d '{"deferredId":"<uuid>","decision":"approved"}'
```

## Routines and delivery

Set `AGENT_NAME` to label the runtime. A named routine combines an operator-authored instruction with a fixed interval in seconds or a cron expression (`cron:0 9 * * 1-5`, `@daily`, evaluated in the service's `TZ`), and optionally a custom agent. Each routine has its own session and recent run history. Saving an existing name changes its instruction and interval and preserves its paused state. A test run queues an event immediately without changing the schedule.

```bash
bun run start routine save release-digest 3600 "Review release notes and report actionable changes."
bun run start routine save --agent researcher weekday-brief "cron:30 8 * * 1-5" "Brief me on overnight changes."
bun run start routine test release-digest
bun run start routine history release-digest
bun run start routine pause release-digest
bun run start routine resume release-digest
bun run start routine list
```

Use `serve` to process routine events continuously or run `bun run start once` after queuing a test when the service is stopped.

### Webhook delivery

Set `DELIVERY_WEBHOOK_URL` to a trusted HTTPS receiver. Loopback HTTP endpoints are supported for local development. The runtime sends JSON containing the message ID, inbox ID, channel, body, metadata, and idempotency key. Return a 2xx response after accepting the message and deduplicate retries using the `Idempotency-Key` header. Approved sends arrive on the `external` channel, and the receiver owns final delivery to the destination. Approval notifications omit the stored tool arguments, which are available in the authenticated dashboard.

```mermaid
stateDiagram-v2
    [*] --> Pending: Queue message
    Pending --> Sending: Dispatcher claims message
    Sending --> Sent: Receiver returns 2xx
    Sending --> Pending: Retry with same key
    Sending --> Failed: Attempts exhausted
    Sending --> Suppressed: Empty message
```

Without a receiver, messages stay queued. Existing `sent` rows from earlier versions may represent console output. If a receiver accepts a request just before STOP or a network failure, it can still complete the action.

## Operating the service

### Control UI

Open `http://127.0.0.1:8787/ui`. The control UI is one self-contained page (no build step, no CDN) with:

- **Overview**: what is running now, approvals waiting, inbox backlog, runs and spend, and a live activity feed.
- **Live runs**: every model turn, assistant message and tool call as it happens, including fan-out subagents.
- **Conversations**: every session's transcript, with a composer to message the agent in a new or existing session (sent as trusted `operator` events).
- **Approvals**: approve or deny deferred actions with their exact arguments.
- **Schedules**: routines (run now, pause, resume) and pending timers.
- **Agents & skills**: custom agents, installed skills, and agent-proposed skills to install or reject.
- **Memory**, **Usage** (spend per day and agent), **Policy** (effective rules and defaults) and **Logs** (inbox events with retry for dead ones, and the outbox).
- A pause/resume switch for the whole agent (the STOP file).

Sign in with `APPROVAL_SECRET` (kept in the tab's session storage), or with Tailscale as below. Set `APPROVAL_SECRET` before startup, since the default is random per process; disable the UI with `ENABLE_UI=false`. The page is served with a nonce-based Content-Security-Policy and refuses framing. The API under `/api/` needs the operator for every route except `/api/whoami`. A non-loopback bind requires an explicit operator secret of at least 24 characters and a webhook secret.

### Reach it over Tailscale

Keep the runtime on loopback and let [`tailscale serve`](https://tailscale.com/kb/1312/serve) publish it to your tailnet only, with HTTPS and your Tailscale identity. Once, in the admin console, enable MagicDNS and HTTPS certificates. Then add to the env file and restart:

```bash
TAILSCALE_USERS=you@example.com                           # tailnet logins allowed in without the secret
TAILSCALE_HOSTNAME=auto                                   # accept <machine>.<tailnet>.ts.net as Host
TAILSCALE_SERVE_SOCKET=/run/always-on-agents/ui.sock      # private socket for serve (unit's RuntimeDirectory)
```

```bash
sudo tailscale serve --bg unix:/run/always-on-agents/ui.sock
tailscale serve status                   # `sudo tailscale serve reset` undoes it
bun dist/cli.js doctor                   # prints the URL, the serve command and any warnings
```

Open `https://<machine>.<tailnet>.ts.net/ui` from your laptop or phone; you are signed in as your tailnet user.

`serve` strips any `Tailscale-User-*` headers a client sends and adds its own, plus the client's tailnet address in `X-Forwarded-For`. The runtime believes them only when all of these hold:

- the request arrived on `TAILSCALE_SERVE_SOCKET`, which is created with mode `0000`, so only root (`tailscaled`) can connect: not the agent, the commands it runs or MCP servers. Headers on TCP loopback are always ignored, because any local process could send them;
- `tailscaled` (LocalAPI whois) says the forwarded address belongs to that same login;
- the login is in `TAILSCALE_USERS`;
- the device is not tagged and is not this machine (by node ID and by address);
- the request is not Funnel traffic.

Writes made with a Tailscale identity also need an `x-aoa-csrf` header, on top of the existing Host, Origin and JSON checks, so another website cannot ride on your sign-in. Failed sign-ins are rate-limited.

`unix:` targets need a recent Tailscale release. On an older one, `sudo tailscale serve --bg 8787` still gives you HTTPS on the tailnet; the UI then asks for `APPROVAL_SECRET` once per tab.

To skip `serve`, bind to the tailnet address instead. `HOST=tailscale` asks `tailscaled` for this machine's tailnet IPv4 at startup. Each connection is identified with whois on its real source address, and headers are ignored. This mode needs `WEBHOOK_SECRET` and a 24+ character `APPROVAL_SECRET`, serves plain HTTP inside WireGuard, and fails to start if `tailscaled` is not up (systemd retries). `/health`, `/metrics`, `/api/whoami` and the signed `/events` ingest are then reachable from every device on the tailnet; limit the port to your own devices with a [Tailscale access rule](https://tailscale.com/kb/1018/acls).

Reading whois and status needs no Tailscale operator rights. If `tailscaled` uses a different socket, set `TAILSCALE_SOCKET`. Never publish the port with `tailscale funnel`: Funnel requests carry no identity.

```bash
curl --fail-with-body http://127.0.0.1:8787/health
curl --fail-with-body http://127.0.0.1:8787/metrics
bun run start stop
bun run start resume
bun run start silences
```

For credentialed requests, use the secret catalog described in [Secrets from 1Password](#secrets-from-1password). The older `AOA_SECRET_<NAME>`, `AOA_ENDPOINT_<NAME>` and `AOA_METHODS_<NAME>` variables still work: each becomes a catalog entry that asks for approval, is bound to that exact endpoint and methods, and returns only the response status. Redirects are refused. If a credentialed request is interrupted after it starts, verify the result at the service before approving another attempt. Inbox payloads are wrapped as untrusted data and screened before they reach the model.

## Run it in Docker

[`compose.yaml`](compose.yaml) builds the image from the [`Dockerfile`](Dockerfile) (Bun, bubblewrap, git and a headless Chromium matched to Playwright) and runs it as an unprivileged user (uid 10001) with a read-only root filesystem, every capability dropped, `no-new-privileges`, and its data and workspace in the `agent-data` volume.

```bash
cp .env.example .env     # set APPROVAL_SECRET (24+ characters), WEBHOOK_SECRET and a model key
docker compose up -d --build
docker compose exec agent bun dist/cli.js doctor
docker compose exec agent bun dist/cli.js approval list
```

The control UI is on `http://127.0.0.1:8787/ui` (loopback only). Inside the container the runtime listens on all interfaces, which is why both secrets are required. If you publish a different host port, add `localhost:<port>` to `ALLOWED_HOSTS`. Build without the browser with `INSTALL_BROWSER=false docker compose build`. Secrets such as `ANTHROPIC_API_KEY`, `DISCORD_BOT_TOKEN` and `AGENTMAIL_API_KEY` can also come from files: set `NAME_FILE=/run/secrets/<name>` and mount the file as a Compose secret.

**Command sandbox.** bubblewrap needs to create user, PID and network namespaces and mount a fresh `/proc`. Docker's default seccomp and AppArmor profiles and its masked `/proc` paths forbid that, so by default `doctor` reports that bubblewrap cannot create a sandbox, and every `run_command` waits for your approval. The container itself is still the boundary: the agent sees only the image, its volume and folders you mount. To sandbox each command as well, add [`compose.sandbox.yaml`](compose.sandbox.yaml):

```bash
docker compose -f compose.yaml -f compose.sandbox.yaml up -d
```

It sets `SANDBOX=bwrap` (the runtime refuses to start if the sandbox still cannot run) and lifts the default seccomp, AppArmor and `/proc` masking for this container only. Capabilities stay dropped and `no-new-privileges` stays on, but the container gets a wider kernel syscall surface; that is the trade-off for allow rules on commands. On Ubuntu 23.10 and later hosts, unprivileged user namespaces are also restricted by AppArmor: `sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0` (persist it in `/etc/sysctl.d/`). CI checks this mode on every pull request.

**Host access.** The agent cannot touch the host beyond what you mount. To let it read your projects, mount them read-only and list them in `FS_READ_ROOTS` (for example `~/projects:/mnt/projects:ro` with `FS_READ_ROOTS=/mnt/projects`). For full host administration (systemd, packages, your home), run it natively under systemd instead ([below](#run-it-on-your-linux-machine)).

**Browser.** Chromium runs headless inside the container without its own sandbox, as Playwright does by default; the container and the browser's host allow list are its boundaries. Its profile lives in the data volume.

**Tailscale.** `docker compose --profile tailscale up -d` adds a `tailscale/tailscale` sidecar that serves the UI on `https://<TS_HOSTNAME>.<tailnet>.ts.net` through the agent's private unix socket, using [`deploy/docker/tailscale-serve.json`](deploy/docker/tailscale-serve.json). Set `TS_AUTHKEY`, `TAILSCALE_USERS` and `TAILSCALE_SERVE_SOCKET=/run/always-on-agents/ui.sock` in `.env`. The two containers share that socket's folder; the agent creates the socket with mode 0000, so only tailscaled (root in its container) can connect, which keeps identity headers trustworthy as on a native install.

**1Password.** Put the service account token in a file readable by uid 10001 (`chgrp 10001 op-token && chmod 0440 op-token`) and set `OP_TOKEN_FILE=./op-token` in `.env`. Compose mounts it as a secret at `/run/secrets/op_service_account_token`; the runtime reads it once at startup. Commands run in the bubblewrap sandbox never see `/run`, but without the sandbox an approved command runs as the same user and could read the file, so review command approvals with that in mind or use `compose.sandbox.yaml`.

## Run it on your Linux machine

Host access is safe only with the agent separated from its own runtime data. Run the service as a dedicated user, give it a workspace it may write to, and install [bubblewrap](https://github.com/containers/bubblewrap) so commands run in a sandbox.

```bash
sudo apt install bubblewrap git ripgrep        # or dnf / pacman
sudo useradd --system --create-home --home-dir /var/lib/always-on-agents aoa
sudo install -d -o aoa -g aoa -m 700 /var/lib/always-on-agents/{data,workspace}
sudo git clone https://github.com/dipjyotimetia/always-on-agents /opt/always-on-agents
cd /opt/always-on-agents && sudo bun install --frozen-lockfile && sudo bun run build
sudo install -d -m 700 /etc/always-on-agents
sudo install -m 600 deploy/env.example /etc/always-on-agents/env   # then fill in keys
sudo install -m 644 deploy/always-on-agents.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now always-on-agents
sudo sh -c 'set -a; . /etc/always-on-agents/env; exec sudo -E -u aoa "$(command -v bun)" dist/cli.js doctor'
```

Point `ExecStart` in the unit at your `bun` binary if it is not `/usr/local/bin/bun`. `doctor` reports the sandbox mode and checks that the runtime database is hidden inside it. The unit applies `ProtectSystem=strict`, `ProtectHome=read-only`, `NoNewPrivileges` and an empty capability set; the agent user never needs `sudo`. To let the agent read your projects, add them to `FS_READ_ROOTS`; to let it change one, clone it into the workspace.

### What the agent can do

| Tool | What it does | Default policy |
| --- | --- | --- |
| `read_file`, `list_dir`, `search_files` | Read the workspace and `FS_READ_ROOTS` | allow |
| `write_file`, `edit_file` | Change files in the workspace, after a checkpoint | allow (ask in untrusted runs) |
| `run_command` | `/bin/sh -c` in bubblewrap: only `/usr`, `/etc`, `/opt` and the system library folders (read-only), your `FS_READ_ROOTS` (read-only) and the workspace (writable) exist; home, `/run`, `/var`, `DATA_DIR` and credential folders do not; no network; scrubbed environment | ask, except one read-only program with plain arguments (`ls`, `cat`, `grep`, `git status/log/diff/show/branch`; no `;`, `&&`, pipes, redirects or `$(...)`) |
| `web_fetch` | GET a public URL; private, loopback and metadata addresses are refused | allow (ask in untrusted runs) |
| `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_press`, `browser_back`, `browser_screenshot`, `browser_close` | Drive a real Chromium: one tab per session (and per subagent), a persistent profile in `DATA_DIR/browser-profile` so sites you log into stay logged in, pages returned as text plus numbered elements to click or type into | allow (navigate, click, type and press ask in untrusted runs) |
| `mcp__<server>__<tool>` | Tools from MCP servers in `DATA_DIR/mcp.json` | ask |
| `delegate` | Run up to 10 subagents in parallel inside this run | allow |
| `spawn_task` | Start a durable background task in its own session; its report returns as a `task_result` event | allow |
| `search_sessions`, `read_skill`, `propose_skill` | Full-text search over past sessions; load or propose skills | allow |
| `list_secrets`, `proxied_request`, `run_with_secret` | Use a secret from 1Password (or the environment) in an HTTPS header or one sandboxed command's environment, without the model seeing it; see [Secrets from 1Password](#secrets-from-1password) | ask, set per secret; refused in untrusted sessions and subagents |

Every call goes through the operator policy in `DATA_DIR/policy.json` (see [`examples/policy.json`](examples/policy.json)). A rule matches a tool name or glob plus an optional command regex, path glob or host glob, and returns `allow`, `ask` or `deny`. `ask` stores the exact arguments, sends you an approval request, and ends the run; once you approve, the stored arguments run exactly once. A fixed blocklist (`rm -rf /`, `mkfs`, raw disk writes, `curl | sh`, `sudo`, power control) is refused whatever the policy says. Sessions that read webhook payloads, web pages, browser pages or MCP output are marked untrusted, and their writes, commands, fetches and browser actions are raised to `ask`. The mark stays on the session, because the injected text stays in its transcript; once you have checked it, clear it with `always-on untaint <session-key>` or `!untaint` in Discord. Review any pending request with `always-on approval list`, `approval show <id>` and `approval approve|deny <id>`. Check a rule with `always-on policy check run_command '{"command":"df -h"}'`. The policy and agent files are re-read for every batch, so edits apply without a restart.

### Browser control

The browser tools use Playwright with Chromium. Install the browser once as the service user (the `--with-deps` step needs root for system libraries):

```sh
sudo -u aoa env PLAYWRIGHT_BROWSERS_PATH=/var/lib/always-on-agents/ms-playwright bunx playwright-core install chromium
sudo bunx playwright-core install-deps chromium
```

Set `PLAYWRIGHT_BROWSERS_PATH` to the same folder in the service's env file, or point `BROWSER_EXECUTABLE` at an existing Chrome or Chromium. `BROWSER=false` removes the tools.

- Every request a page makes (not only the address you navigate to) passes the same private-address check as `web_fetch`; service workers and downloads are off, and a redirect that lands on a private address is refused.
- Page content is untrusted and taints the session unless the page's host matches `BROWSER_TRUSTED_HOSTS` (globs, such as `*.mycompany.com`).
- To use sites that need a login, sign in once with a headed browser (`BROWSER_HEADLESS=false`, run as the service user with a display), or keep those sites behind `ask` rules. Cookies stay in `DATA_DIR/browser-profile`, which the agent's file tools and commands cannot read.
- Screenshots go to `workspace/screenshots/`.

### Secrets from 1Password

The agent can use passwords and tokens without ever seeing them. You list each usable secret in `DATA_DIR/secrets.json`, the runtime fetches the value from 1Password when a use is approved, puts it into an HTTPS header or one command's environment, and scrubs it from everything that comes back.

1. In 1Password, create a vault just for the agent (for example `Agent`) and put only what it may use in it.
2. Create a [service account](https://developer.1password.com/docs/service-accounts/) with **read-only** access to that vault and nothing else.
3. Give the runtime the token. With systemd, store it as a credential (`LoadCredential=op_service_account_token:/etc/always-on-agents/op-token` in the unit; the file is root-only). Otherwise set `OP_SERVICE_ACCOUNT_TOKEN` in the env file. Either way the runtime reads it once at startup and removes it from its own environment, so MCP servers, the browser and sandboxed commands never inherit it.
4. Write `DATA_DIR/secrets.json` (see [`examples/secrets.json`](examples/secrets.json)). Each entry has an `op://vault/item/field` reference (or `env:NAME`), a description the agent sees, and where it may be used:
   - `http`: HTTPS URLs (a URL ending in `/` covers everything below it; otherwise exact), methods, the header (default `Authorization: Bearer …`), and whether the response body comes back (`returnBody`, default off).
   - `command`: the variable name (such as `GH_TOKEN`), a regex the whole command must match, and whether the sandbox gets network (default on).
   - `approval`: `ask` (default) or `allow`.
5. Run `always-on secrets check` to fetch each secret once (it prints names and errors, never values).

How it is kept safe:

- **The model sees names, never values or references.** `list_secrets` shows names, descriptions and allowed targets. The token, `secrets.json` and the cache live outside anything a tool can read.
- **Approval by default.** A use with `approval: "ask"` stores the exact URL or command and sends you an approval card that names the secret, its `op://` reference and the target; the stored request runs once after you approve. `approval: "allow"` skips the card, but only for the pinned URLs or command pattern. A policy rule for `proxied_request` or `run_with_secret` can still raise a use to `ask` or deny it (command and host rules apply).
- **No secrets in untrusted sessions.** A session that has read webhook payloads, web pages, browser pages or MCP output cannot use secrets at all, even with approval. Subagents cannot use them either.
- **Output is untrusted.** A response body or the output of a networked command is treated as untrusted content, so after it the session cannot use secrets again. Set `trustOutput: true` for services you trust.
- **Redaction.** Every value the runtime has fetched, plus its base64, URL-encoded, JSON-escaped and hex forms, is replaced with `[secret:<name>]` in every tool result, approval result and stored transcript. All secrets are fetched at startup so redaction covers files written before a restart. Redaction is a safety net: a command that transforms the value (reversing it, for example) would get around it, which is why commands are pinned to a pattern and approved.
- **Commands.** `run_with_secret` only runs inside bubblewrap. The value is passed through the environment, never on the command line, where other processes could read it.
- **Audit log.** Every request, refusal, use and failure is recorded with the session, target and outcome, never the value. View it in the control UI under **Secrets** or with `always-on secrets audit`.
- Values are cached in memory for `SECRETS_CACHE_SECONDS` (default 300) to stay within 1Password's rate limits. Rotating a secret in 1Password takes effect after that.

Secret tools are offered by the native engine only (`ENGINE=native`). Why this design: 1Password recommends injecting credentials for an agent rather than handing them over, and keeping them out of the model's context ([Where MCP fits](https://1password.com/blog/where-mcp-fits-and-where-it-doesnt)). A service account with the [1Password SDK](https://developer.1password.com/docs/sdks/) needs no extra server (unlike Connect), no unlocked desktop app, and no `op` CLI process holding the token.

### Custom agents and fan-out

Put agent definitions in `DATA_DIR/agents/*.md` (examples in [`examples/agents`](examples/agents)). The frontmatter names the agent and sets its `description`, `tools` (names or globs), `model` and `max_turns`; the body is its prompt.

- **In-run fan-out:** the main agent calls `delegate` with several tasks. Subagents run in parallel (`SUBAGENT_CONCURRENCY`, default 5), each with a fresh context, its own tool list and optionally a cheaper model, and only their final reports return. Subagents cannot message you, request approval or write memory; a call that needs approval is reported back to the parent. `SUBAGENT_MAX_DEPTH` (default 1) stops subagents from spawning their own.
- **Durable fan-out:** `spawn_task` queues a task event in its own session. It survives restarts, can pause for approvals, and posts a `task_result` event back to the parent session when done.
- **Parallel sessions:** the worker keeps up to `WORKER_CONCURRENCY` sessions running at once (default 3). A slot that finishes takes the next waiting session right away, so a long task does not block chat. Events within a session run in order, and a failed event holds back the later ones in its session until it is retried.
- **Routines with agents:** `always-on routine save --agent sysadmin health "cron:0 8 * * *" "Check machine health"`.

### Discord

Create a bot in the Discord Developer Portal, enable the **Message Content** intent, and DM it or invite it to a private server. Set `DISCORD_BOT_TOKEN` and `DISCORD_ALLOWED_USER_IDS` (your user id). The adapter connects out to the Discord Gateway, so no public endpoint is needed. Your messages become `chat` events in a session per channel, notifications are posted back to that channel (or a DM, or `DISCORD_CHANNEL_ID`), and approval requests arrive with **Approve** and **Deny** buttons that only allowed users can press. `!status`, `!stop`, `!resume` and `!untaint` control the runtime. Approval messages include the full stored arguments, so keep the bot in a DM or a private channel; when the arguments are too long for one Discord message, only **Deny** is offered and you approve with `always-on approval show <id>` and `approval approve <id>`. Without `DISCORD_CHANNEL_ID` the bot listens to DMs only; set it to use a server channel, which also needs the Message Content intent. The bot uses the Gateway, so leave the Interactions Endpoint URL in the Developer Portal empty, or button presses go there instead. Other platforms plug in through the `ChatAdapter` interface in [`src/gateway`](src/gateway).

### Email (AgentMail)

Give the agent its own email inbox with [AgentMail](https://agentmail.to): create an inbox and an API key, then set `AGENTMAIL_API_KEY` and `AGENTMAIL_INBOX_ID` (the inbox address, such as `my-agent@agentmail.to`). The connector checks the inbox every `AGENTMAIL_POLL_SECONDS` (default 60) and subscribes to AgentMail's websocket so new mail is picked up within seconds; both are outbound connections, so no public endpoint is needed. Mail that arrived before the first start is not replayed.

- **Inbound mail is untrusted.** Each message becomes an `email` event in a session per email thread, with the sender, subject, text and attachment names. The event taints its session: secrets are off, risky tools escalate to approval, and the content is wrapped as data. `AGENTMAIL_ALLOWED_SENDERS` (`you@example.com,@yourcompany.com`) limits which senders become events at all.
- **Outbound mail always needs your approval.** The agent replies with `request_approval` / `send_external` and `{ to, cc, subject, body, inReplyTo }`; you see the full message in Discord or the UI. Once approved, it goes out from the inbox, as a reply in the same thread when `inReplyTo` names the message. Each send carries an `Idempotency-Key`, so a retried delivery never sends the same email twice. External sends to anything other than email addresses still go to `DELIVERY_WEBHOOK_URL` or the chat.

Other providers plug in through the `Connector` interface in [`src/gateway/types.ts`](src/gateway/types.ts).

### Engines and models

`ENGINE=native` (default) runs this repo's loop with Anthropic, OpenAI or Gemini, with optional `BRAIN_FALLBACK`. `ENGINE=claude-agent-sdk` runs each run through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview): Claude Code's Bash, file, web and subagent tools, with the same operator policy applied through a `PreToolUse` hook (so calls the SDK would allow on its own are still checked) and `canUseTool` for approvals, the SDK sandbox limited to the workspace, the SDK session resumed per inbox session, the runtime's memory, outbox and timers exposed as an in-process MCP server, your agent files passed as SDK agents, and `MAX_BUDGET_USD_PER_RUN` capping spend including subagents. An approved SDK call is granted once for the same command, file and content. `ANTHROPIC_API_KEY` is hidden from commands the SDK runs, and the browser tools are offered as `mcp__runtime__browser_*`.

### Memory, skills and checkpoints

- Every run is indexed in SQLite FTS5; the agent finds earlier conversations with `search_sessions`.
- Long sessions are compacted with a model-written summary (`COMPACT_WITH_MODEL`), and the agent is told to save what it needs to memory first.
- `always-on dream enable` adds a nightly routine that reviews recent sessions and curates notes.
- Skills are `DATA_DIR/skills/<name>/SKILL.md`. The agent can only propose skills into `skills-pending/`; review them with `always-on skill pending` and `always-on skill approve <name>`.
- Before each file write, and before commands that look like they change files, the workspace is snapshotted into a shadow git store in `DATA_DIR/checkpoints`. Use `always-on checkpoint list`, `checkpoint diff <id>` and `checkpoint rollback <id> [file]`.
- `always-on usage 7` shows runs, tokens and estimated cost per day and agent.

### Security model and limits

- The agent never sees `DATA_DIR`: file tools refuse it, the sandbox hides it, and approvals, policy, instructions and the secret catalog live there. The sandbox also hides `~/.config/op` and `~/.op`.
- Commands see only system folders and the paths you list in `FS_READ_ROOTS`. To let a sysadmin agent read logs, add them there, for example `FS_READ_ROOTS=/var/log`. Sockets under `/run` (systemd, D-Bus, Docker) are never mounted, so `systemctl` and `docker` do not work inside the sandbox; use an MCP server or a proxied request for those.
- Allow rules for `run_command` should match the whole command and refuse shell operators, as the default rule and [`examples/policy.json`](examples/policy.json) do. A rule like `^ls` also matches `ls && curl ...`.
- Without bubblewrap, commands are not isolated, so every `run_command` (and SDK `Bash`) requires approval. Install bubblewrap before relying on allow rules.
- MCP servers run as the service user outside the sandbox. They get the variables listed in `mcp.json` plus `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL` and `TERM`, never the runtime's API keys. Only configure servers you trust; their tools default to `ask`.
- File tools and commands share a lock, so a command cannot swap a symlink while a file tool is between its path check and its write. Policy path rules match the real path after symlinks.
- `web_fetch` checks DNS before connecting, so a host that changes its DNS answer between the check and the request can still reach a private address. Keep `SANDBOX_NETWORK=false` and the default policy if that matters on your network.
- Prompt-injection screening is a hint, not a boundary. The boundaries are the policy, the untrusted-run escalation, the sandbox and your approvals.

## Code map

| Area | Entry points |
| --- | --- |
| Service and CLI | [Runtime](src/runtime.ts), [CLI](src/cli.ts), [HTTP handler](src/http/handler.ts) |
| Agent execution | [Worker](src/worker/worker.ts), [agent loop](src/agent/loop.ts), [tools](src/agent/tools.ts), [dispatch and subagents](src/agent/dispatch.ts), [Agent SDK engine](src/agent/sdk-engine.ts) |
| Host access | [Policy](src/policy/policy.ts), [sandbox](src/tools/sandbox.ts), [files](src/tools/fs.ts), [web](src/tools/web.ts), [checkpoints](src/tools/checkpoint.ts), [MCP](src/mcp/client.ts) |
| Agents and chat | [Agent files](src/agents/registry.ts), [skills](src/skills/store.ts), [Discord](src/gateway/discord.ts), [email](src/gateway/agentmail.ts), [cron](src/timers/cron.ts) |
| Durable state | [Schema](src/db.ts), [inbox](src/inbox/store.ts), [timers](src/timers/store.ts), [routines](src/timers/routines.ts), [memory](src/memory/store.ts) |
| Control UI and Tailscale | [Page](src/ui/page.ts), [control API](src/http/control.ts), [read models](src/ui/api.ts), [live feed](src/ops/live.ts), [operator auth](src/http/auth.ts), [tailscaled client](src/tailscale/client.ts) |
| Permissions and delivery | [Approved execution](src/permissions/execute-approved.ts), [credential proxy](src/permissions/proxy.ts), [secret broker](src/secrets/broker.ts), [dispatcher](src/outbox/dispatcher.ts), [external sends](src/outbox/external.ts) |

Run `bun run typecheck`, `bun run test`, and `bun run build` before contributing. [GitHub Actions](.github/workflows/ci.yml) runs the same checks on pull requests and pushes to `main`, and builds and smoke-tests the Docker image, including the bubblewrap sandbox inside it.

The code targets ES2024 with `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax` and `erasableSyntaxOnly`, so it runs unchanged under Bun's type stripping: no enums, namespaces or constructor parameter properties.

## License

MIT
