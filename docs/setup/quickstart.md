# Quick start with one command

[`scripts/setup.sh`](../../scripts/setup.sh) installs the agent with Docker Compose: it writes a `.env` with generated secrets and your model choice, pulls the published image (or builds it with `--build`), starts the stack and waits until the agent reports ready. It keeps the hardening described in [Docker](docker.md): a non-root user, a read-only root filesystem, every capability dropped, and the control UI published on `127.0.0.1` only.

## Requirements

- Docker Engine or Docker Desktop, with the Compose plugin **2.24.0 or later** (`docker compose version`). Older Compose versions do not understand the optional `env_file` entry in `compose.yaml`.
- Your user can run `docker` (member of the `docker` group, rootless Docker, or Docker Desktop).
- `curl` (or `wget`) for the clone-free install, and to wait for the agent.
- Free loopback ports: 8787 for the agent, 3000 for Grafana, 3100 for Langfuse (only the ones you enable).
- Linux (amd64 or arm64) or macOS. On Windows, WSL 2 with Docker Desktop: see [Windows](windows.md#with-docker-instead).

## Install

Without cloning the repository:

```bash
curl -fsSL https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/setup.sh | bash
```

Read the script first if you prefer: download it, look at it, then run it with `bash setup.sh`. Pass options after `bash -s --`:

```bash
curl -fsSL https://raw.githubusercontent.com/dipjyotimetia/nightporter/main/scripts/setup.sh | bash -s -- --with-observability
```

From a clone:

```bash
git clone https://github.com/dipjyotimetia/nightporter.git
cd nightporter
./scripts/setup.sh
```

In a terminal it asks which model provider to use and reads the API key without echoing it. Run it without a terminal, or with `--yes`, and it takes the key from `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY` in the environment, or falls back to the offline mock model. For example, in automation:

```bash
export ANTHROPIC_API_KEY=...      # never put keys on the command line
./scripts/setup.sh --yes --provider anthropic --with-observability
```

Interactive installation offers password setup after the service becomes ready. Open <http://localhost:8787/ui> and sign in. If you skip setup or use `--yes`, run `docker compose exec agent bun dist/cli.js auth setup` in the install directory when ready. See [CLI login and password recovery](../operations.md#operator-login).

## Options

| Option | What it does |
| --- | --- |
| `--provider NAME` | `anthropic`, `openai`, `gemini`, or `mock` (offline demo, no key). Sets `BRAIN` and stores the key in `.env`. |
| `--with-observability` | Adds the `observability` profile: one `otel-lgtm` container with Grafana, Tempo, Prometheus and Loki, and points the agent's OpenTelemetry at it. Grafana on <http://localhost:3000>. |
| `--with-langfuse` | Adds [`compose.langfuse.yaml`](../../compose.langfuse.yaml): self-hosted Langfuse (6 containers) with a project, API keys and a login created on first start. UI on <http://localhost:3100>. |
| `--with-sandbox` | Adds [`compose.sandbox.yaml`](../../compose.sandbox.yaml) so `run_command` runs in bubblewrap. Read [Command sandbox](docker.md#command-sandbox) first. |
| `--without-observability`, `--without-langfuse`, `--without-sandbox` | Turns an option from an earlier run off again. |
| `--no-browser` | Uses the image without Chromium (`-nobrowser` tags; `INSTALL_BROWSER=false` when building). No `browser_*` tools. |
| `--build` | Builds the image from source instead of pulling it. |
| `--image REF` | Runs this image instead of `ghcr.io/dipjyotimetia/nightporter:latest`. |
| `--port PORT` | Host port for the control UI (default 8787). Also adds the port to `ALLOWED_HOSTS`. |
| `--dir DIR` | Install directory. Default: the clone the script is in; otherwise `$NIGHTPORTER_HOME` or `~/nightporter`. |
| `--no-start` | Writes the files and `.env` and checks them with `docker compose config`, but starts nothing. |
| `--yes`, `-y` | Never asks. |
| `--show-secret` | Prints the operator secret and generated passwords at the end. By default they stay in `.env`. |
| `update [--skip-backup]` | Backs up, refreshes the compose files (outside a clone), pulls the image and restarts. Returns to the previous version when the new one does not start. |
| `backup [--out FILE] [--passphrase-file FILE]` | Saves a verified backup on this machine. See [Back up](#back-up). |
| `uninstall [--purge]` | Removes the containers. Asks before deleting the data volumes; `--purge` deletes them without asking. |

Environment variables: `NIGHTPORTER_REF` (Git ref the files are downloaded from, default `main`), `NIGHTPORTER_REPO`, `NIGHTPORTER_HOME`, `NIGHTPORTER_IMAGE`, `NIGHTPORTER_WAIT_SECONDS` (default 180), `GRAFANA_PORT`, `LANGFUSE_PORT`, `LANGFUSE_INIT_USER_EMAIL`, `NO_COLOR`.

## What it creates

In the install directory:

- `compose.yaml`, `compose.sandbox.yaml`, `compose.langfuse.yaml`, `deploy/` (Grafana dashboard, Tailscale serve config), `.env.example` and `scripts/setup.sh`. In a clone these are the repository's own files; otherwise they are downloaded from `NIGHTPORTER_REF`. A re-run keeps files that exist; `update` replaces them and saves a `.bak.<time>` copy of any that changed.
- `.env`, mode 0600, with:
  - `APPROVAL_SECRET` (64 hex characters; for API clients and dashboard access until password setup) and `WEBHOOK_SECRET`;
  - `BRAIN` and the provider's API key;
  - `COMPOSE_FILE` and `COMPOSE_PROFILES`, so plain `docker compose ...` in this directory uses the same files and profiles;
  - `NIGHTPORTER_IMAGE` when it is not the default image, and `NIGHTPORTER_BUILD_CONTEXT` outside a clone;
  - with observability: `GRAFANA_ADMIN_PASSWORD`, `OTEL_EXPORTER_OTLP_ENDPOINT=http://otel-lgtm:4318` and `TRACE_URL_TEMPLATE` (a Grafana Explore link);
  - with Langfuse: `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, the login (`LANGFUSE_INIT_USER_EMAIL`, `LANGFUSE_INIT_USER_PASSWORD`) and the secrets of its databases.

Re-running the script never replaces a value that is already set, so secrets survive. It only adds what is missing and updates the file and profile lists for the options you pass. Before it changes an existing `.env` it saves `.env.bak.<time>` next to it (mode 0600).

The agent's data (SQLite, memory, workspace) lives in the `agent-data` Docker volume, not in the install directory. Compose also passes `.env` to the agent container; the Grafana and Langfuse secrets in it are blanked for the agent in `compose.yaml`.

## Which image it runs

By default the published `ghcr.io/dipjyotimetia/nightporter:latest` (or `latest-nobrowser`). The script saves an image in `NIGHTPORTER_IMAGE` only after it is on the machine, so a failed pull never changes the saved image or the running stack.

| Situation | What the script does |
| --- | --- |
| `latest` cannot be pulled (no release yet, or the registry is offline) | In a terminal it offers: retry, the copy already on this machine, the development channel (`edge`), a source build, or stop. Without a terminal, or with `--yes`, it uses a local copy of the same tag if there is one and otherwise stops with an error. It never switches to `edge` or builds on its own. |
| An explicit `--image` (a version such as `:0.1.0`, a digest or `edge`) cannot be pulled | Reports the reference and the error, then stops. The previous `NIGHTPORTER_IMAGE` and the running containers stay as they were. |
| `--build` | Builds `nightporter:local` and records `NIGHTPORTER_BUILD_REVISION` (the source commit, with `-dirty` for local changes) and `INSTALL_BROWSER` in `.env`. Outside a clone the build uses the GitHub repository at `NIGHTPORTER_REF`, which needs Git access from the Docker daemon. |
| The saved image is `edge` | Keeps following `edge` and prints the command that moves to stable releases (`update --image ghcr.io/dipjyotimetia/nightporter:latest`). |

The files the script downloads (compose files and the script itself) match the image: the `v0.1.0` tag for a versioned `--image` such as `:0.1.0`, the newest release for `latest`, and `main` for anything else or when there is no release. `NIGHTPORTER_REF` overrides that. On later `update` runs outside a clone after a local build, the script switches back to the published image once it can be pulled. See [Published image](docker.md#published-image).

## Day to day

Run these in the install directory:

```bash
docker compose exec agent bun dist/cli.js doctor           # check the setup
docker compose exec agent bun dist/cli.js telemetry test   # send a test trace to Grafana and/or Langfuse
docker compose exec agent bun dist/cli.js approval list
docker compose logs -f agent
docker compose stop                                         # docker compose up -d starts it again
./scripts/setup.sh update                                   # backup, new image, undo if it does not start
./scripts/setup.sh uninstall                                # asks before deleting data
```

## Update

`./scripts/setup.sh update` makes a verified backup in the data volume, pulls the image, restarts and waits until the agent is ready. If it is not, the previous image and compose files are put back and started, and the command fails with the log. If the backup fails, nothing is changed; `--skip-backup` goes on without one. To update every night, add it to your crontab (`crontab -e`):

```cron
0 4 * * * $HOME/nightporter/scripts/setup.sh update --yes >> $HOME/nightporter/update.log 2>&1
```

Without the script there is no backup or way back. Use the pull-only form, so Compose never falls back to a source build:

```bash
docker compose pull agent && docker compose up -d --no-build
docker compose down              # keep the data
docker compose down --volumes    # delete the data too
```

Shell variables override `.env` for Compose interpolation. The script ignores them for the keys it finds in `.env`, but a plain `docker compose` does not: if you export `PORT` or `COMPOSE_FILE` in your shell, unset them before running Compose here.

## Back up

```bash
openssl rand -base64 32 > ~/.nightporter-backup-pass && chmod 600 ~/.nightporter-backup-pass   # once; keep a copy elsewhere
./scripts/setup.sh backup --passphrase-file ~/.nightporter-backup-pass
```

This saves an encrypted, verified archive of the database, memory, your operator files and the vault key to `backups/` in the install directory. Copy it off the machine. The agent also makes a [backup every day](../backup-and-restore.md#daily-backups) inside the data volume, and `update` makes one first. An image that changed the database schema refuses to open the existing one. Restoring, scheduling and what is left out are in [Backup, restore and schema versions](../backup-and-restore.md).

## See what it is doing

- **Grafana** (`--with-observability`): sign in as `admin` with `GRAFANA_ADMIN_PASSWORD` from `.env`. The home dashboard, *Nightporter*, shows runs, tool calls, tokens, cost, queue depth and recent traces. Explore → Tempo shows each run as a trace.
- **Langfuse** (`--with-langfuse`): sign in with `LANGFUSE_INIT_USER_EMAIL` and `LANGFUSE_INIT_USER_PASSWORD`. The *nightporter* project receives every run with its model calls and tool calls.
- The control UI links each run to its trace through `TRACE_URL_TEMPLATE`. With Langfuse on, it links to Langfuse; otherwise to Grafana.

What is traced and what content is captured is described in [Observability](../observability.md).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Docker Compose X is too old` | Install a current Compose plugin (`docker-compose-plugin` from Docker's repository, or Docker Desktop). |
| `permission denied` talking to the daemon | `sudo usermod -aG docker $USER`, then log out and in; or use rootless Docker. |
| `Port 8787 is already in use` | `--port 8790`. For Grafana or Langfuse: `GRAFANA_PORT=3005 ./scripts/setup.sh`, `LANGFUSE_PORT=3105 ./scripts/setup.sh`. |
| `denied` when pulling `ghcr.io/...` | No release published yet, or the package is still private. The script offers `edge` or a source build, or stops without a terminal: choose with `--image` or `--build`. |
| Build fails at `apt-get` or `playwright install` | The build needs network access to Debian mirrors and Playwright's CDN. Use `--no-browser` to skip Chromium, or pull the published image. |
| The agent does not become ready | The script prints the last log lines. `docker compose logs agent` shows the rest; `docker compose exec agent bun dist/cli.js doctor` checks the configuration. A model key that is set but wrong shows up here. |
| `otel-lgtm: set GRAFANA_ADMIN_PASSWORD` in its logs | The observability profile is on without a password in `.env`. Re-run the script with `--with-observability`. |
| Grafana rejects the password | Grafana stores the admin password when it first creates its volume. If you changed `GRAFANA_ADMIN_PASSWORD` later, sign in with the old one and change it in Grafana, or start over: `docker compose stop otel-lgtm && docker compose rm -f otel-lgtm && docker volume rm nightporter_otel-lgtm-data` (deletes the stored telemetry). |
| Langfuse login fails or the project is missing | The init variables only apply to an empty database. If Langfuse ran before with other values, remove its volumes (`docker compose down --volumes` deletes all data) or sign in with the old login. |
| Nothing shows up in Grafana or Langfuse | `docker compose exec agent bun dist/cli.js telemetry test` reports what each destination accepted. See [Observability](../observability.md). |
| `bubblewrap cannot start` with `--with-sandbox` | See [Command sandbox](docker.md#command-sandbox); on Ubuntu 23.10 and later allow unprivileged user namespaces. |
