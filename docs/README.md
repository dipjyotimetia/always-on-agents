# Documentation

Everything about Nightporter, on [GitHub](https://github.com/dipjyotimetia/nightporter/tree/main/docs) and on the [website](https://dipjyotimetia.github.io/nightporter/docs/). New here? Start with the [project README](../README.md) or the [quick start](setup/quickstart.md).

## Understand it

- [Architecture](architecture.md): how the runtime works, where each part runs, the module map, the event lifecycle, engines, and the trust and taint model.
- [Security model and limits](security.md): the boundaries, what the agent cannot reach, and known limits.
- [Architecture review](architecture-review.md): what earlier reviews found, what was done about it and what is still open.

## Set it up

- [Quick start](setup/quickstart.md): one command (`scripts/setup.sh`) that installs and starts it with Docker Compose, with optional Grafana and Langfuse.
- [macOS](setup/macos.md): the standalone executable on a Mac, and what is different there.
- [Windows](setup/windows.md): one command that installs it into WSL 2 and keeps it running.
- [Linux with systemd](setup/linux-systemd.md): native install as a dedicated user with the bubblewrap sandbox.
- [Docker](setup/docker.md): the published image, Compose, the sandbox override, the Tailscale sidecar, and the observability and Langfuse add-ons.
- [Docker for commands](setup/docker-commands.md): a separate service that runs each of the agent's commands in a throwaway container.
- [Run it inside a sandbox](setup/sandboxes.md): Docker Sandboxes, gVisor, Kubernetes and proxy-only networks, and what happens to the command sandbox in each.
- [Remote access](setup/remote-access.md): run it on a laptop or homelab box and reach it safely from anywhere, with Tailscale, Discord or a webhook tunnel.
- [Tailscale](setup/tailscale.md): reach the control UI from your devices with your tailnet identity.
- [Webhooks from other services](setup/webhooks.md): events from GitHub, GitLab, Stripe, Slack, Linear, Sentry and others.
- [1Password](setup/1password.md): let the agent use secrets without seeing them.
- [Discord](setup/discord.md): chat, notifications and approval buttons.
- [Email with AgentMail](setup/email.md): an inbox for the agent, with approved replies.
- [X (Twitter)](setup/x.md): hear about new posts from accounts you choose or your home timeline.

## Use it

- [Configuration](configuration.md): every environment variable, the `DATA_DIR` layout, `policy.json`, `mcp.json`, agents and skills.
- [Operating the service](operations.md): the CLI, HTTP endpoints, approvals, routines, delivery and the control UI.
- [Control UI, screen by screen](control-ui.md): every screen with a picture, and what stays in the terminal.
- [Tools, agents and skills](tools-and-agents.md): what the agent can do, the browser, MCP, custom agents, memory and checkpoints.
- [Plugins](plugins.md): turn on what watches outside services for the agent, add Agent Plugins, and write your own.
- [Supported standards](standards.md): which parts of MCP, Agent Skills and Agent Plugins work.
- [Observability](observability.md): OpenTelemetry traces and metrics, Langfuse, what content is captured, and the bundled Grafana and Langfuse stacks.
- [Backup, restore and schema versions](backup-and-restore.md): what a backup holds, encryption and the vault key, scheduling, the restore procedure, and going back after an upgrade.

## Change it

- [Development](development.md): layout, scripts, typing and lint rules, tests, extending the runtime, CI.
- [Evals](evals.md): score the agent with a real model, and what the runtime prevents when a model has been taken over.
- [Release and distribution](release-and-distribution.md): publish a release, what is in one, how it is tested, and how to verify and upgrade it.
- [Control UI design](control-ui-design.md): why the UI is built the way it is, and the rules for its look.
