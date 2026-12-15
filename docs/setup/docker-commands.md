# Docker command sandbox

Use this mode for a native Linux agent on a dedicated worker when you need a reproducible offline toolchain. Each native `run_command`, including approved replays, and each subagent verification gets a fresh container. `SANDBOX=auto` never selects Docker.

**Trust boundary.** The runtime needs the local Docker CLI and permission to control the daemon at `/var/run/docker.sock`. With rootful Docker that is effectively host administrator access for the runtime and its trusted extensions. Keep the default bubblewrap service on a shared host. Never mount the Docker socket into the agent's Compose service. For untrusted tenants use separate disposable VMs. See [Docker daemon security](https://docs.docker.com/engine/security/) and [bind mounts](https://docs.docker.com/engine/storage/bind-mounts/).

## Try it on a dedicated Linux worker

Run as a non-root user with a nonzero primary group. Use a recent local Docker Engine with recursive bind controls and cgroup limits. Use an empty, dedicated workspace on the same filesystem namespace as the daemon. Avoid systemd PrivateTmp paths for the workspace. Do not put credentials, sockets, hard links to private files or deployment configuration there.

```sh
bun install --frozen-lockfile
bun run build
docker pull alpine:3.22
export SANDBOX_DOCKER_IMAGE="$(docker image inspect alpine:3.22 --format '{{index .RepoDigests 0}}')"
export ENGINE=native SANDBOX=docker SANDBOX_NETWORK=false
export DATA_DIR="$PWD/data" WORKSPACE_DIR="$PWD/workspace"
BRAIN=mock bun run start doctor
```

Check that the probe reports a successful Docker command. Persist the resulting image reference and settings in the service environment. The CLI ignores user contexts and proxy configuration. An image must already exist locally. Use a trusted Alpine-based image containing `/bin/busybox timeout`, `/bin/sh`, `id` and your build tools. Avoid image volumes, secrets and network-dependent install steps. Stock Alpine does not include Git or Bun. Build dependencies into your image before deploying it.

## Execution contract

- The host uid and primary gid run with all capabilities dropped, no new privileges, Docker's default security profiles, a read-only root, a 64 MiB temporary filesystem and no external networking. Each invocation requests one CPU, 512 MiB memory with no additional swap and 128 processes. Check actual cgroup enforcement on your host.
- Relative working directories map to `/workspace`. The workspace is writable and persistent. Use relative paths in commands. Extra file read roots are available only through host file tools. Docker rejects workspaces that overlap protected paths. Disk usage in the workspace needs a host quota.
- Commands receive no brokered secrets. Use catalog-approved HTTPS operations. The SDK engine and network opt-in are rejected at configuration time. Browser and MCP execution remain separate.
- Startup, `once` and `doctor` run a probe. A missing daemon, incompatible image or failed probe stops execution. There is no host shell fallback. Timeouts and cancellation kill the client and request forced removal by unique name. Docker auto-removal and a BusyBox timeout provide additional cleanup. After daemon failure or a hard crash, inspect `docker ps -a --filter label=always-on-agents.sandbox=true` and confirm ownership before removing abandoned jobs.
- To roll back, stop the worker, check for abandoned jobs, restore `SANDBOX=bwrap`, run `doctor` and restart. No database migration is needed.

Run the live test on an idle test daemon with `docker pull alpine:3.22` followed by `TEST_DOCKER_SANDBOX=1 AOA_TEST_CANARY=private bun test tests/docker-sandbox.test.ts`. It checks for leftover running containers with the sandbox label.
