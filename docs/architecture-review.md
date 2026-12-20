# Architecture review of always-on-agents

Scope covers the single-host runtime at 331a001 and the Docker changes in this branch. This is a source review. Production load, disaster recovery and host configuration need separate validation.

## Keep the current control plane

The SQLite inbox, timers, lease and outbox are a good fit for one personal agent. A durable inbox absorbs bursts while providers are slow. The worker renews its lease and propagates cancellation. Approval records keep exact arguments and the outbox separates delivery retries from model spend. Retain these boundaries. Split privileged execution first if stronger isolation is needed.

```mermaid
flowchart TD
  A[Inbox and timers] --> B[Leased worker]
  B --> C[Native policy and approvals]
  C --> D[File tools and checkpoints]
  C --> E[Command runner]
  B --> F[Operator verification]
  F --> E
  E --> G[Local Docker daemon]
  G --> H[Temporary container]
  H --> I[(Shared workspace)]
  D --> I
  C --> J[Browser and MCP]
  B --> K[(SQLite outbox)]
```

## Changes in this branch

The original Compose profile isolates the service as a whole. Its optional nested bubblewrap profile relaxes seccomp, AppArmor and system path masking. The [new native Docker mode](setup/docker-commands.md) avoids those overrides for command execution. It leaves the existing deployments unchanged. The runtime checks the backend before listening. Verification uses the same runner, secret commands are refused before requesting approval, and command output is capped in bytes per stream. Host file writes now check protected paths as reads already did.

## Remaining work in priority order

| Priority and component | Failure mode | Next change and acceptance test |
| --- | --- | --- |
| P0 before shared use — runtime privileges | The service can control rootful Docker. Trusted MCP processes run under the same account. A compromised service can exceed the command policy. | Move execution to a separate worker VM with a narrow job API. Derive image, mount and limits server-side. Demonstrate that the control plane has no daemon access and that jobs cannot select host paths. |
| P0 before parallel untrusted work — dispatch and gates | Commands share a lock and a writable workspace. A second job can change the files being verified. Checkpoints rely on a shell pattern and exclude nested repository metadata and dependencies. | Give each job a snapshot and quota. Promote a reviewed diff only if the base revision matches. Test concurrent edits, full disks and a failed verification with no changes to the base. |
| P1 — worker and outbox | Lease fencing protects database commits. It cannot undo a completed external side effect when the process dies before recording success. The dispatcher supplies an idempotency key but receivers must honour it. | Persist operation IDs and outcomes for mutating tools. Reconcile uncertain sends before retry. Crash after remote acknowledgement and prove one delivery or an explicit uncertain state. |
| P1 — command lifecycle | The Docker daemon can outlive the client. A crash or daemon outage can interrupt removal and leave an old job writing after a new lease starts. | Persist job ownership and deadlines. Reconcile stale containers before workspace reuse. Kill the worker during a command, restart it and verify that a live job belonging to another instance survives. |
| P1 — web and browser | Offline commands leave host network tools available. Web fetch resolves DNS before connecting and browser state persists between tasks. | Enforce destination checks at connection time through an egress proxy and separate browser profiles by trust domain. Test redirects, DNS changes and cookie isolation. |
| P1 — storage and recovery | Database state, memory, checkpoints and the vault key have separate recovery requirements. Restoring only SQLite can lose access to secrets or restore stale approvals. | Take consistent encrypted backups, protect the key separately and restore into an offline instance. Verify decryption, pending approvals, timers and outbox reconciliation before reconnecting. |
| P2 — operations | A successful startup probe says little about later daemon health or queue pressure. | Track queue age, lease loss, sandbox startup latency, timeouts, OOM exits, cleanup errors and disk capacity. Exercise alerts during a stopped daemon and a stalled receiver. Keep command text out of metric labels. |

## Rollout decision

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

### Gaps that remain

| Priority and component | Failure mode | Next change |
| --- | --- | --- |
| P1 — backup and restore | Still open from the table above. There is no `always-on backup` command, so a self-hoster has no supported way to copy the SQLite database, memory files and vault key consistently. | Add `backup` and `restore` commands that use SQLite's online backup, include memory and the vault key (encrypted), and verify a restore offline. |
| P1 — cost accounting | `COST_PER_MTOK_IN` and `COST_PER_MTOK_OUT` are one price for every model. A run that falls back to another provider, or an agent with its own model, is charged and reported at the wrong rate. Providers that report no usage get an estimate of a quarter of the transcript length. | Price per model, taken from a table the operator can override. Spans already record the model that answered and whether usage was estimated. |
| P1 — telemetry as an egress path | Once Langfuse keys are set, prompts and tool results leave the box by default (`LANGFUSE_CAPTURE_CONTENT=true`). Redaction is by known secret value only, so personal data in mail or web pages is exported as is. | Keep it opt-in and documented. Consider a per-source capture rule so untrusted content (email, web) is left out. |
| P2 — observability stack on the agent's network | In Compose the agent container can reach Grafana and the Langfuse API. Both need credentials, and the agent already holds the Langfuse keys, but an injected agent with network access could write misleading traces. | Put the collector on a separate network that only the runtime's exporter needs, or front it with a write-only collector. |
| P2 — schema changes | Migrations are a list of additive `ALTER TABLE` statements with no version number and no way back. An image downgrade after a schema change is undefined. | Record a schema version, refuse to start on a newer schema than the code knows, and document the upgrade order. |
| P2 — single process | One SQLite file and one lease mean no second replica. That is the right trade for a personal agent, and `/ready` plus `restart: unless-stopped` now covers recovery. | No change planned. Revisit only for shared use, together with the P0 items above. |
| P3 — metric labels | The tool name on `aoa.tool.calls` comes from the model. A model that invents tool names can grow the label set. | Map names that are not registered tools to `unknown` before recording. |
