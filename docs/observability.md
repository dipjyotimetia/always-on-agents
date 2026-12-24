# Observability

Nightporter can send a trace for every run, plus metrics, to any OpenTelemetry (OTLP/HTTP) backend, and the same traces to [Langfuse](https://langfuse.com). It is off by default and costs nothing when off.

- **Traces** show what a run did: each model call with its tokens, each tool call with its outcome, subagents, approvals, sandboxed commands and deliveries.
- **Metrics** count runs, tokens, cost, tool calls and incidents, and report the backlog from SQLite.
- **Logs** stay [JSON lines](#logs) on stdout and stderr. Lines written inside a traced run carry `trace_id` and `span_id`.
- **`GET /ready`** tells an orchestrator whether the worker, scheduler and dispatcher are making progress.

Telemetry never delays or fails a run. Spans are exported in the background in batches; when a backend is slow or down, export errors are logged (at most once a minute per destination) and the run carries on.

## Quick start

### Grafana, Tempo and Prometheus with Docker Compose

The `observability` Compose profile runs [grafana/otel-lgtm](https://github.com/grafana/docker-otel-lgtm) next to the agent. See [Docker setup](setup/docker.md) for the profile and the Grafana password. In `.env`:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-lgtm:4318
```

### Self-hosted Langfuse with Docker Compose

`compose.langfuse.yaml` runs Langfuse next to the agent and points the agent at `http://langfuse-web:3000` with the keys it creates on first boot. `setup.sh --with-langfuse` also writes `LANGFUSE_CAPTURE_CONTENT=true` to `.env` (unless you set it already), since traces stay on your machine; untrusted content is still withheld. See [Docker setup](setup/docker.md#langfuse) and [Content and privacy](#content-and-privacy).

### Langfuse Cloud

Create API keys in the project settings, then:

```bash
LANGFUSE_PUBLIC_KEY=pk-lf-...
LANGFUSE_SECRET_KEY=sk-lf-...
LANGFUSE_BASE_URL=https://cloud.langfuse.com      # https://us.cloud.langfuse.com for the US region
TRACE_URL_TEMPLATE=https://cloud.langfuse.com/project/<project-id>/traces/{traceId}
```

This sends structure, timings, tokens and cost, but no prompts or tool output. To see content in Langfuse Cloud, read [Content and privacy](#content-and-privacy) first.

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
nightporter telemetry status     # endpoints, auth mode and capture flags; never keys
nightporter telemetry test       # sends one trace, flushes it, prints each destination's answer
nightporter doctor --probe       # doctor output plus an empty OTLP request to each destination
```

`telemetry test` prints the trace id (and its link when `TRACE_URL_TEMPLATE` is set) and, per destination, `ok` and the HTTP status. It exits 1 when any destination refused it.

## What a trace looks like

One trace per batch of inbox events. Names and attributes follow the [OpenTelemetry GenAI semantic conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/), plus `langfuse.*` attributes that Langfuse reads.

```mermaid
flowchart TD
    Ingest["POST /events (server)"] -.->|"link via events.trace_parent"| Run
    Timer["nightporter.timer.fire"] -.->|link| Run
    Approval["earlier run that deferred a call"] -.->|link| Run
    Run["invoke_agent {agent} (root of the run)"]
    Run --> Compaction["nightporter.compaction"]
    Compaction --> ChatC["chat {model} (purpose compaction)"]
    Run --> Chat["chat {model} (one per model call)"]
    Run --> Tool["execute_tool {tool}"]
    Tool --> Cmd["nightporter.sandbox.command"]
    Tool --> Sub["invoke_agent {subagent}"]
    Sub --> SubChat["chat {model}"]
    Sub --> SubTool["execute_tool {tool}"]
    Sub --> Verify["nightporter.verify"]
    Deliver["nightporter.outbox.deliver (own trace per attempt)"]
```

| Span | Kind | Key attributes |
| --- | --- | --- |
| `invoke_agent {agent}` | internal, root | `gen_ai.operation.name=invoke_agent`, `gen_ai.agent.name`, `gen_ai.conversation.id` (the session key), `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`/`output_tokens`, `nightporter.engine`, `nightporter.outcome` (`notified`, `answered` when the reply is in the conversation you wrote in, `silence`, `deferred`, `executed_approval`, `failed_approval`, `error`, `aborted`, and `stopped` when you stopped that run), `nightporter.cost.estimated_usd`, `nightporter.event.ids`, `nightporter.event.sources`, `nightporter.tainted`, `nightporter.turns`, `nightporter.silence_reason`, `nightporter.content.withheld`. Events: `nightporter.wallet.hold`, `nightporter.wallet.settle`, `nightporter.wallet.insufficient`. Links to the trace each event was created in. |
| `chat {model}` | client | `gen_ai.operation.name=chat`, `gen_ai.provider.name` (`anthropic`, `openai`, `gcp.gemini`), `gen_ai.request.model`, `gen_ai.response.model` (the model that answered, also after a fallback), usage, `gen_ai.response.finish_reasons`, `nightporter.model_call.purpose` (`turn`, `subagent`, `compaction`), `nightporter.usage.estimated`, `nightporter.fallback`, `nightporter.cost.usd` and `langfuse.observation.cost_details` (at the answering model's price), `nightporter.price.source` (`override`, `builtin`, `fallback`, `free`), cache read and write token counts when the provider reports them. Event `gen_ai.provider.fallback` when a fallback provider answered. |
| `execute_tool {tool}` | internal | `gen_ai.tool.name`, `gen_ai.tool.call.id`, `gen_ai.tool.type` (`extension` for MCP tools), `nightporter.policy.decision`, `nightporter.policy.escalated`, `nightporter.tool.outcome`, `nightporter.tool.deferred`, `nightporter.deferred_id`, `nightporter.secret.use`. |
| `invoke_agent {subagent}` | internal | `gen_ai.agent.name`, `nightporter.depth`, the subagent's status and verify result. |
| `nightporter.verify` | internal | `nightporter.verify.passed`; a guardrail in Langfuse. |
| `nightporter.sandbox.command` | internal | `nightporter.sandbox.mode`, `nightporter.sandbox.network`, `process.exit.code`, `nightporter.command.timed_out`, `nightporter.command.sandboxed`; the command line itself is content (`nightporter.command`). |
| `nightporter.compaction` | internal | Transcript compaction with a model summary. |
| `POST /events` | server | `http.request.method`, `http.route`, `http.response.status_code`. Continues an incoming W3C `traceparent`. |
| `nightporter.timer.fire` | internal, root | `nightporter.timer.id`, `nightporter.timer.kind`, `nightporter.routine`. |
| `nightporter.outbox.deliver` | client, root | `nightporter.outbox.id`, `nightporter.outbox.channel`, `nightporter.outbox.attempt`, `nightporter.delivery.destination`, `nightporter.outbox.status` (`sent`, `retry`, `failed`). |

The Claude Agent SDK engine builds the same tree from the SDK's message stream: a `chat` span per assistant message and an `execute_tool` span from each tool call to its result, nested under the `Task` tool for SDK subagents. The SDK reports cost per run (`nightporter.sdk.total_cost_usd`), which is what the run log and wallet use; the per-`chat` cost on those spans is priced from the table, for display only.

**Linking.** An inbox event stores the trace context it was created in (`events.trace_parent`): the `POST /events` span, the timer that fired, or the parent run that spawned a task. The run span links to those contexts, so a backend can jump from a run to its cause. A run that resumes after an approval links to the run that asked for it. Deliveries are separate traces so a slow receiver does not hold a run's trace open.

**Langfuse mapping.** The run is an `agent` observation, model calls are `generation`s with usage and cost at the price of the model that answered ([Configuration: model prices](configuration.md#model-prices)), tools are `tool`s and the verify gate a `guardrail`. The session key becomes the Langfuse session (`langfuse.session.id`), `langfuse.trace.name` is the routine name or the event sources, `langfuse.trace.tags` lists the event sources, and `LANGFUSE_ENVIRONMENT` goes on every span.

**In the control UI**, the Runs tab of a conversation shows each run's short trace id. With `TRACE_URL_TEMPLATE` set it links to the trace.

## Metrics

Metrics are exported only when an OTLP metrics endpoint is set (`OTEL_EXPORTER_OTLP_ENDPOINT` or `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT`), every minute. Langfuse does not receive metrics. Labels are low-cardinality: never prompts, commands or session keys. In Prometheus, dots become underscores and counters get `_total`.

| Metric | Type | Unit | Labels |
| --- | --- | --- | --- |
| `gen_ai.client.token.usage` | histogram | `{token}` | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `gen_ai.token.type` |
| `gen_ai.client.operation.duration` | histogram | s | `gen_ai.operation.name`, `gen_ai.provider.name`, `gen_ai.request.model`, `error.type` |
| `nightporter.runs` | counter | `{run}` | `outcome`, `agent`, `engine` |
| `nightporter.run.duration` | histogram | s | `outcome`, `agent`, `engine` |
| `nightporter.run.cost` | counter | USD | `outcome`, `agent`, `engine` (each model call at its own model's price, summed per run) |
| `nightporter.tool.calls` | counter | `{call}` | `tool`, `outcome` |
| `nightporter.tool.duration` | histogram | s | `tool`, `outcome` |
| `nightporter.lease.lost` | counter | 1 | |
| `nightporter.brain.fallbacks` | counter | 1 | `provider` (the one that failed) |
| `nightporter.delivery.failures` | counter | 1 | `channel` |
| `nightporter.events.dead_lettered` | counter | 1 | `source` |
| `nightporter.runs.stalled` | counter | 1 | `agent` |
| `nightporter.http.rate_limited` | counter | 1 | `route` |
| `nightporter.http.funnel_refused` | counter | 1 | |
| `nightporter.inbox.events` | gauge | `{event}` | `status` (`pending`, `running`, `failed`, `dead`, `done`) |
| `nightporter.inbox.oldest_pending_age` | gauge | s | |
| `nightporter.outbox.messages` | gauge | `{message}` | `status` (`pending`, `sending`, `failed`) |
| `nightporter.approvals.pending` | gauge | `{approval}` | |
| `nightporter.timers.active` | gauge | `{timer}` | |
| `nightporter.budget.runs` | gauge | `{run}` | `kind` (`used`, `limit`) |
| `nightporter.budget.tokens` | gauge | `{token}` | `kind` (`used`, `limit`) |
| `nightporter.wallet.available` | gauge | USD | |

The gauges read SQLite at most once a second, when the exporter collects. `GET /metrics` and `nightporter metrics` keep returning the same JSON snapshot as before.

## Configuration

All settings are environment variables; the full table is in [Configuration](configuration.md#observability).

| Variable | Default | Short version |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | Base URL; `/v1/traces` and `/v1/metrics` are added. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `..._METRICS_ENDPOINT` | unset | Full per-signal URLs. |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | Headers for the OTLP endpoint only. `_FILE` accepted. |
| `OTEL_SERVICE_NAME`, `OTEL_RESOURCE_ATTRIBUTES` | `nightporter` | Resource attributes. |
| `OTEL_TRACES_SAMPLER`, `OTEL_TRACES_SAMPLER_ARG` | `parentbased_always_on` | Standard samplers. |
| `OTEL_CAPTURE_CONTENT` | `false` | Content on OTLP spans. |
| `TELEMETRY_CAPTURE_UNTRUSTED` | `false` | Also export content from untrusted sessions and tool results. |
| `TELEMETRY_REDACT_PII` | `true` | Mask e-mail, phone, card, IBAN, IP and credential-shaped text in exported content. |
| `TELEMETRY_REDACT_PATTERNS_FILE` | unset | Extra masking regexes, one per line. |
| `OTEL_SDK_DISABLED` | `false` | Everything off, Langfuse included. |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` | unset | Turn Langfuse export on. `_FILE` accepted. |
| `LANGFUSE_PROJECT_ID` | unset | Bearer auth with a `langfuse-project-id` header instead of Basic auth. |
| `LANGFUSE_BASE_URL` | `https://cloud.langfuse.com` | Langfuse URL. |
| `LANGFUSE_CAPTURE_CONTENT` | `false` | Content on Langfuse spans (`setup.sh --with-langfuse` sets it to `true`). |
| `LANGFUSE_ENVIRONMENT` | unset | Trace environment. |
| `TRACE_URL_TEMPLATE` | unset | UI link to a trace, with `{traceId}`. |

The runtime sends spans to Langfuse's OTLP endpoint (`<LANGFUSE_BASE_URL>/api/public/otel/v1/traces`) itself; it does not use the Langfuse SDK. Langfuse documents this endpoint at [langfuse.com/integrations/native/opentelemetry](https://langfuse.com/integrations/native/opentelemetry).

## Content and privacy

Spans always carry structure: span names, models, token counts, cost, durations, outcomes, tool names, policy decisions. **Content** is the text inside a run: prompts, system instructions, model replies, tool arguments and results, subagent goals and reports, and command lines. What leaves the machine depends on three settings.

| Setting | Trusted content | Untrusted content | Masking |
| --- | --- | --- | --- |
| Capture off (`LANGFUSE_CAPTURE_CONTENT=false`, `OTEL_CAPTURE_CONTENT=false`; the defaults) | Not sent | Not sent | Applies to session ids, trace names, tool names and error text, which are always sent |
| Capture on for a destination | Sent, cut to 8,000 characters | A placeholder such as `[withheld: untrusted content, 1832 chars]` | Secrets redacted, then personal data masked (`TELEMETRY_REDACT_PII`, default on) |
| Capture on and `TELEMETRY_CAPTURE_UNTRUSTED=true` | Sent | Sent | Same as above |

Capture is set per destination: `LANGFUSE_CAPTURE_CONTENT` for Langfuse and `OTEL_CAPTURE_CONTENT` for the OTLP endpoint. A destination without capture never receives content attributes, even if another one does. At startup the runtime logs one `telemetry.content` line that names each destination and whether it receives no content, trusted content only, or all content.

### What counts as untrusted

The rule follows the runtime's own [trust marks](architecture.md#trust-and-taint), so it is the same line the policy draws:

- **The whole run, once its session is untrusted.** A run started by an untrusted event (a webhook, an email, any source other than `cli`, `routine`, `timer`, `approval`, `chat` and `operator`), a run in a session already marked untrusted, and a background task from one, withhold everything they record: the input, every model call's messages and output, tool arguments and results, subagent goals and reports, command lines, the final reply and the silence reason. Injected text sits in the transcript, and model output and tool arguments can repeat it, so none of it is exported.
- **From the moment a trusted run reads untrusted content.** When a `web_fetch` result, MCP output, an untrusted browser page, an untrusted secret-use response or an untrusted approved call arrives, the session becomes untrusted, and that result and everything recorded after it in the run (including subagents) are withheld. What was recorded before it stays, because at that point it held only trusted text.
- **Untrusted results on their own.** A tool response that carries the runtime's untrusted-data wrapper (`<<<UNTRUSTED_EVENT_DATA>>>`) is withheld wherever it appears, for example in a model call's input in a session whose mark was later cleared.

Withholding keeps the structure: message roles, part types, tool names and call ids, list lengths and the length of each withheld piece. Spans with withheld content carry `nightporter.content.withheld` (`untrusted_session` or `untrusted_source`). Error text on an untrusted run's spans is withheld too, except the runtime's own fixed phrases (`exit 1`, `HTTP 502`, `the tool returned an error`, ...); `error.type` is always kept.

Trusted runs (`cli`, `chat`, routines, timers, approvals, operator events) export full content when capture is on.

### Masking

Captured text, and the few strings that are always sent, go through three steps in order:

1. **Secret redaction by value.** The secret broker replaces the value of every secret in `secrets.json` it has loaded, and a filter replaces the runtime's own secrets (model keys, `WEBHOOK_SECRET`, `APPROVAL_SECRET`, `VAULT_KEY`, the Langfuse keys, OTLP headers) with `[redacted]`.
2. **Personal-data and credential masking** (`TELEMETRY_REDACT_PII=true`, the default): e-mail addresses `[email]`; phone numbers in international (`+44 20 7946 0958`) or common national forms (`(415) 555-0132`, `415-555-0132`, `020 7946 0958`) `[phone]`; card numbers that pass the Luhn check `[card]`; IBANs that pass the mod-97 check `[iban]`; IPv4 and IPv6 addresses `[ip]`; `Authorization` headers and `Bearer` tokens, JWTs, PEM private keys, common API key formats (`sk-...`, `ghp_...`, `github_pat_...`, `xox...`, `AKIA...`, `AIza...`, `glpat-...`, `npm_...`, `ops_...`), `password=`/`token=`/`api_key=`-style assignments, and credentials in URLs (`user:pass@` and `?token=`) `[credential]` / `[api_key]` / `[jwt]` / `[private_key]`. Your own patterns from `TELEMETRY_REDACT_PATTERNS_FILE` run after these.
3. **Truncation** to 8,000 characters. Only that much text (plus a small margin) is scanned, so masking stays fast on large tool outputs.

Masking also applies, with a short keyed hash instead of a bare type, to the identifiers that are always sent: the session key (`gen_ai.conversation.id`, `langfuse.session.id`), the trace name and tags, event sources and tool names. `email:dave@example.com` becomes `email:[email:3f2a9c1d]`, which stays the same for every run, so Langfuse still groups a session's traces. The hash is keyed with `APPROVAL_SECRET`; when that is generated per start (loopback setups without it in `.env`), the hashes change on restart. A tool name the model invented is masked the same way. In metrics, a name with characters that no tool name has is counted as `unknown`.

**Masking is best-effort pattern matching, not a guarantee.** It does not find names, postal addresses, account numbers in unusual formats, or personal data in free text, and an unusual phone or card format can slip through. Known false positives: four-part version strings that look like an IPv4 address, `git@host` style addresses (masked as e-mail), and a 13 to 19 digit id that starts with 2 to 6 and happens to pass the Luhn check. Plain digit runs, dates, times, timestamps and UUIDs are left alone.

### Your own patterns

`TELEMETRY_REDACT_PATTERNS_FILE` points at a text file with one JavaScript regular expression per line. `name=regex` names the placeholder (`[name]`); without a name the placeholder is `[redacted]`. Lines starting with `#` are comments, and a pattern starting `(?i)` ignores case.

```text
# employee ids and an internal project name
employee=EMP-\d{6}
(?i)project falcon
# a pattern that starts with a lowercase word and = needs a name in front
token_assignment=token=\w+
```

Invalid lines are skipped and reported in a `telemetry.redact_pattern_invalid` log line at startup and under `telemetry.redactPatterns.errors` in `doctor`. Patterns longer than 500 characters, patterns that match the empty string, and patterns that nest quantifiers (like `(a+)+`, which can run for a very long time) are refused. A pattern is still yours to keep simple: it runs on every captured string.

### Recommended settings

| Where traces go | Settings |
| --- | --- |
| Self-hosted Langfuse on the same machine (`setup.sh --with-langfuse`) | `LANGFUSE_CAPTURE_CONTENT=true` (written by setup), `TELEMETRY_REDACT_PII=true`. Turn on `TELEMETRY_CAPTURE_UNTRUSTED` only to debug a run that read untrusted content, and turn it off again. |
| Langfuse Cloud, or any hosted OTLP backend | Leave capture off unless you need it. If you turn it on, keep `TELEMETRY_CAPTURE_UNTRUSTED=false` and `TELEMETRY_REDACT_PII=true`, add patterns for your own identifiers, and check the provider's data retention and region. |
| A metrics or tracing backend you only use for latency and errors | Capture off. |

### Keys and logs

- **Keys stay out of reach.** `LANGFUSE_*` keys and `OTEL_EXPORTER_OTLP_HEADERS` (and their `_FILE` forms) are never passed to sandboxed commands, the Claude Agent SDK or MCP servers. OTLP headers go only to the OTLP endpoint, and Langfuse keys only to Langfuse. `telemetry status` and `doctor` show header names and the auth mode, never values.
- Endpoint URLs must be `http(s)` without credentials in them.
- **Logs** (stdout and stderr, on this machine) never contain prompts, replies or tool output. They can contain session keys (`worker.session_failed`), provider and connector error messages (`brain.fallback`, `agentmail.poll_failed`), and ids such as an ignored email's message id (`agentmail.sender_ignored`). The values of secrets the agent uses, from [`secrets.json`](configuration.md) and the like, are replaced by `[secret:<name>]`. Personal data is not masked; treat the logs like the database.

## Logs

`serve` writes one JSON object per line, information to stdout and warnings and errors to stderr. Each starts with `time` (UTC), `level` (`info`, `warn` or `error`) and `type`:

```json
{"time":"2026-12-24T01:49:35.101Z","level":"info","type":"run.finished","sessionKey":"demo","events":[1],"sources":["cli"],"agent":"main","outcome":"notified","ms":812,"tokensIn":950,"tokensOut":40,"costUsd":0.004}
```

| Installation | Where they are | How long |
| --- | --- | --- |
| Linux and WSL, `nightporter service` | The journal: `nightporter service logs [-f] [-n 500]` | journald's own limits |
| macOS, `nightporter service` | `~/.nightporter/logs/service.log`, same command | 20 MB, and one older part |
| systemd system unit | `journalctl -u nightporter` | journald's own limits |
| Docker | `docker compose logs agent` | 20 MB, and two older parts |

Lines to look for first:

| `type` | What it says |
| --- | --- |
| `runtime.listening`, `runtime.stopping`, `runtime.stopped` | A start, with the version, and an orderly stop. A new start without `runtime.stopped` before it was a crash, a kill or a power cut. |
| `process.failed`, `process.uncaught_exception` | Why the agent could not start, or ended. |
| `run.finished`, `run.failed` | One line for each model run, with what it used. A failed run is tried again. |
| `event.dead` | Work the agent gave up on. You also get a message. |
| `delivery.failed`, `delivery.uncertain` | A message to you that did not arrive, or may not have. |
| `backup.done`, `backup.failed`, `update.check_failed` | Backups, and looking for a new release. |

What the agent did and who allowed it is not in these logs but in the database, where no line can be changed unnoticed: see the [audit log](operations.md#audit-log) and [tool calls](operations.md#tool-calls-and-suspicious-activity).

## Readiness: `GET /ready`

`GET /ready` answers 200 with `{"ok": true, "checks": {...}}` when the process can do its work, and 503 with the same shape when it cannot. It needs no authentication and applies the same `Host` and `Origin` checks as `/health`. The body holds no secrets or paths.

| Check | Fails when |
| --- | --- |
| `database` | `SELECT 1` against SQLite fails. |
| `worker` | The worker has not renewed its inbox lease within 30 seconds, or the lease row has expired. Also reports `lease: held`. |
| `scheduler` | No scheduler tick for 15 seconds. |
| `dispatcher` | No dispatcher loop for 60 seconds. With no delivery receiver configured it reports idle and passes. |
| `stop` | Never: it reports `stopped: true` while the STOP file exists, since pausing is an operator decision. |

A lost connection to Discord or AgentMail does not count, because a restart would not bring it back. The control UI and `nightporter doctor` report it.

The loop checks apply under `nightporter serve`. Use `/health` for liveness (restart when it fails) and `/ready` for readiness and container health checks.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| `telemetry test` says `enabled: false` | No endpoint and no Langfuse keys are set, or `OTEL_SDK_DISABLED=true`. |
| Log line `telemetry.export_failed` with `ECONNREFUSED` | Wrong host or port. Inside Compose, use service names (`http://otel-lgtm:4318`, `http://langfuse-web:3000`), not `localhost`. |
| `status: 404` from the OTLP endpoint | The URL path. The base variable gets `/v1/traces` added; the per-signal variables are used as given. A gRPC port (4317) does not speak HTTP. |
| `status: 401` or `403` from Langfuse | Keys from another project or region. Cloud EU is `https://cloud.langfuse.com`, US is `https://us.cloud.langfuse.com`. With `LANGFUSE_PROJECT_ID` set, the id must match the secret key's project. |
| Langfuse shows traces late or not at all on an older self-hosted version | Upgrade Langfuse: traces are sent with the v4 ingestion header. |
| Spans arrive but no input or output | The destination's capture setting is off (`OTEL_CAPTURE_CONTENT` and `LANGFUSE_CAPTURE_CONTENT` default to false). |
| `[withheld: untrusted content, N chars]` in content | The run's session read untrusted content, or the event came from an untrusted source. See [What counts as untrusted](#what-counts-as-untrusted). |
| `[email]`, `[phone]`, `[card]` or `[credential]` in content | Personal-data masking (`TELEMETRY_REDACT_PII`). |
| `[redacted]` in content | A secret value appeared in the text; that is intended. |
| No metrics | Metrics need `OTEL_EXPORTER_OTLP_ENDPOINT` or `..._METRICS_ENDPOINT`; Langfuse alone exports traces only. The first export happens after a minute. |
| The last spans before a restart are missing | Shutdown flushes for up to 5 seconds. A `SIGKILL` loses whatever was still queued. |
| `/ready` returns 503 with `worker: not started` | The process is not running `serve`, or another process holds the inbox lease. |
