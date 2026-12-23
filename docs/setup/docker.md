# Run it in Docker

To run individual commands in disposable containers from a native Linux service, see [Docker command sandbox](docker-commands.md). Keep the Docker socket out of Compose.

For Docker Sandboxes, gVisor, Kubernetes and networks behind a proxy, see [Run it inside a sandbox](sandboxes.md).

Docker gives the agent an isolated container that sees only the image, its data volume and folders you mount. For full host administration (systemd, packages, your home), run it natively under [systemd](linux-systemd.md) instead.

[`compose.yaml`](../../compose.yaml) runs the published image (or builds it from the [`Dockerfile`](../../Dockerfile): Bun, bubblewrap, socat, git, ripgrep and a headless Chromium matched to Playwright) as an unprivileged user (uid 10001) with a read-only root filesystem, every capability dropped, `no-new-privileges`, and its data and workspace in the `agent-data` volume.

## Start

The quickest way is [`scripts/setup.sh`](../../scripts/setup.sh), which writes `.env` with generated secrets, starts the stack and waits until it is ready. See [Quick start](quickstart.md).

By hand:

```bash
cp .env.example .env     # set APPROVAL_SECRET (24+ characters), WEBHOOK_SECRET and a model key
docker compose up -d     # pulls ghcr.io/dipjyotimetia/nightporter:latest
docker compose exec agent bun dist/cli.js doctor
docker compose exec agent bun dist/cli.js approval list
```

Compose 2.24.0 or later is needed.

The control UI is on `http://127.0.0.1:8787/ui` (loopback only). Inside the container the runtime listens on all interfaces, which is why both secrets are required; Compose refuses to start without them. `PORT` publishes it on another host port.

