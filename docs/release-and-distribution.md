# Release and distribution plan

**Proposed milestone — v0.1.0.** Ship one Docker image per browser option and one standalone executable per supported operating system and architecture. Both should start the same agent, SQLite store and control dashboard without a checkout, Bun installation or frontend build. Keep Compose for installations with optional services.

**Recommendation.** Make Docker the first documented path for servers and NAS devices. Use a native executable for personal machines and system services where the agent needs access to host files. Keep the Bun runtime and TypeScript codebase. The compilation experiment below shows that the core service already runs as an executable.

- [Publish a release](#publish-a-release)
- [Implementation status](#implementation-status)
- [What works today](#what-works-today)
- [Run the published image](#run-the-published-image)
- [Reproduce the binary experiment](#reproduce-the-binary-experiment)
- [Release design](#release-design)
- [Implementation plan](#implementation-plan)
- [Release checks and publication](#release-checks-and-publication)
- [Upgrade and recovery](#upgrade-and-recovery)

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

## Implementation status

Updated 20 December 2026. The P0 items and most of P1 are implemented. What has been executed:

| Check | Where it ran | Result |
| --- | --- | --- |
| `bun scripts/native-smoke.ts` (33 checks: version, first run, repeat init, password, dashboard and assets, 404, sign-in, mock interaction, graceful shutdown, restart from another directory) | macOS ARM64, local | Passed |
| `scripts/image-smoke.sh` browser-free variant | Linux ARM64 (Docker Desktop), local build | Passed |
| `tests/setup-script.test.ts` (fake `docker`: missing alias, offline cache, explicit version and digest, failed update, edge, `--build`) | macOS, local | Passed |
| ShellCheck on `setup.sh` and `image-smoke.sh`, actionlint on the release workflow | local | Passed |
| Release workflow end to end, Linux and Intel macOS executables, full image, anonymous verification | GitHub Actions | Passed on `main`. The publishing jobs have not run yet: they need the first release |

Still open: optional integrations in the executable (Playwright with `BROWSER_EXECUTABLE`, 1Password, MCP subprocesses, Claude Agent SDK, telemetry), macOS signing and notarization (release notes document the quarantine step), image size measurements, the systemd guide, and all of P2.

Found during implementation: a container killed with `docker rm -f` leaves its worker lease held. A replacement started at once waits up to 30 seconds for it to run out, and `/ready` answers 503 until then. The documented upgrade stops the old container gracefully, which releases the lease.

## What works today

The table below is the review snapshot that motivated this plan.

Review snapshot from 20 December 2026 at commit `f3543c4`. Registry contents and measured sizes can change. The commands in the next two sections describe current behavior. The release design and checklist describe proposed work.

| Capability | Status | Evidence |
| --- | --- | --- |
| Public Docker images | Available | Anonymous GHCR manifest checks found `edge` and `edge-nobrowser` for Linux AMD64 and ARM64. |
| Browser-free runtime | Tested on Linux ARM64 | The `edge-nobrowser` image occupied 865 MB locally. Its revision matched the checkout. With a read-only root, all capabilities dropped and the mock provider, `/ready` returned 200 and `/ui` referenced compiled assets. |
| Stable Docker default | Missing | GHCR returned `manifest unknown` for `latest`, the [Compose](../compose.yaml) default. No Git tags or GitHub Releases were present. |
| Image publishing | Partial | The [release workflow](../.github/workflows/release.yml) builds two variants, requests SBOM and provenance, and creates attestations. It runs independently of [CI](../.github/workflows/ci.yml). The review did not verify the attestations. |
| Installer | Available with Compose | [setup.sh](../scripts/setup.sh#L682-L702) can persist `edge` after a failed `latest` pull. A requested pin with no cached copy can fall through to a source build. |
| Executable | Prototype | A 147 MB macOS ARM64 executable ran outside the checkout. CLI help, health and readiness passed with the mock provider and browser disabled. |
| Dashboard in executable | External files required | The executable served build instructions at `/ui` until `UI_DIR` pointed at built assets. Both responses returned HTTP 200. |
| Native releases | Missing | No workflow builds, tests or publishes downloadable executables. |

The full browser image, Linux native executables, Intel macOS, live model providers and optional integrations were outside the smoke test. Manifest availability alone establishes which platforms were published.

## Run the published image

### Docker without a checkout

Use Docker, a POSIX shell, OpenSSL and curl with `--retry-all-errors` support. The following commands use the moving `edge-nobrowser` tag for the offline demo. The tag includes the dashboard. For a repeatable deployment, record the pulled digest and use the digest reference in place of the tag.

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
image=ghcr.io/dipjyotimetia/nightporter:edge-nobrowser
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

- **Real model.** Replace `BRAIN=mock` in the private file with `BRAIN=openai`, `BRAIN=anthropic` or `BRAIN=gemini` and supply the matching `OPENAI_API_KEY`, `ANTHROPIC_API_KEY` or `GEMINI_API_KEY`. [Configuration](configuration.md) also describes mounted secret files.
- **Browser tools.** Select `ghcr.io/dipjyotimetia/nightporter:edge` before pulling and starting. The full image includes Chromium and its system libraries.
- **Command execution.** Expect approval prompts when bubblewrap cannot create namespaces. See the [Docker sandbox guide](setup/docker.md#command-sandbox) before changing container permissions.
- **Troubleshooting.** For a missing `latest` tag, select a published tag explicitly. If `/health` succeeds but `/ready` fails, inspect `doctor` and the container health status. If the dashboard shows build instructions, verify the asset path and image revision.

### Compose with optional services

Use Docker Compose 2.24 or later for the guided installer. Review [the script](../scripts/setup.sh) before running it. From a checkout, use the following command for the browser-free demo.

```sh
./scripts/setup.sh --provider mock --image ghcr.io/dipjyotimetia/nightporter:edge-nobrowser
```

For installation without a checkout, follow the [quick start](setup/quickstart.md). Keep Tailscale, Grafana, Langfuse and the extra sandbox configuration opt-in. The core runtime needs no separate database or telemetry service.

## Reproduce the binary experiment

The release build is now `bun run build:native` (UI embedded, version and commit stamped), checked with `bun run smoke:native <executable>`. It embeds bytecode for a faster start. See [Development](development.md#scripts). The original experiment, without embedding, follows.

From a disposable checkout with the pinned Bun version, build the UI and compile the CLI. Use an empty working directory and a minimal environment to catch accidental dependencies on local files or installed runtimes.

```sh
bun install --frozen-lockfile
bun run build:ui
ui_dir="$PWD/dist/ui"
demo=$(mktemp -d)
bun build src/cli.ts --compile --outfile "$demo/nightporter"
cd "$demo"
./nightporter --help
env -i HOME="$PWD" PATH=/usr/bin:/bin BRAIN=mock BROWSER=false PORT=28788 \
  ./nightporter serve
```

From a second terminal, request `/health`, `/ready` and `/ui` on `http://127.0.0.1:28788`. Stop the first process with Ctrl+C. In the original shell, repeat with the external UI directory.

```sh
env -i HOME="$PWD" PATH=/usr/bin:/bin BRAIN=mock BROWSER=false PORT=28788 \
  UI_DIR="$ui_dir" ./nightporter serve
```

The [static handler](../src/http/ui/static.ts) locates `index.html` and lists assets on disk. Without them it returns a fallback page. The second run should reference `/ui/assets/`. [Version detection](../src/core/version.ts) also reads a relative `package.json` when a version has not been stamped. `scripts/build-native.ts` removes both assumptions: it registers the UI bundle and the build version before the CLI loads.

## Release design

### How users should install v0.1.0

| Audience | Distribution | First run |
| --- | --- | --- |
| Servers and NAS | GHCR image with Chromium or smaller browser-free image | Use the Docker command above with `:0.1.0` or `:0.1.0-nobrowser`. |
| Personal machines and native services | Verified GitHub Release executable | Put the executable on `PATH` as `nightporter`, then initialize and serve. |
| Multi-service installations | Matching version of the Compose files and setup script | Select optional profiles with setup, then use `docker compose up -d`. |

Native commands (implemented; see [Standalone executable](operations.md#standalone-executable)):

```sh
nightporter init
nightporter serve
```

For an interactive first launch, `nightporter` should offer the same setup and then start the service. A configured installation should start directly. A non-interactive service must never block on a prompt. Report missing settings and the command to fix them.

### Build and publishing flow

```mermaid
flowchart TD
    Tag["Git tag v0.1.0"] --> Check["Validate version, commit and CI checks"]
    Check --> UI["Build and verify dashboard"]
    UI --> Docker["Build Linux images for AMD64 and ARM64"]
    UI --> Native["Compile executables with embedded UI"]
    Docker --> Full["Full image with Chromium"]
    Docker --> Slim["Browser-free image"]
    Native --> Linux["Linux AMD64 and ARM64"]
    Native --> Mac["macOS Intel and Apple Silicon"]
    Full --> Test["Test all release candidates"]
    Slim --> Test
    Linux --> Test
    Mac --> Test
    Test --> Verify["Generate checksums, SBOMs and attestations"]
    Verify --> GHCR["Publish versioned GHCR images"]
    Verify --> Release["Publish GitHub Release assets"]
    GHCR --> Public["Verify public downloads and revisions"]
    Release --> Public
    Public --> Stable["Promote stable Docker aliases"]
    Release -. later .-> Packages["Homebrew and installer"]
    Linux --> Windows["Windows, in WSL 2"]
```

### Artifact names and channel policy

The Docker repository is `ghcr.io/dipjyotimetia/nightporter`. Use the same tag scheme for each variant.

| Source | Full | Browser-free | Purpose |
| --- | --- | --- | --- |
| Main branch | `edge` | `edge-nobrowser` | Latest development build |
| Commit | `sha-<short>`, for a tag `sha-<short>-0.1.0` | the same with `-nobrowser` | Trace a build to source. Use a digest for exact deployment. |
| Stable tag `v0.1.0` | `0.1.0` | `0.1.0-nobrowser` | Fixed release. Never overwrite a published version. |
| Stable aliases | `0.1`, `latest` | `0.1-nobrowser`, `latest-nobrowser` | Move only after the matching release passes verification. |

Proposed GitHub Release assets for `v0.1.0`:

| Platform | Executable |
| --- | --- |
| Linux x86-64 | `nightporter-0.1.0-linux-amd64` |
| Linux ARM64 | `nightporter-0.1.0-linux-arm64` |
| macOS Intel | `nightporter-0.1.0-darwin-amd64` |
| macOS Apple Silicon | `nightporter-0.1.0-darwin-arm64` |

Include `SHA256SUMS`, provenance, release notes, supported OS and runtime library versions, known limitations and whether the schema version changed. Record image digests and the full source revision. Prereleases and manual test builds must leave stable aliases unchanged.

## Implementation plan

### P0 — Build and release blockers

**1. Package the dashboard and version.** Extend [package scripts](../package.json) with a native build step after Vite. Generate a module from `dist/ui/index.html` and its referenced assets. Embed the bytes during compilation, including fonts, icons and lazy-loaded chunks. Fail the build if a required file is missing.

- [x] Refactor the [static handler](../src/http/ui/static.ts) to accept the embedded asset map. Keep an explicit `UI_DIR` override and the on-disk path for development and Docker.
- [x] Serve the same allowed names, content types, security headers and cache behavior from both sources. Unknown assets must return 404.
- [x] Stamp the release version and commit into the executable. Add `nightporter --version` and check it against the tag and image metadata. Preserve the source build fallback in [version detection](../src/core/version.ts).
- [x] Test from an empty directory with no repository, `package.json`, `node_modules`, Bun or Node.js available. The dashboard must load and authenticate.

**2. Define the native runtime boundary.** Compile each target from the locked dependencies. Use native runners for execution tests even when cross-compiling. Document tested Linux libc and CPU requirements and minimum macOS versions before claiming platform support.

- [x] Exercise SQLite, the worker, the scheduler, the dispatcher, password hashing and an offline mock interaction on all four targets. (`native` job in the release workflow; run locally on macOS ARM64 only so far.)
- [ ] Check optional integrations separately, including Playwright, 1Password, MCP subprocesses, Claude Agent SDK and telemetry. Record required external programs and verify that missing optional dependencies leave core startup usable.
- [x] Keep Chromium separate for native users. Support an explicitly configured `BROWSER_EXECUTABLE` and report missing browser prerequisites in `doctor`. Check Git availability for checkpoints and sandbox support before offering command execution. (`doctor` → `installation`.)
- [ ] Test a downloaded macOS artifact on a clean machine and document signing and notarization status. Resolve any launch restrictions before advertising a frictionless install.

**3. Preserve the selected release.** Update [setup.sh](../scripts/setup.sh), [Compose](../compose.yaml) and the [quick start](setup/quickstart.md) together.

| Situation | Required behavior |
| --- | --- |
| Explicit version or digest fails to pull | Report the requested reference and error. Keep the running instance and saved pin unchanged. |
| Stable alias is missing or the registry is offline | Offer an explicit retry, cached version, development channel or source build. Unattended installs must fail clearly without switching channels. |
| Operator requests `--build` | Build under a local tag. Record the source revision and browser choice. |
| Existing install has a saved `edge` value | Explain how to opt into stable. Preserve intentional development installs. |
| Update from downloaded Compose files | Match the script and files to the selected release ref. Avoid combining a pinned runtime with unreviewed files from `main`. |

- [x] Add shell tests with simulated pull failures, cached images, offline mode, explicit digests and both browser variants. Verify the previous configuration survives a failed update.
- [x] Document the difference between the setup script and direct Compose builds. Provide a pull-only production path without implicit source builds.

**4. Gate publication.** Reuse the checks from [CI](../.github/workflows/ci.yml) in the [release workflow](../.github/workflows/release.yml) for the exact tagged commit. Separate candidate builds from jobs that can write packages and releases.

- [x] Validate a stable semantic version against `package.json` and reject accidental tag reuse. Use the pinned Bun version and frozen lockfile throughout.
- [x] Stage both multi-architecture image variants and four executable assets. Test the staged artifacts and promote those same digests and files without rebuilding.
- [x] Require the entire test matrix before publication. Restrict package, release and attestation write permissions to the jobs that need them.
- [x] Keep release jobs serialized for shared aliases. Prevent an older release finishing late from moving `latest` backwards.

### P1 — First-run experience and verification

Complete these before recommending the new installation paths to general users.

- [x] Implement `init` in the [CLI](../src/cli.ts) using the [configuration layer](../src/core/config.ts). Choose persistent per-user directories independent of the current directory. Honor explicit `DATA_DIR` and `WORKSPACE_DIR`. Detect existing state before creating an empty instance.
- [x] Generate missing operator and webhook secrets in private storage, preserve existing values, and reuse [operator password setup](operations.md#operator-login). Offer the offline mock or a configured model provider. Default to loopback. Never print provider keys or replace a password on rerun.
- [x] Generate SHA-256 checksums for the final downloadable files after any signing. Verify attestations against the expected repository and release revision. Retain Docker SBOMs and provenance. Include verification commands in the release notes.
- [ ] Measure compressed transfer size and local image size separately on the same architecture. Inspect [Dockerfile](../Dockerfile) layers and production dependencies. Remove unused files only after testing affected integrations. Record before and after sizes for both variants.
- [ ] Update the [README](../README.md), Docker guide, systemd instructions and [operations reference](operations.md) with tested commands, supported targets, required storage, optional dependencies and rollback instructions. Done for the README, Docker guide, quick start and operations; the systemd guide and measured storage requirements remain.

### P2 — Additional channels

- [x] Add a version-aware installer that selects the correct architecture, verifies downloads and preserves configuration: [`scripts/install.sh`](../scripts/install.sh). Homebrew is still open.
- [x] Evaluate Windows AMD64. On 2026-12-24 it compiled there, but 162 of 1,552 tests failed: among other things, file modes do not keep other accounts out, path rules in the policy match nothing, and there is no `/bin/sh` or command sandbox. So Windows uses the Linux executable [in WSL 2](setup/windows.md), and the agent refuses to run directly on Windows.
- [x] Add opt-in updates that back up and check schema compatibility before replacing an installation: `nightporter update` and `service install --auto-update` ([Updates](operations.md#updates)), and `setup.sh update` for Docker.

## Release checks and publication

Use disposable state and the mock provider for the baseline suite. Record the candidate revision, digest or checksum, platform and result for every row. A missing platform result leaves that target unverified.

| Gate | Pass condition |
| --- | --- |
| Source | `bun run check` and `bun run build` pass. ShellCheck and the Compose combinations covered by CI pass. |
| Docker matrix | Full and browser-free images start on Linux AMD64 and ARM64 without a checkout. Verify UID 10001, read-only root, dropped capabilities, loopback binding and readiness. Chromium launches only in the full variant. |
| Native matrix | All four executables start without a separate runtime. Check version, first run, repeat initialization, restart from a different directory and graceful shutdown. |
| Dashboard | Check `/health` and `/ready` separately. Fetch `/ui`, reject the fallback page, load referenced assets, sign in and complete a mock interaction. Check a missing asset returns 404. |
| Persistence | Create a test event and schedule. Replace the container or executable using the same state and verify data, login configuration and scheduled work survive. |
| Failure handling | Simulate a missing tag, registry outage, incorrect checksum and missing optional browser. A failed upgrade must leave the previous installation recoverable. |
| Recovery | Back up a working instance and restore it into disposable storage. Verify database integrity, paused state and pending work before resuming. |

### Publication order

1. Freeze the candidate revision and confirm the version, schema version, known limitations and support matrix. Run the gates above.
2. Prepare a draft GitHub Release with all four executables and checksums. Verify the versioned image manifests contain both architectures and the correct browser variant.
3. Publish the fixed image tags and release assets. From a clean client, pull each version anonymously, download the executables and compare their checksums and attestations with the candidate records.
4. Promote the corresponding minor and latest aliases only after public verification. Check that each alias resolves to its intended versioned digest. Confirm the documented default installer succeeds from an empty directory.
5. If a step fails, stop promotion, record which artifacts are visible and retain the previous stable aliases. Correct published defective artifacts with a new patch version.

Example verification for the proposed release, after downloading the matching executable and `SHA256SUMS` into a clean directory. The example selects Linux ARM64. Use `shasum -a 256` on macOS when `sha256sum` is unavailable.

```sh
asset=nightporter-0.1.0-linux-arm64
grep -F "  $asset" SHA256SUMS | sha256sum -c -
gh attestation verify "$asset" --repo dipjyotimetia/nightporter
gh attestation verify oci://ghcr.io/dipjyotimetia/nightporter:0.1.0 \
  --repo dipjyotimetia/nightporter
```

Stop on any verification failure. Compare the attested source revision with the recorded release commit before running the executable.

## Upgrade and recovery

`nightporter update` and `setup.sh update` do steps 1 to 3 and 5 below for you. A release that raises the schema version needs a way to move existing data, since `update` refuses it otherwise ([Change the schema](development.md#change-the-schema)). The installer and `update` read the latest GitHub Release, so they start working with the first published `vX.Y.Z` tag.

1. **Record the current installation.** Keep the working executable or image digest, matching Compose files, data paths and schema version from `nightporter db status`. For Docker, use `docker exec nightporter bun dist/cli.js db status`.
2. **Back up before upgrading.** Follow [backup and restore](backup-and-restore.md). Use an encrypted backup to include the vault key and `--include-workspace` when workspace recovery is required. Keep a separate protected copy of the environment and backup passphrase. The archive excludes environment secrets and operator sessions.
3. **Stage the replacement.** Verify the new artifact before stopping the old service. Stop the old writer, preserve the named volume or native directories and start one replacement instance. Never run two workers against the same database.
4. **Validate before resuming work.** Check schema integrity, readiness, dashboard login, stored events, pending approvals, timers and queued deliveries. Confirm the reported version and keep the old artifact until verification succeeds.
5. **Roll back safely.** Stop the replacement. Restart the previous artifact against the preserved state. A build refuses a database with another schema version, so if the schema changed, keep the previous `DATA_DIR` or its backup for the previous artifact. Account for work created after the backup. A restore starts paused. Review pending deliveries and timers before `nightporter resume`.

**Completion criterion.** A new user can choose a documented Docker or native download, start the service, sign in, complete an offline interaction and preserve state across an upgrade. A maintainer can reproduce the release checks and recover the previous version using the documented artifacts and backup.
