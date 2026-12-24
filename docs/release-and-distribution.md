# Release and distribution

Every release is one Docker image per browser option and one standalone executable per supported operating system and CPU. Each starts the same agent, SQLite store and control UI, without a checkout, a Bun installation or a frontend build. [The releases](https://github.com/dipjyotimetia/nightporter/releases) list what changed in each one.

- [How to install a release](#how-to-install-a-release)
- [Publish a release](#publish-a-release)
- [Build and publishing flow](#build-and-publishing-flow)
- [Artifact names and channels](#artifact-names-and-channels)
- [Run the published image](#run-the-published-image)
- [Verify a download](#verify-a-download)
- [What a release is tested for](#what-a-release-is-tested-for)
- [Upgrade and recovery](#upgrade-and-recovery)
- [Still open](#still-open)

## How to install a release

| Audience | Distribution | How |
| --- | --- | --- |
| Personal machines | Standalone executable | [`scripts/install.sh`](../scripts/install.sh) on Linux and macOS, [`scripts/install.ps1`](../scripts/install.ps1) on Windows (into WSL 2). See [Standalone executable](operations.md#standalone-executable). |
| Servers and NAS devices | Docker image with Chromium, or the smaller one without | [`scripts/setup.sh`](../scripts/setup.sh) with Compose ([quick start](setup/quickstart.md)), or [plain `docker run`](#docker-without-a-checkout). |
| With Grafana, Langfuse or Tailscale | The Compose files of the same version | `setup.sh` with the matching option ([Docker](setup/docker.md)). |
| Under its own system account | Source checkout | [Linux with systemd](setup/linux-systemd.md). |

## Publish a release

*Actions > New release > Run workflow* ([`new-release.yml`](../.github/workflows/new-release.yml)). You choose patch, minor or major; the rest is automatic:

1. [`scripts/release.ts`](../scripts/release.ts) works out the version from the newest stable tag. The first release takes the version in `package.json`. The notes are your summary and the pull requests merged since. It stops when nothing changed, or when the database format changed and people could not update.
2. The Release run of the newest commit on `main` must have passed.
3. The version goes into `package.json` in a commit on `main`, with an annotated tag `vX.Y.Z` that carries the notes. Both are pushed together or not at all.
4. The [Release workflow](../.github/workflows/release.yml) starts for the tag: it builds, tests and publishes the images and executables, then downloads them as a stranger would and checks them. Only then does it mark the release as *latest* and move the `latest` image, so nobody is offered a release that failed.

| When | Do |
| --- | --- |
| A job of the tag's Release run failed for a passing reason | *Re-run failed jobs* on that run. A full re-run is refused once the images are published. |
| It failed because of the code | Fix it on `main` and start *New release* again with *patch*. The unused tag stays; it was never offered to anyone. |
| A published release is bad | Fix it and publish a patch. Installations go back with `nightporter update --rollback`. To stop offering it meanwhile, mark the release before it as *latest* on GitHub. |
| You want to try a version first | Tick *Release candidate*. It gets `X.Y.Z-rc.N`, moves no alias and is not offered. Run the workflow again without it to release the same commit. |

`main` must accept the workflow's version commit. If you protect `main`, let GitHub Actions bypass the rule.

## Build and publishing flow

```mermaid
flowchart TD
    Tag["Git tag vX.Y.Z"] --> Check["Validate version, commit and CI checks"]
    Check --> Docker["Build images for Linux AMD64 and ARM64<br/>with and without Chromium"]
    Check --> Native["Compile executables with the UI embedded<br/>Linux and macOS, Intel and ARM"]
    Docker --> Test["Start and test every candidate"]
    Native --> Test
    Test --> Verify["Checksums, SBOMs and attestations"]
    Verify --> GHCR["Tag the tested image digests with the version"]
    Verify --> Release["Publish the GitHub Release"]
    GHCR --> Public["Download everything anonymously and check it"]
    Release --> Public
    Public --> Stable["Mark as latest, move the latest image"]
```

What was tested is what is published: the images are promoted by digest and the executables are the same files, without a second build. A push to `main` runs the same workflow without a release: it moves the `edge` images once every check has passed.

## Artifact names and channels

The Docker repository is `ghcr.io/dipjyotimetia/nightporter`.

| Source | Full | Without a browser | Purpose |
| --- | --- | --- | --- |
| Stable tag `vX.Y.Z` | `X.Y.Z` | `X.Y.Z-nobrowser` | A fixed release. Never overwritten. |
| Newest stable release | `X.Y`, `latest` | `X.Y-nobrowser`, `latest-nobrowser` | Move only after the release has passed its public check. |
| `main` | `edge` | `edge-nobrowser` | The latest development build. |
| Commit | `sha-<short>`, for a tag `sha-<short>-X.Y.Z` | the same with `-nobrowser` | Trace a build to its source. |

A GitHub Release holds `SHA256SUMS` and:

| Platform | Executable |
| --- | --- |
| Linux x86-64 (glibc) | `nightporter-X.Y.Z-linux-amd64` |
| Linux ARM64 (glibc) | `nightporter-X.Y.Z-linux-arm64` |
| macOS Intel | `nightporter-X.Y.Z-darwin-amd64` |
| macOS Apple Silicon | `nightporter-X.Y.Z-darwin-arm64` |

An executable is about 180 to 200 MB. Windows uses the Linux one [in WSL 2](setup/windows.md). Alpine and other musl systems are not supported; use the image. Chromium is not bundled: see [Optional programs](operations.md#optional-programs). `bun run build:native` makes the same executable from a checkout, and `bun run smoke:native <executable>` checks it.

## Run the published image

### Docker without a checkout

Use Docker, a POSIX shell, OpenSSL and curl with `--retry-all-errors` support. The following commands use `latest-nobrowser`, the newest release without Chromium, for an offline demo. For a repeatable deployment, use a version such as `X.Y.Z-nobrowser`, or record the pulled digest and use the digest reference in place of the tag.

Create a private environment file once. Keep it outside source control. The subshell refuses to overwrite an existing file. On subsequent starts, reuse the file and skip this block.

```sh
(
  set -eu
  umask 077
  mkdir -p "$HOME/.nightporter"
  set -C
  approval=$(openssl rand -hex 32)
  webhook=$(openssl rand -hex 32)
  printf 'APPROVAL_SECRET=%s\nWEBHOOK_SECRET=%s\nBRAIN=mock\n' \
    "$approval" "$webhook" > "$HOME/.nightporter/docker.env"
)
```

Start one container. The named volume holds both data and workspace. The loopback port binding is required for `DOCKER_LOOPBACK=true`. Keep the Docker socket out of the container.

```sh
image=ghcr.io/dipjyotimetia/nightporter:latest-nobrowser
docker pull "$image"
docker image inspect --format '{{index .RepoDigests 0}}' "$image"
docker run -d --name nightporter \
  --restart unless-stopped --init \
  --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --tmpfs /tmp:size=512m,mode=1777 \
  --tmpfs /home/nightporter:size=64m,uid=10001,gid=10001,mode=0700 \
  --shm-size 1g --pids-limit 512 --memory 4g \
  -p 127.0.0.1:8787:8787 \
  -v nightporter-data:/var/lib/nightporter \
  --env-file "$HOME/.nightporter/docker.env" \
  -e DOCKER_LOOPBACK=true "$image"
```

Wait for readiness, check that the dashboard references built assets, then create the operator password on first use.

```sh
curl -fsS --retry 15 --retry-delay 2 --retry-all-errors http://127.0.0.1:8787/ready
curl -fsS http://127.0.0.1:8787/ui | grep -q '/ui/assets/'
docker exec -it nightporter bun dist/cli.js auth setup
docker exec nightporter bun dist/cli.js doctor
```

Open [the dashboard](http://localhost:8787/ui) and sign in. Use at least 15 characters for the password. For later sessions use `docker stop nightporter` and `docker start nightporter`. A restart preserves the original environment. Recreate the container with the same volume to apply a changed environment file or image.

- **Real model.** Replace `BRAIN=mock` in the private file with `BRAIN=anthropic`, `BRAIN=openai`, `BRAIN=gemini` or `BRAIN=openrouter` and supply the matching `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY` or `OPENROUTER_API_KEY`. [Configuration](configuration.md) also describes mounted secret files.
- **Browser tools.** Select `ghcr.io/dipjyotimetia/nightporter:latest` before pulling and starting. The full image includes Chromium and its system libraries.
- **Command execution.** Expect approval prompts when bubblewrap cannot create namespaces. See the [Docker sandbox guide](setup/docker.md#command-sandbox) before changing container permissions.
- **Troubleshooting.** If `/health` succeeds but `/ready` fails, inspect `doctor` and the container health status. If the dashboard shows build instructions, verify the asset path and image revision.

### Compose with optional services

Use Docker Compose 2.24 or later for the guided installer. Review [the script](../scripts/setup.sh) before running it. From a checkout, use the following command for the browser-free demo.

```sh
./scripts/setup.sh --provider mock --image ghcr.io/dipjyotimetia/nightporter:latest-nobrowser
```

For installation without a checkout, follow the [quick start](setup/quickstart.md). Keep Tailscale, Grafana, Langfuse and the extra sandbox configuration opt-in. The core runtime needs no separate database or telemetry service.

## Verify a download

`install.sh` and `nightporter update` check the checksum for you. By hand, download the executable and `SHA256SUMS` into an empty directory. On macOS use `shasum -a 256` when `sha256sum` is missing.

```sh
version=X.Y.Z
asset=nightporter-$version-linux-arm64
grep -F "  $asset" SHA256SUMS | sha256sum -c -
gh attestation verify "$asset" --repo dipjyotimetia/nightporter
gh attestation verify "oci://ghcr.io/dipjyotimetia/nightporter:$version" --repo dipjyotimetia/nightporter
```

Stop when one of them fails. The attestation names the commit it was built from; the release notes list the same commit and the image digests.

## What a release is tested for

| Gate | Pass condition |
| --- | --- |
| Source | Everything in [CI](development.md#ci), for the exact commit. |
| Images | [`scripts/image-smoke.sh`](../scripts/image-smoke.sh) on AMD64 and ARM64: a hardened start, the built dashboard, sign-in, a mock interaction, and a new container on the same volume that keeps the data. |
| Executables | [`scripts/native-smoke.ts`](../scripts/native-smoke.ts) on a machine of each kind, from an empty directory without Bun or Node.js: version and commit, first run, repeated `init`, dashboard and its files, sign-in, a mock interaction, a clean stop and a restart from another directory. |
| Public | After publishing: anonymous pull and download, checksums and attestations. |

A container killed with `docker rm -f` leaves its worker lease held. A replacement started at once waits up to 30 seconds for it to run out, and `/ready` answers 503 until then. A normal stop releases it.

## Upgrade and recovery

`nightporter update` and `setup.sh update` do steps 1 to 3 and 5 below for you. A release that raises the schema version needs a way to move existing data, since `update` refuses it otherwise ([Change the schema](development.md#change-the-schema)). The installer and `update` read the latest GitHub Release.

1. **Record the current installation.** Keep the working executable or image digest, matching Compose files, data paths and schema version from `nightporter db status`. For Docker, use `docker exec nightporter bun dist/cli.js db status`.
2. **Back up before upgrading.** Follow [backup and restore](backup-and-restore.md). Use an encrypted backup to include the vault key and `--include-workspace` when workspace recovery is required. Keep a separate protected copy of the environment and backup passphrase. The archive excludes environment secrets and operator sessions.
3. **Stage the replacement.** Verify the new artifact before stopping the old service. Stop the old writer, preserve the named volume or native directories and start one replacement instance. Never run two workers against the same database.
4. **Validate before resuming work.** Check schema integrity, readiness, dashboard login, stored events, pending approvals, timers and queued deliveries. Confirm the reported version and keep the old artifact until verification succeeds.
5. **Roll back safely.** Stop the replacement. Restart the previous artifact against the preserved state. A build refuses a database with another schema version, so if the schema changed, keep the previous `DATA_DIR` or its backup for the previous artifact. Account for work created after the backup. A restore starts paused. Review pending deliveries and timers before `nightporter resume`.

## Still open

- The macOS executables are not signed or notarized by Apple. See [macOS](setup/macos.md) for what that means after a download with a browser.
- There is no Homebrew formula.
- The release checks run the executable with the mock model and without optional programs. Playwright with `BROWSER_EXECUTABLE`, 1Password, MCP servers over stdio, the Claude Agent SDK and telemetry are tested from source, not in the executable.
