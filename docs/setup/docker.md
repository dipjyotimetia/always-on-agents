# Run it in Docker

To run individual commands in disposable containers from a native Linux service, see [Docker command sandbox](docker-commands.md). Keep the Docker socket out of Compose.

Docker gives the agent an isolated container that sees only the image, its data volume and folders you mount. For full host administration (systemd, packages, your home), run it natively under [systemd](linux-systemd.md) instead.

[`compose.yaml`](../../compose.yaml) builds the image from the [`Dockerfile`](../../Dockerfile) (Bun, bubblewrap, git and a headless Chromium matched to Playwright) and runs it as an unprivileged user (uid 10001) with a read-only root filesystem, every capability dropped, `no-new-privileges`, and its data and workspace in the `agent-data` volume.

## Start

```bash
cp .env.example .env     # set APPROVAL_SECRET (24+ characters), WEBHOOK_SECRET and a model key
docker compose up -d --build
docker compose exec agent bun dist/cli.js doctor
docker compose exec agent bun dist/cli.js approval list
```

The control UI is on `http://127.0.0.1:8787/ui` (loopback only). Inside the container the runtime listens on all interfaces, which is why both secrets are required; Compose refuses to start without them. If you publish a different host port with `PORT`, add `localhost:<port>` to `ALLOWED_HOSTS`.

Run any other CLI command the same way: `docker compose exec agent bun dist/cli.js <command>`. See the [CLI reference](../operations.md#cli-reference).

## The image

- Built in three stages: production dependencies, a type-check and compile stage, and a slim runtime.
- `DATA_DIR=/var/lib/always-on-agents/data`, `WORKSPACE_DIR=/var/lib/always-on-agents/workspace`, `HOST=0.0.0.0` and `PORT=8787` are fixed by Compose and override the same names in `.env`.
- A health check polls `/health` every 30 seconds.
- Build without the browser with `INSTALL_BROWSER=false docker compose build`. This also sets `BROWSER=false`.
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
TS_HOSTNAME=always-on-agents              # optional, this is the default
TAILSCALE_USERS=you@example.com
TAILSCALE_SERVE_SOCKET=/run/always-on-agents/ui.sock
```

The two containers share that socket's folder (the `agent-run` volume) and tailscaled's LocalAPI socket (the `tailscale-sock` volume). The agent creates the serve socket with mode 0000, so only tailscaled (root in its container) can connect, which keeps identity headers trustworthy as on a native install. See [Tailscale](tailscale.md) for the trust rules. Also set `TAILSCALE_HOSTNAME=auto` (or the full MagicDNS name) so the tailnet name passes the `Host` check; `doctor` warns when it is missing.

## 1Password

Put the service account token in a file readable by uid 10001 and point Compose at it:

```bash
chgrp 10001 op-token && chmod 0440 op-token
echo 'OP_TOKEN_FILE=./op-token' >> .env
```

Compose mounts it as a secret at `/run/secrets/op_service_account_token` and sets `OP_SERVICE_ACCOUNT_TOKEN_FILE` to that path; the runtime reads it once at startup. Without `OP_TOKEN_FILE` the secret is empty and 1Password stays off.

Commands run in the bubblewrap sandbox never see `/run`, but without the sandbox an approved command runs as the same user and could read the file, so review command approvals with that in mind or use `compose.sandbox.yaml`. See [1Password](1password.md) for the rest of the setup.
