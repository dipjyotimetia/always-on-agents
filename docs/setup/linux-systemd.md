# Run it on Linux with systemd

> For a personal machine there is a shorter way: the [standalone executable](../operations.md#standalone-executable) with `always-on service install` runs the agent as you, needs no root or checkout, and updates itself. Use this page when the agent should have its own system account.

Run the agent natively when you want it to work with your machine: read your projects, inspect system state, and run commands in a sandbox. For an isolated setup that sees only what you mount, use [Docker](docker.md) instead.

Host access is safe only with the agent separated from its own runtime data. Run the service as a dedicated user, give it a workspace it may write to, and install [bubblewrap](https://github.com/containers/bubblewrap) so commands run in a sandbox.

## Requirements

- Linux with systemd.
- [Bun](https://bun.sh) 1.4.5 or later.
- bubblewrap, git (for checkpoints) and ripgrep.
- socat, if you use `ENGINE=claude-agent-sdk`: the SDK's sandbox needs it next to bubblewrap.
- An API key for Anthropic, OpenAI or Gemini.

## Install

```bash
sudo apt install bubblewrap socat git ripgrep  # or dnf / pacman
sudo useradd --system --create-home --home-dir /var/lib/always-on-agents aoa
sudo install -d -o aoa -g aoa -m 700 /var/lib/always-on-agents/{data,workspace}
sudo git clone https://github.com/dipjyotimetia/always-on-agents /opt/always-on-agents
cd /opt/always-on-agents && sudo bun install --frozen-lockfile && sudo bun run build
sudo install -d -m 750 -g aoa /etc/always-on-agents
sudo install -m 600 deploy/env.example /etc/always-on-agents/env   # then fill in keys
sudo install -m 644 deploy/always-on-agents.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now always-on-agents
sudo sh -c 'set -a; . /etc/always-on-agents/env; exec sudo -E -u aoa "$(command -v bun)" dist/cli.js doctor'
```

Point `ExecStart` in the unit at your `bun` binary if it is not `/usr/local/bin/bun`.

## The env file

[`deploy/env.example`](../../deploy/env.example) is a starting point for `/etc/always-on-agents/env`. At minimum, set:

- `DATA_DIR=/var/lib/always-on-agents/data` and `WORKSPACE_DIR=/var/lib/always-on-agents/workspace`;
- `BRAIN` and the matching API key;
- `WEBHOOK_SECRET` and `APPROVAL_SECRET` (use at least 24 random characters for the approval secret);
- `SANDBOX=bwrap`, so the service refuses to start if the sandbox cannot run;
- `TZ`, so cron routines fire in your time zone.

To let the agent read your projects, add them to `FS_READ_ROOTS` (colon- or comma-separated, never including `DATA_DIR`). To let it change one, clone it into the workspace. Every variable is described in [Configuration](../configuration.md).

## What the unit does

[`deploy/always-on-agents.service`](../../deploy/always-on-agents.service) runs `bun dist/cli.js serve` as `aoa` from `/opt/always-on-agents`, reading `/etc/always-on-agents/env`. It restarts on failure and applies:

- `ProtectSystem=strict` with `ReadWritePaths=/var/lib/always-on-agents`, so the service can write only its data and workspace;
- `ProtectHome=read-only`, `PrivateTmp`, `PrivateDevices`, `NoNewPrivileges` and an empty capability set; the agent user never needs `sudo`;
- kernel module, clock, hostname and control group protections, a native-only system call architecture, and limits of 4 GB memory and 512 tasks;
- `RestrictNamespaces=no`, because bubblewrap needs to create namespaces, and no `ProtectKernelTunables` or `ProtectKernelLogs`, because with either bubblewrap cannot mount `/proc` and the service refuses to start;
- `RuntimeDirectory=always-on-agents` (`/run/always-on-agents`, mode 0700), which holds the private socket for `tailscale serve`.

The unit orders itself after `tailscaled.service` but does not require it.

## The command sandbox

With bubblewrap, every `run_command` runs in a fresh sandbox where only system folders (read-only), your `FS_READ_ROOTS` (read-only) and the workspace (writable) exist. Home, `/run`, `/var`, `DATA_DIR` and credential folders are absent, the network is unshared unless `SANDBOX_NETWORK=true`, and the environment is scrubbed of everything but a short allowlist (no API keys).

`doctor` reports the sandbox mode and runs a probe command to check that the runtime database is hidden inside it. Look for `✓ Sandbox  bwrap, and it hides your data` in its output.

Sockets under `/run` (systemd, D-Bus, Docker) are never mounted, so `systemctl` and `docker` do not work inside the sandbox. To let a sysadmin agent read logs, add them to `FS_READ_ROOTS`, for example `FS_READ_ROOTS=/var/log`; for systemd or Docker control, use an MCP server or a proxied request.

Without bubblewrap, commands are not isolated, so every `run_command` (and SDK `Bash`) requires approval. Install bubblewrap before relying on allow rules.

## Optional pieces

- **Browser:** install Chromium for the service user as described in [Browser control](../tools-and-agents.md#browser-control).
- **Control UI from your other devices:** [Tailscale](tailscale.md).
- **Secrets:** [1Password](1password.md), using the unit's `LoadCredential=` line.
- **Chat and email:** [Discord](discord.md), [AgentMail](email.md).

## Upgrading

```bash
cd /opt/always-on-agents
sudo git pull && sudo bun install --frozen-lockfile && sudo bun run build
sudo systemctl restart always-on-agents
```

The agent keeps a [backup from the last day](../backup-and-restore.md#daily-backups); make a fresh one first if you want the newest state. `always-on update` does not apply to a checkout. To go back, check out the previous commit and build again.

The SQLite database in `DATA_DIR` opens in place unless the new build changed the schema; then it refuses to start. See [Backup, restore and schema versions](../backup-and-restore.md#schema-versions).
