# Architecture review of Nightporter

This is a record of two source reviews from December 2026 and of what became of their findings. [Architecture](architecture.md) describes the system as it is now, and [Security model and limits](security.md) its boundaries. Neither review covered production load or host configuration.

## Where things stand

Checked against the code on 24 December 2026.

| Finding | State |
| --- | --- |
| Commands in an account of their own, without giving the agent Docker | Done: a [separate executor service](setup/docker-commands.md), and the agent never launches Docker. A separate worker VM is not planned for one host. |
| Commands share a writable workspace | Done in Docker mode, where each command works on a [snapshot](tools-and-agents.md#workspace-snapshots) and its changes are checked. In bubblewrap they work on the workspace itself, after a checkpoint. |
| Sends whose outcome is unknown after a crash | Done: they are [marked uncertain](architecture.md#outbox-delivery-states) and you decide. |
| Containers left over after a crash | Mostly done: only the executor starts them, each has a time limit inside and removes itself. After a hard crash of the host, [look for leftovers](setup/docker-commands.md). |
| Web and browser destinations | Done: addresses are checked when the connection is made. Browser profiles per trust domain are still open. |
| Backup and recovery | Done: [encrypted backups](backup-and-restore.md) every day, verified, and a restore that starts paused. |
| Queue, lease and delivery metrics | Done: [metrics and a dashboard](observability.md). |
| Schema changes | Open: a build refuses data with another schema version and [no release may change it](development.md#change-the-schema) without a way to move the data. |
| Telemetry stack on the agent's network | Open, see the end of this page. |
| Tool names in metric labels | Partly done, see the end of this page. |

## Review of the single-host runtime

This review covered commit 331a001 and the Docker changes made with it. Current deployments use [operator login](operations.md#operator-login), a [separate Docker executor](setup/docker-commands.md), [workspace snapshots](tools-and-agents.md#workspace-snapshots), and [delivery reconciliation](architecture.md#outbox-delivery-states). The agent no longer launches Docker directly. An operator must explicitly resolve uncertain deliveries. Dedicated execution VMs, cross-host coordination and automatic reconciliation with third-party receivers remain outside the single-host design.

### Keep the current control plane

The SQLite inbox, timers, lease and outbox are a good fit for one personal agent. A durable inbox absorbs bursts while providers are slow. The worker renews its lease and propagates cancellation. Approval records keep exact arguments and the outbox separates delivery retries from model spend. Retain these boundaries. Split privileged execution first if stronger isolation is needed.

The diagram shows how commands run today, with the changes listed above. [Where things run](architecture.md#where-things-run) has the whole picture.

```mermaid
flowchart TD
  A[Inbox and timers] --> B[Leased worker]
  B --> C[Policy and approvals]
  C --> D[File tools and checkpoints]
  C --> E[Command runner]
  B --> F[Operator verification]
  F --> E
  E --> G[Executor service, separate account]
  G --> H[Temporary container on a snapshot]
  H -->|Checked changes| I[(Workspace)]
  E --> L[bubblewrap]
  L --> I
  D --> I
  C --> J[Browser through the address-checking proxy]
  C --> M[MCP servers and plugins]
  B --> K[(SQLite outbox)]
```

### Changes made with the review

The original Compose profile isolates the service as a whole. Its optional nested bubblewrap profile relaxes seccomp, AppArmor and system path masking. The [new native Docker mode](setup/docker-commands.md) avoids those overrides for command execution. It leaves the existing deployments unchanged. The runtime checks the backend before listening. Verification uses the same runner, secret commands are refused before requesting approval, and command output is capped in bytes per stream. Host file writes now check protected paths as reads already did.

### Work it asked for, in priority order

The table is as it was written. [Where things stand](#where-things-stand) says what became of it.

| Priority and component | Failure mode | Next change and acceptance test |
| --- | --- | --- |
| P0 before shared use — runtime privileges | The service can control rootful Docker. Trusted MCP processes run under the same account. A compromised service can exceed the command policy. | Move execution to a separate worker VM with a narrow job API. Derive image, mount and limits server-side. Demonstrate that the control plane has no daemon access and that jobs cannot select host paths. |
| P0 before parallel untrusted work — dispatch and gates | Commands share a lock and a writable workspace. A second job can change the files being verified. Checkpoints rely on a shell pattern and exclude nested repository metadata and dependencies. | Give each job a snapshot and quota. Promote a reviewed diff only if the base revision matches. Test concurrent edits, full disks and a failed verification with no changes to the base. |
| P1 — worker and outbox | Lease fencing protects database commits. It cannot undo a completed external side effect when the process dies before recording success. The dispatcher supplies an idempotency key but receivers must honour it. | Persist operation IDs and outcomes for mutating tools. Reconcile uncertain sends before retry. Crash after remote acknowledgement and prove one delivery or an explicit uncertain state. |
| P1 — command lifecycle | The Docker daemon can outlive the client. A crash or daemon outage can interrupt removal and leave an old job writing after a new lease starts. | Persist job ownership and deadlines. Reconcile stale containers before workspace reuse. Kill the worker during a command, restart it and verify that a live job belonging to another instance survives. |
| P1 — web and browser | Offline commands leave host network tools available. Web fetch resolves DNS before connecting and browser state persists between tasks. | Enforce destination checks at connection time through an egress proxy and separate browser profiles by trust domain. Test redirects, DNS changes and cookie isolation. Done for the browser: every connection goes through `src/tools/egress.ts`. Separate profiles are still open. |
| P1 — storage and recovery | Database state, memory, checkpoints and the vault key have separate recovery requirements. Restoring only SQLite can lose access to secrets or restore stale approvals. | Take consistent encrypted backups, protect the key separately and restore into an offline instance. Verify decryption, pending approvals, timers and outbox reconciliation before reconnecting. |
| P2 — operations | A successful startup probe says little about later daemon health or queue pressure. | Track queue age, lease loss, sandbox startup latency, timeouts, OOM exits, cleanup errors and disk capacity. Exercise alerts during a stopped daemon and a stalled receiver. Keep command text out of metric labels. |

### Rollout decision

Use a dedicated host with a throwaway workspace for the first Docker deployment. Keep approvals on mutating actions. Exercise timeout, cancellation, worker restart and restore before unattended operation. The container boundary covers individual commands. Policies, session taint, secret handling, the SDK, MCP and the browser still require their own controls.

Evidence in the repository includes [worker ownership](../src/worker/worker.ts), [delivery](../src/outbox/dispatcher.ts), [dispatch](../src/agent/dispatch.ts), [verification](../src/agent/gates.ts), [checkpoints](../src/tools/checkpoint.ts), [web fetch](../src/tools/web.ts), [Docker execution](../src/tools/docker.ts) and the [security model](security.md).

## Review of 20 December 2026: running it yourself and seeing what it does

Scope covers the runtime at ce65198. The question was what stops someone else from running this on their own machine and understanding what it does once it runs.

### Gaps found and closed in this change

| Gap | What it cost | What changed |
| --- | --- | --- |
| No published image and no installer | Every user cloned the repository, edited `.env` by hand, invented two secrets and built an image that installs Chromium. | [`scripts/setup.sh`](../scripts/setup.sh) generates the secrets, asks for a model key and starts Compose. [`release.yml`](../.github/workflows/release.yml) publishes a multi-arch image to GHCR with build provenance. See the [quick start](setup/quickstart.md). |
| No tracing | A run was visible only in the in-memory live feed (400 events, lost on restart) and a one-line `run_log` row. Nothing showed which model call or tool call was slow, failed or fell back. | OpenTelemetry spans for runs, model calls, tool calls, subagents, compaction, commands, deliveries and ingest, following the GenAI semantic conventions. See [Observability](observability.md). |
| No model-level view | Prompts, completions and token use per call could not be inspected after the fact. | Langfuse export over OTLP, with content redacted by the secret broker first. A self-hosted Langfuse is one Compose overlay. |
| Metrics were a point-in-time JSON snapshot | No latency, no rates, no queue age, no alerting input. This was the P2 operations item above. | OTLP metrics for runs, tokens, cost, tools, queue depth and age, outbox, approvals, lease loss, fallbacks and delivery failures, with a Grafana dashboard in the `observability` profile. |
| `/health` always answered ok | A process whose worker had lost its lease, or whose scheduler had stopped, still looked healthy to Docker. | `GET /ready` checks the database, the worker lease and the scheduler and dispatcher heartbeats. The container health check uses it. |
| Logs could not be tied to a run | Log lines had no run or trace identifier. | One structured logger adds `trace_id` and `span_id`; `run_log.trace_id` links a run in the control UI to its trace. |
| No backup and restore | This was the P1 storage and recovery item above. A self-hoster had no supported way to copy the database, memory files and vault key consistently, and restoring only SQLite could lose access to secrets or resend messages. | `nightporter backup` writes one archive with a `VACUUM INTO` snapshot, memory, operator files and, when encrypted (scrypt and AES-256-GCM), the vault key. `backup verify` checks it offline. `restore` refuses while the service runs, checks every file first, keeps the replaced data, marks in-flight sends uncertain instead of resending them, and starts paused. See [Backup and restore](backup-and-restore.md). |
| Schema changes had no version | Migrations were an unordered list of `ALTER TABLE` statements, every start stamped version 7, and an image downgrade after a schema change was undefined. | One schema, created once, with its `SCHEMA_VERSION` in `PRAGMA user_version`. A database with any other version is refused before anything changes. There are no migrations. `nightporter db status` shows the version. |
| One price for every model | One input and one output price applied to every call. A run that fell back to another provider, an agent or subagent with its own model, and the compaction summary (which was not counted at all) were charged and reported at the wrong rate. | Each model call is costed at the price of the provider and model that answered, from `DATA_DIR/pricing.json`, then a built-in table of list prices with its sources, then a fixed fallback price. The per-call cost is summed into `run_log.cost_usd`, the wallet charge, span attributes and `nightporter.run.cost`; cache reads and writes and long-prompt tiers are priced where providers report them. `nightporter pricing` shows every row's source and `doctor` warns about models on the fallback rate. See [Model prices](configuration.md#model-prices). Estimated usage stays marked `nightporter.usage.estimated`. |
| Telemetry as an egress path | Once Langfuse keys were set, prompts and tool results left the box by default, and redaction covered only known secret values, so personal data in mail, web pages and MCP output was exported as is. | Content export is opt-in for every destination (`LANGFUSE_CAPTURE_CONTENT` now defaults to `false`; the local `--with-langfuse` stack turns it on). Untrusted sessions and untrusted tool results are exported as placeholders unless `TELEMETRY_CAPTURE_UNTRUSTED=true`. What is captured is masked for e-mail addresses, phone, card and IBAN numbers, IPs and credential-shaped strings, plus operator patterns; session ids and tool names are masked with a stable hash. See [Content and privacy](observability.md#content-and-privacy). |

### Gaps that remain

| Priority and component | Failure mode | Next change |
| --- | --- | --- |
| P2 — observability stack on the agent's network | In Compose the agent container can reach Grafana and the Langfuse API. Both need credentials, and the agent already holds the Langfuse keys, but an injected agent with network access could write misleading traces. | Put the collector on a separate network that only the runtime's exporter needs, or front it with a write-only collector. |
| P2 — single process | One SQLite file and one lease mean no second replica. That is the right trade for a personal agent, and `/ready` plus `restart: unless-stopped` now covers recovery. | No change planned. Revisit only for shared use, together with the P0 items above. |
| P3 — metric labels | The tool name on `nightporter.tool.calls` comes from the model. Names with characters no tool has are counted as `unknown`, but a well-formed invented name still becomes a label. | Map every name that is not a registered tool to `unknown` before recording. |
