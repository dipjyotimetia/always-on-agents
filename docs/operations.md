# Operating the service

This page covers the day-to-day interface: the CLI, the HTTP endpoints, the control UI, approvals, routines and delivery. For installation see the [setup guides](README.md#set-it-up).

## Running

```bash
bun run start serve     # HTTP, worker, scheduler, dispatcher, chat and email, until stopped
bun run start once      # one scheduler, worker and dispatcher pass, then exit
```

`bun run start` runs `bun dist/cli.js`; after `bun run build` you can also call `bun dist/cli.js`, or `nightporter` when the package is linked. The examples below use `nightporter`.

`serve` listens on `127.0.0.1:8787` by default. Stop a running service before running `once` against the same database, since both commands acquire the worker lease.

### Standalone executable

A release executable (`nightporter-X.Y.Z-<os>-<arch>` on the GitHub Release) contains the runtime and the dashboard; it needs no checkout, Bun or Node.js.

[`scripts/install.sh`](../scripts/install.sh) downloads the newest release for this machine, checks it against `SHA256SUMS`, puts it in `~/.local/bin` and starts `init`. It needs glibc, which nearly every Linux but Alpine has. On Windows use [`install.ps1`](setup/windows.md):

```bash
curl -fsSL https://dipjyotimetia.github.io/nightporter/install.sh | bash
nightporter init     # setup questions; run it again to complete or change the setup
nightporter chat     # talk to the agent
```

`NIGHTPORTER_VERSION=X.Y.Z` installs that version, `NIGHTPORTER_BIN_DIR` another folder, and `NIGHTPORTER_NO_INIT=1` skips the questions.

On a terminal `init` asks for the model provider and tests the key with it, optionally connects Discord, creates the dashboard password, and offers to run the agent in the background with nightly updates.

`init` writes the plain settings to `~/.nightporter/config/agent.env` (see `NIGHTPORTER_ENV_FILE` in [Configuration](configuration.md#backup-updates-and-schema)): `HOST=127.0.0.1`, `PORT`, `BRAIN` and `BROWSER`. It generates `APPROVAL_SECRET` and `WEBHOOK_SECRET` and keeps them, with your provider key, [encrypted in `DATA_DIR/secrets`](configuration.md#stored-secrets). State is in `~/.nightporter/{data,workspace}`, whatever the current directory; `NIGHTPORTER_HOME` moves the whole folder. Commands that ran before `init` used the same place, and a database they left is kept ([one exception](configuration.md#where-files-are-kept)). `DATA_DIR` and `WORKSPACE_DIR` set in the environment are used instead. Rerunning `init` only adds missing settings; it never replaces a secret, a provider key or the operator password, and it reports an existing database as reused. Flags: `--provider mock|anthropic|openai|gemini|openrouter`, `--port <n>`, `--non-interactive` (no prompts; the offline mock unless `--provider` or `BRAIN` says otherwise), `--no-password`, `--json`.

`nightporter` with no command serves when the settings file exists. On a terminal without one it runs `init` first. Without a terminal (a service manager) it never prompts: it exits with the missing file and the command to fix it.

### In the background

```bash
nightporter service install [--auto-update]   # start now and with this computer, restart after a crash
nightporter service status                     # also: start, stop, restart, uninstall
nightporter service logs -f
```

This needs no root, and the agent runs as you. Which program keeps it running depends on the system:

| System | What it writes | When it runs |
| --- | --- | --- |
| Linux, and [Windows](setup/windows.md) in WSL 2 | A systemd user service. For one under its own account, follow [Linux with systemd](setup/linux-systemd.md). | From boot, when lingering is on; the command turns it on, or prints the one `sudo loginctl` line to do it. In WSL, from sign-in to Windows. |
| [macOS](setup/macos.md) | A launchd agent in `~/Library/LaunchAgents` | From login to logout |

Settings come from the settings file, not from the shell you ran it in; the command names any that exist in the shell only.

### Updates

```bash
nightporter update --check      # is there a newer release?
nightporter update              # install it
nightporter update --rollback   # back to the version before
```

The control UI shows the running version at the bottom of the sidebar. When a newer release is out, *Overview* says so, and *System > Version and updates* lists what changed since yours with the command for your kind of installation. If you have not updated a day after a release, the agent also sends you one message. It asks GitHub every six hours; turn that off with `UPDATE_CHECK=false`.

An update downloads the release, checks it against its published checksum, and asks it to open your settings and database before anything changes. Then it makes a verified backup, waits up to 15 minutes for running work, replaces the executable, restarts the background service and watches it. If the new version does not start, the old one is put back and started again. The previous executable stays next to the new one as `nightporter.previous`, also when an update is undone; if the machine loses power halfway, `nightporter.previous update --rollback` is the way back. A release that cannot open your data is refused, and the control UI says so before you try. If a new version has already moved the data to a new format and then does not start, the database from just before the update is put back with the old version.

With `--auto-update` the same happens every night around 04:00 apart from the agent, which tells you about each update or failure. A version that failed is not tried again until you run `nightporter update` yourself. Turn it off with `nightporter service install --no-auto-update`. The checksum protects against a damaged download, not against a compromised repository: leave nightly updates off if you want to review each release first.

Docker installations update with `./scripts/setup.sh update`; see the [quick start](setup/quickstart.md#update).

### Optional programs

Chromium is not part of the executable. The browser tools need `BROWSER=true` and `BROWSER_EXECUTABLE` pointing at Chromium or Chrome, or a Playwright-installed Chromium; `doctor` reports what it found. `git` is needed for checkpoints, and `bwrap` (Linux only) for sandboxed commands; `doctor` says when one is missing. `rg` (ripgrep) is needed for the agent's `search_files` tool. [Claude Code](https://code.claude.com) is not in the executable either: `ENGINE=claude-agent-sdk` starts the `claude` it finds on the `PATH`, so install version 2.1.326 or later first, and then the service. The macOS executables are not signed or notarized yet; after checking the checksum, clear the quarantine with `xattr -d com.apple.quarantine nightporter`.

## Operator login

Run `nightporter auth setup` as the service account with the same `DATA_DIR`. For Docker use `docker compose exec agent bun dist/cli.js auth setup`. From a source checkout replace `nightporter` with `bun src/cli.ts`. Enter at least 15 characters and at most 1024 UTF-8 bytes. The prompt hides input and asks for confirmation. No restart is required.

Use the password at <http://localhost:8787/ui> or in a separate CLI session. For a remote service set `NIGHTPORTER_SERVER` to the HTTPS origin of [Tailscale Serve](setup/tailscale.md) using its private socket. Alternatively, forward the port over SSH and connect to localhost. Each client command accepts `--server <origin>` in place of the environment setting. The default is this machine: `http://localhost:8787`, or the `PORT` in its settings.

```bash
nightporter login
nightporter whoami
nightporter remote status
nightporter remote approval list
nightporter remote approval approve <id>
nightporter remote approval deny <id> --reason "Ask Priya first"
nightporter logout
```

Review the pending arguments and choose one decision per approval. Remote commands need `ENABLE_UI=true` on the server. They use the control API and do not open a client database. Existing local commands still rely on OS access to the data directory.

- `auth status` reports whether a password is configured. `auth change-password` verifies the current password. For recovery run `auth reset-password` locally as the service owner.
- Password changes and `auth revoke-all` end all browser and CLI sessions. Each session expires after 24 hours. Logout ends the current session. If the server is unreachable during CLI logout, the client forgets its token and you can revoke it on the server.
- For automation pipe one password line from a secret manager into `login --password-stdin`, `auth setup --password-stdin` or `auth reset-password --password-stdin`. For `auth change-password --password-stdin`, supply the current and new passwords on separate lines. Keep credentials out of arguments and shell history.
- The client stores a separate token per origin in the OS credential store. When unavailable, or when `NIGHTPORTER_CREDENTIAL_STORE=file`, it uses a mode 0600 file in `~/.nightporter/config`. Keep that directory outside the agent workspace and read roots.

## CLI reference

`nightporter --help` lists the commands by group; `nightporter <command> --help` (or `nightporter help <command>`) shows its arguments and options. Arguments are checked before anything runs: an unknown command, a missing or extra argument, a non-numeric count or an invalid choice prints the error and the usage hint and exits 1.

Lists (`approval list`, `outbox list`, `routine list`, `rule list`, `audit list`, `usage` and others) print a table on a terminal, cut to its width, and JSON when the output is piped. `--json` prints JSON on a terminal too.

| Command | What it does |
| --- | --- |
| (none) | `init` the first time on a terminal, `serve` after that. On a terminal while the background service runs: `doctor`. |
| `chat [message] [--session <name>]` | Talk to the running agent. With a message (or piped text) it prints the answer and exits; without one it is a conversation, and approvals are asked in place. |
| `init` (or `setup`) `[--provider P] [--port N] [--non-interactive] [--no-password] [--json]` | Create or complete the per-user settings file and state directories. See [Standalone executable](#standalone-executable). |
| `--version`, `version` | Print the version; `version` prints JSON with the source revision, packaging (`executable`, `container` or `source`), Bun version and platform. |
| `serve` | Start HTTP, worker, scheduler, dispatcher and any chat adapters and connectors. |
| `once` | Fire due timers, process one worker batch, drain the outbox. |
| `ingest <json>` | Insert an inbox event. Fields: `source` (default `cli`), `sourceId` (or `id`), `sessionKey`, `payload`. |
| `followup <secs> [note]` | Create a one-shot follow-up timer. A time under a minute is raised to one minute, and the output says so. |
| `schedule <secs>` | Create a recurring timer every `<secs>` seconds. |
| `timer list` | Timers that still have to fire: those of `followup` and `schedule`, and the agent's own follow-ups. Routines are in `routine list`. |
| `timer cancel <id>` | Cancel one. A routine's timer is refused: pause or delete the routine. |
| `routine save [--agent <name>] [--skill <skill>] <name> <secs\|cron:EXPR\|@daily> [instruction]` | Create or update a named routine. With `--on <source> [--where <field=value\|field~value>]... [--max-per-hour <n>]` in place of the schedule, it [starts on an event](#start-on-an-event). With `--skill`, the approved skill's instructions go in the run prompt and the instruction is optional. The name `heartbeat` is reserved: use `heartbeat enable`. |
| `routine list` | List routines. |
| `routine pause\|resume\|test\|history <name>` | Pause, resume, queue a run now, or show recent runs. |
| `routine delete <name>` | Delete a routine. Runs already queued still finish. |
| `learn enable [cron]` | Set when the agent [learns from recent conversations](tools-and-agents.md#learning) (default `20 * * * *`). It is on unless `LEARNING=false`. |
| `dream enable [cron]` | Add the nightly memory curation routine (default `30 3 * * *`). Run it again after an upgrade to pick up a newer dream instruction. |
| `heartbeat enable [cron]` | Create or resume the heartbeat routine that advances active goals (default `0 * * * *`, hourly). |
| `heartbeat disable` | Pause the heartbeat routine. |
| `goal list` | List goals, one line each. |
| `goal show <slug>` | Print a goal file. |
| `goal pause\|resume\|abandon\|complete <slug>` | Change a goal's status. Resuming respects the cap of 20 active goals. |
| `offers` | Whether an offer is allowed right now, and the 20 most recent offers. |
| `offers reopen <topic>` | Allow offers about a topic you declined. |
| `agents` | List custom agents from `DATA_DIR/agents`. |
| `skill list\|pending` | List approved or proposed skills. |
| `skill approve\|reject <name>` | Install or discard a proposed skill. |
| `skill schedule <skill> [cron]` | Create or update a routine named after the skill that runs it on the given cron, or on the `schedule` in the skill's frontmatter when no cron is given. |
| `approval list` | List pending approvals. |
| `approval show <id>` | Show one approval with its full stored arguments. |
| `approval approve\|deny <id>` | Decide an approval. `deny` takes `--reason <text>`, which the agent reads. |
| `untaint <session-key>` | Clear a session's untrusted-content mark. |
| `checkpoint list` | List workspace snapshots. |
| `checkpoint diff <id>` | Show what changed since a snapshot. |
| `checkpoint rollback <id> [file]` | Restore the workspace, or one file, from a snapshot. |
| `policy check <tool> [json-args]` | Show how the policy and your rules decide a call, trusted and untrusted. |
| `rule list` | List [permission rules](configuration.md#permission-rules). |
| `rule allow\|ask\|deny <tool> [--command <text>] [--cwd <folder>] [--path <glob>] [--host <glob>] [--days <n>] [--note <text>]` | Add a rule. |
| `rule remove <id>` | Remove a rule. |
| `audit list [limit]` | Newest entries of the [audit log](#audit-log). |
| `audit calls [limit] [--flagged] [--session <key>]` | The agent's [tool calls](#tool-calls-and-suspicious-activity), newest first. |
| `audit verify [--head <hash>]` | Check that no entry of either log was changed or removed. Exits 1 on a problem. |
| `plugin list` | Every [plugin](plugins.md), whether it is on and loads, and what is wrong with it. How its checks go is in the control UI. |
| `secrets list` | Show the secret catalog (names and targets, never values). |
| `vault put <name> <secret\|note> <label>` | Seal a value read from stdin. Reference it from the catalog as `vault:<name>`. |
| `vault list` | List sealed entries (names, kinds, versions). Values are not shown. |
| `vault reveal <name>` | Print one value to stdout. |
| `vault retire <name>` | Stop using an entry. The ciphertext stays for the record. |
| `wallet balance [account]` | Available, held and spent USD, with the last 20 ledger entries (`wallet ledger` is the same). The default account is `inbox:default`. |
| `wallet fund <account> <usd> <idempotencyKey> [note]` | Add credits. The same key does not add them twice. |
| `wallet transfer <from> <to> <usd> <idempotencyKey> [note]` | Move credits. A `session:` account can hold a purse for later; runs spend `inbox:<id>`. |
| `secrets check` | Fetch every secret once and report errors, never values. |
| `secrets audit [limit]` | Show the secret access log (default 50 entries). |
| `doctor [--probe] [--json]` | Check that everything works and say how to fix what does not. Exits 1 on a problem, 0 with warnings only. It starts each server of [`mcp.json`](configuration.md#mcpjson) once, waits up to 15 seconds for it, and ends it again. `--probe` also asks the model provider and each telemetry destination. `--json` prints the checks and the full report. |
| `service install\|uninstall\|start\|stop\|restart\|status\|logs [--follow] [--lines <n>]` | Run the agent in the background: a systemd user service on Linux, a launchd agent on macOS. See [In the background](#in-the-background). |
| `update [--check] [--rollback]` | Install the newest release, or go back. See [Updates](#updates). |
| `chatgpt login\|status\|logout` | Use your ChatGPT plan for OpenAI models. See [API key or subscription](configuration.md#api-key-or-subscription). |
| `openrouter login\|status\|models\|logout` | Sign in to OpenRouter, for models of many providers. See [API key or subscription](configuration.md#api-key-or-subscription). |
| `config list\|get\|set\|unset\|seal\|path` | Read and change the settings, and encrypt secrets typed into the file. See [Change a setting](configuration.md#change-a-setting). |
| `backup [--out <file>\|-] [--passphrase-file <file>] [--include-workspace] [--include-vault-key] [--keep <n>]` | Write one archive with a consistent database snapshot, memory and operator files, safe while the service runs. Encrypted with a passphrase from a file or `BACKUP_PASSPHRASE[_FILE]`. Default `DATA_DIR/backups/backup-<time>.npbak`; `-` writes to stdout. See [Backup and restore](backup-and-restore.md). |
| `backup verify <file\|->` | Decrypt, check every checksum and the database's `integrity_check`, print the manifest. Exits 1 on any problem. |
| `restore <file\|-> [--passphrase-file <file>] [--force] [--no-stop]` | Restore with the service stopped. Moves the current data to `DATA_DIR/backups/pre-restore-<time>/`, marks in-flight sends uncertain and sets STOP. |
| `db status` | Stored and supported schema version and `integrity_check`, without opening the database for writing. |
| `outbox list` | The 50 most recent outbox rows with status, error and the `uncertain` mark. |
| `outbox retry <id>` | Retry a confirmed failure. This refuses uncertain rows. |
| `outbox uncertain` | List all unresolved deliveries with the stable delivery key for checking the receiver. |
| `outbox reconcile <id> sent` | Record confirmed delivery without resending. |
| `outbox reconcile <id> missing` | Queue a confirmed missing delivery with its original key. |
| `telemetry status` | OpenTelemetry and Langfuse settings: endpoints, header names, auth mode and capture flags, never keys. |
| `telemetry test` | Send one test trace (an agent span with a generation and a tool call), flush it, and print what each destination answered. Exits 1 when a destination refused it or none is configured. |
| `usage [days]` | Runs, tokens and estimated cost per day and agent (default 7 days: whole UTC days, today included). Each model call is costed at the price of the model that answered it. |
| `pricing` | The per-model prices in use and where each came from (`pricing.json`, the built-in table or the fallback), and the configured models' price sources. See [Model prices](configuration.md#model-prices). |
| `stop` | Create the STOP file: pause processing and stop active calls. |
| `resume` | Remove the STOP file. |
| `metrics` | Backlog, STOP state and today's budget use. |
| `system` | Host CPU, memory, load, swap and disk, this process (memory, CPU, event-loop delay, child processes), the database size, the queue and the [remote-access posture](setup/remote-access.md#check-your-posture). |
| `remote system [--server URL]` | The same from a running server, through `GET /api/system`. |
| `webhook add\|list\|remove` | [Webhooks from other services](setup/webhooks.md). |
| `silences` | Export recent quiet outcomes for evaluation labeling. |

## HTTP endpoints

| Method and path | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | Liveness check. |
| `GET /ready` | none | Readiness: 200 `{ok: true, checks}` or 503. The `checks` detail is only for callers on this machine and operators; tailnet callers get `{ok}`. See [Observability](observability.md#readiness-get-ready). |
| `GET /mcp/oauth/client.json` | none | The agent's [client ID metadata document](standards.md#sign-in) for signing in to MCP servers: its name and redirect address. |
| `GET /metrics` | operator | The same backlog metrics as `nightporter metrics`. |
| `POST /events` | `x-signature` (optionally with `x-timestamp`) or `x-approval-secret` | Ingest an event. A W3C `traceparent` header becomes the parent of the ingest span, and the run that handles the event links to it. |
| `POST /hooks/<name>` | the service's own signature | Ingest an event from [another service](setup/webhooks.md) in `webhooks.json`. |
| `POST /events/approval` | `x-approval-secret` header or `secret` in the body | Decide an approval. A denial can carry a `reason`. |
| `GET /` and `GET /ui` | page is public, data needs sign-in | Control UI. Disabled with `ENABLE_UI=false`. |
| `GET /ui/assets/<file>` | none | The UI's built scripts and styles (no data). |
| `GET /api/auth/status` | none | Password and Tailscale availability. |
| `POST /api/auth/login` | password | Exchange credentials for a browser cookie or CLI token. |
| `POST /api/auth/logout` | current session | Revoke the current session and clear the browser cookie. |
| `GET /api/whoami` | none | Who is signed in, if anyone. |
| `/api/*` | operator | Control API used by the UI. The most useful routes follow; [`src/http/ui/contract.ts`](../src/http/ui/contract.ts) lists all of them with their inputs and answers. |
| `POST /api/messages` | operator | Send the agent a message. JSON body: `text`, `sessionKey` (left out: a new conversation), `id` (a UUID you make; the same one again does not queue the message twice), `stopRun` (true: stop what runs in this conversation first; `stopped` in the answer says whether something was). |
| `POST /api/runs/stop` | operator | Stop the run of one conversation. JSON body: `sessionKey`. 409 when nothing runs there. Background tasks have their own route, `/api/tasks/<id>/stop`. |
| `POST /api/sessions/eval-draft` | operator | Draft an [eval task](evals.md#start-from-a-real-conversation) from a conversation. JSON body: `sessionKey`, `suite`, `problem`. Nothing is stored. |
| `POST /api/skills/<name>/approve` | operator | Install a proposed skill. JSON body: `version` from `GET /api/catalog`; 409 when another version is waiting by now. |
| `GET /api/wallet` | operator | Wallet balance and recent ledger entries. |
| `POST /api/wallet/fund` | operator | Add credits. JSON body: `amount`, `note`, `idempotencyKey`, `account`. |
| `GET /api/goals` | operator | Goals, the active-goal cap and the heartbeat routine with its last run. |
| `POST /api/goals/<slug>/status` | operator | Pause, resume, complete or abandon a goal. JSON body: `status` (`active`, `paused`, `completed` or `abandoned`). 404 for an unknown goal, 409 past the active-goal cap. |
| `GET /api/outreach` | operator | The outreach budget (allowed now, or why not), its settings, offers in the last 24 hours and recent offers. |
| `POST /api/outreach/reopen` | operator | Allow offers about a declined topic again. JSON body: `topic`. |
| `GET /api/system` | operator | Host, process, storage, loop, queue and remote-access status (the System view). Never exposed to the agent's tools. |
| `GET /api/rules`, `POST /api/rules`, `POST /api/rules/<id>/remove` | operator | [Permission rules](configuration.md#permission-rules). |
| `GET /api/audit`, `GET /api/audit/verify` | operator | The [audit log](#audit-log), and whether it and the tool-call log are intact (`?head=<hash>`). |
| `GET /api/tool-calls` | operator | The agent's [tool calls](#tool-calls-and-suspicious-activity). `?show=flagged` or `denied`, `?session=<key>`. |
| `POST /api/routines`, `POST /api/routines/<name>/delete`, `GET /api/routines/<name>/history` | operator | Save or delete a routine, and its recent runs. |
| `GET /api/plugins`, `POST /api/plugins/<name>/check` | operator | [Plugins](plugins.md) and their state; check one now. |
| `/api/browser` and below | operator | The agent's open pages, a picture of one, and [taking it over](tools-and-agents.md#take-over-the-browser). |
| `GET /api/security` | operator | The remote-access posture alone: listeners, sign-in methods, Tailscale and Funnel state, and findings. |

Every request is checked before routing: the `Host` header must be loopback, a value in `ALLOWED_HOSTS` or the Tailscale hostname (except on `SOCKET_PATH`); any `Origin` must match the host; `Sec-Fetch-Site` must be `same-origin` or `none` (except when an MCP sign-in sends your browser back to `/mcp/oauth/callback`); and every `POST` must have a JSON content type. A web page open in your browser therefore cannot post events or approvals to the agent. For the same reason a link to the control UI on another website answers with a page that asks you to open the address yourself, in a new tab.

## Ingest events

This is for your own scripts. For GitHub, Stripe, Slack and other services, see [Webhooks from other services](setup/webhooks.md).

With `serve` running, send an event to the inbox over HTTP.

```bash
body='{"source":"webhook","sourceId":"deliv-1","sessionKey":"thread-1","payload":{"text":"hello"}}'
sig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
curl --fail-with-body http://127.0.0.1:8787/events \
  -H 'content-type: application/json' -H "x-signature: $sig" -d "$body"
```

- `x-signature` is a hex HMAC-SHA256 over the exact request bytes, optionally prefixed with `sha256=`. The operator's `x-approval-secret` is accepted instead (never through Tailscale Funnel).
- To stop replays, also send `x-timestamp` (Unix seconds) and sign `<timestamp>.<body>` instead of the body. The server refuses timestamps more than five minutes off its clock. `WEBHOOK_REQUIRE_TIMESTAMP=true` makes the timestamp mandatory:

  ```bash
  ts=$(date +%s)
  sig=$(printf '%s.%s' "$ts" "$body" | openssl dgst -sha256 -hmac "$WEBHOOK_SECRET" -hex | sed 's/^.* //')
  curl --fail-with-body http://127.0.0.1:8787/events -H 'content-type: application/json' \
    -H "x-timestamp: $ts" -H "x-signature: $sig" -d "$body"
  ```

- `source` defaults to `webhook`. The sources `approval`, `timer`, `routine`, `task`, `task_result`, `chat`, `cli`, `operator`, `email` and `plugin` are reserved, as are session keys starting with `routine:`, `ephemeral:`, `task:`, `chat:`, `ui:`, `cli:`, `email:` or `plugin:`.
- `sessionKey` is optional: up to 200 letters, digits and `_:.#@/-`, starting with a letter or digit. Anything else is refused with 400.
- `sourceId` (or `id`) is required. A repeated `source` and `sourceId` is deduplicated.
- `payload` is what the agent sees; without it the whole body is used.

The response reports whether the event was inserted. Processing and delivery happen independently after ingestion. Webhook events are untrusted: in those sessions, writes, commands and web addresses the model made up need approval (see [Trust and taint](architecture.md#trust-and-taint)).

## Approvals

When a run asks for approval, it stores the exact action and arguments, queues an approval request and ends. Review it in any of these places:

- the control UI, under **Approvals**;
- Discord, with **Approve** and **Deny** buttons (see [Discord](setup/discord.md));
- the CLI: `nightporter approval list`, `approval show <id>`, `approval approve|deny <id>`, with `--reason <text>` to tell the agent why not;
- HTTP:

```bash
curl --fail-with-body http://127.0.0.1:8787/events/approval \
  -H 'content-type: application/json' \
  -H "x-approval-secret: ${APPROVAL_SECRET}" \
  -d '{"deferredId":"<uuid>","decision":"approved"}'
```

Once approved, the stored arguments run at most once. A crash in the middle of a call leaves it unknown whether the call took effect, so it is marked failed and never repeated by itself. Approval notifications sent to the delivery webhook omit the stored arguments, which are available in the authenticated UI.

In the control UI, a command or an MCP or plugin tool that asks only by default also offers **Always allow**: it approves this call and adds a [permission rule](configuration.md#permission-rules) for the same one later. The card says what the rule covers. The button is missing when no rule could answer the call, for example because the session has read untrusted content.

### Files that changed while an approval waited

You may answer hours after the agent asked, and its other work goes on meanwhile. So a command or a whole-file write that waits for you is stored with a fingerprint of the files it names, and the request lists them after **on these files**. For `rm drafts/*.md` that is every file the wildcard matches at that moment. Just before the call runs, the runtime looks again. When a file was added, changed or removed, the call does not run: it is marked failed, and the agent is told what changed so that it can look and ask you again. Several requests about the same file can meet this too: once the first has changed it, the next has to be asked again.

This reads the words of the command, not what the command does:

- **Checked:** files, folders with everything in them, wildcards, files written with `>`, and scripts run by path, in the workspace. `cd folder && ...` is followed.
- **Not checked:** what a script, a build or a package task touches by itself, files that `$(...)`, a variable or `xargs` supplies, paths outside the workspace, and MCP and plugin tools. The contents of `node_modules` and `.git` are left out.
- **Not needed:** commands that only read, additions with `>>`, and edits, which fail by themselves when the text they replace is gone. Browser actions check their page and element.

At more than 5,000 files the request says that they are too many to check, and the call then runs as approved. Between the last look and the run there is still a moment in which another program on the machine could change a file. For what goes wrong all the same, there are [checkpoints](control-ui.md#checkpoints).

## Audit log

The audit log records who decided or changed what: approvals, permission rules and each call an always-allow rule let through, routines, skills, MCP servers, goals, wallet credits, the pause switch, clearing a session's untrusted mark, browser takeovers and operator sign-ins. It never holds secret values, message text or the arguments of a call. Read it under **Audit log** in the control UI or with `nightporter audit list`. It is never pruned.

The database refuses to change or delete entries, and each entry's hash covers the one before it, so an entry edited or removed in the file shows up in `nightporter audit verify`. Someone who can write the database file could still cut off the end or rewrite the whole chain consistently. To detect that too, note the head hash that verify prints (the control UI calls it the latest seal) somewhere outside this machine, and check against it later:

```bash
nightporter audit verify
nightporter audit verify --head <hash you noted>
```

### Tool calls and suspicious activity

Every tool call the agent makes or tries is logged too, in both engines and for subagents: when, in which conversation, the tool, what it acted on, whether it ran, failed, was refused, waited for you or was cut off, and why. See **Audit log**, **Tool calls** in the control UI, or `nightporter audit calls`. The log keeps the command, path or address, with known credentials masked and an address's query left out. It does not keep other arguments or results; those are in the conversation. It is hash-chained like the audit log and checked with it. With `RETENTION_DAYS` set, old calls are dropped and the audit log notes where the log was cut.

These calls are flagged:

| Flag | When | Message to you |
| --- | --- | --- |
| `blocked_command` | A command on the fixed blocklist | yes |
| `hostile_command` | Reverse shells, decoded text piped to a shell, `crontab`, `authorized_keys` and similar | yes |
| `credentials` | A command or file path that reaches for credential files or `DATA_DIR` | yes |
| `private_address` | A refused try at a private or cloud-metadata address | yes |
| `secret_untrusted` | A try at a secret in a session that has read untrusted content | yes |
| `repeated_denials` | Five or more refused calls in one conversation within 10 minutes | yes |
| `planted_text` | A result from outside contains known prompt-injection phrases | no, it is common in mail and pages |

A message goes out at most once an hour for each kind, and Overview shows the count for the last 24 hours. Flags are pattern matches: they miss a disguised attempt and can mark harmless work. They do not stop anything; the policy, the sandbox and your approvals do that. A call that was running when the process was killed is not in the log.

## Routines and timers

A named routine combines an operator-written instruction with a fixed interval in seconds or a cron expression, and optionally a custom agent. Cron takes five fields (`cron:0 9 * * 1-5`) or a shortcut such as `@hourly`, `@daily` or `@weekly`, evaluated in the service's `TZ`; after a change of it, the next start works out the next run again. With both a day of the month and a weekday, it runs when either matches, or only when both do if one of them starts with `*`, as in classic cron. When the clocks change, a routine with set hours runs once if its hour repeats, and right after the change if its time is skipped; one with `*` in the hour field, such as `*/15 * * * *`, keeps its pace. Each routine has its own session and recent run history. Saving an existing name changes its instruction and schedule and keeps its paused state. A test run queues an event immediately without changing the schedule.

```bash
nightporter routine save release-digest 3600 "Review release notes and report actionable changes."
nightporter routine save --agent researcher weekday-brief "cron:30 8 * * 1-5" "Brief me on overnight changes."
nightporter routine test release-digest
nightporter routine history release-digest
nightporter routine pause release-digest
nightporter routine resume release-digest
nightporter routine list
```

A routine can run an approved skill instead of, or as well as, an instruction. The skill's `SKILL.md` is put in the run prompt as operator-approved instructions, so the agent does not have to remember to load it. If the skill is later removed, the next run does not call the model: it pauses the routine and sends you one notice.

```bash
nightporter routine save --skill daily-brief morning "cron:30 7 * * 1-5"
nightporter skill schedule daily-brief            # uses the schedule in the skill's frontmatter
nightporter skill schedule daily-brief "0 8 * * *"
```

Use `serve` to process routine events continuously, or run `nightporter once` after queuing a test when the service is stopped.

### Heartbeat and goals

The heartbeat is a routine named `heartbeat` that advances the agent's active goals. Turn it on with `HEARTBEAT_CRON` (provisioned on every start) or with `nightporter heartbeat enable [cron]` or under **Schedules** in the control UI, and pause it with `nightporter heartbeat disable`. While `HEARTBEAT_CRON` is set, only that setting changes the time. Its instruction is fixed in code; the routine's stored instruction is not used. When it fires with no active goals and no offer allowed, it records a quiet outcome without calling the model, so an idle heartbeat costs nothing but a run-log row (it still counts toward `MAX_RUNS_PER_DAY`).

```bash
nightporter heartbeat enable "0 9-18 * * 1-5"
nightporter goal list
nightporter goal show renew-passport
nightporter goal pause renew-passport
nightporter offers
nightporter offers reopen tidy-downloads
```

The agent can schedule its own one-shot follow-ups with `set_followup`, at least a minute ahead and at most 20 at a time. **Schedules** in the control UI lists them and can cancel one, as do `nightporter timer list` and `nightporter timer cancel <id>`.

### Start on an event

A routine can start on incoming events instead of a schedule: an email, a plugin's event, or an event your webhook sends under its own `source`. Create one under **Schedules** in the control UI, or:

```bash
nightporter routine save --on email --where "from=@vendor.example" --where "subject~invoice" \
  invoices "Save the attached invoice and add a line to invoices.md."
nightporter routine save --on github --where "data.issue.labels.name=bug" triage "Suggest a severity and an owner."
```

- `field=value` is an exact match and `field~value` means contains; both ignore case. All conditions must hold, at most five. A dot reaches into the payload, and a list matches when any of its items does.
- For email, `from=` compares the sender's address, not the display name, and `from=@vendor.example` matches everyone at that domain. A From address can be forged unless your mail provider checks it, so a condition picks events; it does not make them trusted.
- The event runs in its own session, alone, with your instruction, agent and skill. It stays untrusted: what it says is data, and [the untrusted-session rules](architecture.md#trust-and-taint) apply to the run.
- An event starts one routine, the first match by name. While a routine is paused, its events are handled like any other, and the run is told not to do the routine's work.
- At most 6 runs an hour start (`--max-per-hour`, 1 to 60). More events wait their turn; once a day of runs is waiting, new ones are set aside under dead events in Logs, with one notice a day.
- The runtime's own events (chat, control UI, CLI, timers, approvals, task results) cannot start a routine.

The agent can propose a routine with `save_routine`. That always waits for your approval, which shows the instruction and when it runs.

## Webhook delivery

Set `DELIVERY_WEBHOOK_URL` to a trusted HTTPS receiver. Loopback HTTP endpoints are supported for local development. The runtime POSTs JSON containing the message ID, inbox ID, channel, body, metadata and idempotency key. Return a 2xx response after accepting the message (a redirect is not followed), and deduplicate retries using the `Idempotency-Key` header. Approved sends arrive on the `external` channel, and the receiver owns final delivery to the destination.

When Discord is configured, notifications and approval requests go there instead, and the webhook receives only approved external sends that no connector handles. Without any receiver, messages stay queued.

## Control UI

Open `http://127.0.0.1:8787/ui`. The control UI is a React app built with Vite into `dist/ui` by `bun run build` and served by the agent itself: no second server, no CDN, no third-party origin. [Control UI, screen by screen](control-ui.md) shows all 20 screens, what you can do on each, and the few things that stay in the terminal.

Sign in with your [operator password](#operator-login) or [Tailscale identity](setup/tailscale.md). Until you configure a password, the dashboard accepts `APPROVAL_SECRET`. The dashboard exchanges the credential for an HttpOnly cookie and clears the old tab storage entry. Existing scripts can continue sending `x-approval-secret` after password setup. Rotate that secret separately if exposed.

If `/ui` says the UI is not built, run `bun run build` (or `bun run build:ui`) and restart. `UI_DIR` points the server at another build.

## Health, metrics and the kill switch

```bash
curl --fail-with-body http://127.0.0.1:8787/health
curl --fail-with-body http://127.0.0.1:8787/ready
nightporter remote status  # after login
nightporter system         # host CPU, memory, disk, this process and remote-access posture
nightporter stop          # pause: no new runs, active calls are told to stop
nightporter resume
nightporter silences      # quiet outcomes, for checking the agent stays quiet for the right reasons
nightporter usage 7
```

`stop` and `resume` are also available as `!stop` and `!resume` in Discord and as the switch in the control UI. The agent's own tools can never create or remove the STOP file.

To stop one conversation and leave the rest running, press **Stop** in it or on its card under **Live runs**, or send `!cancel` in its Discord channel. The run is not retried. Its conversation keeps what was done, and says which call was cut off. Files, commands and messages that already took effect stay as they are, and so do follow-ups and background tasks that the run created. Messages you have sent since are read next.

`nightporter doctor` lists each check with ✓, ! (works, but look at it) or ✗ (fix it) and the command that fixes it: whether the agent runs, the model and key, misspelled settings, database, last backup, disk space, sandbox, browser, the Discord and email connections of the running agent, dashboard password and what is reachable from outside. `--json` adds the full report: engine, sandbox probe, workspace and read roots, secrets, chat adapters and connectors, custom agents and skills, Tailscale and telemetry settings.

`GET /health` answers as long as the process serves HTTP. `GET /ready` also checks the database, that the worker holds and renews its inbox lease, and that the scheduler and dispatcher loops are running; use it for container health checks and load balancers. `GET /metrics` stays a JSON snapshot; for time series and traces, export to OpenTelemetry or Langfuse as described in [Observability](observability.md).

Log lines are JSON objects with a `type` field. Lines written while a run is traced also carry `trace_id` and `span_id`, so a log search can jump to the trace.
