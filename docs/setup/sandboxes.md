# Run it inside a sandbox

The whole agent can live inside somebody else's sandbox: Docker Sandboxes, gVisor, Kubernetes, a microVM or a locked-down container. It needs no privileges, no kernel features and no direct route to the internet.

This page is about the sandbox around the app. The sandbox the app puts around each shell command is a second, inner one; [what happens to it](#the-inner-command-sandbox) depends on the outer one.

## What it needs

| Need | Detail |
| --- | --- |
| One writable folder | `DATA_DIR`, on a volume that outlives the sandbox and that the process's user owns. The workspace is a second one. Everything else can be read-only, with a tmpfs at `/tmp` and at the user's home. |
| Any non-root user | uid 10001 in the image; any other works if it owns the volume. Startup names the folder when it cannot write. |
| One listening port | 8787. It can be published on any host port. |
| A way to the model provider | Direct, or through an HTTP proxy in `HTTPS_PROXY`. DNS inside is optional with a proxy. |
| A disk that SQLite can use | Block storage or a local volume. Keep `DATA_DIR` off folders shared from the host over a network or VM file share; the workspace may be on one. |

## What is tested

| Sandbox | Status |
| --- | --- |
| Docker, hardened (read-only root, no capabilities, `no-new-privileges`) | CI, every pull request |
| Docker with the inner bubblewrap sandbox ([`compose.sandbox.yaml`](../../compose.sandbox.yaml)) | CI, every pull request |
| gVisor (`runsc`) | CI, every pull request |
| Docker Sandboxes kit | CI builds it with Docker's own builder and starts the result the way the kit asks. It has not been run by `sbx` itself, which needs a machine with virtualization. |
| containerd with no Docker marker file (as in Kubernetes) | Checked by hand |
| A network with no DNS and only an HTTP proxy | Checked by hand, and unit tests |
| Kata, Firecracker, Apple's `container`, LXC | Not run. They meet the needs above. |

## Docker Sandboxes

[Docker Sandboxes](https://docs.docker.com/ai/sandboxes/) runs an agent in its own microVM with a network policy and a proxy that holds your keys. The kit in [`deploy/sandbox-kit/nightporter`](../../deploy/sandbox-kit/nightporter) packages this app for it. You need `sbx` 0.45 or later and a clone of this repository.

```bash
sbx secret set anthropic                                  # the key stays on your machine
sbx run -d --name nightporter ./deploy/sandbox-kit/nightporter
sbx exec -it nightporter nightporter auth setup               # choose the dashboard password
sbx port ls nightporter                                     # where the control UI is
```

Open `http://localhost:<port>/ui` with the port from the last command. To fix the port, publish it yourself: `sbx port publish nightporter 8787:8787`.

- **Provider.** Add `--kit-arg nightporter.provider=openai` (secret `openai`), `gemini` (secret `google`) or `openrouter` (secret `openrouter`). `mock` needs no key.
- **Version.** Add `--kit-arg nightporter.tag=0.1.0` to pin an image tag, or `edge` for the latest development build.
- **Workspace.** The project folder you start it in is the agent's workspace. Its data is on a volume that survives `sbx rm`.
- **Network.** The kit opens the four model providers only. Allow the rest in your sandbox's [network policy](https://docs.docker.com/sandboxes/network-access/): the sites the agent may read, `discord.com` and `gateway.discord.gg` for Discord, `api.agentmail.to` and `ws.agentmail.to` for email.
- **CLI.** `sbx exec -it nightporter nightporter doctor`, and any other command the same way.

Keep the port on this machine. The kit sets `DOCKER_LOOPBACK=true`, which trusts it to be published on loopback, as `sbx` does by default. In a cloud sandbox, whose ports get a public address, do not publish it.

## gVisor

Install [`runsc`](https://gvisor.dev/docs/user_guide/install/), then add an override next to `compose.yaml`:

```yaml
# compose.gvisor.yaml
services:
  agent:
    runtime: runsc
```

```bash
docker compose -f compose.yaml -f compose.gvisor.yaml up -d
```

Chromium and the inner bubblewrap sandbox both work under gVisor. Add `compose.sandbox.yaml` for the latter: its relaxed seccomp profile then applies to gVisor's kernel, not the host's, so it gives up much less than under plain Docker.

## Kubernetes and other container runtimes

Run the published image with a volume at `/var/lib/nightporter` and the two secrets it needs to listen beyond loopback:

```yaml
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: nightporter}
spec:
  serviceName: nightporter
  replicas: 1                      # each replica would be another agent with its own volume
  selector: {matchLabels: {app: nightporter}}
  template:
    metadata: {labels: {app: nightporter}}
    spec:
      # runtimeClassName: gvisor
      automountServiceAccountToken: false
      securityContext: {runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, fsGroup: 10001, seccompProfile: {type: RuntimeDefault}}
      containers:
        - name: agent
          image: ghcr.io/dipjyotimetia/nightporter:latest
          envFrom: [{secretRef: {name: nightporter}}]   # APPROVAL_SECRET, WEBHOOK_SECRET, a model key
          ports: [{containerPort: 8787}]
          readinessProbe: {httpGet: {path: /ready, port: 8787, httpHeaders: [{name: Host, value: localhost}]}}
          livenessProbe: {httpGet: {path: /health, port: 8787, httpHeaders: [{name: Host, value: localhost}]}}
          securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
          volumeMounts:
            - {name: data, mountPath: /var/lib/nightporter}
            - {name: tmp, mountPath: /tmp}
            - {name: home, mountPath: /home/nightporter}
            - {name: shm, mountPath: /dev/shm}
      volumes:
        - {name: tmp, emptyDir: {}}
        - {name: home, emptyDir: {}}
        - {name: shm, emptyDir: {medium: Memory, sizeLimit: 1Gi}}
  volumeClaimTemplates:
    - metadata: {name: data}
      spec: {accessModes: [ReadWriteOnce], resources: {requests: {storage: 20Gi}}}
```

Do not give it a public Service. Use `kubectl port-forward statefulset/nightporter 8787`, or [Tailscale](tailscale.md).

## The inner command sandbox

`run_command` prefers to run each command in bubblewrap, which needs to create namespaces. Many outer sandboxes forbid that. The app checks at startup and never drops the protection quietly:

| `SANDBOX` | Inner sandbox works | It does not |
| --- | --- | --- |
| `auto` (default) | Commands run in it, and allow rules apply. | **Every command waits for your approval**, whatever the rules say. `doctor` and the startup log say so. |
| `bwrap` | Same. | The app refuses to start. |
| `none` | Not used: every command waits for your approval. | Same. |

The outer sandbox does not replace it. It protects your machine from the agent; the inner one protects the agent's own database, keys and approvals from the commands it runs. That is why there is no setting that lets commands run unasked because "we are in a sandbox anyway".

## Behind a proxy

Set the proxy in the environment, `agent.env` or `.env`:

```bash
HTTPS_PROXY=http://proxy.example:3128
HTTP_PROXY=http://proxy.example:3128
NO_PROXY=.corp.example,10.0.0.0/8
```

`nightporter doctor --probe` shows the proxy and tries the model provider through it. Each variable is explained in [Configuration](../configuration.md#outbound-proxy).

With these set, everything uses the proxy: model calls, `web_fetch`, the browser, Discord, email, telemetry, MCP servers and the Claude Agent SDK. Commands get it when they may use the network, unless its address holds a password. With `SANDBOX_ALLOWED_HOSTS` they never see it: the runtime passes on what the list allows. This machine is always reached directly, so a local model server or SearXNG on `localhost` needs no exception. Other services on your network, such as `langfuse-web` in Compose, do: put them in `NO_PROXY`.

Node.js programs, such as many MCP servers, follow the proxy from Node.js 22.21 or 24.5; the runtime sets the `NODE_USE_ENV_PROXY` they need. SOCKS proxies are not supported.

A name that cannot be looked up inside is left to the proxy to resolve, so sandboxes with no DNS work. Single-word names and private suffixes (`.local`, `.internal`, `.lan` and similar) are not, but only the proxy knows where any other name leads. If it can reach your private network, restrict it there.

If the proxy opens TLS with its own certificate, point the app at that certificate with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem`. Bun reads it before the app reads `agent.env`, so export it in the shell that runs `nightporter`. `nightporter service install` copies it into the service; run it again after a change. Chromium ignores that variable and needs the certificate in the user's own store, once, as the user that runs the app:

```bash
# certutil is in Debian's libnss3-tools
mkdir -p ~/.pki/nssdb
certutil -N -d sql:$HOME/.pki/nssdb --empty-password
certutil -A -d sql:$HOME/.pki/nssdb -t "C,," -n sandbox-proxy -i /path/to/ca.pem
```

## When it does not start

| Message | Do this |
| --- | --- |
| `cannot write to ... as user ...` | Give that uid the volume (`chown`, or `fsGroup` in Kubernetes). |
| `HOST=0.0.0.0 listens on every interface` | The app did not recognise the sandbox. Set `container=<name>` in its environment, or `ALLOW_PUBLIC_BIND=true` if only you can reach the port. |
| `Non-loopback HTTP requires explicit APPROVAL_SECRET and WEBHOOK_SECRET` | Set both; the first needs at least 24 characters. |
| Sign-in answers `Use localhost, Tailscale Serve or PUBLIC_ORIGIN` | The port is published on loopback but the app cannot tell. Set `DOCKER_LOOPBACK=true`, and only then. |
| `ENGINE=claude-agent-sdk needs socat as well as bubblewrap` (in `doctor`), or `Sandbox required but unavailable` | Install `socat`. The SDK refuses every run without it. |
| `SANDBOX=bwrap but bubblewrap ... cannot create a sandbox here` | Use `SANDBOX=auto`, or allow user namespaces as in [Docker](docker.md#command-sandbox). |
