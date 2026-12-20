# Docker command executor

With `ENGINE=native` and `SANDBOX=docker`, the agent sends jobs to a separate Linux service over a group-restricted Unix socket. The executor alone needs access to the Docker daemon. Existing direct Docker installations must install the executor before upgrading. Auto mode still selects bubblewrap when available.

## Install on a dedicated Linux host

Start with the [native service](linux-systemd.md) and a root-owned build in `/opt/always-on-agents`. The agent account must have no Docker group membership, socket ACL, Docker credentials or alternate daemon endpoint. Only the executor account should have daemon access. Treat that account as a host administrator. See [Docker daemon security](https://docs.docker.com/engine/security/).

Use a recent Docker Engine, a preloaded BusyBox-compatible image, and a separate group for the job socket. Example commands for a new installation follow. Adjust the Bun path in the unit if necessary.

```sh
sudo groupadd --system aoa-jobs
sudo useradd --system --gid aoa-jobs --no-create-home --shell /usr/sbin/nologin aoa-executor
sudo docker pull alpine:3.22
sudo install -m 644 deploy/aoa-executor.service /etc/systemd/system/
sudo install -D -m 644 deploy/aoa-executor.conf /etc/systemd/system/always-on-agents.service.d/executor.conf
```

Set the following in the agent environment. The executor has its own configuration and never needs the agent environment file.

```ini
ENGINE=native
SANDBOX=docker
SANDBOX_NETWORK=false
EXECUTOR_SOCKET=/run/aoa-executor/command.sock
SANDBOX_DOCKER_IMAGE=alpine:3.22
```

For production, pin the same approved image digest in the agent environment and in a root-owned `/etc/aoa-executor/image` containing only `SANDBOX_DOCKER_IMAGE=...`. The executor chooses the image and checks the client's expected image before running a job. Use an image with `/bin/busybox timeout`, `/bin/sh`, `id` and the required build tools. Avoid image volumes and credentials. The stock image lacks Git and Bun.

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now aoa-executor
sudo systemctl restart always-on-agents
sudo systemctl status aoa-executor always-on-agents
sudo -u aoa test ! -w /run/docker.sock
```

The drop-in grants socket group access only to the agent service. For an interactive `doctor` or `once` use the same supplementary group and agent environment. Startup checks a real job and fails if the executor, image or daemon is unavailable. There is no local shell fallback. To roll back, set `SANDBOX=bwrap`, remove the executor drop-in, reload systemd, restart the agent and stop the unused executor.

## Execution contract

- The service accepts a command, relative working directory, bounded snapshot and requested timeout and output caps. It rejects extra fields, host paths, links and special files. The only writable bind mount is a private job copy under `/var/lib/aoa-executor`. No Docker socket, agent directory or brokered secret is mounted. Use a dedicated filesystem with a quota for executor jobs.
- At most two jobs run together. Each gets up to 120 seconds, 1 MiB per output stream, one CPU, 512 MiB memory, 128 processes and a 64 MiB temporary filesystem. Containers run without external networking, capabilities or privilege escalation under the executor's non-root UID and primary GID.
- A successful command returns an updated snapshot. Failure, timeout, cancellation, invalid output or a changed base prevents publication. See [workspace limits](../tools-and-agents.md#workspace-snapshots). Docker auto-removal, an in-container timeout and cancellation cleanup limit abandoned jobs. After a hard crash, inspect containers with label `always-on-agents.sandbox=true` and stale job directories before cleanup.
- The socket grants the ability to submit commands. Keep its group private. MCP processes under the agent account remain trusted. This split does not provide a multi-tenant boundary.

For a live integration test on an idle development daemon, preload Alpine and run `TEST_DOCKER_SANDBOX=1 bun test tests/docker-sandbox.test.ts`. The test starts a temporary executor with a private socket.
