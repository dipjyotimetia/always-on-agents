# Configuration

The runtime reads its settings from environment variables when it starts (`src/core/config.ts`). Files in `DATA_DIR` (policy, agents, skills, secrets) are re-read for every batch, so edits to them apply without a restart. `mcp.json` is read at startup.

Annotated templates:

- [`.env.example`](../.env.example) for local and Docker Compose use;
- [`deploy/env.example`](../deploy/env.example) for the systemd unit (`/etc/nightporter/env`).

## Change a setting

`nightporter config` reads and changes the settings file, and saves a change only when the runtime can start with it:

```bash
nightporter config list                       # what the file sets; secrets are hidden (--all: every setting)
nightporter config set MAX_RUNS_PER_DAY=100   # checked, then saved
nightporter config set ANTHROPIC_API_KEY      # a secret is asked for, never taken from the command line
nightporter config unset MAX_RUNS_PER_DAY     # back to the default
nightporter config get WEBHOOK_SECRET --reveal   # print a secret, for example to paste it into another service
nightporter config seal                       # encrypt secrets that were typed into the file by hand
```

Restart the agent to apply it (`nightporter service restart`). A folder or file is saved as a full path. In a container these commands refuse to save: change `.env` beside `compose.yaml` and run `docker compose up -d`. A misspelled name in the file is reported by `nightporter doctor`. The defaults suit most installations: a personal agent needs a model key and little else.

## Where files are kept

A native installation keeps everything in one folder, `~/.nightporter` (`NIGHTPORTER_HOME` moves it):

