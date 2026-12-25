# Architecture

Nightporter is a single Bun process that keeps a personal agent available around the clock. The service itself never stops: it accepts events, fires timers and delivers messages continuously. Model calls happen in short, bounded runs that a leased worker starts when there is work. SQLite and a file-backed memory store hold everything that must survive a run or a restart.

The design follows Anthropic's [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents).

The [architecture review](architecture-review.md) records what earlier reviews found, what was done about it and what is still open.

## How the runtime works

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

Every box with a round top is a table in SQLite or a file, so a crash loses nothing: the next worker picks up from what was stored.

| Primitive | What it does |
| --- | --- |
| Inbox | Stores events before processing. The inbox ID, source, and source ID identify a delivery, so a repeated delivery is deduplicated. Events with the same `sessionKey` share conversation history. An event with no session key starts its own session. |
| Timers | The scheduler inserts a due event and updates its timer in one transaction. One-shot follow-ups finish after firing. Recurring timers skip missed intervals and advance to the next slot. |
| Memory | SQLite holds session transcripts. The memory directory holds operator instructions, notes, and task progress. Old conversation messages can be compacted while preserving complete tool exchanges. |
| Policy | Every tool call is allowed, asked about or denied by `policy.json`, your permission rules and whether the session has read untrusted content. |
| Approvals | External sends, credentialed requests and any tool call the policy marks `ask` wait for an operator decision. The runtime stores the proposed arguments before approval and uses them when executing the action. |
| Background tasks | `spawn_task` queues an event in a session of its own, so it runs beside the conversation, survives a restart, and reports back as a `task_result` event. You can [stop one](tools-and-agents.md#stopping-a-task) in the control UI, and the agent can stop those it started. The stop is stored, so a run in progress saves nothing more. |
| Outbox | Stores notifications separately from agent runs. A dispatcher sends them when a receiver is configured. Runs can finish quietly when there is nothing to report. |

## Where things run

The model can be talked into anything by text it reads, so the boundaries are processes and folders, not prompts. This is what sits on which side of them.

```mermaid
flowchart TB
    subgraph Outer["Optional outer sandbox: Docker, Docker Sandboxes, gVisor, Kubernetes"]
        subgraph Process["Service process"]
            HTTP["HTTP API and control UI"]
            Core["Worker, policy, approvals"]
            Broker["Secret broker, vault"]
            HostTools["File tools, web fetch, plugins"]
            Egress["Address check for the browser"]
        end
        Bwrap["Shell command in bubblewrap"]
        Chromium["Headless Chromium"]
        StdioMcp["Local MCP servers, no sandbox"]
        Data[("DATA_DIR: database, policy, keys, memory")]
        Workspace[("Workspace and read roots")]
    end
    Executor["Docker executor, separate account"]
    Job["One container per command, on a snapshot"]
    Net(["Internet, or an outer proxy"])

    HTTP --> Core
    Core --> Broker --> Data
    Core --> Data
    Core --> HostTools --> Workspace
    HostTools --> Net
    Core --> Chromium --> Egress --> Net
    Core -->|"SANDBOX=bwrap"| Bwrap --> Workspace
    Core --> StdioMcp --> Net
    Core -->|"SANDBOX=docker"| Executor --> Job
    Job -.->|"checked changes only"| Workspace
```

- **`DATA_DIR` is on the service's side only.** File tools refuse it and no command sandbox mounts it, so the agent cannot change its own policy, approvals or keys.
- **Commands have one inner sandbox at most.** It is bubblewrap (`SANDBOX=bwrap`) or a container started by [`src/executor.ts`](../src/executor.ts) under another account (`SANDBOX=docker`). When neither is available, nothing is lost quietly: every command waits for your approval, and `nightporter doctor` says why.
- **The whole service can run inside somebody else's sandbox.** It needs one writable folder, one port and a way to the model provider, directly or through `HTTPS_PROXY`. See [Run it inside a sandbox](setup/sandboxes.md).
- **Plugins and local MCP servers are code you chose to trust.** They are not sandboxed. What they return is still treated as untrusted.

## Layers

The code under `src/` is in nine layers. A file imports only from its own layer and the ones above it in this table, types included, so a change can only break what is below it. [`tests/architecture.test.ts`](../tests/architecture.test.ts) says which layer each file is in and fails on an import that points the wrong way.

| Layer | What it is | Where |
| --- | --- | --- |
| **shared** | helpers and types that know nothing about the agent | `util/`, the types both engines and the UI use |
| **foundation** | settings, the database, logs and telemetry | `core/`, `ops/telemetry/`, logging, masking and prices in `ops/` |
| **state** | what the agent remembers and what it is allowed to do: one module for each kind of record | `inbox/`, `outbox/`, `timers/`, `memory/`, `wallet/`, `vault/`, `policy/`, `webhooks/`, `operator/`, parts of `secrets/`, `permissions/` and `ops/` |
| **capabilities** | what reaches the outside: tools, MCP servers, plugins, chat and mail | `tools/`, `mcp/`, `plugins/`, `gateway/` |
| **engine** | the runs: engines, model providers, approvals and the worker | `agent/`, `permissions/`, `worker/` |
| **operations** | keeping an installation healthy | the rest of `ops/` |
| **http** | the server and the control API | `http/` |
| **composition** | builds every service and connects them | `runtime/` |
| **entry** | the command line, the library exports and the Docker command service | `cli/`, `cli.ts`, `index.ts`, `executor.ts` |

When a lower layer needs something from a higher one, the higher one passes it in: the worker gets its engine as an argument, and a subagent gets the function that dispatches its calls.

The same test keeps each outside package behind one module (a provider's SDK in `agent/brains/`, SQLite in `core/db.ts` and `ops/backup/`), and each table with the module that writes it. Others may read a table; to change one, they call its owner.

## Module map

All source lives under `src/`. `src/cli.ts` is the command-line entry point (built to `dist/cli.js`, installed as `nightporter`), and `src/index.ts` re-exports the library API. A new file needs a phrase here.

| Folder | What it holds |
| --- | --- |
| [`src/util`](../src/util) | Small helpers: error messages and types (`errors.ts`), JSON type guards (`json.ts`), bytes as text (`text.ts`), why a run failed and whether to retry (`failures.ts`), file paths (`paths.ts`), the repository that git uses from a folder (`git-folder.ts`), front matter (`frontmatter.ts`), the cron parser (`cron.ts`), dates where the operator is (`local-time.ts`), email addresses (`email.ts`), IP address lists (`ip.ts`), comparing secrets in constant time (`secrets-equal.ts`), whether a process runs (`process-alive.ts`), an async read-write lock (`rwlock.ts`), a bounded parallel map (`concurrency.ts`) and abortable work and waits (`abort.ts`, `sleep.ts`). |
| [`src/core`](../src/core) | The flat `Config` (`config.ts`), reading the environment (`env.ts`), what makes a configuration invalid or unable to run (`config-checks.ts`), host names (`hosts.ts`), the machine's own outbound proxy (`proxy.ts`), the SQLite schema (`db.ts`), the schema version check (`schema-version.ts`), the build version (`version.ts`, `build-info.ts`, `self.ts`), the model and keys chosen in the control UI (`model-choice.ts`, `stored-keys.ts`), the key and the encrypted files of `DATA_DIR/secrets` (`sealed-file.ts`), the STOP kill switch (`stop.ts`), the runs that can be stopped one at a time (`active-runs.ts`), daily budgets (`budgets.ts`) and rate limits (`ratelimit.ts`). |
| [`src/runtime`](../src/runtime) | Wiring: `createRuntime`, which builds and connects every service (`runtime.ts`), the services a run gets (`services.ts`), the HTTP, socket and tailnet listeners (`listeners.ts`), provisioned routines and background upkeep (`housekeeping.ts`) and what is logged at start (`startup-report.ts`). |
| [`src/agent`](../src/agent) | The native run loop (`loop.ts`) and the Claude Agent SDK engine (`sdk-engine.ts`), with what they share: the shape of a run and its log row (`run.ts`), runs that were cut off or stopped and what the next one is told (`cut-off.ts`), which event sources are trusted (`event-trust.ts`), routine preflight (`routine-run.ts`), prompts and injection screening (`injection.ts`) and shared types (`types.ts`). For the native engine: transcripts (`transcript.ts`), where they are kept between runs (`saved-session.ts`) and their compaction (`compaction.ts`), how much of a conversation goes to the model (`context-size.ts`), traced model and tool calls (`traced.ts`), noticing a run that goes in circles (`stall.ts`), the addresses a run was given or read (`seen-links.ts`). Tool calls: the way every call takes (`dispatch.ts`), what it carries along (`dispatch-context.ts`), the policy's answer (`verdict.ts`), the text of an approval (`approval-summary.ts`), host tools (`system-tools.ts`), tools that use a secret (`dispatch-secrets.ts`), the list of tools (`tool-registry.ts`) and which run gets which (`tool-sets.ts`). Helpers: subagents (`subagents.ts`), agent files (`custom-agents.ts`), the skills a run can load (`skills.ts`), what the hooks of plugins say about a run (`plugin-hooks.ts`) and the checks on a subagent's "done" (`gates.ts`). |
| [`src/agent/catalog`](../src/agent/catalog) | What the tools are called, take and do: how one is defined (`define.ts`), memory and goals (`memory.ts`), follow-ups and routines (`schedule.ts`), messages and requests to the operator (`operator.ts`), background tasks and subagents (`tasks.ts`), files, commands and the web (`host.ts`) and the browser (`browser.ts`). |
| [`src/agent/sdk`](../src/agent/sdk) | Parts of the SDK engine: one conversation with the SDK (`conversation.ts`), the policy hook and permission gate (`gate.ts`), decisions the operator made (`approvals.ts`), the runtime's own tools as an MCP server (`runtime-tools.ts`, `run-tool.ts`), the SDK's process and its environment (`process.ts`), its tool names (`tool-names.ts`), the hooks of plugins as SDK hooks (`plugin-hooks.ts`), tool-call logging (`tool-log.ts`), the files the SDK saves for a conversation (`saved-output.ts`), spans (`trace.ts`) and tokens and cost (`usage.ts`). |
| [`src/agent/brains`](../src/agent/brains) | Model providers behind the `Brain` interface: `anthropic.ts`, `openai.ts`, `gemini.ts`, `openrouter.ts`, `chatgpt.ts` and the offline `mock.ts`; choosing one (`label.ts`) and building it with its fallbacks (`factory.ts`); signing in with a ChatGPT plan or OpenRouter (`chatgpt-auth.ts`, `chatgpt-callback.ts`, `openrouter-auth.ts`, `sign-ins.ts`); and matching the tool name a model wrote (`tool-name.ts`). |
| [`src/inbox`](../src/inbox) | Durable inbox events: insert with deduplication, claim per session, retry with backoff, dead-letter (`store.ts`), and listing, stopping and reporting background tasks (`tasks.ts`). |
| [`src/outbox`](../src/outbox) | Outbound messages (`store.ts`), the delivery loop and webhook sender (`dispatcher.ts`), approved third-party sends (`external.ts`) and the outreach budget for unsolicited offers (`offers.ts`). |
| [`src/timers`](../src/timers) | One-shot follow-ups and recurring schedules (`store.ts`), named routines (`routines.ts`), those the runtime provisions (`managed.ts`) and the heartbeat among them (`heartbeat.ts`), routines that start on an inbox event (`triggers.ts`), routines the operator or agent asks for (`routine-request.ts`) and the scheduler loop (`scheduler.ts`). |
| [`src/worker`](../src/worker) | The worker loop (`worker.ts`), the fenced worker lease (`lease.ts`), one session's share of a pass (`run-session.ts`), one bounded run with its budget, wallet hold and outcome (`run-batch.ts`) and the in-process wake signal (`wake.ts`). |
| [`src/permissions`](../src/permissions) | Deferred calls and approvals (`defer.ts`), asking the operator (`ask.ts`), running an approved call at most once (`execute-approved.ts`) and the same for calls that use a secret (`execute-secrets.ts`). |
| [`src/policy`](../src/policy) | The operator tool policy: defaults, rules, the fixed command blocklist and taint escalation (`policy.ts`), the operator's permission rules on top of it (`rules.ts`), marking and screening text from outside (`untrusted.ts`), and which workspace files an untrusted session wrote (`untrusted-files.ts`). |
| [`src/secrets`](../src/secrets) | The secret catalog (`catalog.ts`), 1Password resolution (`onepassword.ts`), the broker that injects, redacts and audits values (`broker.ts`) and secret use in requests and commands (`use.ts`). |
| [`src/vault`](../src/vault) | The local encrypted vault (`store.ts`) and sealing of single columns, such as MCP credentials (`seal.ts`). Catalog entries with `vault:name` open a sealed value here; the model never receives it. |
| [`src/wallet`](../src/wallet) | The append-only spend ledger (`ledger.ts`). A funded wallet reserves the per-run budget, then charges the estimated token cost. |
| [`src/memory`](../src/memory) | File-backed memory (`store.ts`), goals (`goals.ts`), the dreaming buffer (`buffer.ts`), what each run is told of the notes and how it finds more (`notes.ts`), learning from conversations (`learning.ts`), full-text session search (`search.ts`), skills (`skills.ts`) and their file format (`skill-format.ts`), the nightly dream instruction (`dream.ts`) and the progress-file verifier (`verify.ts`). |
| [`src/webhooks`](../src/webhooks) | Events from outside services: reading and writing `webhooks.json` (`config.ts`), adding, changing and listing webhooks (`manage.ts`), and checking each service's signature and naming its event (`verify.ts`). |
| [`src/operator`](../src/operator) | The operator's password and application sessions (`sessions.ts`) and controls shared by the CLI, the API and chat (`control.ts`). |
| [`src/ops`](../src/ops) | The JSON logger that adds trace ids (`log.ts`), personal-data and credential masking (`redact.ts`), per-model prices and run cost (`pricing.ts`, and the `pricing` command and doctor report in `pricing-report.ts`), the OTLP/HTTP JSON transport (`otlp.ts`), loop heartbeats behind `GET /ready` (`health.ts`), the tailscaled client (`tailscale.ts`), backlog, usage and budget metrics (`metrics.ts`), the live run feed (`live.ts`), silence outcomes for evaluation (`silence.ts`), the hash-chained audit log (`audit.ts`), the log of tool calls with its suspicion flags (`tool-log.ts`), the daily backup (`auto-backup.ts`), the log of the service on macOS (`service-log.ts`), pruning old history (`retention.ts`), self-update (`update.ts`), telling the operator about new releases (`releases.ts`), drafting an eval task from a conversation (`eval-draft.ts`), the exposure check (`exposure.ts`), host and process figures (`system.ts`), the provider key check (`provider-check.ts`), alerts on the operator's devices over Web Push (`push.ts`), the change counters that tell the control UI what to refetch (`changes.ts`) and what keeps `serve` running and lets it exit (`service-process.ts`). |
| [`src/ops/telemetry`](../src/ops/telemetry) | The only door to OpenTelemetry and Langfuse: starting and stopping it (`state.ts`), spans (`spans.ts`), metrics (`metrics.ts`, `instruments.ts`), the content gate (`content.ts`) that withholds what an untrusted run read (`trust.ts`), model-call attributes (`genai.ts`) and what doctor reports (`status.ts`). |
| [`src/ops/backup`](../src/ops/backup) | The archive layout (`format.ts`), its streams (`streams.ts`), passphrases and encryption (`crypto.ts`), files on disk (`files.ts`), and creating, reading and restoring a backup, with the reconciliation after a restore (`create.ts`, `read.ts`, `restore.ts`). |
| [`src/tools`](../src/tools) | Host tools: files (`fs.ts`), file outlines (`outline.ts`), bubblewrap and Docker command isolation (`sandbox.ts`, `docker.ts`, `process.ts`), the network of commands held to a list of hosts (`command-network.ts`), workspace snapshots for the Docker executor and its client (`workspace.ts`, `executor-client.ts`), safe git reads (`git-safety.ts`), what a read-only command of the SDK engine may read (`read-command.ts`), whether the files an approved call names are still what you were shown (`seen-files.ts`), web fetch and search (`web.ts`, `search.ts`), what notes and questions mean, from an embeddings service (`embeddings.ts`), the Playwright browser (`browser.ts`, `page-snapshot.ts`), the operator's side of it (`browser-operator.ts`) and the proxy that it and those commands reach the network through (`egress.ts`), email attachments (`attachments.ts`), workspace checkpoints (`checkpoint.ts`) and the client for servers in `mcp.json` (`mcp.ts`). |
| [`src/mcp`](../src/mcp) | Remote MCP servers added in the control UI: their settings and sealed credentials (`store.ts`), tool calls and approvals (`bridge.ts`), what each server offers (`offers.ts`) and the tools for its resources and prompts (`listings.ts`), one open connection (`connection.ts`), the SDK client and transports (`sdk.ts`, `sdk-options.ts`) and the only `fetch` they use (`fetch.ts`), what a server asks while a call runs (`operator-requests.ts`, stored by `elicitations.ts`), the tasks and skills extensions (`extensions.ts`) and results as text (`render.ts`). Signing in: each auth type (`auth.ts`), a company's identity provider (`enterprise.ts`), starting and finishing it in the browser (`sign-in.ts`), what has to be remembered in between (`sign-in-state.ts`) and the callback and client documents (`http.ts`). Shared limits and names are in `protocol.ts`. |
| [`src/plugins`](../src/plugins) | The plugin interface (`types.ts`), reading `plugins.json` and loading plugin files (`config.ts`) and the host that schedules checks and connects plugins to the inbox, tools and outbox (`host.ts`). |
| [`src/plugins/bundle`](../src/plugins/bundle) | Plugins in the Agent Plugins format: `plugin.json` and paths that stay inside the plugin (`manifest.ts`), its MCP servers (`mcp.ts`) and hooks (`hooks.ts`), reading a whole plugin (`load.ts`), running hooks (`run-hooks.ts`) and what all of them bring to the agent (`bundles.ts`). |
| [`src/plugins/builtin`](../src/plugins/builtin) | The list of built-in plugins (`index.ts`). |
| [`src/plugins/builtin/x`](../src/plugins/builtin/x) | New posts on X: the checks and the tool (`plugin.ts`), its settings (`settings.ts`) and the API client that counts billed reads (`client.ts`). |
| [`src/gateway`](../src/gateway) | The `ChatAdapter` and `Connector` interfaces (`types.ts`) and their registration and delivery routing (`index.ts`), whether each of them is connected (`links.ts`), and the small values they keep over a restart (`kept.ts`). |
| [`src/gateway/discord`](../src/gateway/discord) | The Discord adapter: messages and buttons (`adapter.ts`), commands (`commands.ts`), what a message is (`message.ts`), what was written while there was no connection (`catch-up.ts`), the websocket (`gateway.ts`), the REST client (`client.ts`) and the approval message (`approval-card.ts`). |
| [`src/gateway/agentmail`](../src/gateway/agentmail) | The AgentMail email connector (`connector.ts`): the API client (`client.ts`), fetching new mail (`receiver.ts`), its place in the mailbox (`state.ts`), the websocket that says there is mail (`socket.ts`), mail that was held back (`withheld.ts`) and sent mail that came back (`returned.ts`). |
| [`src/http`](../src/http) | The HTTP server and its routes (`server.ts`), what it needs from the runtime (`deps.ts`), `POST /events` and webhooks (`ingest.ts`), the control API (`control.ts`) and the figures of its System screen (`system-status.ts`), the checks before the model provider changes (`model-settings.ts`), operator authentication (`auth.ts`, `operator.ts`), Host and Origin checks (`request-origin.ts`), reverse-proxy trust (`proxy-trust.ts`), replies and error bodies (`respond.ts`, `errors.ts`, and `mcp-errors.ts` for calls to MCP servers) and compression (`compress.ts`). |
| [`src/http/ui`](../src/http/ui) | The control UI's server side: static serving of the built app with its CSP (`static.ts`, or `embedded.ts` in a standalone executable), read models (`api.ts`), the overview (`snapshot.ts`), and what the browser shares: the wire types (`types.ts`, and `system-types.ts` for the System screen), which import no code, the route table (`contract.ts`) and showing hidden characters (`text.ts`). |
| [`src/cli`](../src/cli) | The command tree (`program.ts`) and what its commands load: settings and database commands (`store.ts`), local commands that work while `serve` runs (`local.ts`), commands that need the runtime (`runtime.ts`), commands for a server elsewhere, and its password (`remote.ts`), backup and restore (`data.ts`), guided setup (`init.ts`), provider sign-in (`chatgpt.ts`, `openrouter.ts`), `config` (`settings.ts`, `env-file.ts`), `chat` (`chat.ts`), `doctor` (`doctor.ts`) and what is installed (`installation.ts`), the background service (`service.ts`, `service-state.ts`) and what it asks of systemd and launchd (`service-manager.ts`, `service-systemd.ts`, `service-launchd.ts`), which commands run on native Windows (`platform.ts`), `update` (`update.ts`), and printing and prompts (`output.ts`, `terminal.ts`). |
| [`src/cli/commands`](../src/cli/commands) | The arguments, options and help of each command, by group: `setup.ts`, `access.ts`, `events.ts`, `routines.ts`, `agents.ts`, `secrets.ts` and `data.ts`, with their common parsers in `shared.ts`. |
| [`src/executor.ts`](../src/executor.ts) | Separate restricted Docker job service. Only the executor account requires Docker permissions. |
| [`ui`](../ui) | The control UI: a React 19 single-page app built by Vite into `dist/ui`. `src/lib/` holds the API client, auth, the live-stream client and its pure reducer and SSE parser, hash routes, formatters and query hooks; `src/components/` the shell and shared components; `src/views/` one component per view, loaded by `ui/src/view-registry.ts`. Views use components, and components use `lib`, never the other way. |

## Observability

Every run is a trace. The worker opens an `invoke_agent` span per batch; each model call is a `chat {model}` span and each tool call an `execute_tool {name}` span under it, following the OpenTelemetry GenAI semantic conventions. Subagents, compaction, sandboxed commands, the verify gate, ingest (`POST /events`), timer fires and outbox deliveries have spans too. An event stores the trace context it was created in (`events.trace_parent`), so the run that handles it links back to the request, timer or approval that caused it. `run_log.trace_id` ties each logged run to its trace for the control UI.

Telemetry is off unless configured, never blocks or fails a run, and sends content only to destinations that opt in: untrusted runs as placeholders, the rest after secret redaction and personal-data masking. Spans go to any OTLP/HTTP receiver and, separately, to Langfuse, each with its own content setting. See [Observability](observability.md).

## Persistent-agent patterns

Beyond the primitives above, the runtime implements the patterns in LangChain's [Patterns for building persistent agents](https://www.langchain.com/blog/patterns-for-building-persistent-agents). Each is enforced in code rather than left to the prompt where that matters.

| Pattern | How it works here |
| --- | --- |
| Long-horizon goals | One file per goal in `memory/goals/`, in a format code owns, changed only with `set_goal`. See [Goals and the heartbeat](tools-and-agents.md#goals-and-the-heartbeat). |
| Heartbeat | A routine provisioned by code (`HEARTBEAT_CRON`), never by the model. It reads active goals in full (other runs see a short list) and the outreach budget fresh on each run, and skips the model call when there is nothing to do. |
| Outreach budget | `offer_help` is the only channel for unsolicited suggestions. A daily cap, local hours, declined topics and a backoff after unanswered offers are checked against the `offers` table. See [Outreach budget](tools-and-agents.md#outreach-budget). |
| Learning | A routine provisioned by code reads what the operator said since its last run and records what is worth keeping; it makes no model call when nothing is new. From conversations that read untrusted content it sees only the operator's own messages. See [Learning](tools-and-agents.md#learning). |
| Recall | Every run is given the profile, a list of the notes and the newest unmerged notes; facts from the notes that match the operator's message are put next to it. `search_memory` finds the rest. See [how recall was chosen](#how-recall-was-chosen). |
| Memory consolidation | Conversations append facts to a code-owned buffer (`buffer_note`); the dream routine merges them into notes and drops only what it wrote. See [Dreaming buffer](tools-and-agents.md#dreaming-buffer). |
| Skills as playbooks | A routine can run an approved skill, whose instructions go straight into the prompt. See [Scheduled skills](tools-and-agents.md#scheduled-skills). |
| Subagents | A read-only reviewer example for a second look before something goes out, and `spawn_task` with `fork` to hand a background task the full conversation. See [Forked tasks](tools-and-agents.md#forked-tasks). |

Goals feed a trusted routine, so `set_goal` needs approval in untrusted sessions (a mere progress note is refused when only outside events started the run) and goals written there keep an `inferred_untrusted` mark.

### How recall was chosen

Notes are files. Recall is a word search over them, with an optional [search by meaning](configuration.md#search-by-meaning) next to it. On 2026-12-23 the alternatives were measured on the [LoCoMo](https://github.com/snap-research/locomo) conversations: the facts that come with the data set as notes, one note per person, and its 1,311 questions whose evidence is in those facts. The numbers say how often at least one fact that answers the question, and every such fact, was put next to the message within 4,000 characters. No model answered anything, so they are not LoCoMo scores.

| Recall | At least one | Every one |
| --- | --- | --- |
| Parts of up to 600 characters, by word (before) | 87.0% | 76.4% |
| Single facts, by word (the default) | 89.7% | 77.7% |
| Single facts, by word and meaning (all-MiniLM-L6-v2) | 94.4% | 85.2% |

- **Notes by subject recall better.** With a note per conversation instead, the last two rows are 88.1% / 75.9% and 92.7% / 83.4%, because more room goes to labels. The dream routine files by subject.
- **Meaning** is off by default: it needs an embeddings service, and the notes are sent to it. It is an HTTP call and no library, because a built-in model would add up to 290 MB of native code to every install. The vectors are kept in memory alone.
- **Links between notes** added nothing in an earlier round (87.5% against 87.4%). That was a simple graph built without a model; one built by a model was not tried, and would cost a model call for each note.
- **Mem0** brings a second store and its own model calls. It now [only adds facts](https://docs.mem0.ai/migration/oss-v2-to-v3) and keeps outdated ones next to new ones, where the dream routine replaces them.
- **[agentmemory](https://github.com/rohitg00/agentmemory)** 0.9.39 found 88.4% by word and 93.7% with embeddings, with shorter labels than the rows above and an in-memory stand-in for its engine. It needs a second service, and nothing found in it marks memories from untrusted content, which decides here what may enter a prompt.

## Event lifecycle

1. **Ingest.** An event arrives from `POST /events`, a service's webhook (`POST /hooks/<name>`), a plugin, `nightporter ingest`, a Discord message, an email, a control UI message, a fired timer or routine, an approval decision, or a background task. It is written to the inbox in one transaction. A second event with the same inbox ID, source and source ID is not inserted again. An event that matches a [routine's trigger](operations.md#start-on-an-event) is tied to that routine in the same transaction, delayed if the routine is at its hourly limit, and later runs in a batch of its own.
2. **Claim.** The worker holds a lease on the inbox and renews it while a model call is active. It claims ready events grouped by session and keeps up to `WORKER_CONCURRENCY` sessions running at once. A free slot takes the next waiting session right away, also while others are busy. Sessions you wait for (your messages from any channel, and approvals you decided) go first, and with more than one slot the last is kept for them. Events within one session run in order, and a failed event holds back the later ones in its session until it is retried.
3. **Run.** The run loads the session transcript and the memory prefix, calls the model, and executes tool calls through the operator policy. Runs are bounded by wall time (`MAX_WALL_MS_PER_RUN`), turns (`MAX_TURNS_PER_RUN`, or the `max_turns` of the custom agent the run works as) and tokens (`MAX_TOKENS_PER_RUN`, native engine; the SDK engine has a spend cap), and the worker stops starting runs once a daily budget (`MAX_RUNS_PER_DAY`, `MAX_TOKENS_PER_DAY`) is spent. Background work stops earlier, at its share of the day (`OPERATOR_RESERVE_PERCENT`), and pauses until the next hour once it has used `MAX_BACKGROUND_TOKENS_PER_HOUR`. Daily budgets are tracked in UTC. When a spend wallet has been funded, the worker also reserves `MAX_BUDGET_USD_PER_RUN` before the run and charges the estimated token cost when it finishes. An unfunded wallet does not change this step.
4. **Commit.** Results are written in transactions that first check the worker still owns its lease (a fenced lease), so a worker that lost the lease cannot overwrite its successor's work. If the worker exits mid-run, its successor can reclaim the event. The new run is told that an earlier attempt was cut off and its steps may have taken effect, since a command that already ran cannot be undone. It also gets the calls that attempt made from the tool-call log, wrapped as untrusted data; a call that ran at the moment of the crash can be missing. A run that you stop yourself is settled instead of retried: its events are done, its conversation keeps how far it got, and what waits in the same session runs next. A worker whose machine slept keeps its lease unless another process took it. Creating the STOP file aborts active runs. Processing failures back off before retrying and move to the dead-letter state after three attempts. A provider outage is told apart: the event waits with growing delays (15 seconds to 15 minutes, about six hours in total) without using its attempts or the day's runs, and you get one message a day about it. Nothing ends in silence: a run that reaches its turn limit says so, an event that is given up on is reported, and a background task reports to the session that started it.
5. **Deliver.** The dispatcher sends outbox messages independently of runs, each with an idempotency key. Notifications and approval requests go to the first chat adapter (Discord) when one is configured, otherwise to `DELIVERY_WEBHOOK_URL`. Approved external sends go to the first connector that accepts them (email for email addresses), then the delivery webhook, then the chat. With no receiver at all, messages stay queued.

A run that has nothing to report records a quiet outcome instead of messaging you (`record_silence`). Bare assistant text is not turned into a notification.

### Approvals

When a tool call needs approval, the run saves the proposed action, queues an approval notification, and ends. Other events continue while you review the request. An approval that expires wakes its session too, so the agent can say so or ask again. Each decision records who made it.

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

The decision and its audit entry are written in the same transaction, as is the permission rule when you choose **Always allow**. A routine's run that resumes after an approval keeps the routine's instruction, skill and agent.

You can decide from the control UI, Discord buttons, the CLI (`nightporter approval approve|deny <id>`) or `POST /events/approval`. A denial can carry a reason, which the agent gets as your own words when it carries on. Pending approvals expire after 24 hours; the service sweeps expired ones periodically.

### Outbox delivery states

```mermaid
stateDiagram-v2
    [*] --> Pending: Queue message
    Pending --> Sending: Dispatcher claims message
    Sending --> Sent: Receiver returns 2xx
    Sending --> Pending: Explicit rejection with retries left
    Sending --> Uncertain: Lost acknowledgement or stale claim
    Uncertain --> Sent: Operator confirmed delivery
    Uncertain --> Pending: Operator confirmed missing
    Sending --> Failed: Attempts exhausted
    Sending --> Suppressed: Empty message
```

If a receiver accepts a request just before STOP or a network failure, it can still complete the action.

Adapters report an explicit rejection when the receiver answered and nothing reached you: a Discord 4xx before the first chunk was posted, any AgentMail HTTP error (sends carry an idempotency key), an error status from your webhook receiver, or no configured route. Those rows go back to `pending` with backoff. A Discord 5xx is tried again for a few seconds, with a nonce by which Discord posts the message once; after that it stays uncertain, because it may have been posted. While a receiver cannot be reached, the later messages of the same conversation wait behind the first one, so they arrive in order. When the receiver was never reached (DNS, refused connection), or answers that it cannot take the message now (HTTP 429 from any of them, 408, 425, 502, 503 or 504 from a webhook receiver, any 5xx from AgentMail), the row is retried up to 50 times instead of 5, and those attempts do not count toward the 5 that a refusal gets. A plugin reports a refusal with [`notSent`](plugins.md#write-your-own).

A restore, stale claim or ambiguous transport failure moves affected rows to `failed` with `meta.uncertain` set, because delivery may have succeeded. The dispatcher never picks them up again; `nightporter outbox reconcile <id> missing` queues one after you have checked, as does **Logs → Outbox** in the control UI. See [Backup and restore](backup-and-restore.md).

## Engines

The engine runs one bounded run. Choose it with `ENGINE`, or on the control UI's Models screen: the engine is looked up for each run. Both engines keep the messages of a conversation in `sessions`, so either can go on where the other stopped.

- **`native`** (default) is this repository's provider-neutral loop in `src/agent/loop.ts`. It talks to Anthropic, OpenAI or Gemini through their official SDKs, and to other models through OpenRouter (`src/agent/brains/`). OpenAI can also run on your ChatGPT plan, through the Responses API (`chatgpt.ts`, `chatgpt-auth.ts`), and OpenRouter gives models of many providers (`openrouter.ts`, `openrouter-auth.ts`). `sign-ins.ts` runs both sign-ins for the control UI, and `src/core/model-choice.ts` lets it change provider, model and engine while the agent runs. `src/core/stored-keys.ts` keeps the keys entered there. There is an optional `BRAIN_FALLBACK` chain that tries the next provider when a call fails. Tool calls in a reply cut off at the output limit are not run; the model is told to send them again. The system prompt is the same for every run of a session, and what is new in a run (the time, approvals, notes, warnings) goes next to its events, so that providers can [cache](configuration.md#prompt-caching) the conversation. `BRAIN=mock` gives a deterministic offline model for tests and demos. Secret tools, plugin tools and the tools of [remote MCP servers](tools-and-agents.md#remote-mcp-servers) added in the control UI are offered only by this engine.
- **`claude-agent-sdk`** runs each run through the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) (`src/agent/sdk-engine.ts`). It brings Claude Code's Bash, file, web and subagent tools. What needs someone at its screen or a process that stays up, such as its questions, plan mode, wake-ups and schedules, is not offered: the runtime's own tools do that. A result too long for the conversation goes to a file, which the agent may read in that conversation only. The same operator policy applies through a `PreToolUse` hook (so calls the SDK would allow on its own are still checked) and `canUseTool` for approvals. A read-only `Bash` command runs without approval only when `src/tools/read-command.ts` finds that it reads nothing the SDK's Read tool would refuse, because the SDK's sandbox shows commands the rest of home. That sandbox lets commands write only to the workspace, the SDK session is resumed per inbox session with a system prompt made anew for each run (so it shows memory, skills and a routine as they are now), the runtime's memory, outbox and timers are exposed as an in-process MCP server (Claude Code's own memory is off), your agent files are passed as SDK agents, and `MAX_BUDGET_USD_PER_RUN` caps spend including subagents. An approved SDK call is granted once for the same command, file and content, and a command only in the folder the approval showed: a resumed run starts in the workspace, so the model is told to `cd` there first (a plain `cd` to a workspace folder needs no approval). If the SDK's saved conversation is gone, or the native engine ran since, the run starts a new one and is told the messages so far. External email goes through `mcp__runtime__request_approval`; an approved runtime action (including one deferred under the native engine before `ENGINE` changed) is run by the runtime from its stored arguments, as in the native engine. The untrusted-session mark is saved even when a run is stopped part way. It runs on an API key or a Claude subscription ([API key or subscription](configuration.md#api-key-or-subscription)). Both credentials are hidden from commands the SDK runs and from the servers in `mcp.json` (unless one lists it), and the browser tools are offered as `mcp__runtime__browser_*`.

Custom agents in `DATA_DIR/agents/` work with both engines. See [Tools, agents and skills](tools-and-agents.md).

### Where each check applies

A tool can run in four ways: a call in the native loop, a call by a native subagent, a call in the SDK engine, and a stored call the runtime runs after approval. The checks live in shared functions, so a new one goes there and not into one engine.

| Check | Native loop and subagents (`dispatch.ts`) | SDK engine (`sdk/gate.ts`) | Approved call (`execute-approved.ts`) |
| --- | --- | --- | --- |
| Policy, permission rules, blocklist | `policyVerdict` | `precheck`, in the hook and again in the gate | `policyVerdict` again: a `deny` still wins, also one added after the request |
| Agent's `tools:` list | `allowedTools` | the hook for the run's agent, the SDK for its subagents | checked before the call was stored |
| Tools no subagent gets (`PARENT_ONLY`) | not offered | refused in the hook | not applicable |
| No messages to you from a background task (`NOT_IN_TASKS`) | not offered | not offered | not applicable |
| A subagent's call that needs approval | refused; it goes in the subagent's report | stored, and the run ends | not applicable |
| Files a search finds, hosts a page redirects to | `targetCheck` | `Grep` is refused in a folder with such a file | `targetCheck`; only `deny` counts |
| Untrusted output marks the session | per tool | the hooks and the runtime's tools | `untrusted` in the stored result |
| Secret values replaced in results | `dispatchTool` | the runtime's own tools | before the result is stored |
| Files changed since you were asked (`seen-files.ts`) | not applicable | when the grant is used, just before the SDK runs the call | under the workspace lock, just before the call; one without a stored fingerprint runs unchecked |
| Runs at most once | not applicable | one grant per approval | `deferred_execution_attempts`, or one transaction for runtime tools |
| Turn limit | an agent's `max_turns`, else `MAX_TURNS_PER_RUN` | the same | not applicable |
| `MAX_TOKENS_PER_RUN`, repeated-call stop, `verify` checks | yes | no; `MAX_BUDGET_USD_PER_RUN` caps the run | not applicable |

## Trust and taint

Every session carries a trust mark. Events from trusted sources (`cli`, `routine`, `timer`, `approval`, `chat`, `operator`) keep a session trusted. Everything else, including `webhook` events, `email` events, `plugin` events and any other source a webhook names, is untrusted. Background task events inherit the taint of the session that started them.

A session also becomes untrusted during a run when it reads:

- a `web_fetch` or `web_search` result, or an email attachment, also when a file tool or a command later reads it from the workspace's `attachments/` folder;
- the output of any MCP or plugin tool;
- a browser page whose host, or the host of a frame in it, does not match `BROWSER_TRUSTED_HOSTS`;
- the response body or networked command output of a secret use, unless that secret has `trustOutput: true`;
- the result of an approved call that was itself untrusted;
- `search_sessions` hits from a session that is itself untrusted;
- a workspace file that an untrusted session wrote or edited, also when it was approved, with a file tool or a command that names it;
- a memory file stamped `provenance: inferred_untrusted` (anything an untrusted session writes to memory is stamped, in any folder);
- command output when `SANDBOX_NETWORK=true` or `SANDBOX_ALLOWED_HOSTS` lets commands reach the network (bubblewrap or the SDK sandbox; the Docker executor is always offline).

What you send (chat, terminal, control UI, routines) reaches the model as a request to act on. Everything else is wrapped as data, screened for common injection phrases, and marked as not to be followed; it cannot imitate your part, also not in look-alike letters. Before the model sees outside text, characters that a screen does not show (direction marks, zero-width characters, Unicode tags) are taken out, and `web_fetch` and email leave out text that the HTML hides from people, with a note in its place. A subagent's report is wrapped as data too once its run has read outside text. Descriptions that MCP servers give their tools are cleaned the same way, and left out when they read like orders to the model. In an untrusted session:

- writes, commands, background tasks, browser actions and MCP calls that the policy would allow are raised to `ask` (the policy's `escalateWhenTainted` list);
- a web address is opened without asking only if the run was given it or read it on a page (`src/agent/seen-links.ts`); one the model composed asks (see [Reading the web](tools-and-agents.md#reading-the-web));
- secrets cannot be used in requests or commands, even with approval. Signing in to a website with one is possible, on the secret's own sites and with approval each time.

The mark is saved as soon as a run reads untrusted content, so it holds even if the run then fails. It is sticky: injected text stays in the transcript, so later runs in that session stay untrusted. Once you have checked the session, clear the mark with `nightporter untaint <session-key>`, `!untaint` in Discord, or the control UI. That clears it from the files the session wrote as well; a trusted session that rewrites such a file whole with `write_file` also clears it.

Prompt-injection screening is a hint, not a boundary. The boundaries are the policy, the untrusted-session escalation, the sandbox and your approvals. See [Security model](security.md).
