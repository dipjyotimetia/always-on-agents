# Observability

always-on-agents can send a trace for every run, plus metrics, to any OpenTelemetry (OTLP/HTTP) backend, and the same traces to [Langfuse](https://langfuse.com). It is off by default and costs nothing when off.

- **Traces** show what a run did: each model call with its tokens, each tool call with its outcome, subagents, approvals, sandboxed commands and deliveries.
- **Metrics** count runs, tokens, cost, tool calls and incidents, and report the backlog from SQLite.
- **Logs** stay JSON lines on stdout and stderr. Lines written inside a traced run carry `trace_id` and `span_id`.
- **`GET /ready`** tells an orchestrator whether the worker, scheduler and dispatcher are making progress.

Telemetry never delays or fails a run. Spans are exported in the background in batches; when a backend is slow or down, export errors are logged (at most once a minute per destination) and the run carries on.

## Quick start

### Grafana, Tempo and Prometheus with Docker Compose

The `observability` Compose profile runs [grafana/otel-lgtm](https://github.com/grafana/docker-otel-lgtm) next to the agent. See [Docker setup](setup/docker.md) for the profile and the Grafana password. In `.env`:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-lgtm:4318
```

### Self-hosted Langfuse with Docker Compose

`compose.langfuse.yaml` runs Langfuse next to the agent and points the agent at `http://langfuse-web:3000` with the keys it creates on first boot. See [Docker setup](setup/docker.md#langfuse).

### Langfuse Cloud

Create API keys in the project settings, then:

```bash
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_BASE_URL=https://cloud.langfuse.com      # https://us.cloud.langfuse.com for the US region
TRACE_URL_TEMPLATE=https://cloud.langfuse.com/project/<project-id>/traces/{traceId}
```

### Any other OTLP backend

Anything that accepts OTLP over HTTP works: an OpenTelemetry Collector, Jaeger, Grafana Cloud, Honeycomb, Datadog, New Relic and others.

```bash
# Local collector or Jaeger (OTLP/HTTP on 4318)
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318

# A hosted backend with an API key header
OTEL_EXPORTER_OTLP_ENDPOINT=https://api.honeycomb.io
OTEL_EXPORTER_OTLP_HEADERS=x-honeycomb-team=<api key>

# Traces only, to an exact URL
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://otlp.example.com/v1/traces
```

Bodies are OTLP JSON over HTTP. gRPC (port 4317) is not supported; use the HTTP port (usually 4318), or put a Collector in between.

### Check it works

```bash
always-on telemetry status     # endpoints, auth mode and capture flags; never keys
always-on telemetry test       # sends one trace, flushes it, prints each destination's answer
always-on doctor --probe       # doctor output plus an empty OTLP request to each destination
```

`telemetry test` prints the trace id (and its link when `TRACE_URL_TEMPLATE` is set) and, per destination, `ok` and the HTTP status. It exits 1 when any destination refused it.

## What a trace looks like

One trace per batch of inbox events. Names and attributes follow the [OpenTelemetry GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/), plus `langfuse.*` attributes that Langfuse reads.

```mermaid
flowchart TD
    Ingest["POST /events (server)"] -.->|"link via events.trace_parent"| Run
    Timer["aoa.timer.fire"] -.->|link| Run
    Approval["earlier run that deferred a call"] -.->|link| Run
    Run["invoke_agent {agent} (root of the run)"]
    Run --> Compaction["aoa.compaction"]
    Compaction --> ChatC["chat {model} (purpose compaction)"]
    Run --> Chat["chat {model} (one per model call)"]
    Run --> Tool["execute_tool {tool}"]
    Tool --> Cmd["aoa.sandbox.command"]
    Tool --> Sub["invoke_agent {subagent}"]
    Sub --> SubChat["chat {model}"]
    Sub --> SubTool["execute_tool {tool}"]
    Sub --> Verify["aoa.verify"]
    Deliver["aoa.outbox.deliver (own trace per attempt)"]
```

| Span | Kind | Key attributes |
| --- | --- | --- |
| `invoke_agent {agent}` | internal, root | `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name`, `gen_ai.conversation.id` (the session key), `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`/`output_tokens`, `aoa.engine`, `aoa.outcome` (`notified`, `silence`, `deferred`, `executed_approval`, `failed_approval`, `error`, `aborted`), `aoa.cost.estimated_usd`, `aoa.event.ids`, `aoa.event.sources`, `aoa.tainted`, `aoa.turns`. Events: `aoa.wallet.hold`, `aoa.wallet.settle`, `aoa.wallet.insufficient`. Links to the trace each event was created in. |
| `chat {model}` | client | `gen_ai.operation.name=chat`, `gen_ai.provider.name` (`anthropic`, `openai`, `gcp.gemini`), `gen_ai.request.model`, `gen_ai.response.model` (the model that answered, also after a fallback), usage, `gen_ai.response.finish_reasons`, `aoa.model_call.purpose` (`turn`, `subagent`, `compaction`), `aoa.usage.estimated`, `aoa.fallback`. Event `gen_ai.provider.fallback` when a fallback provider answered. |
| `execute_tool {tool}` | internal | `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.type` (`extension` for MCP tools), `aoa.policy.decision`, `aoa.policy.escalated`, `aoa.tool.outcome`, `aoa.tool.deferred`, `aoa.deferred_id`, `aoa.secret.use`. |
| `invoke_agent {subagent}` | internal | `gen_ai.agent.name`, `aoa.depth`, the subagent's status and verify result. |
| `aoa.verify` | internal | `aoa.verify.passed`; a guardrail in Langfuse. |
| `aoa.sandbox.command` | internal | `aoa.sandbox.mode`, `aoa.sandbox.network`, `process.exit.code`, `aoa.command.timed_out`, `aoa.command.sandboxed`; the command line itself is content (`aoa.command`). |
| `aoa.compaction` | internal | Transcript compaction with a model summary. |
| `POST /events` | server | `http.request.method`, `http.route`, `http.response.status_code`. Continues an incoming W3C `traceparent`. |
| `aoa.timer.fire` | internal, root | `aoa.timer.id`, `aoa.timer.kind`, `aoa.routine`. |
| `aoa.outbox.deliver` | client, root | `aoa.outbox.id`, `aoa.outbox.channel`, `aoa.outbox.attempt`, `aoa.delivery.destination`, `aoa.outbox.status` (`sent`, `retry`, `failed`). |

The Claude Agent SDK engine builds the same tree from the SDK's message stream: a `chat` span per assistant message and an `execute_tool` span from each tool call to its result, nested under the `Task` tool for SDK subagents. The SDK reports cost per run (`aoa.sdk.total_cost_usd`), not per call.

**Linking.** An inbox event stores the trace context it was created in (`events.trace_parent`): the `POST /events` span, the timer that fired, or the parent run that spawned a task. The run span links to those contexts, so a backend can jump from a run to its cause. A run that resumes after an approval links to the run that asked for it. Deliveries are separate traces so a slow receiver does not hold a run's trace open.

**Langfuse mapping.** The run is an `agent` observation, model calls are `generation`s with usage and estimated cost, tools are `tool`s and the verify gate a `guardrail`. The session key becomes the Langfuse session (`langfuse.session.id`), `langfuse.trace.name` is the routine name or the event sources, `langfuse.trace.tags` lists the event sources, and `LANGFUSE_ENVIRONMENT` / `LANGFUSE_RELEASE` go on every span.

**In the control UI**, the Runs tab of a conversation shows each run's short trace id. With `TRACE_URL_TEMPLATE` set it links to the trace.

## Metrics

Metrics are exported only when an OTLP metrics endpoint is set (`OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`), every `OTEL_METRIC_EXPORT_INTERVAL` ms. Langfuse does not receive metrics. Labels are low-cardinality: never prompts, commands or session keys. In Prometheus, dots become underscores and counters get `_total`.

| Metric | Type | Unit | Labels |
| --- | --- | --- | --- |
| `gen_ai.client.token.usage` | histogram | `{token}` | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.token.type` |
| `gen_ai.client.operation.duration` | histogram | s | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `error.type` |
| `aoa.runs` | counter | `{run}` | `outcome`, `agent`, `engine` |
| `aoa.run.duration` | histogram | s | `outcome`, `agent`, `engine` |
| `aoa.run.cost` | counter | USD | `outcome`, `agent`, `engine` (estimated from `PRICE_*`) |
| `aoa.tool.calls` | counter | `{call}` | `tool`, `outcome` |
| `aoa.tool.duration` | histogram | s | `tool`, `outcome` |
| `aoa.lease.lost` | counter | 1 | |
| `aoa.brain.fallbacks` | counter | 1 | `provider` (the one that failed) |
| `aoa.delivery.failures` | counter | 1 | `channel` |
| `aoa.events.dead_lettered` | counter | 1 | `source` |
| `aoa.runs.stalled` | counter | 1 | `agent` |
| `aoa.http.rate_limited` | counter | 1 | `route` |
| `aoa.inbox.events` | gauge | `{event}` | `status` (`pending`, `running`, `failed`, `dead`, `done`) |
| `aoa.inbox.oldest_pending_age` | gauge | s | |
| `aoa.outbox.messages` | gauge | `{message}` | `status` (`pending`, `sending`, `failed`) |
| `aoa.approvals.pending` | gauge | `{approval}` | |
| `aoa.timers.active` | gauge | `{timer}` | |
| `aoa.budget.runs` | gauge | `{run}` | `kind` (`used`, `limit`) |
| `aoa.budget.tokens` | gauge | `{token}` | `kind` (`used`, `limit`) |
| `aoa.wallet.available` | gauge | USD | |

The gauges read SQLite at most once a second, when the exporter collects. `GET /metrics` and `always-on metrics` keep returning the same JSON snapshot as before.

## Configuration

All settings are environment variables; the full table is in [Configuration](configuration.md#observability).

| Variable | Default | Short version |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | Base URL; `/v1/traces` and `/v1/metrics` are added. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `..._METRICS_ENDPOINT` | unset | Full per-signal URLs. |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | Headers for the OTLP endpoint only. `_FILE` accepted. |
| `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES` | `always-on-agents` | Resource attributes. |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | `parentbased_always_on` | Standard samplers. |
| `OTEL_METRIC_EXPORT_INTERVAL` | `60000` | Metric export interval (ms). |
| `OTEL_CAPTURE_CONTENT` | `false` | Content on OTLP spans. |
| `OTEL_SDK_DISABLED` | `false` | Everything off, Langfuse included. |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | unset | Turn Langfuse export on. `_FILE` accepted. |
| `LANGFUSE_PROJECT_ID` | unset | Bearer auth with a `langfuse-project-id` header instead of Basic auth. |
| `LANGFUSE_BASE_URL` (alias `LANGFUSE_HOST`) | `https://cloud.langfuse.com` | Langfuse URL. |
| `LANGFUSE_CAPTURE_CONTENT` | `true` | Content on Langfuse spans. |
| `LANGFUSE_ENVIRONMENT`, `LANGFUSE_RELEASE` | unset | Trace environment and release. |
| `LANGFUSE_INGESTION_VERSION` | `4` | `x-langfuse-ingestion-version` header; empty sends none. |
| `TELEMETRY_MAX_CONTENT_CHARS` | `8000` | Cut captured strings to this length. |
| `TRACE_URL_TEMPLATE` | unset | UI link to a trace, with `{traceId}`. |

The runtime sends spans to Langfuse's OTLP endpoint (`<LANGFUSE_BASE_URL>/api/public/otel/v1/traces`) itself; it does not use the Langfuse SDK. Langfuse documents this endpoint at [langfuse.com/integrations/native/opentelemetry](https://langfuse.com/integrations/native/opentelemetry).

## Privacy and secrets

- **Content is opt-in per destination.** Prompts, replies, system instructions, tool arguments and results, and command lines go on spans only for destinations whose capture setting is on: `LANGFUSE_CAPTURE_CONTENT` (default on, since Langfuse is built to show them) and `OTEL_CAPTURE_CONTENT` (default off). Other attributes (names, models, token counts, outcomes) are always sent.
- **Content is redacted first.** Every captured string goes through the secret broker's redaction (the values of every secret in `secrets.json` it has loaded) and through a filter for the runtime's own secrets (model keys, `WEBHOOK_SECRET`, `APPROVAL_SECRET`, `VAULT_KEY`, the Langfuse keys and OTLP headers), then is cut to `TELEMETRY_MAX_CONTENT_CHARS`. Error messages on spans are redacted the same way. Redaction is by value: a secret the runtime has never seen cannot be recognised.
- **Keys stay out of reach.** `LANGFUSE_*` keys and `OTEL_EXPORTER_OTLP_HEADERS` (and their `_FILE` forms) are never passed to sandboxed commands, the Claude Agent SDK or MCP servers. OTLP headers go only to the OTLP endpoint, and Langfuse keys only to Langfuse. `telemetry status` and `doctor` show header names and the auth mode, never values.
- Endpoint URLs must be `http(s)` without credentials in them.
- The session key becomes `gen_ai.conversation.id` and the Langfuse session id. For Discord and email it identifies the channel or thread, not a person's address.

## Readiness: `GET /ready`

`GET /ready` answers 200 with `{"ok": true, "checks": {...}}` when the process can do its work, and 503 with the same shape when it cannot. It needs no authentication and applies the same `Host` and `Origin` checks as `/health`. The body holds no secrets or paths.

| Check | Fails when |
| --- | --- |
| `database` | `SELECT 1` against SQLite fails. |
| `worker` | The worker has not renewed its inbox lease within `LEASE_TTL_MS`, or the lease row has expired. Also reports `lease: held`. |
| `scheduler` | No scheduler tick for 3 × `SCHEDULER_INTERVAL_MS` (at least 15 s). |
| `dispatcher` | No dispatcher loop for 3 × `DISPATCHER_INTERVAL_MS` or 2 × `DELIVERY_TIMEOUT_MS` (at least 15 s). With no delivery receiver configured it reports idle and passes. |
| `stop` | Never: it reports `stopped: true` while the STOP file exists, since pausing is an operator decision. |

The loop checks apply under `always-on serve`. Use `/health` for liveness (restart when it fails) and `/ready` for readiness and container health checks.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `telemetry test` says `enabled: false` | No endpoint and no Langfuse keys are set, or `OTEL_SDK_DISABLED=true`. |
| Log line `telemetry.export_failed` with `ECONNREFUSED` | Wrong host or port. Inside Compose, use service names (`http://otel-lgtm:4318`, `http://langfuse-web:3000`), not `localhost`. |
| `status: 404` from the OTLP endpoint | The URL path. The base variable gets `/v1/traces` added; the per-signal variables are used as given. A gRPC port (4317) does not speak HTTP. |
| `status: 401` or `403` from Langfuse | Keys from another project or region. Cloud EU is `https://cloud.langfuse.com`, US is `https://us.cloud.langfuse.com`. With `LANGFUSE_PROJECT_ID` set, the id must match the secret key's project. |
| Langfuse shows traces late or not at all on an older self-hosted version | Set `LANGFUSE_INGESTION_VERSION=` (empty) to stop sending the v4 ingestion header, or upgrade Langfuse. |
| Spans arrive but no input or output | The destination's capture setting is off (`OTEL_CAPTURE_CONTENT` defaults to false). |
| `[redacted]` in content | A secret value appeared in the text; that is intended. |
| No metrics | Metrics need `OTEL_EXPORTER_OTLP_ENDPOINT` or `..._METRICS_ENDPOINT`; Langfuse alone exports traces only. The first export happens after `OTEL_METRIC_EXPORT_INTERVAL`. |
| The last spans before a restart are missing | Shutdown flushes for up to 5 seconds. A `SIGKILL` loses whatever was still queued. |
| `/ready` returns 503 with `worker: not started` | The process is not running `serve`, or another process holds the inbox lease. |
