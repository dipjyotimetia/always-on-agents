# Tools, agents and skills

This page describes what the agent can do on your machine and how to extend it with custom agents, skills, MCP servers and the browser. File formats are in [Configuration](configuration.md).

## What the agent can do

These are the native engine's tools. The Claude Agent SDK engine uses Claude Code's own tools under the same policy (see [Engines](architecture.md#engines)).

| Tool | What it does | Default policy |
| --- | --- | --- |
| `read_file`, `list_dir`, `search_files` | Read the workspace and `FS_READ_ROOTS` | allow |
| `write_file`, `edit_file` | Change files in the workspace, after a checkpoint | allow (ask in untrusted sessions) |
| `run_command` | `/bin/sh -c` in bubblewrap: only system folders such as `/usr`, `/etc`, `/opt` and the library folders (read-only), your `FS_READ_ROOTS` (read-only) and the workspace (writable) exist; home, `/run`, `/var`, `DATA_DIR` and credential folders do not; no network; scrubbed environment | ask, except one read-only program with plain arguments (`ls`, `pwd`, `cat`, `head`, `tail`, `wc`, `grep`, `git status/log/diff/show/branch`; no `;`, `&&`, pipes, redirects or `$(...)`) |
| `web_fetch` | GET a public URL; private, loopback and metadata addresses are refused | allow (ask in untrusted sessions) |
| `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_press`, `browser_back`, `browser_screenshot`, `browser_close` | Drive a real Chromium: one tab per session (and per subagent), a persistent profile in `DATA_DIR/browser-profile` so sites you sign in to stay signed in, pages returned as text plus numbered elements to click or type into | allow (navigate, click, type and press ask in untrusted sessions) |
| `mcp__<server>__<tool>` | Tools from MCP servers in `DATA_DIR/mcp.json` | ask |
| `delegate` | Run up to 10 subagents in parallel inside this run | allow |
| `spawn_task` | Start a durable background task in its own session; its report returns as a `task_result` event | allow (ask in untrusted sessions) |
| `search_sessions`, `read_skill`, `propose_skill` | Full-text search over past sessions; load or propose skills | allow |
| `list_secrets`, `proxied_request`, `run_with_secret` | Use a secret from 1Password, the local vault, or the environment in an HTTPS header or one sandboxed command's environment, without the model seeing it; see [1Password](setup/1password.md) | set per secret; refused in untrusted sessions and subagents |
| `wallet_balance` | Read the spend wallet (available, held, spent). The agent cannot add credits | allow |
| `read_memory`, `write_memory`, `mark_progress_complete` | Read and update memory notes and progress files | allow |
| `notify_user`, `record_silence`, `set_followup`, `request_approval` | Message you, finish quietly, schedule a follow-up, or ask for approval of a high-risk action such as an external send | allow |

Every call goes through the operator policy in `DATA_DIR/policy.json` (see [policy.json](configuration.md#policyjson)). `ask` stores the exact arguments, sends you an approval request, and ends the run; once you approve, the stored arguments run exactly once. A fixed blocklist of destructive commands is refused whatever the policy says.

Sessions that read webhook payloads, email, web pages, browser pages or MCP output are marked untrusted, and their writes, commands, fetches and browser actions are raised to `ask`. See [Trust and taint](architecture.md#trust-and-taint).

To let the agent read your projects, add them to `FS_READ_ROOTS`. To let it change one, clone it into the workspace.

## Browser control

The browser tools use Playwright with Chromium. On a native install, install the browser once as the service user, then its system libraries as root:

```sh
sudo -u aoa env PLAYWRIGHT_BROWSERS_PATH=/var/lib/always-on-agents/ms-playwright bunx playwright-core install chromium
sudo bunx playwright-core install-deps chromium
```

Set `PLAYWRIGHT_BROWSERS_PATH` to the same folder in the service's env file, or point `BROWSER_EXECUTABLE` at an existing Chrome or Chromium. `BROWSER=false` removes the tools. The Docker image includes Chromium unless built with `INSTALL_BROWSER=false`.

- Every request a page makes (not only the address you navigate to) passes the same private-address check as `web_fetch`. Service workers and downloads are off, and a redirect that lands on a private address is refused.
- Page content is untrusted and taints the session unless the page's host matches `BROWSER_TRUSTED_HOSTS` (globs, such as `*.mycompany.com`).
- To use sites that need a login, sign in once with a visible browser (`BROWSER_HEADLESS=false`, run as the service user with a display), or keep those sites behind `ask` rules. Cookies stay in `DATA_DIR/browser-profile`, which the agent's file tools and commands cannot read.
- Screenshots go to `screenshots/` in the workspace.

## MCP servers

List servers in `DATA_DIR/mcp.json` (format in [mcp.json](configuration.md#mcpjson)). They start with the service, their tools appear as `mcp__<server>__<tool>`, and every call defaults to `ask`. Their output is untrusted and taints the session. A policy rule such as `{ "tool": "mcp__github__*", "decision": "ask" }` can be narrowed or widened per server.

## Custom agents and fan-out

Put agent definitions in `DATA_DIR/agents/*.md` (examples in [`examples/agents`](../examples/agents)). The frontmatter names the agent and sets its `description`, `tools` (names or globs), `model` and `max_turns`; the body is its prompt.

- **In-run fan-out.** The main agent calls `delegate` with up to 10 tasks. Subagents run in parallel (`SUBAGENT_CONCURRENCY`, default 5), each with a fresh context, its own tool list and optionally a cheaper model, and only their final reports return. Subagents cannot message you, request approval, use secrets or write memory; a call that needs approval is reported back to the parent. `SUBAGENT_MAX_DEPTH` (default 1) stops subagents from spawning their own.
- **Durable fan-out.** `spawn_task` queues a task event in its own session. It survives restarts, can pause for approvals, and posts a `task_result` event back to the parent session when done.
- **Parallel sessions.** The worker keeps up to `WORKER_CONCURRENCY` sessions running at once (default 3), so a long task does not block chat.
- **Routines with agents.** `always-on routine save --agent sysadmin health "cron:0 8 * * *" "Check machine health"`.

A custom agent that narrows its tool list still keeps the core tools a main run needs (memory, notifications, approvals, follow-ups, silence, session search and skills).

## Memory, skills and checkpoints

- **Memory.** `DATA_DIR/memory/` holds `instructions.md` (yours; the agent must not edit it), a memory index, notes and progress files. The stable part is loaded at the start of every run and cached by Anthropic models.
- **Session search.** Every run is indexed in SQLite FTS5; the agent finds earlier conversations with `search_sessions`.
- **Compaction.** Long sessions are compacted with a model-written summary (`COMPACT_WITH_MODEL`), and the agent is told to save what it needs to memory first.
- **Dreaming.** `always-on dream enable` adds a nightly routine that reviews recent sessions and curates notes.
- **Skills.** Skills are `DATA_DIR/skills/<name>/SKILL.md`. The agent can only propose skills into `skills-pending/`; review them with `always-on skill pending` and `always-on skill approve <name>`.
- **Checkpoints.** Before each file write, and before commands that look like they change files, the workspace is snapshotted into a shadow git store in `DATA_DIR/checkpoints`. Use `always-on checkpoint list`, `checkpoint diff <id>` and `checkpoint rollback <id> [file]`. Turn this off with `CHECKPOINTS=false`.
- **Usage.** `always-on usage 7` shows runs, tokens and estimated cost per day and agent.
