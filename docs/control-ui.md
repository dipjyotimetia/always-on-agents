# Control UI, screen by screen

The agent serves its own control UI at `http://127.0.0.1:8787/ui`: no second server, no CDN and no third-party origin. This page shows every screen. For signing in from other devices, see [Tailscale](setup/tailscale.md) and the [operator password](operations.md#operator-login).

The pictures come from the real UI with made-up data and a scripted model, by [`scripts/readme-media.ts`](../scripts/readme-media.ts).

| Group | Screens |
| --- | --- |
| Operate | [Overview](#overview), [Live runs](#live-runs), [Conversations](#conversations), [Approvals](#approvals), [Browser](#browser) |
| Plan | [Goals](#goals), [Schedules](#schedules) |
| Capabilities | [Agents & skills](#agents--skills), [Memory](#memory), [MCP servers](#mcp-servers), [Models](#models), [Plugins](#plugins), [Webhooks](#webhooks) |
| Govern | [Usage](#usage), [Policy](#policy), [Secrets](#secrets), [Audit log](#audit-log), [Logs](#logs), [Checkpoints](#checkpoints), [System](#system) |

## Everywhere

- **Pause agent** in the top bar stops new runs and tells active ones to stop, until you resume (the STOP file).
- A **?** beside a name explains it. Point at it, tap it or reach it with the keyboard.
- The theme is light, dark or the system's.
- **Jump to** (the magnifier in the top bar, or `Ctrl`/`Cmd` and `K`) opens a screen, a conversation, a routine, a goal, a memory file, an MCP server or an agent by a few letters of its name.
- Keyboard: `?` lists the shortcuts. `g` then a letter jumps to a screen, `1` to `0` to the first ten, and `/` focuses search.
- Lists update by themselves while the page is open. A long one shows its first rows and a button for the rest.
- The address holds the tab, filter and search of a screen, so a bookmark opens it the same way.
- An unsent message, the edits in a form that is not saved and an answer to an MCP server are kept while the page is open, so you can look something up elsewhere. A secret you typed is not kept. The browser asks before a reload or a closed tab would drop them.
- Times are shown on this device's clock and in its time zone, except those of schedules. "5m ago" is counted by the agent's clock, so it holds when this device's is wrong.
- A message about something that failed stays longer than one about something that worked, and any message waits while you point at it.
- On a tablet the sidebar shrinks to a rail of icons with short labels. In portrait, lists open their detail as a separate screen with Back; in landscape the list and the detail sit side by side. On a phone, upright or on its side, the sidebar becomes a bottom tab bar (Overview, Live, Chat, Approvals and More). A table turns into stacked cards when its panel is too narrow for the columns, and controls are larger on any touch screen.

## Operate

### Overview

What to decide, then what the agent did. Everything that waits for you is one list at the top. An [approval](#approvals) opens in its row, so you can decide without leaving the page; the first one is open when you arrive, and none opens by itself after you decide. The other rows take you to what they are about: questions from MCP servers, events it gave up on, unconfirmed deliveries, suspicious tool calls, skills to review, plugins, MCP servers or webhooks that do not work, a `policy.json` that cannot be loaded, and Discord or email when the connection is lost for more than two minutes or refused. Until a model provider is set up it says so, because the stand-in for tests answers with fixed text. It also says when background work has used its share of the day. A paused agent, a used-up daily limit, an empty wallet and a lost live connection are announced above every screen. Without the connection, the page says when it last read the agent's state.

In the terminal: `nightporter metrics`.

<picture><source media="(prefers-color-scheme: light)" srcset="assets/overview-light.webp"><img src="assets/overview-dark.webp" alt="What waits for you, and the runs" width="100%"></picture>

### Live runs

What runs now, the background tasks, and every message and tool call as it happens, including fan-out subagents. **Stop** on a run ends that one alone, and a background task has [its own](tools-and-agents.md#stopping-a-task).

<picture><source media="(prefers-color-scheme: light)" srcset="assets/live-light.webp"><img src="assets/live-dark.webp" alt="The live view with a list of background tasks" width="100%"></picture>

### Conversations

Every conversation, named after how it started, with a box to message the agent in a new or existing one (sent as trusted `operator` events). The search box looks through every conversation, not only the ones on the page: its name, its first message and everything said in it. A result shows the words around the match. The agent's replies show their headings, lists, tables, code and links, each reply and code block has a Copy button, and a link whose words do not say where it goes names the site. Pictures are not loaded. When a run ended without a message, the list says so and the run says why. A conversation says when an action in it waits for your decision, and when its last message failed. A message shows from the moment it is sent, on every device, also while the agent is paused or busy. A conversation that read untrusted content can be marked as trusted here.

While the agent works, **Stop** ends the run and keeps the conversation. A message you send meanwhile is read when the run ends; **Stop and send now** ends it first, so the agent turns to your message at once. **Save as eval** turns a conversation that went wrong into [a draft test](evals.md#start-from-a-real-conversation).

In the terminal: `nightporter chat`.

<img src="assets/sessions-dark.webp" alt="A conversation and the list of sessions" width="100%">

### Approvals

Approve or deny deferred actions, or always allow a safe one. Each row says what the action does. Open it, one at a time, to decide: it shows the command, the message or the new text of an edit with what it replaces, and keeps the exact stored arguments one click away. For a command or a file write it also lists the files it would act on, as they were when the agent asked. **Deny and say why** also tells the agent your reason, or what to do instead, and it carries on from there. **Decided** shows who decided and the reason, and links to the audit log.

**Alerts on your devices** makes a phone or computer show a notification when an action waits, also while the page is closed. Press **Turn on alerts here** on each device that should get them, then **Send test alert**. The notification says how many actions wait, never what they are. It needs an `https` address, such as [Tailscale Serve](setup/remote-access.md), or `localhost`. On an iPhone or iPad, first add the page to the Home Screen from the Share menu and open it from there. See [Security](security.md#known-limits) for what leaves the machine.

In the terminal: `nightporter approval list`.

<img src="assets/approvals-dark.webp" alt="A command waiting for approval" width="100%">

### Browser

The pages the agent has open. Watch one, or [take it over](tools-and-agents.md#take-over-the-browser) to sign in or get past a CAPTCHA, also from a phone.

<img src="assets/browser-dark.webp" alt="The page the agent has open" width="100%">

## Plan

### Goals

Long-running goals grouped by status, with outcome, done-when, current state and next step; pause, resume, complete or abandon one. Below them are the heartbeat that works on them, with a button to turn it on, and what the agent offered to do by itself, with a button to reopen a declined topic and the reason when no offer is allowed now. The agent owns goal text, so to create or reword a goal, ask it in a conversation.

In the terminal: `nightporter goal list`, `nightporter offers`.

<picture><source media="(prefers-color-scheme: light)" srcset="assets/goals-light.webp"><img src="assets/goals-dark.webp" alt="The goals page" width="100%"></picture>

### Schedules

Routines on a schedule or [on an event](operations.md#start-on-an-event): create, edit, run now, pause, delete, and read recent runs. A schedule is shown in words as you type it, and its times are in the agent's time zone (`TZ`), which its **?** names. The heartbeat, [learning](tools-and-agents.md#learning) and [dreaming](tools-and-agents.md#dreaming-buffer) can be turned on, paused or moved here; when `HEARTBEAT_CRON`, `LEARN_CRON` or `DREAM_CRON` sets the time, change it there. Pending timers are listed with a button to cancel. One that belongs to a background task goes away when you stop the task.

In the terminal: `nightporter routine list`, `nightporter heartbeat enable`, `nightporter learn enable`, `nightporter dream enable`.

<img src="assets/schedules-dark.webp" alt="Routines and timers" width="100%">

## Capabilities

### Agents & skills

Custom agents, installed skills, and skills the agent proposed, which you read and then install or reject. Agent files that cannot be loaded are named.

In the terminal: `nightporter skill pending`.

<img src="assets/agents-dark.webp" alt="A skill waiting for review, and the custom agents" width="100%">

### Memory

What the agent remembers, file by file. **Edit file** corrects a file and **Delete file** makes the agent forget it; both apply from its next run, and are refused when the agent changed the file after you opened it. `notes/profile.md` is what it learned about you, and `buffer.md` holds what it noted since the last nightly tidy. Goals are changed under [Goals](#goals). See [how it learns](tools-and-agents.md#learning).

<img src="assets/memory-dark.webp" alt="A memory file" width="100%">

### MCP servers

Add, test, sign in to, change and remove [remote MCP servers](tools-and-agents.md#remote-mcp-servers), and answer their questions. The servers of [`mcp.json`](configuration.md#mcpjson) are listed below them with their state and why one does not run; you can try one again here, and change them in the file.

<img src="assets/mcp-dark.webp" alt="The settings of an MCP server" width="100%">

### Models

Which model answers now, then every provider with its keys and sign-in. **Sign in with ChatGPT** uses your plan, and **Sign in with OpenRouter** gives models of many providers from one account; both work from a phone. **Enter API key** saves a key for a provider: it is checked, used at once, and never shown again. **Test connection** asks a provider whether the key or sign-in and the model work, without spending tokens. **Use this provider** and **Change model** switch provider and model: pick one of the models your key or sign-in offers, and new work uses it at once. Claude can run on this repository's loop or on the Claude Agent SDK. **Use the one in the settings** goes back. See [Switching while it runs](configuration.md#switching-while-it-runs).

When the browser runs on another machine than the agent, the last page of the ChatGPT sign-in does not load: paste its address into the form. Anthropic and Google do not let apps offer a sign-in for their plans, but you can enter the token of your own Claude plan; see [API key or subscription](configuration.md#api-key-or-subscription).

In the terminal: `nightporter chatgpt` and `nightporter openrouter`.

<img src="assets/models-dark.webp" alt="Model providers, one with a sign-in open" width="100%">

### Plugins

What [watches outside services](plugins.md), with the last check, today's usage, problems and a button to check now. The ones that are off are listed below.

In the terminal: `nightporter plugin list`.

<img src="assets/plugins-dark.webp" alt="A plugin with its last check" width="100%">

### Webhooks

[Services that send events](setup/webhooks.md): add one, choose its events, and copy its address and secret. Each shows when the last event came, whether its secret can be read, and which routines start on it, with a shortcut to make one. Entries with a mistake are listed under **Not in use**. A secret made here is shown once.

In the terminal: `nightporter webhook add`, `list` and `remove`.

<picture><source media="(prefers-color-scheme: light)" srcset="assets/webhooks-light.webp"><img src="assets/webhooks-dark.webp" alt="A GitHub webhook with its address and events" width="100%"></picture>

Connecting a service takes a minute:

<img src="assets/webhook.gif" alt="Adding a GitLab webhook, copying its secret, and starting a routine on its events" width="100%">

## Govern

### Usage

How much of today's run and token limits is used, estimated spend by day and agent, and the optional prepaid wallet. A wallet entry says whether money was added, reserved for a run, spent, or given back after it. A run first reserves `MAX_BUDGET_USD_PER_RUN` ($2), so with less than that in the wallet no run starts, and every screen says so.

In the terminal: `nightporter usage 7`.

<picture><source media="(prefers-color-scheme: light)" srcset="assets/usage-light.webp"><img src="assets/usage-dark.webp" alt="Spend by day and agent" width="100%"></picture>

### Policy

[Permission rules](configuration.md#permission-rules) to add and remove, and what the policy says when none of them applies.

<picture><source media="(prefers-color-scheme: light)" srcset="assets/policy-light.webp"><img src="assets/policy-dark.webp" alt="Permission rules and the policy file" width="100%"></picture>

### Secrets

The catalog the agent may use, the local vault with expiry dates, and every use. Values are never shown, and they are not entered here.

In the terminal: `nightporter vault put`.

<img src="assets/secrets-dark.webp" alt="The secret catalog and the local vault" width="100%">

### Audit log

Who changed what, [every tool call](operations.md#tool-calls-and-suspicious-activity) with the suspicious ones marked, and whether the logs are intact, with a Copy button for the latest seal.

In the terminal: `nightporter audit verify`.

<picture><source media="(prefers-color-scheme: light)" srcset="assets/audit-light.webp"><img src="assets/audit-dark.webp" alt="Tool calls, one of them refused" width="100%"></picture>

### Logs

A search box looks through all events and messages, not only the ones on the page. **Events** are what reached the agent, with a retry for those it gave up on. **Messages** are what it sent, with when they were delivered or why not, and buttons to send one again or say whether it arrived. It says so when nothing is set up to deliver them.

<img src="assets/logs-dark.webp" alt="The inbox" width="100%">

### Checkpoints

What the agent changed in its [workspace](tools-and-agents.md#memory-skills-and-checkpoints) since each checkpoint. There is one before each file write and each command, also a script that deletes files; one that no change followed is not listed. Restore one file or all of it. The workspace is saved first, so a restore can be undone. It does not undo commands, messages, git commits or anything outside the workspace. A label that ends in `without new files in <folder>` names a git repository that was [too large to save](tools-and-agents.md#memory-skills-and-checkpoints).

In the terminal: `nightporter checkpoint list`, `diff` and `rollback`.

<picture><source media="(prefers-color-scheme: light)" srcset="assets/checkpoints-light.webp"><img src="assets/checkpoints-dark.webp" alt="What changed in the workspace since a checkpoint" width="100%"></picture>

Bringing back a file a command deleted:

<img src="assets/undo.gif" alt="Restoring a deleted draft from a checkpoint" width="100%">

### System

The version and what an update brings, who can reach the page and what to fix about it, whether Discord and email are connected, and whether the machine has room. **Technical details** holds the rest: load, swap and process count (inside a container, the container's view and its cgroup limits), this process, the database and its write-ahead log. A part of the agent that stopped working is named. It refreshes every 10 seconds.

In the terminal: `nightporter system`, `nightporter doctor`.

<img src="assets/system-dark.webp" alt="Host resources and remote access. This one warns that the agent runs as root" width="100%">

## Only in the terminal

These need a terminal on the machine, so a browser session alone cannot do them:

- secret values (`nightporter vault put` and `reveal`), except a webhook's signing secret, which you can set but not read back;
- the operator password and the settings in `.env` (`nightporter config`);
- [backups and restores](backup-and-restore.md), and updates (`nightporter update`);
- `policy.json`, `plugins.json`, custom agents and the secret catalog, which are files in `DATA_DIR`.