Run any other CLI command the same way: `docker compose exec agent bun dist/cli.js <command>`. See the [CLI reference](../operations.md#cli-reference).

## Published image

[`.github/workflows/release.yml`](../../.github/workflows/release.yml) builds the Dockerfile for `linux/amd64` and `linux/arm64` and pushes it to `ghcr.io/dipjyotimetia/nightporter`:

| Tag | Built from |
| --- | --- |
| `X.Y.Z` | a `vX.Y.Z` Git tag, after the image and native tests pass. Never overwritten. |
| `X.Y`, `latest` | moved to `X.Y.Z` only after the published release is verified anonymously, and only when it is the newest release (in that minor) |
| `edge` | every push to `main`, after its tests pass |
| `sha-<commit>`, `sha-<commit>-X.Y.Z` | every build of `main`, and of a `vX.Y.Z` tag (the tested candidate) |
| the same tags with `-nobrowser` (`latest-nobrowser`, `edge-nobrowser`, ...) | `INSTALL_BROWSER=false`: no Chromium, no `browser_*` tools, a much smaller image |

Each image carries OCI labels (source, version, license), an SBOM and a build provenance attestation; check one with `gh attestation verify oci://ghcr.io/dipjyotimetia/nightporter:latest --repo dipjyotimetia/nightporter`. The version and source revision are also in the container as `NIGHTPORTER_VERSION` and `NIGHTPORTER_COMMIT`, and `docker exec <container> bun dist/cli.js version` prints both.

`compose.yaml` uses `${NIGHTPORTER_IMAGE:-ghcr.io/dipjyotimetia/nightporter:latest}`. Pin a version with `NIGHTPORTER_IMAGE=ghcr.io/dipjyotimetia/nightporter:1.2.3` in `.env`.

**One-time step for the repository owner.** GHCR creates the package as private on the first push. Make it public once under the repository's *Packages* → *nightporter* → *Package settings* → *Change visibility*, or nobody else can pull it. Until a first `v*` release exists there is no `latest` tag; `setup.sh` then asks whether to use `edge` or build (and stops without a terminal). See [Which image it runs](quickstart.md#which-image-it-runs).

## Build from source

```bash
docker compose up -d --build                         # build from this checkout and start
INSTALL_BROWSER=false docker compose build           # without Chromium; also sets BROWSER=false
```

When both `image:` and `build:` are set, Compose pulls the image if it is missing and builds it only if the pull fails, and `--build` always builds. A local build is tagged with the `NIGHTPORTER_IMAGE` name, so set `NIGHTPORTER_IMAGE=nightporter:local` in `.env` before building to keep it apart from the published tag (`setup.sh --build` does this). `NIGHTPORTER_BUILD_CONTEXT` sets where the source is: `.` (default), another checkout, or a Git URL such as `https://github.com/dipjyotimetia/nightporter.git#main`.

The build needs network access to npm, Debian's mirrors and Playwright's download CDN, and takes several minutes with Chromium.

## The image

- Built in three stages: production dependencies, a type-check and compile stage, and a slim runtime.
- `DATA_DIR=/var/lib/nightporter/data`, `WORKSPACE_DIR=/var/lib/nightporter/workspace`, `HOST=0.0.0.0` and `PORT=8787` are fixed by Compose and override the same names in `.env`.
- The health check polls `/ready` every 30 seconds after a 60 second start period. `/ready` answers 503 while the runtime cannot do work; `/health` stays a plain liveness check.
- `/tmp` and the user's home are small tmpfs mounts; shared memory is 1 GB for Chromium; memory is capped at 4 GB and processes at 512.

## Secrets from files

Secrets such as `ANTHROPIC_API_KEY`, `DISCORD_BOT_TOKEN` and `AGENTMAIL_API_KEY` can also come from files: set `NAME_FILE=/run/secrets/<name>` and mount the file as a Compose secret. The full list of variables that support this is in [Configuration](../configuration.md#conventions).

## Command sandbox

bubblewrap needs to create user, PID and network namespaces and mount a fresh `/proc`. Docker's default seccomp and AppArmor profiles and its masked `/proc` paths forbid that, so by default `doctor` reports that bubblewrap cannot create a sandbox, and every `run_command` waits for your approval. The container itself is still the boundary: the agent sees only the image, its volume and folders you mount.

To sandbox each command as well, add [`compose.sandbox.yaml`](../../compose.sandbox.yaml):

```bash
docker compose -f compose.yaml -f compose.sandbox.yaml up -d
```

It sets `SANDBOX=bwrap` (the runtime refuses to start if the sandbox still cannot run) and lifts the default seccomp, AppArmor and `/proc` masking for this container only. Capabilities stay dropped and `no-new-privileges` stays on, but the container gets a wider kernel syscall surface; that is the trade-off for allow rules on commands.

On Ubuntu 23.10 and later hosts, unprivileged user namespaces are also restricted by AppArmor:

```bash
sudo sysctl kernel.apparmor_restrict_unprivileged_userns=0    # persist it in /etc/sysctl.d/
```

CI checks this mode on every pull request.

## Host access

The agent cannot touch the host beyond what you mount. To let it read your projects, mount them read-only in `compose.yaml` and list them in `FS_READ_ROOTS`, for example `~/projects:/mnt/projects:ro` with `FS_READ_ROOTS=/mnt/projects`.

## Browser

Chromium runs headless inside the container without its own sandbox, as Playwright does by default; the container and the browser's host checks are its boundaries. Its profile lives in the data volume.

## Tailscale sidecar

```bash
docker compose --profile tailscale up -d
```

This adds a `tailscale/tailscale` sidecar that serves the UI on `https://<TS_HOSTNAME>.<tailnet>.ts.net` through the agent's private Unix socket, using [`deploy/docker/tailscale-serve.json`](../../deploy/docker/tailscale-serve.json). Set these in `.env`:

```bash
TS_AUTHKEY=tskey-auth-...
TS_HOSTNAME=nightporter              # optional, this is the default
TAILSCALE_USERS=you@example.com
TAILSCALE_SERVE_SOCKET=/run/nightporter/ui.sock
```

The two containers share that socket's folder (the `agent-run` volume) and tailscaled's LocalAPI socket (the `tailscale-sock` volume). The agent creates the serve socket with mode 0000, so only tailscaled (root in its container) can connect, which keeps identity headers trustworthy as on a native install. See [Tailscale](tailscale.md) for the trust rules. Also set `TAILSCALE_HOSTNAME=auto` (or the full MagicDNS name) so the tailnet name passes the `Host` check; `doctor` warns when it is missing.

To receive webhooks from services on the internet as well, set `TS_SERVE_FILE=tailscale-serve-funnel.json`; see [Webhooks from other services](webhooks.md#let-services-on-the-internet-reach-it).

## 1Password

Put the service account token in a file readable by uid 10001 and point Compose at it:

```bash
chgrp 10001 op-token && chmod 0440 op-token
echo 'OP_TOKEN_FILE=./op-token' >> .env
```

Compose mounts it as a secret at `/run/secrets/op_service_account_token` and sets `OP_SERVICE_ACCOUNT_TOKEN_FILE` to that path; the runtime reads it once at startup. Without `OP_TOKEN_FILE` the secret is empty and 1Password stays off.

Commands run in the bubblewrap sandbox never see `/run`, but without the sandbox an approved command runs as the same user and could read the file, so review command approvals with that in mind or use `compose.sandbox.yaml`. See [1Password](1password.md) for the rest of the setup.

## Observability

```bash
docker compose --profile observability up -d     # or: setup.sh --with-observability
```

The `observability` profile adds one [`grafana/otel-lgtm`](https://github.com/grafana/docker-otel-lgtm) container (pinned to `0.44.0`): an OpenTelemetry Collector, Tempo for traces, Prometheus for metrics, Loki for logs and Grafana, meant for development and small installs. Set these in `.env`:

```bash
COMPOSE_PROFILES=observability
OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-lgtm:4318
GRAFANA_ADMIN_PASSWORD=<12+ random characters>
# optional: link runs in the control UI to Grafana (setup.sh writes the full URL)
# TRACE_URL_TEMPLATE=http://localhost:3000/explore?...{traceId}...
```

- Grafana is on <http://localhost:3000> (`GRAFANA_PORT` to change it), loopback only. Sign in as `admin` with `GRAFANA_ADMIN_PASSWORD`. The image's default `admin`/`admin` login and anonymous Admin access are turned off, and the container refuses to start without a password. Grafana stores the password when it first creates its volume; changing the variable later has no effect.
- The OTLP ports (4317, 4318) are not published; the agent reaches them on the Compose network. To send telemetry from the host too, add `"127.0.0.1:4318:4318"` to the service's ports in a `compose.override.yaml` and list it in `COMPOSE_FILE`.
- Data lives in the `otel-lgtm-data` volume.
- [`deploy/grafana/dashboards/nightporter.json`](../../deploy/grafana/dashboards/nightporter.json) is provisioned as the home dashboard: runs by outcome, agent and engine, run and model latency, tokens, estimated cost, tool calls, inbox, outbox and approval queues, daily budget, incidents and recent traces. OTLP metric names reach Prometheus with dots turned into underscores and unit suffixes added (`nightporter.runs` → `nightporter_runs_total`, `nightporter.run.duration` → `nightporter_run_duration_seconds_bucket`); the panels match names loosely, but adjust a query if a panel stays empty after a newer runtime renames a metric.
- The agent sends to otel-lgtm only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. If you turn the profile off by hand, remove that line too, or the exporter keeps failing quietly.

To use another backend (Grafana Cloud, Honeycomb, Jaeger, your own collector), leave the profile off and point `OTEL_EXPORTER_OTLP_ENDPOINT` at it. What the runtime emits, and what content it captures, is in [Observability](../observability.md).

## Langfuse

```bash
docker compose -f compose.yaml -f compose.langfuse.yaml up -d    # or: setup.sh --with-langfuse
```

[`compose.langfuse.yaml`](../../compose.langfuse.yaml) runs a self-hosted [Langfuse](https://langfuse.com) v4 next to the agent: `langfuse-web`, `langfuse-worker`, Postgres, ClickHouse, Redis and MinIO, adapted from Langfuse's own `docker-compose.yml` (MIT) with pinned versions. Plan for about 4 CPU cores, 8 GB of free memory and 1 GB of images; Langfuse recommends 16 GiB for a dedicated VM.

- Only the web UI is published, on <http://localhost:3100> (`LANGFUSE_PORT`), loopback only. Postgres, ClickHouse, Redis and MinIO are on an internal network that the agent cannot reach and that has no route out. Sign-up is off.
- Every secret is a required variable: Compose refuses to start until `.env` has `LANGFUSE_POSTGRES_PASSWORD`, `LANGFUSE_CLICKHOUSE_PASSWORD`, `LANGFUSE_REDIS_PASSWORD`, `LANGFUSE_MINIO_PASSWORD`, `LANGFUSE_SALT`, `LANGFUSE_ENCRYPTION_KEY` (64 hex characters), `LANGFUSE_NEXTAUTH_SECRET`, `LANGFUSE_PUBLIC_KEY` (`pk-lf-...`), `LANGFUSE_SECRET_KEY` (`sk-lf-...`), `LANGFUSE_INIT_USER_EMAIL` and `LANGFUSE_INIT_USER_PASSWORD`. `setup.sh --with-langfuse` generates all of them.
- On first start Langfuse creates the organization and project `nightporter`, the API keys above, and the login (`LANGFUSE_INIT_USER_EMAIL` / `LANGFUSE_INIT_USER_PASSWORD`). These only apply to an empty database.
- The overlay points the agent at `http://langfuse-web:3000` with the same keys and sets `TRACE_URL_TEMPLATE` to `http://localhost:3100/project/nightporter/traces/{traceId}`, so the control UI links each run to Langfuse.
- `setup.sh --with-langfuse` writes `LANGFUSE_CAPTURE_CONTENT=true` to `.env` when it is not set, so prompts and tool output show in this local Langfuse (the runtime default is off). Content of untrusted runs (webhook and email events, web pages, MCP output) is still withheld unless `TELEMETRY_CAPTURE_UNTRUSTED=true`, and personal data is masked. Set `LANGFUSE_CAPTURE_CONTENT=false` to keep content out; setup leaves an existing value alone. See [Content and privacy](../observability.md#content-and-privacy).
- MinIO is not published, so media uploads from outside the Compose network do not work. The agent sends spans only, so nothing here needs them.
- Langfuse's own usage telemetry is off (`LANGFUSE_TELEMETRY_ENABLED=true` turns it on). Data lives in the `langfuse-*` volumes.

Langfuse and the observability profile can run together: traces go to both, metrics only to otel-lgtm. To use Langfuse Cloud instead, skip the overlay and set `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `LANGFUSE_BASE_URL` in `.env`; content then stays off unless you set `LANGFUSE_CAPTURE_CONTENT=true`. See [Observability](../observability.md#content-and-privacy).

## Back up

The root filesystem is read-only and the data is in the `agent-data` volume, so stream a backup to the host while the agent runs:

```bash
./scripts/setup.sh backup --passphrase-file ~/.nightporter-backup-pass   # saves backups/nightporter-<time>.npbak (0600) and verifies it
# or
umask 077
BACKUP_PASSPHRASE="$(cat ~/.nightporter-backup-pass)" \
  docker compose exec -T -e BACKUP_PASSPHRASE agent bun dist/cli.js backup --out - > nightporter.npbak
```

To restore, stop the agent and run the restore in a one-off container on the same volume; it starts paused:

```bash
docker compose stop agent
BACKUP_PASSPHRASE="$(cat ~/.nightporter-backup-pass)" docker compose run --rm -T -e BACKUP_PASSPHRASE agent restore - --force < nightporter.npbak
docker compose up -d agent
docker compose exec agent bun dist/cli.js resume   # after checking approvals and the outbox
```

An image opens only a database with its own schema version and refuses any other. See [Backup, restore and schema versions](../backup-and-restore.md).

## Secrets in `.env`

`.env` is plain text (mode 0600), because Compose reads it. Provider keys entered on the [Models screen](../control-ui.md#models) are [stored encrypted](../configuration.md#stored-secrets) in the data volume instead, so you can leave them out of `.env`.

Compose passes `.env` to the agent container as well as using it for interpolation, so the Tailscale auth key and the Grafana and Langfuse secrets are in that file too. `compose.yaml` sets them to empty strings for the agent, so the agent process never sees them; the Langfuse API keys are the agent's own and stay. Keep `.env` at mode 0600.

