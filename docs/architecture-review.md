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
