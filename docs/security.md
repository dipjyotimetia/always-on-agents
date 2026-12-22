# Security model and limits

The agent acts on your machine with your data, and it reads content written by other people. The runtime assumes the model can be talked into anything by text it reads, and puts the boundaries outside the model.

## The boundaries

1. **The operator policy** decides every tool call: `allow`, `ask` or `deny` (see [policy.json](configuration.md#policyjson)). A fixed blocklist of destructive commands is refused whatever the policy says.
2. **Approvals.** An `ask` stores the exact arguments and ends the run. Only the stored arguments run, exactly once, after you approve.
3. **Untrusted-session escalation.** Once a session reads webhook payloads, email, web pages, browser pages or MCP output, its writes, commands, background tasks and browser actions are raised to `ask`, as is opening a web address the model composed, and secrets are refused except for a [website sign-in](setup/1password.md#signing-in-to-websites) you approve. See [Trust and taint](architecture.md#trust-and-taint).
4. **Git cannot be turned into an unapproved command.** The read-only `git` commands (`status`, `log`, `diff`, `show`) run without approval, and git runs programs named in a repository's config (`diff.external`, `textconv`, `fsmonitor`, hooks). So before an unapproved `git` runs, the runtime checks the folder it would use: a `.git` directory, a `.git` file pointing elsewhere, a bare-repository layout, or a folder with `HEAD` and a `commondir` file all raise the command to `ask`. Writes to `.git` (in any letter case) stay `ask` even under a custom policy. The checkpoint store that snapshots the workspace before each edit runs git outside the sandbox; it drops any repository nested in the workspace from its index first, so git never runs that repository's configured programs.
5. **Your own rules only loosen a little.** [Permission rules](configuration.md#permission-rules) added in the control UI can tighten any call. An always-allow rule covers one tool or one exact command in one folder, expires, and does nothing in an untrusted session. The model cannot add one.
6. **The sandbox.** [Docker command mode](setup/docker-commands.md) mounts only the workspace from the host. In bubblewrap mode, commands run with no network by default, a scrubbed environment, and only system folders, read roots and the workspace mounted.
7. **Separation of runtime data.** Everything that controls the agent lives in `DATA_DIR`, which the agent can never reach.

Prompt-injection screening is a hint, not a boundary. It labels suspicious text and wraps untrusted content as data, but it cannot be relied on.

## What the agent cannot reach

- **`DATA_DIR`.** File tools refuse it, the sandbox hides it, and startup fails if `WORKSPACE_DIR` or a read root would contain it. It is created mode `0700`, and startup tightens an existing one that other accounts on the machine could read. Approvals, policy, instructions, the secret catalog, the browser profile and the database live there.
- **Credential folders.** `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.config/gcloud`, `~/.config/gh`, `~/.config/op`, the CLI session directory (`~/.config/always-on` by default), `~/.op` and `~/.password-store` are hidden from file tools and commands by default, even when a read root contains them (`SANDBOX_HIDE_PATHS`).
- **API keys and tokens.** Sandboxed commands get a scrubbed environment. MCP servers get only the variables listed for them. The 1Password token is removed from the process environment at startup. Under the Claude Agent SDK engine, `ANTHROPIC_API_KEY` is hidden from the commands it runs.
- **The local vault.** Sealed values live in the database as ciphertext. The key is `VAULT_KEY` or `DATA_DIR/vault.key`. File tools and the sandbox cannot read `DATA_DIR`. The catalog still decides where a `vault:` secret may be sent, and the model never receives the value.
- **The spend wallet.** The agent can read the balance. Only an operator can fund it or move credits. A funded wallet refuses a run that cannot reserve `MAX_BUDGET_USD_PER_RUN`.
- **The STOP switch.** Agent tools can never create or remove it.
- **Its own approvals, rules and audit log.** The approval webhook requires the operator secret. The control API accepts that secret, an operator session or a verified Tailscale identity from another device. Requests from this machine never count as a Tailscale operator.

## HTTP hardening

- The `Host` header is pinned to loopback names (on any port, since a sandbox may publish another one), `ALLOWED_HOSTS` and the Tailscale name, against DNS rebinding.
- Cross-site `Origin` and `Sec-Fetch-Site` values are refused, and every `POST` must be JSON, so a web page cannot post a simple request without a CORS preflight. The one exception is a page load of `GET /mcp/oauth/callback`, where an authorization server sends your browser back; `Host` and `Origin` are still checked there.
- `/events` needs an HMAC signature or the operator secret. `/events/approval` needs the operator secret.
- Responses carry `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff` and `Referrer-Policy: no-referrer`. The control UI has no inline script or style, so its Content-Security-Policy allows scripts and styles from the same origin only (`script-src 'self'; style-src 'self'`), with `default-src 'none'` and `frame-ancestors 'none'`. Data is always rendered as text.
- A non-loopback bind requires an explicit operator secret of at least 24 characters and a webhook secret. A wildcard bind (`0.0.0.0`, `::`) outside a container refuses to start unless `ALLOW_PUBLIC_BIND=true`.
- Requests that arrive through Tailscale Funnel are refused, except signed webhooks with `ALLOW_FUNNEL_EVENTS=true`: timestamped `POST /events`, and `POST /hooks/<name>` for the services in `webhooks.json`. The operator secret never counts through Funnel.
- Signed webhooks can carry `x-timestamp`, which the signature covers, so a captured request expires after five minutes (`WEBHOOK_REQUIRE_TIMESTAMP`). For services that sign no time (GitHub, Sentry), a repeated body is refused while the first event is kept. A webhook's signature proves the sender, not the content: its events stay untrusted.
- On the Tailscale Serve socket, rate limits are per tailnet device (the address tailscaled forwards), not one shared bucket.
- `GET /ready` shows loop detail only to this machine and operators.
- `always-on doctor`, `always-on system` and the System view run an exposure check over these settings and what tailscaled reports, and the service logs any warning at startup. See [Remote access](setup/remote-access.md).
- `/events`, `/events/approval` and failed sign-ins are rate-limited per client (120 a minute). After that many wrong operator secrets, the control API, `/metrics` and `/ready` refuse `x-approval-secret` from that client with 429 until the next minute, even when it is right. A signed-in browser or a Tailscale identity keeps working.

Password setup is local only. The service stores an Argon2id verifier in `DATA_DIR/operator.argon2` with mode 0600. SQLite holds digests of random session tokens. Dashboard cookies use HttpOnly and SameSite=Strict, with Secure on the private HTTPS Serve listener. Login, logout and session-authenticated writes require `x-aoa-csrf: 1`. Login allows at most ten attempts per client and sixty total per minute, with at most two concurrent verifications. A proxy can cause clients to share a limit.

Detailed `/metrics` now requires operator authentication. Update scrapers to use the operator header over a protected connection or use OpenTelemetry. Health and readiness probes remain public.

## Known limits

- The [audit log](operations.md#audit-log) makes changes visible, not impossible. An edited or missing entry breaks the chain, but someone who can write the database can rewrite all of it. Only a head hash noted elsewhere shows that.
- The [tool-call log](operations.md#tool-calls-and-suspicious-activity) flags suspicious calls by pattern. It helps you notice an attack; it does not block one, and a disguised command can go unflagged.
- A [routine that starts on an event](operations.md#start-on-an-event) acts on content someone else wrote. Its conditions choose events and do not vouch for them, so writes, commands and messages in its runs still ask.
- With bubblewrap, commands see only system folders and the paths you list in `FS_READ_ROOTS`. To let a sysadmin agent read logs, add them there, for example `FS_READ_ROOTS=/var/log`. Sockets under `/run` (systemd, D-Bus, Docker) are never mounted, so `systemctl` and `docker` do not work inside the sandbox; use an MCP server or a proxied request for those.
- Allow rules for `run_command` should match the whole command and refuse shell operators, as the default rule and [`examples/policy.json`](../examples/policy.json) do. A rule like `^ls` also matches `ls && curl ...`.
- Without either sandbox, commands are not isolated, so every `run_command` (and SDK `Bash`) requires approval. Install bubblewrap before relying on allow rules. Under Docker this needs [`compose.sandbox.yaml`](setup/docker.md#command-sandbox), and other outer sandboxes [differ](setup/sandboxes.md#the-inner-command-sandbox).
- MCP servers run as the service user outside the sandbox. They get the variables listed in `mcp.json` plus `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL` and `TERM`, never the runtime's API keys. Only configure servers you trust; their tools default to `ask`.
- Plugin files in `DATA_DIR/plugins` run inside the runtime's own process, with everything it can reach. The agent cannot write there, and files that other accounts can change are refused, but nothing limits what the code does. Only install [plugins](plugins.md) you have read.
- Whoever is signed in to the control UI can see and use the agent's browser, with the accounts it is signed in to. Taking over a page is logged with who did it; what they type is not.
- File tools and commands share a lock, so a command cannot swap a symlink while a file tool is between its path check and its write. Policy path rules match the real path after symlinks, and a link to something that does not exist yet counts as its target.
- `web_fetch` connects to the address it checked, so a changed DNS answer cannot lead it to a private one. Behind an HTTP proxy (`HTTPS_PROXY`) the proxy resolves the name, so there the check is only advisory; a name nothing on this machine can resolve is left to the proxy, except single-word names and private suffixes such as `.internal`. The browser is held to the same rules by a proxy inside the runtime that every Chromium connection goes through.
- An untrusted session may open web addresses it was given or read on a page, without asking. Whoever wrote the page chose those addresses, so opening one can tell them that it was read and which of their links was picked, but not carry your text. `WEB_READ_UNTRUSTED=ask` closes this too; `any` lets a tricked model send text out in an address. Search queries go to the search provider you configured.
- Secret redaction is a safety net: a command that transforms a value (reversing it, for example) would get around it. Commands that use secrets are pinned to a pattern and approved for that reason.
- Telemetry is an egress path. With content capture on (`LANGFUSE_CAPTURE_CONTENT`, `OTEL_CAPTURE_CONTENT`; both off by default) prompts and tool output leave the machine for that destination. Untrusted runs are exported as placeholders unless `TELEMETRY_CAPTURE_UNTRUSTED=true`, and personal-data masking is best-effort pattern matching that misses names, addresses and unusual formats. See [Observability: content and privacy](observability.md#content-and-privacy).
- With no command sandbox, an approved command runs as the service user and could read files that user can read, such as a Docker secret under `/run/secrets`.
- Messages the agent sends to Discord suppress link previews, so Discord does not fetch a URL the agent was told to include and leak data in the request. This does not stop a person from opening the link.
- Under the Claude Agent SDK engine, `WebFetch` is held to the same address rules as `web_fetch` (no private or cloud-metadata addresses unless allowed), and `Glob`/`Grep` are kept inside the readable roots and away from the hidden credential folders, matching the native file tools.
- Approval messages in Discord include the full stored arguments. Keep the bot in a DM or a private channel. A Discord approval is one factor (the Discord account); `DISCORD_APPROVALS=deny-only` moves approvals to the control UI or CLI.
- If a receiver or service accepts a request just before STOP or a network failure, it can still complete the action. If a credentialed request is interrupted after it starts, verify the result at the service before approving another attempt.
- Never publish the UI with `tailscale funnel`. See [Tailscale](setup/tailscale.md).
- Behind Caddy, nginx or a Cloudflare Tunnel, set `TRUSTED_PROXIES` and `PUBLIC_ORIGIN`; without them browser sign-in is refused, and a proxy that rewrites `Host` to `127.0.0.1` makes remote clients look local. The sign-in page is then on the internet with a password as its only guard, so prefer Tailscale Serve. See [Remote access](setup/remote-access.md#other-tunnels-and-reverse-proxies).