| Path | Holds |
| --- | --- |
| `config/agent.env` | Plain settings, written by `init` and `nightporter config`. No secrets. |
| `data/` | [`DATA_DIR`](#data_dir-layout). |
| `data/secrets/` | [Every secret the app stores](#stored-secrets), encrypted or hashed. |
| `workspace/` | The only folder the agent may write to. |

Commands use these folders before `init` too, whatever the current directory, so what you do first (a `restore`, for example) is there afterwards. There is one exception: where the current directory has a `data/` with a database (`runtime.db`), a `policy.json` or a `secrets/vault.key`, the default of earlier versions, commands use that one and the `workspace/` next to it. `init` run from there keeps it and writes its full path to the settings file. A `DATA_DIR` or `WORKSPACE_DIR` that you set always wins.

Docker and the system-wide systemd unit choose their own `DATA_DIR`, and the `secrets/` folder in it works the same way.

## Stored secrets

`DATA_DIR/secrets/` has mode `0700` and its files `0600`. The agent's file tools and sandboxed commands cannot reach it.

| File | Holds | How |
| --- | --- | --- |
| `settings.sealed` | Secrets saved by `init` and `nightporter config set`, such as `APPROVAL_SECRET` and API keys | Encrypted |
| `model-keys.sealed` | Provider keys entered on the Models screen | Encrypted |
| `chatgpt.sealed`, `openrouter.sealed` | Sign-ins to model providers | Encrypted |
| `push.sealed` | The devices that get [approval alerts](control-ui.md#approvals), and the key that signs them | Encrypted |
| `operator.argon2` | The dashboard password | Argon2id hash, which cannot be turned back into the password |
| `vault.key` | The key that opens the encrypted files and the [local vault](setup/1password.md) | Plain, unless you [keep it elsewhere](#keep-the-key-elsewhere) |

The encrypted files use AES-256-GCM. They cannot be hashes, because the agent must send the real key to the provider.

**What this protects.** With the key in its default place, a copied settings file, a screen share, a synced dotfile or an encrypted file taken on its own gives nothing away. It does not stop a program that runs as your user, or someone who copies the whole folder: they have the key too.

### Keep the key elsewhere

Move the key off the disk that holds the data, and a copy of `DATA_DIR` alone opens nothing:

```bash
cp ~/.nightporter/data/secrets/vault.key /media/key/nightporter.key
nightporter config set VAULT_KEY_FILE=/media/key/nightporter.key
nightporter service restart && nightporter doctor
rm ~/.nightporter/data/secrets/vault.key
```

With systemd, use [a credential sealed to the machine](setup/linux-systemd.md#encrypt-the-vault-key). The key must be the same one: `serve` refuses to start with another key, or without one, and says which file it could not open. There is no way back from a lost key except to delete the `.sealed` files and enter the secrets again.

### Secrets that stay in plain text

- A line you type into `agent.env` yourself. It works and wins over the encrypted value; `doctor` points it out, and `nightporter config seal` encrypts it.
- `.env` for Docker Compose and `/etc/nightporter/env` for the systemd unit, because Compose and systemd read those files. Enter provider keys on the [Models screen](control-ui.md#models) instead, and they are encrypted.
- The login of the remote CLI on a machine without an OS keyring: a file in `config/`, valid for a day.

## Conventions

- **Booleans** are `true`/`false`, `yes`/`no`, `on`/`off` or `1`/`0`, in any case.
- **A blank value** (`NAME=`) counts as not set, so the default applies. The one exception is `AGENTMAIL_WEBSOCKET_URL`.
- **Paths** are written in full. `~` is not expanded, and a path that starts with it stops startup.
- **Lists** such as `FS_READ_ROOTS`, `SANDBOX_HIDE_PATHS`, `DISCORD_ALLOWED_USER_IDS`, `BROWSER_TRUSTED_HOSTS` and `BRAIN_FALLBACK` are split on commas or colons. `ALLOWED_HOSTS`, `TAILSCALE_USERS`, `TAILSCALE_NODES`, `DISCORD_ALLOWED_CHANNEL_IDS` and `AGENTMAIL_ALLOWED_SENDERS` are split on commas only, so entries can carry a port or a colon.
- **Secrets from files.** For `WEBHOOK_SECRET`, `APPROVAL_SECRET`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `OPENROUTER_API_KEY`, `DISCORD_BOT_TOKEN`, `AGENTMAIL_API_KEY`, `BRAVE_SEARCH_API_KEY`, `EMBEDDINGS_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `VAULT_KEY`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY` and `OTEL_EXPORTER_OTLP_HEADERS`, you can set `NAME_FILE=/path/to/file` instead of `NAME`. The file wins when both are set; one that is missing or empty stops startup. The agent cannot read these files, wherever they are, but they must not be in `WORKSPACE_DIR`. This suits Docker and Compose secrets under `/run/secrets/`.
- **Mistakes stop startup.** An invalid number, boolean, provider or mode, or an entry that could never match (such as a Discord name in place of its number), is an error that names the variable. The runtime never guesses, because a typo in a limit or a guard would otherwise switch it off.

## Environment variables

### Paths

| Variable | Default | Meaning |
| --- | --- | --- |
| `DATA_DIR` | `data` in [the folder of the installation](#where-files-are-kept), or `./data` when that is already in use (it holds a database, a `policy.json` or the vault key) | Runtime state: database, memory, transcripts, operator files. The agent can never read or write it. |
| `WORKSPACE_DIR` | `workspace` next to `DATA_DIR` | The only folder the agent may write to. It must not contain `DATA_DIR` or sit inside it, also through a link, or lie in a hidden folder. |
| `FS_READ_ROOTS` | empty | Extra folders the agent may read. The workspace is always readable. An entry that contains `DATA_DIR`, also through a link, stops startup. |

### HTTP

| Variable | Default | Meaning |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | Bind address. `tailscale` binds to this machine's tailnet IPv4 (see [Tailscale](setup/tailscale.md)). Any address other than `127.0.0.1`, `::1` or `localhost` requires an explicit `APPROVAL_SECRET` of at least 24 characters and a `WEBHOOK_SECRET`. `0.0.0.0` or `::` outside a container also needs `ALLOW_PUBLIC_BIND=true`. See [Remote access](setup/remote-access.md). |
| `ALLOW_PUBLIC_BIND` | `false` | Allow a wildcard `HOST` outside a container. Only behind a firewall that keeps the port off the internet. |
| `PORT` | `8787` | TCP port. |
| `SOCKET_PATH` | unset | Listen on this Unix socket (mode `0600`) instead of TCP. A second process on the same socket refuses to start. The Host header check is skipped on the socket. It must be outside `WORKSPACE_DIR` and differ from `TAILSCALE_SERVE_SOCKET`. |
| `ALLOWED_HOSTS` | empty | Extra `Host` header values accepted besides loopback names (on any port), for example behind a reverse proxy. Include `:port` if clients send it. |
| `TRUSTED_PROXIES` | empty | Addresses or CIDR ranges your reverse proxy connects from, such as `127.0.0.1`. Its `X-Forwarded-For` then names the client for rate limits. Headers from any other address are ignored. See [reverse proxies](setup/remote-access.md#other-tunnels-and-reverse-proxies). |
| `PUBLIC_ORIGIN` | unset | The one `https://` origin that proxy serves, such as `https://agent.example.com`. Turns on browser sign-in through it. Needs `TRUSTED_PROXIES`. |
| `WEBHOOK_SECRET` | empty | HMAC-SHA256 key for signed `POST /events`. It must differ from `APPROVAL_SECRET`: whoever signs events must not be able to approve. |
| `WEBHOOK_REQUIRE_TIMESTAMP` | `false` | Refuse signed events without `x-timestamp`. With a timestamp, the signature covers `<timestamp>.<body>` and the request must be within five minutes of the server clock. |
| `ALLOW_FUNNEL_EVENTS` | `false` | Accept signed webhooks that arrive through Tailscale Funnel: timestamped `POST /events`, and `POST /hooks/<name>` for the services in [`webhooks.json`](setup/webhooks.md). Every other Funnel request is refused either way. |
| `APPROVAL_SECRET` | random per process | Operator secret for the control UI, `/api/*` and `/events/approval`. Set it before startup, since the random default changes on every restart. It cannot be empty. |
| `DOCKER_LOOPBACK` | `false` | Compose enables this for its loopback-only published port so the Docker bridge can carry localhost login requests. Keep disabled on externally published ports. |
| `ENABLE_UI` | `true` | Serve the control UI at `/` and `/ui`, and the control API under `/api/`. |
| `UI_DIR` | `dist/ui` beside the server | Directory of the built control UI (`index.html` and `assets/`). Unset finds the build `bun run build` makes, or, in a standalone executable, the UI compiled into it. Set, it wins over both. |

### Outbound proxy

For a machine that reaches the internet only through a proxy. See [Behind a proxy](setup/sandboxes.md#behind-a-proxy) for what uses it and for certificates.

| Variable | Default | Meaning |
| --- | --- | --- |
| `HTTPS_PROXY` | unset | The proxy for `https://` addresses and secure websockets, such as `http://proxy.example:3128` or `http://user:password@proxy.example:3128`. The proxy itself may be at an `http://` or `https://` address; without a scheme, `http://` is meant. SOCKS proxies stop startup. Set it with `nightporter config set HTTPS_PROXY`, which asks for it, or from a file with `HTTPS_PROXY_FILE`, because it may hold a password. |
| `HTTP_PROXY` | unset | The same for `http://` addresses. |
| `ALL_PROXY` | unset | Used for whichever of the two is not set. |
| `NO_PROXY` | empty | What is reached directly, separated by commas: names (their subdomains included), addresses, CIDR ranges such as `10.0.0.0/8`, or `*`. A name or address may carry a port. This machine (`localhost`, `127.0.0.0/8`, `::1`) is always reached directly. |

The lower-case names work too, and win over the upper-case ones.

### Tailscale

| Variable | Default | Meaning |
| --- | --- | --- |
| `TAILSCALE_USERS` | empty | Tailnet logins (`you@example.com`) allowed to operate the UI without the operator secret. Empty turns Tailscale sign-in off. |
| `TAILSCALE_NODES` | empty | Optional device allow-list for Tailscale sign-in: MagicDNS names (`laptop` or `laptop.tailnet.ts.net`) or stable node IDs. Empty allows every untagged device of a listed user. |
| `TAILSCALE_HOSTNAME` | unset | MagicDNS name the UI is served at, accepted as a `Host` value. `auto` asks tailscaled at startup. |
| `TAILSCALE_SERVE_SOCKET` | unset | Private Unix socket for `tailscale serve unix:<path>`. Identity headers are read only on this socket. It must be outside `WORKSPACE_DIR`. |
| `TAILSCALE_SOCKET` | `/var/run/tailscale/tailscaled.sock` | tailscaled's LocalAPI socket. |

### Model and engine

| Variable | Default | Meaning |
| --- | --- | --- |
| `ENGINE` | `native` | `native` (this repository's loop) or `claude-agent-sdk`, which runs Claude only: it needs `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`, and `BRAIN` as `auto` or `anthropic`. See [Engines](architecture.md#engines). |
| `BRAIN` | `auto` | `auto`, `mock`, `anthropic`, `openai`, `gemini` or `openrouter`. `auto` picks Anthropic, then OpenAI, Gemini and OpenRouter, depending on which API key is set (`OPENAI_AUTH=chatgpt` counts as one), and otherwise the offline mock. An explicit provider without its key stops startup, except where you can [sign in](#api-key-or-subscription) instead: then work waits until you do. |
| `BRAIN_FALLBACK` | empty | Providers tried in order when a call to the primary fails, for example `openai,gemini`. Providers without a key are skipped. A request that Claude's safety checks decline also goes to the next provider; without one, the run fails and is not tried again. When all fail and one was down or overloaded, the event waits and tries again as in any outage, even if a fallback failed for another reason such as a bad key. |
| `ANTHROPIC_API_KEY` | unset | Anthropic key. |
| `CLAUDE_CODE_OAUTH_TOKEN` | unset | Token of your Claude subscription, for `ENGINE=claude-agent-sdk` only. That engine uses it instead of `ANTHROPIC_API_KEY` when both are set. See [API key or subscription](#api-key-or-subscription). |
| `ANTHROPIC_MODEL` | `claude-sonnet-5-6` | Anthropic model. `claude-opus-5-6` is stronger at twice the price, and needs an Anthropic organization with 30-day data retention. |
| `ANTHROPIC_BASE_URL` | `https://api.anthropic.com` | Anthropic API base URL. |
| `PROMPT_CACHE_TTL` | `1h` | How long Claude's prompt cache keeps a conversation between messages: `1h` or `5m`. See [Prompt caching](#prompt-caching). |
| `OPENAI_AUTH` | `api-key` | What pays for OpenAI calls: `api-key`, or `chatgpt` for your ChatGPT plan, after `nightporter chatgpt login`. See [API key or subscription](#api-key-or-subscription). |
| `OPENAI_API_KEY` | unset | OpenAI key. Not used with `OPENAI_AUTH=chatgpt`. |
| `OPENAI_MODEL` | `gpt-5.5` | OpenAI model. |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | OpenAI API base URL. |
| `GEMINI_API_KEY` | unset | Gemini key. Falls back to `GOOGLE_API_KEY`. |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Gemini model. |
| `GEMINI_BASE_URL` | unset | Gemini API base URL override. |
| `OPENROUTER_API_KEY` | unset | OpenRouter key. Used instead of a sign-in when both exist. |
| `OPENROUTER_MODEL` | `anthropic/claude-sonnet-5.6` | Model as OpenRouter names it. It must be able to call tools; `nightporter openrouter models` lists those. |

A custom agent can name a model from another provider (`claude-*`, `gpt-*`, `o<digit>*`, `chatgpt-*`, `gemini-*`). If that provider has no key, the primary provider and model are used. With `BRAIN=openrouter`, an agent can name any OpenRouter model, such as `google/gemini-3.8-flash`.

### API key or subscription

| Provider | API key | Subscription or sign-in |
| --- | --- | --- |
| OpenAI | `OPENAI_API_KEY` | ChatGPT plan: sign in, `OPENAI_AUTH=chatgpt` |
| OpenRouter | `OPENROUTER_API_KEY` | OpenRouter account: sign in, `BRAIN=openrouter`. Paid from your credits there |
| Claude, `ENGINE=claude-agent-sdk` | `ANTHROPIC_API_KEY` | Claude plan: `CLAUDE_CODE_OAUTH_TOKEN` |
| Claude, `ENGINE=native` | `ANTHROPIC_API_KEY` | Not possible: a plan's token works only through the Agent SDK |
| Gemini | `GEMINI_API_KEY` | Not supported here |

Sign in on the control UI's [Models screen](control-ui.md#models), from any device, or in the terminal. If the agent's main provider is signed out, new work waits instead of failing, and the overview says so. Signing in needs no restart.

API keys and the Claude plan's token can be entered on the Models screen too, or set in the terminal with `nightporter config set`. A key entered on the screen:

- is checked with the provider, then used at once and after a restart. A Claude plan's token cannot be checked: the first run shows whether it works.
- is stored encrypted in [`DATA_DIR/secrets`](#stored-secrets), is never shown again, and is left out of backups.
- replaces the same key in the settings until you change that setting or remove the key on the screen: the last change counts.
- never moves the agent to another provider by itself. To remove the key that the agent uses now, switch to another provider first, or enter a new key in its place.

### Switching while it runs

The Models screen can change the provider, the model and the engine without a restart. A run that has started keeps its model and engine. The model is checked with the provider first, and you can switch anyway if the provider has no list to check against.

- The choice is kept in `DATA_DIR/model.json` and wins over `ENGINE`, `BRAIN`, `OPENAI_AUTH` and the `*_MODEL` settings, also after a restart. It ends when you change one of those settings later: the last change counts.
- For Claude you also choose the engine: this repository's loop, or the Claude Agent SDK. The other providers use the first. The SDK is not offered with `SANDBOX=docker`, and refuses to start without `socat` where bubblewrap is used.
- A conversation goes on after a change of engine: the other engine gets the messages so far, long ones shortened. An approval that waits for one of the SDK's own tools, such as `Bash`, does not carry over; the agent asks again.

The agent never moves from a subscription to an API key by itself. `BRAIN_FALLBACK` does so only if you list another provider.

**ChatGPT plan.** OpenAI's [Sign in with ChatGPT](https://developers.openai.com/siwc/token-sharing-open-source) lets an open-source app that you run yourself use your plan.

```bash
nightporter chatgpt login     # prints an address to open, then offers to save the settings
nightporter chatgpt status    # the account, and the models your plan offers
nightporter chatgpt logout
```

- The browser may be on another machine. Its last page then does not load: paste that page's address into the terminal. An SSH tunnel (`ssh -L 1455:127.0.0.1:1455 your-server`) works too.
- In Docker, run `docker compose run --rm agent chatgpt login`, then add the settings it prints to `.env`.
- The sign-in is stored encrypted in [`DATA_DIR/secrets`](#stored-secrets). Backups leave it out, so sign in again on a new machine. The agent renews it. It ends after 30 days without use.
- The model must be one that your plan offers; `chatgpt login` picks one if `OPENAI_MODEL` is not.
- `OPENAI_BASE_URL` must stay at its default.

**OpenRouter.** One account gives models of many providers. [Its sign-in](https://openrouter.ai/docs/guides/overview/auth/oauth) makes an API key for this installation.

```bash
nightporter openrouter login     # prints an address; paste back the code it ends with
nightporter openrouter status    # whether it works, and whether the agent uses it
nightporter openrouter models    # the models that can call tools
nightporter openrouter logout
```

- The key is stored encrypted in [`DATA_DIR/secrets`](#stored-secrets), and backups leave it out. Signing out forgets it here; delete it in [OpenRouter's settings](https://openrouter.ai/settings/keys) too.
- Costs are what OpenRouter reports for each call, not the price list.
- Your prompts pass through OpenRouter to the provider it picks. Choose which providers may see them in its privacy settings.

**Claude plan.** Run `claude setup-token` (part of Claude Code) and sign in, then save the token it prints. It lasts a year. The standalone executable also needs Claude Code itself: it uses the `claude` on its `PATH`, version 2.1.326 or later. A service keeps the `PATH` it was installed with, so run `nightporter service install` again after you install Claude Code.

```bash
nightporter config set ENGINE=claude-agent-sdk CLAUDE_CODE_OAUTH_TOKEN
```

Or paste it on the Models screen, under Anthropic, and choose **Use this provider**.

- Use only your own token, on your own agent. Anthropic [does not allow](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) an app to offer Claude sign-in or to run other people's requests on a plan, and says that developers building products should use an API key. It also [says](https://support.claude.com/en/articles/15036540) that Agent SDK use counts against your plan's limits for now, a rule it has changed before. An API key avoids the question.
- The [differences between the engines](architecture.md#engines) apply. For example, only the native engine offers secret tools, plugin tools and remote MCP servers.
- `ANTHROPIC_BASE_URL` must stay at its default.

**When a plan is used up**, the message waits and is tried again for about six hours, as in any outage. After that it is in the dead-letter list, where you can retry it. It is the same when Claude no longer accepts your plan's token, because it ran out after a year or you revoked it: enter a new one. What waits is tried again at once when you sign in, enter a key or choose another model on the Models screen. The costs shown for a subscription are what the same tokens would cost with an API key; you are not billed for them, but the budgets still count them.

**Gemini** has no subscription option: Google [does not let](https://www.geminicli.com/docs/resources/tos-privacy) other software use the sign-in of its own tools, and may suspend an account over it.

### Budgets and limits

The per-run and per-day limits must be above 0: `0` stops startup, since it would leave every message waiting. To pause the agent, use `nightporter stop`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MAX_TURNS_PER_RUN` | `40` | Model turns per run. |
| `MAX_TOKENS_PER_RUN` | `400000` | Tokens per run. Every model call sends the conversation again, and each time counts. |
| `CONTEXT_MAX_TOKENS` | `80000` | About how many tokens of conversation one model call may carry, at least 4000, counted as four characters each. The instructions and tools come on top, and code or languages other than English take more tokens than counted, so keep it near half of what the model can read. Lower it for a small local model. Native engine only; see [Compaction](tools-and-agents.md#memory-skills-and-checkpoints). |
| `MAX_WALL_MS_PER_RUN` | `600000` | Wall time per run, in milliseconds, at least 1000. A run that uses it up is not tried again by itself: you get a message, and the conversation keeps what it did, so you can tell the agent to go on. When the model never answered in that time, the run is tried again. |
| `MAX_RUNS_PER_DAY` | `200` | Runs per UTC day. When this or the token limit is used up, queued work waits until midnight UTC; you get one message about it and the control UI shows it. |
| `MAX_TOKENS_PER_DAY` | `5000000` | Tokens per UTC day. |
| `OPERATOR_RESERVE_PERCENT` | `20` | The part of both daily limits that is kept for you, from 0 to 90. Once background work (routines, webhooks, email, tasks) has used the rest, it waits until midnight UTC and you get one message about it, while your own messages and approvals still run. Your messages count toward the limits too. `0` shares the whole day. A spend wallet has no such reserve. |
| `MAX_BACKGROUND_TOKENS_PER_HOUR` | `1000000` | Tokens that background work may use in one clock hour, so that a routine or webhook stuck in a loop cannot use up the day before you notice. Past it, background work waits for the next hour and your own messages still run. A run that has started is finished first, so the total can go over by what the running ones use. You get one message a day about it. `0` turns the limit off. |
| `MAX_BUDGET_USD_PER_RUN` | `2` | Spend cap per run, including subagents, for the Claude Agent SDK engine. Also the amount a funded spend wallet reserves before each run. |
| `VAULT_KEY` | unset | 64 hex characters that encrypt [the stored secrets](#stored-secrets) and the local vault. When unset, the first secret saved creates `DATA_DIR/secrets/vault.key` (mode `0600`). `VAULT_KEY_FILE` works too. |
| `RETENTION_DAYS` | `0` | Days of finished history to keep. When set, an hourly sweep deletes done inbox events, sent or suppressed outbox rows, session-search index rows, settled approvals, sessions of background tasks and one-off events, logged tool calls, and per-run transcript files older than this. The event that started a background task is kept while the task still waits for a follow-up, an approval or a retry. Pending, failed, dead-lettered and uncertain rows, the run log, the secret audit and the audit log are kept. A long history goes in batches, so after you first set this it can take an hour or so to catch up. `0` keeps everything. Tool replay entries (`idempotencyKey`) always expire after 7 days. |

### Concurrency

| Variable | Default | Meaning |
| --- | --- | --- |
| `WORKER_CONCURRENCY` | `3` | Sessions processed at once (1 to 64). With 2 or more, background work leaves the last place free for your messages and approvals. |
| `SUBAGENT_CONCURRENCY` | `5` | Subagents run in parallel by `delegate` (1 to 64). |

### Host access and sandbox

| Variable | Default | Meaning |
| --- | --- | --- |
| `SANDBOX` | `auto` | `auto` uses bubblewrap when it can create a sandbox, `bwrap` requires it (startup fails otherwise), `docker` requires an offline [Docker container per command](setup/docker-commands.md) with the native engine, `none` turns it off. Without a sandbox every `run_command` needs approval. |
| `EXECUTOR_SOCKET` | `/run/nightporter-executor/command.sock` | Absolute path to the [restricted Docker executor](setup/docker-commands.md) socket. |
| `SANDBOX_DOCKER_IMAGE` | `alpine:3.22` | Preloaded local BusyBox-compatible image. Pin an approved digest for long-lived deployments. |
| `SANDBOX_NETWORK` | `false` | Give sandboxed commands the whole network, your LAN and this machine's own services included. |
| `SANDBOX_ALLOWED_HOSTS` | empty | The only hosts sandboxed commands may reach, separated by commas: `registry.npmjs.org,*.example.com,api.example.com:443`. See [Let commands reach some hosts](#let-commands-reach-some-hosts). |
| `SANDBOX_HIDE_PATHS` | empty | More paths to hide from file tools and sandboxed commands. Always hidden, whatever you set: `DATA_DIR`, `BACKUP_COPY_DIR`, `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.azure`, `~/.kube`, `~/.docker`, `~/.netrc`, `~/.config/gcloud`, `~/.config/gh`, `~/.config/op`, the operator CLI config directory, `~/.op` and `~/.password-store`, the settings file and every `NAME_FILE` of a secret. |
| `COMMAND_TIMEOUT_MS` | `120000` | Timeout for one command, in milliseconds, at least 1000. |
| `WEB_FETCH_ALLOW_PRIVATE` | `false` | Let `web_fetch` and the browser reach private and loopback addresses. Cloud metadata addresses (169.254.0.0/16, `fe80::/10`, `fd00:ec2::254`) stay blocked. |
| `WEB_READ_UNTRUSTED` | `links` | What an untrusted session may read on the web without approval. `links`: addresses it was given or found on a page, and searches. `any`: every public address. `ask`: nothing. See [Reading the web](tools-and-agents.md#reading-the-web). |

#### Let commands reach some hosts

Commands are offline by default. To let them install packages or call one API, without opening everything, list the hosts:

```bash
SANDBOX_ALLOWED_HOSTS=registry.npmjs.org,pypi.org,files.pythonhosted.org
```

It works with every model provider and with both engines. In the native engine the command keeps its empty network, and a proxy inside the runtime checks each host it asks for. The Claude Agent SDK gets the same list for its own sandbox.

- `example.com` is that name only. `*.example.com` is every name below it, but not `example.com` itself. Without a port, every port is allowed.
- It needs bubblewrap and `socat` (`sudo apt install socat`). Without `socat` the service does not start. If `SANDBOX=auto` finds no working bubblewrap, commands are not held to the list, and every one waits for your approval.
- It cannot be combined with `SANDBOX_NETWORK=true`, `SANDBOX=none` or `SANDBOX=docker`; startup says so.
- It also holds commands that use a [secret](#secretsjson). Add the hosts those need.
- In the native engine, private addresses stay closed unless `WEB_FETCH_ALLOW_PRIVATE=true`, also when you list them. Cloud metadata addresses are always closed.
- Programs must honour `HTTPS_PROXY`. curl, git over HTTPS, npm and pip do, and Node.js from 22.21 or 24.5. Anything else, such as SSH or a database client, stays offline.
- When a host is refused, the command's output names it, so the agent can tell you what to add.
- Output of these commands counts as untrusted.
- An allowed host is also a way out for data, for instance by publishing a package or a gist. Keep the list short, and prefer full names to wildcards.

### Web search

Set one to offer `web_search` in the native engine. With both, SearXNG is used.

| Variable | Default | Meaning |
| --- | --- | --- |
| `SEARXNG_URL` | unset | Base URL of your [SearXNG](https://docs.searxng.org/) instance; a private address is fine. Its `search.formats` setting must include `json`. |
| `BRAVE_SEARCH_API_KEY` | unset | Key for the [Brave Search API](https://brave.com/search/api/). `BRAVE_SEARCH_API_KEY_FILE` reads it from a file. |

### Browser

| Variable | Default | Meaning |
| --- | --- | --- |
| `BROWSER` | `true` | Offer the `browser_*` tools. |
| `BROWSER_HEADLESS` | `true` | Run Chromium headless. Set false to sign in to sites once with a visible browser. |
| `BROWSER_EXECUTABLE` | unset | Chrome or Chromium binary. Unset uses Playwright's own download. |
| `BROWSER_TRUSTED_HOSTS` | empty | Host globs (such as `*.mycompany.com`) whose page content does not mark the session untrusted. Every frame in the page must match too. |
| `PLAYWRIGHT_BROWSERS_PATH` | Playwright default | Read by Playwright: where its Chromium download lives. |

### Heartbeat, learning and outreach

| Variable | Default | Meaning |
| --- | --- | --- |
| `HEARTBEAT_CRON` | unset | Cron for the `heartbeat` routine that advances active goals, such as `0 * * * *`. On start the runtime creates the routine, or gives it the new cron (and resumes it) when the value changed. With the same cron an existing routine is left alone, so a pause from `nightporter heartbeat disable` survives restarts. Unset leaves an existing routine as it is. |
| `LEARNING` | `true` | [Learn from conversations](tools-and-agents.md#learning). The first start creates the `learn` and `dream` routines at their usual times; pausing one keeps it off. `false` creates neither, and a `learn` run then does nothing. |
| `LEARN_CRON` | unset | Cron for the `learn` routine, provisioned like the heartbeat. Its usual time is `20 * * * *`. |
| `DREAM_CRON` | unset | Cron for the `dream` routine, provisioned the same way. Its usual time is `30 3 * * *`. When the cron changes, the routine's instruction is reset to the built-in one. |
| `OUTREACH_MAX_PER_DAY` | `1` | Offers (`offer_help`) allowed in any 24 hours, 0 to 24. `0` turns offers off. |
| `OUTREACH_HOURS` | `9-18` | Local hours when an offer may be sent, start inclusive and end exclusive, in the process time zone (`TZ`). Wraps past midnight, such as `22-6`. `0-24` allows any hour. An invalid value stops startup. |

The crons are checked at startup; an invalid expression stops it.

### Search by meaning

The agent finds its notes by word. With an embeddings service it also finds those that say the same in other words. Any service with an OpenAI-compatible `/embeddings` endpoint works.

| Variable | Default | Meaning |
| --- | --- | --- |
| `EMBEDDINGS_URL` | unset | Base URL with the version, such as `http://127.0.0.1:11434/v1`. A private address is fine. Set it together with `EMBEDDINGS_MODEL`, or neither. |
| `EMBEDDINGS_MODEL` | unset | The model's name at that service. |
| `EMBEDDINGS_API_KEY` | unset | Key, if the service needs one. `EMBEDDINGS_API_KEY_FILE` reads it from a file. Your model provider's key is never used for this. |

To keep everything on your machine, install [Ollama](https://docs.ollama.com/api/openai-embeddings), run `ollama pull all-minilm`, and set:

```bash
EMBEDDINGS_URL=http://127.0.0.1:11434/v1
EMBEDDINGS_MODEL=all-minilm
```

- **What is sent:** the text of your notes, goals and progress files, your messages, and what the agent searches for. Values of secrets the agent has used since it started are masked, and notes written from untrusted content are left out. With a service outside your machine, that text leaves it.
- **When:** each fact once after a start and again when it changes, and each message. The vectors are kept in memory alone.
- **Cost:** a service that charges bills you directly; its use is not part of the agent's budgets. More messages also get the full 4,000 characters of notes, about 1,000 tokens.
- **When it fails:** a message waits at most 3 seconds, then notes are found by word. A message longer than the model takes is looked up by its first 500 characters. The log says `memory.embeddings_failed`, and the service is tried again after a minute.

### Delivery and identity

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENT_NAME` | `Personal agent` | Label shown in the UI and routine listings. |
| `DELIVERY_WEBHOOK_URL` | unset | Trusted HTTPS receiver for outbox messages. Loopback HTTP works for local development. See [Operating the service](operations.md#webhook-delivery). |
| `TZ` | system | Read by the process: the time zone cron routines are evaluated in, such as `Australia/Sydney`. An unknown one stops startup. |

### Discord

| Variable | Default | Meaning |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | unset | Bot token. Turns the Discord adapter on. |
| `DISCORD_ALLOWED_USER_IDS` | empty | Discord user IDs allowed to talk to the agent and press approval buttons. Required when the token is set. |
| `DISCORD_CHANNEL_ID` | unset | Channel for notifications and server messages. Unset, the bot listens to DMs only and notifies the first allowed user by DM. |
| `DISCORD_ALLOWED_CHANNEL_IDS` | empty | Other guild channels the bot listens in. DMs from allowed users and `DISCORD_CHANNEL_ID` are always accepted; other guild channels are ignored. |
| `DISCORD_APPROVALS` | `on` | `on`: Approve and Deny buttons. `deny-only`: only Deny, approve in the control UI or CLI. `off`: no buttons. Anything but `on` also turns off `!untaint`. |

See [Discord setup](setup/discord.md).

### Email (AgentMail)

| Variable | Default | Meaning |
| --- | --- | --- |
| `AGENTMAIL_API_KEY` | unset | AgentMail API key. Set it together with `AGENTMAIL_INBOX_ID`, or neither. |
| `AGENTMAIL_INBOX_ID` | unset | The inbox the agent reads and sends from, such as `my-agent@agentmail.to`. |
| `AGENTMAIL_ALLOWED_SENDERS` | empty | Senders (`you@example.com` or `@example.com`) whose mail becomes events. Empty accepts all. |
| `AGENTMAIL_BASE_URL` | `https://api.agentmail.to` | API base URL. EU region: `https://api.agentmail.eu`. |
| `AGENTMAIL_WEBSOCKET_URL` | `wss://ws.agentmail.to` | Realtime websocket. Set it empty to poll only. EU region: `wss://ws.agentmail.eu`. |

See [Email setup](setup/email.md).

### Secrets

| Variable | Default | Meaning |
| --- | --- | --- |
| `OP_SERVICE_ACCOUNT_TOKEN` | unset | 1Password service account token. Read once at startup and removed from the environment. |
| `OP_SERVICE_ACCOUNT_TOKEN_FILE` | unset | File holding the token, for Docker and Compose secrets. |

Under systemd, the token is best passed as a credential named `op_service_account_token` (`LoadCredential=`), which the runtime reads from `$CREDENTIALS_DIRECTORY` before the two variables above. See [1Password setup](setup/1password.md).

### Observability

Traces and metrics over OTLP/HTTP, and Langfuse as a second trace destination. Everything is off until an endpoint or Langfuse keys are set. See [Observability](observability.md) for the span tree, the metric list and setup guides.

| Variable | Default | Meaning |
| --- | --- | --- |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | Base URL of an OTLP/HTTP receiver, such as `http://localhost:4318`. Traces go to `<base>/v1/traces` and metrics to `<base>/v1/metrics`. Only OTLP/HTTP with JSON bodies is sent; gRPC (`:4317`) is not supported. |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | unset | Full traces URL, used as given. Overrides the base for traces. |
| `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` | unset | Full metrics URL, used as given. Metrics are exported only when this or the base is set. |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | `key=value,key=value` headers for the OTLP endpoint only (never sent to Langfuse). Accepts `_FILE`. Values may be URL-encoded. |
| `OTEL_SERVICE_NAME` | `nightporter` | `service.name` resource attribute. |
| `OTEL_RESOURCE_ATTRIBUTES` | unset | Extra resource attributes, `key=value,key=value`. |
| `OTEL_TRACES_SAMPLER` | `parentbased_always_on` | `always_on`, `always_off`, `traceidratio`, `parentbased_always_on`, `parentbased_always_off` or `parentbased_traceidratio`. |
| `OTEL_TRACES_SAMPLER_ARG` | unset | Ratio from 0 to 1 for the `traceidratio` samplers. |
| `OTEL_CAPTURE_CONTENT` | `false` | Put prompts, replies, tool arguments and results on spans sent to the OTLP endpoint. |
| `OTEL_SDK_DISABLED` | `false` | Turns every destination off, Langfuse included. |
| `LANGFUSE_ENABLED` | `true` | Allows export only with configured credentials. Set `false` to skip Langfuse and its key files while keeping other OTLP exports active. |
| `LANGFUSE_PUBLIC_KEY` | unset | Langfuse public key (`pk-lf-...`). Accepts `_FILE`. |
| `LANGFUSE_SECRET_KEY` | unset | Langfuse secret key (`sk-lf-...`). Accepts `_FILE`. Langfuse export is on when the secret key and either the public key or a project id are set. |
| `LANGFUSE_PROJECT_ID` | unset | When set, Langfuse gets `Authorization: Bearer <secret key>` and a `langfuse-project-id` header. When unset, `Basic <public:secret>`. |
| `LANGFUSE_BASE_URL` | `https://cloud.langfuse.com` | Langfuse URL. Spans go to `<url>/api/public/otel/v1/traces`. Use `https://us.cloud.langfuse.com` for the US region or your own host when self-hosting. |
| `LANGFUSE_CAPTURE_CONTENT` | `false` | Put content on spans sent to Langfuse. `setup.sh --with-langfuse` writes `true`, since that Langfuse runs on the same machine. |
| `LANGFUSE_ENVIRONMENT` | unset | `langfuse.environment` on every span, and `deployment.environment.name` on the resource. |
| `TELEMETRY_CAPTURE_UNTRUSTED` | `false` | Export content of untrusted sessions (webhook, email and other untrusted events, runs that read web pages, MCP output or untrusted browser pages) and untrusted tool results. Off: such content becomes `[withheld: untrusted content, N chars]`. |
| `TELEMETRY_REDACT_PII` | `true` | Mask e-mail addresses, phone numbers, card numbers, IBANs, IP addresses and credential-shaped strings in exported text, after secret redaction. Best effort. |
| `TELEMETRY_REDACT_PATTERNS_FILE` | unset | A file of extra masking patterns, one regex per line, optionally `name=regex`. Invalid lines are reported at startup and by `doctor`, not fatal. |
| `TRACE_URL_TEMPLATE` | unset | An http(s) URL with `{traceId}` in it. The control UI links each run's trace id to it. |

Captured content always passes through secret redaction first, then personal-data masking. `LANGFUSE_*` keys and OTLP headers are never passed to sandboxed commands, MCP servers or the Claude Agent SDK. [Observability: content and privacy](observability.md#content-and-privacy) has the full rules and recommended settings.

### Backup, updates and schema

Read by `nightporter backup`, `backup verify`, `restore` and on start. See [Backup and restore](backup-and-restore.md).

| Variable | Default | Meaning |
| --- | --- | --- |
| `UPDATE_CHECK` | `true` | The running agent asks GitHub every six hours whether there is a newer release, shows it in the control UI and sends you one message a day after it came out. It installs nothing. GitHub sees your address and nothing about you. `false` stops it; *Check for updates* on the System screen still works. |
| `BACKUP_KEEP` | `7` | The running agent makes one verified backup a day in `DATA_DIR/backups` and keeps this many. `0` turns the daily backup off. |
| `BACKUP_COPY_DIR` | unset | A second place for each daily backup, such as another disk. The folder must exist (an unmounted disk is reported, not filled in) and lie outside `DATA_DIR` and the workspace. Copies go to `nightporter-<instance>/` inside it, and the agent cannot read them. |
| `BACKUP_PASSPHRASE_FILE` | unset | File holding the passphrase that encrypts (and opens) backup archives. `--passphrase-file` overrides it. |
| `BACKUP_PASSPHRASE` | unset | The passphrase itself, when no file is given. At least 12 characters. Pass it to `docker compose exec -e BACKUP_PASSPHRASE` by name; do not put it in `.env`, which the agent receives. |
| `NIGHTPORTER_SERVER` | `http://localhost:` and `PORT` | The server that `login`, `whoami`, `logout` and `remote` talk to. |
| `NIGHTPORTER_CREDENTIAL_STORE` | OS keyring | `file` keeps the CLI login in a private file instead. |
| `NIGHTPORTER_VERSION` | set by the image | Build version recorded in backup manifests; `package.json`'s version otherwise. A standalone executable uses the version compiled into it. |
| `NIGHTPORTER_COMMIT` | set by the image | Source revision reported by `nightporter version` and `doctor`. |
| `NIGHTPORTER_HOME` | `~/.nightporter` | The [folder](#where-files-are-kept) of a native installation. A full path. `scripts/setup.sh` uses the same name for the folder of a Docker installation. |
| `NIGHTPORTER_ENV_FILE` | `~/.nightporter/config/agent.env` | Settings file written by `nightporter init`. Every command reads it on start, with the secrets saved for it, and fills in variables that are not already set, so the environment always wins. `none` turns it off. |

### Docker Compose only

These are read by [`compose.yaml`](../compose.yaml), not by the runtime.

| Variable | Meaning |
| --- | --- |
| `INSTALL_BROWSER` | Build argument. `false` builds an image without Chromium (and sets `BROWSER=false`). |
| `OP_TOKEN_FILE` | Host file holding the 1Password token, mounted as a Compose secret. |
| `TS_AUTHKEY` | Auth key for the Tailscale sidecar. |
| `TS_HOSTNAME` | Tailnet machine name of the sidecar (default `nightporter`). |

## DATA_DIR layout

| Path under `DATA_DIR` | Contents |
| --- | --- |
| `runtime.db` | Events, timers, routines, sessions, approvals, outbox, run history, secret audit log and the session search index. |
| `memory/` | `instructions.md` (operator-owned), the memory index, notes, progress files, goals in `goals/<slug>.md` and the dreaming buffer `buffer.md`. The agent changes goals and the buffer only through their tools, never `write_memory`. Notes recorded while a session has read untrusted content go to `notes/inferred.md`, not the buffer. |
| `transcripts/` | Per-run transcript snapshots. |
| `STOP` | Present while the agent is paused. Its presence stops new runs and signals active calls to stop. |
| `policy.json` | Operator tool policy (optional; defaults are built in). |
| `secrets.json` | The secret catalog (optional). |
| `mcp.json` | MCP servers to connect (optional). |
| `webhooks.json` | Services that may [send events](setup/webhooks.md) (optional). |
| `plugins.json` | Which [plugins](plugins.md) run, with their settings (optional). |
| `plugins/` | Your own plugins: `<name>.ts` or `<name>/index.ts`, whose code runs inside the agent's process, or an [Agent Plugin](plugins.md#agent-plugins) with a `<name>/plugin.json`. |
| `plugin-data/` | What Agent Plugins keep, a folder each. |
| `pricing.json` | Per-model price overrides (optional). See [Model prices](#model-prices). |
| `agents/` | Custom agent definitions, one `<name>.md` each. |
| `skills/` | Approved skills, one `<name>/SKILL.md` each, with any files it refers to. |
| `skills-pending/` | Skills the agent proposed, waiting for review. |
| `checkpoints/` | Shadow git store of workspace snapshots. |
| `browser-profile/` | Chromium profile, so sites you sign in to stay signed in. |
| `secrets/` | Keys, sign-ins and the password hash. See [Stored secrets](#stored-secrets). |
| `sdk-home/` | Home directory of Claude Agent SDK runs. |
| `model.json` | The provider, engine and model chosen on the Models screen. See [Switching while it runs](#switching-while-it-runs). |
| `update.json` | The release that did not start here, so the nightly update skips it. |
| `backups/` | Mode `0700`. Default backup archives (`backup-<time>.npbak`) and the data a restore replaced (`pre-restore-<time>/`). Never in a backup. |

Like the rest of `DATA_DIR`, `backups/` is out of reach of the agent's file tools and hidden from sandboxed commands. Back up with `nightporter backup`, not by copying `runtime.db` while the service runs: a copy without its `-wal` file can be missing recent writes. See [Backup and restore](backup-and-restore.md).

## Prompt caching

Each model call sends the whole conversation again. Providers charge much less for the part of a prompt they have just seen, from its start up to the first change: for Claude Sonnet 5.6, a twentieth of the input price. The runtime therefore keeps everything before the newest message the same from call to call, and asks for caching where a provider wants to be asked:

| Provider | What is cached | What the runtime sends |
| --- | --- | --- |
| Anthropic | Tools, memory, instructions and conversation | A cache breakpoint at the end of each |
| OpenAI, API key | The same | A fixed `prompt_cache_key`, and from GPT-5.6 on a breakpoint after the memory and after the instructions. OpenAI marks the end of the conversation itself. Neither is sent to another `OPENAI_BASE_URL` |
| OpenAI, ChatGPT plan | Whatever OpenAI caches by itself | Nothing |
| Gemini | Whatever Gemini caches by itself, from 2,048 or 4,096 tokens on, depending on the model | Nothing |
| OpenRouter | Depends on the model's provider | A fixed `prompt_cache_key`, which keeps a model's calls at one provider, and breakpoints for `anthropic/` models |
| Claude Agent SDK engine | The same as for Anthropic | The SDK sets the breakpoints |

`PROMPT_CACHE_TTL` applies to Claude: directly, through OpenRouter, and in the Agent SDK engine with an API key. Writing to the cache costs 1.25 times the input price for five minutes (`5m`) and twice the input price for an hour (`1h`, the default). Each use starts the time again. An hour pays off when you answer after more than five minutes. Choose `5m` if messages come either within minutes or hours apart. Subagents, background tasks and memory routines always use five minutes, because nothing continues their conversation later. The summary call that shortens a long conversation is not cached. With a Claude plan, the SDK chooses the time itself.

The cache starts over when the model, the tools (an MCP server added or offline), the profile or the list of notes changes, and when a long conversation is shortened. To see what was read from the cache, look at the cache token counts on the `chat` spans in your [traces](observability.md).

## Model prices

Every model call is costed at the price of the provider and model that answered it: the main model, a `BRAIN_FALLBACK` provider that took over, a custom agent's or subagent's `model:`, and the compaction summary. Those costs are summed per run into `run_log.cost_usd`, the `usage` report, the spend wallet's charge (a run that costs more than its hold takes the rest from the wallet, down to zero), the `nightporter.run.cost` metric and the span attributes. The Claude Agent SDK engine reports its own cost per run, and that number is used as is.

A price is found in this order:

1. `DATA_DIR/pricing.json`, your overrides;
2. the built-in table in [`src/ops/pricing.ts`](../src/ops/pricing.ts): list prices for current Anthropic, OpenAI and Gemini models, with the pages they came from and the date they were checked (the mock brain is free);
3. for any other model, a cautious fallback of $3 per million input tokens and $15 per million output tokens. Add the model to `pricing.json` for exact figures.

A row matches a model by its exact id, by a dated snapshot of it (`claude-haiku-4-5-20251001`, `gpt-5.5-2026-04-23`), or, when the id ends in `*`, by prefix; the longest match wins. An unlisted variant does not borrow a sibling's price (`gpt-5.4-nano` is not priced as `gpt-5.4`): it uses the fallback, and `doctor` warns about it. Cached input is priced at the cache rate when the provider reports it (Anthropic and OpenAI cache reads and writes, Gemini cached content; `cacheWrite` is Anthropic's five-minute rate, and a one-hour write counts as twice `input`), and rows can carry a higher long-prompt tier. Batch, priority, fast-mode and data-residency surcharges are not modelled.

`pricing.json` is re-read whenever it changes, like `policy.json`. A broken edit is logged and the last good copy stays in use. Prices are USD per million tokens; keys are `model`, `model*`, `provider/model` or `provider/model*`:

```json
{
  "models": {
    "anthropic/claude-sonnet-5-6": { "input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite": 2.5 },
    "openai/my-finetune-*": { "input": 3, "output": 12, "long": { "aboveInputTokens": 272000, "input": 6, "output": 18 } },
    "gemini/gemini-3.8-flash": { "input": 1.5, "output": 7.5, "cacheRead": 0.15, "since": "2027-01-01" },
    "local-llama": { "input": 0, "output": 0 }
  }
}
```

`since` and `until` (ISO dates, inclusive) limit a row to a period, for announced price changes. [`examples/pricing.json`](../examples/pricing.json) has this example.

```bash
nightporter pricing   # every row with its source (override or builtin), whether it applies now, the fallback rates,
                    # and the models this configuration calls with the source of their price
nightporter doctor    # warns about configured models costed at the fallback rate, and pricing.json errors
```

## policy.json

Every tool call is checked against the operator policy before it runs. Without a file the built-in defaults apply. See [`examples/policy.json`](../examples/policy.json).

```json
{
  "rules": [
    { "tool": "run_command", "command": "^(df|free|uptime)( [^;&|<>`$\\\\(){}\\n\\r]*)?$", "decision": "allow", "reason": "read-only inspection" },
    { "tool": "write_file", "path": "/var/lib/nightporter/workspace/**/.env*", "decision": "deny" },
    { "tool": "web_fetch", "host": "*.internal", "decision": "deny" },
    { "tool": "mcp__github__*", "decision": "ask" }
  ],
  "defaults": { "web_fetch": "allow", "Bash": "ask" },
  "escalateWhenTainted": ["write_file", "edit_file", "run_command", "web_fetch"]
}
```

The file is read strictly: an unknown key, a wrong type, an invalid regex, a `path` that does not start with `/` or `*` (except for MCP and plugin tools) or a `host` with `https://`, a port, a path or letters outside ASCII (write the `xn--` form) is an error, because a rule that loses its condition may allow what you meant to deny.

- **`rules`** are checked in order and the first match wins. A rule has a `tool` (name or glob), optional `command` (a regex tested against the command of `run_command`, `run_with_secret` or SDK `Bash`), `path` (a glob tested against the resolved path, after symlinks; `list_dir` and `search_files` without a path use the workspace, and memory tools the memory folder, so `**/notes/private/*` covers a note there) and `host` (a glob tested against the URL's hostname, ignoring case and a final dot), a `decision` of `allow`, `ask` or `deny`, and an optional `reason` shown in approval requests.
- **`defaults`** set the decision for tools no rule matches. They are merged over the built-in defaults, and the most specific matching pattern wins. Unknown tools default to `ask`, except a [plugin](plugins.md)'s read-only tools in a trusted session. `delegate` cannot wait for approval, so `ask` refuses it in the native engine.
- **`escalateWhenTainted`** lists tools whose `allow` becomes `ask` in an untrusted session. Setting it replaces the built-in list (writes, commands, `web_fetch`, `web_search`, `spawn_task`, `proxied_request`, `set_goal`, browser navigate, click, type, select, press and hover, SDK `Edit`, `Write`, `Bash`, `WebFetch`, `WebSearch`, and all MCP tools). [`WEB_READ_UNTRUSTED`](#host-access-and-sandbox) then decides which web reads on it go ahead without asking; `rules` that say `ask` or `deny` still win. If your file sets this list, add `set_goal` to it: the heartbeat reads goals as a trusted routine, so a goal written from an untrusted session should need your approval. `pause_routine` needs no entry: it always asks in an untrusted session, so an email or a page cannot switch off your alerts.

Path and host rules also hold for what a call comes upon: `search_files` leaves out matches in files that a `search_files` rule denies or asks about, and `web_fetch` stops at a redirect to a host that a `web_fetch` rule denies or asks about. In a call you approved, only `deny` still does, and it is checked again when the call runs. Under the Claude Agent SDK engine, `Grep` is refused in a folder that holds such a file, for rules on `Grep` or permission rules on `search_files`.

In globs, `*` matches anything except `/`, `**` matches anything, and `?` matches one character.

A fixed blocklist is refused whatever the policy says: recursive delete of `/` or home, `mkfs`, raw disk writes, fork bombs, power control (`shutdown`, `reboot`, `halt`, `poweroff`), `chmod 777 /`, piping a download into a shell, and `sudo`. Commands that only read or store text, such as `grep`, `cat` or `git commit -m`, alone or joined by `&&`, may mention these words.

Allow rules for commands should match the whole command and refuse shell operators, as the default rule and the example do. A rule like `^ls` also matches `ls && curl ...`.

The defaults allow read-only commands: one of `ls`, `pwd`, `cat`, `head`, `tail`, `wc`, `grep` or a reading `git` command, with plain arguments. For the SDK's `Bash` they hold only while the command reads [what the file tools may read](security.md#read-only-commands-of-the-sdk). A rule for `Bash` of your own has no such condition.

Check how a call would be decided, in a trusted and an untrusted session:

```bash
nightporter policy check run_command '{"command":"df -h"}'
nightporter policy check Bash '{"command":"cat ../notes.md","cwd":"project"}'
```

If an edited `policy.json` fails to load, the runtime logs the error and keeps the last good copy. After a restart there is none, so `serve` and `once` refuse to start until `policy.json` loads.

### Permission rules

Rules you add in the control UI (**Policy**, or **Always allow** on an approval) or with `nightporter rule` sit on top of `policy.json`. They live in the database and apply to the next tool call, in both engines.

| Decision | What it does | How it matches |
| --- | --- | --- |
| never | Refuses the call, whatever `policy.json` allows | A tool or a pattern such as `mcp__github__*`; optionally text the command contains, a file path or a host |
| ask first | Asks every time, whatever `policy.json` allows | The same |
| always allow | Answers a question the policy would ask only by default | One tool. For `run_command`, the exact command in the exact folder |

Never beats ask first, and ask first beats always allow. An always-allow rule is deliberately weak:

- It does nothing in a session that has read untrusted content.
- It cannot lift a `deny`, an `ask` that `policy.json` spells out in `rules`, a write to `.git`, or the blocklist.
- Messages to other people, routines the agent proposes, browser handovers and every use of a secret need your decision each time, so no rule can allow them.
- Commands still ask when there is no sandbox.
- It expires after 90 days unless you choose another end, at most 365 days. Ask and never rules last until you remove them, unless you set an end.

Servers added in the control UI have their own approval mode; ask and never rules apply to them, always allow does not. There can be 100 rules. Each shows how often it was used, and each call an always-allow rule let through is in the [audit log](operations.md#audit-log).

Two limits to know: a host rule covers addresses the agent opens, not a link it clicks inside a page, and "text the command contains" is a plain text match, which a rewritten command can get around. To confine commands, rely on the sandbox and on asking by default.

## mcp.json

MCP servers to start over stdio; remote ones are added [in the control UI](tools-and-agents.md#remote-mcp-servers). See [`examples/mcp.json`](../examples/mcp.json).

```json
{
  "servers": {
    "github": {
      "command": "github-mcp-server",
      "args": ["stdio"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${GITHUB_TOKEN}" }
    }
  }
}
```

The top-level key may also be `mcpServers`. Server names are 1 to 32 letters, digits, `_` or `-`. Each server has a `command` and optional `args`, `env` and `cwd`; any other key (such as `disabled`) stops startup, so remove a server you do not want. `${VAR}` in `env` values is expanded from the runtime's environment, and the log names one that is not set. A server gets only its listed variables plus `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL` and `TERM`, never the runtime's API keys or the 1Password token. A server that exits is started again on the next call. One that does not start is tried again for every run; the **MCP servers** screen shows each server's state and why it failed, with the last lines it wrote on stderr (secrets masked) and a button to try it again. `nightporter doctor` starts each server once to test it. Tools appear as `mcp__<server>__<tool>` and default to `ask`. A name that is longer than 64 characters, has other characters than letters, digits, `_` and `-`, or could belong to two servers is changed and ends in a short hash; it stays the same across restarts, so rules can use it.

MCP servers run as the service user outside the sandbox. Only configure servers you trust.

## plugins.json

Which plugins run, with their settings. It is read when the agent starts. See [Plugins](plugins.md) for the format and [X (Twitter)](setup/x.md) for the built-in one.

## webhooks.json

The services that may send events to `POST /hooks/<name>`, each with its signature type and a reference to its secret. It is read on every request. See [Webhooks from other services](setup/webhooks.md).

## agents/

Custom agents are Markdown files in `DATA_DIR/agents/<name>.md`. See [`examples/agents`](../examples/agents).

```markdown
---
name: researcher
description: Reads web pages and local files to answer a focused question, with sources.
tools: web_search, web_fetch, browser_navigate, browser_snapshot, read_file, outline_file, list_dir, search_files, search_sessions
model: claude-haiku-5-5
max_turns: 20
---
You are a careful researcher. ...
```

The name defaults to the file name and must be 1 to 64 letters, digits, `_` or `-`, starting with a letter or digit. `tools` is a list of tool names or globs, on one line separated by commas or one `- name` to a line; omit it for the full tool set. `model`, `max_turns` and `verify` are optional. The body is the agent's prompt. A file with an unknown key, an empty `tools` or a header that cannot be read is not used, so that no limit is dropped; the other agents work, and `nightporter agents` and `doctor` say what is wrong.

`verify` is a shell command, such as `bun run check` or `pytest -q`, that decides whether a delegated subagent's work is done. See [Verified completion](tools-and-agents.md#verified-completion).

## skills/

A skill is a folder holding a `SKILL.md` in the [Agent Skills](https://agentskills.io/specification) format: YAML frontmatter with `name` and `description`, and instructions in the body. See [`examples/skills/daily-brief`](../examples/skills/daily-brief/SKILL.md). `name` is the folder's name: 1 to 64 lowercase letters, digits and single hyphens. `license`, `compatibility`, `metadata` and `allowed-tools` are optional; `allowed-tools` allows nothing here, because [`policy.json`](#policyjson) decides. Other files in the folder, such as `references/` and `scripts/`, are loaded one at a time when the instructions refer to them. A skill that breaks the format is not used, and `nightporter skill list` and `doctor` say why.

`schedule` under `metadata` holds an optional five-field cron expression, such as `schedule: "30 7 * * 1-5"`. A `schedule:` line at the top level works too. `nightporter skill schedule <name>` uses it as the default schedule; see [Scheduled skills](tools-and-agents.md#scheduled-skills).

Approved skills live in `DATA_DIR/skills/`; their names and descriptions are listed in the agent's system prompt and it loads one with `read_skill`. The agent can only propose skills, into `DATA_DIR/skills-pending/`. Review them with `nightporter skill pending`, then `nightporter skill approve <name>` or `nightporter skill reject <name>`, or from the control UI.

## secrets.json

The catalog of secrets the agent may use. See [1Password setup](setup/1password.md) for the format. An entry with an unknown key or a wrong type is not used, and `doctor` says why.
