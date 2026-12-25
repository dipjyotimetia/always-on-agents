# Tools, agents and skills

This page describes what the agent can do on your machine and how to extend it with custom agents, skills, MCP servers and the browser. File formats are in [Configuration](configuration.md).

## What the agent can do

These are the native engine's tools. The Claude Agent SDK engine uses Claude Code's own tools under the same policy (see [Engines](architecture.md#engines)).

| Tool | What it does | Default policy |
| --- | --- | --- |
| `read_file`, `list_dir`, `search_files` | Read the workspace and `FS_READ_ROOTS` | allow |
| `outline_file` | A source file's functions, classes, types or headings with line numbers, so the agent reads only the lines it needs (TypeScript, JavaScript, Python, Go, Rust, Java, Kotlin, Ruby, C, shell, Markdown) | allow |
| `write_file`, `edit_file` | Change files in the workspace, after a checkpoint | allow (ask in untrusted sessions, and for paths inside `.git`, where git config and hooks can run programs) |
| `run_command` | [Docker mode](setup/docker-commands.md) runs offline with only the workspace at `/workspace`. Otherwise, with bubblewrap, `/bin/sh -c` sees only system folders such as `/usr`, `/etc`, `/opt` and the library folders (read-only), your `FS_READ_ROOTS` (read-only) and the workspace (writable); home, `/run`, `/var`, `DATA_DIR` and credential folders do not; no network; scrubbed environment | ask, except one read-only program with plain arguments (`ls`, `pwd`, `cat`, `head`, `tail`, `wc`, `grep`, `git status/log/diff/show` and listing with `git branch`; no `;`, `&&`, pipes, redirects or `$(...)`). `git` also asks when the repository's settings (`.git`, or a folder laid out like one) are somewhere the agent can write, because they can name programs for git to run. The SDK engine's `Bash` follows the same rule, but [only for what the file tools may read](security.md#read-only-commands-of-the-sdk) |
| `web_fetch` | GET a public URL, with links written in full; `offset` reads on in a long page. Only text is read: for a picture or a PDF the agent learns the type and size, and of a page over 400,000 bytes it gets the first part and a line that says so. Private, loopback and metadata addresses are refused | allow (in untrusted sessions, see [Reading the web](#reading-the-web)) |
| `web_search` | Search the web through your SearXNG or the Brave Search API; offered once [one is set](configuration.md#web-search). The SDK engine has its own `WebSearch` | allow (in untrusted sessions, see [Reading the web](#reading-the-web)) |
| `read_email_attachment` | Save an attachment of a received email to the workspace and read its text; see [Email](setup/email.md#attachments) | allow |
| `browser_navigate`, `browser_snapshot`, `browser_click`, `browser_type`, `browser_select`, `browser_press`, `browser_hover`, `browser_scroll`, `browser_wait`, `browser_tabs`, `browser_back`, `browser_screenshot`, `browser_close` | Drive a real Chromium: separate tabs for each session (and subagent), a persistent profile in `DATA_DIR/browser-profile` so sites you sign in to stay signed in, pages returned as an outline whose elements have refs to click or type into; see [Browser control](#browser-control). Tabs that nothing used for 30 minutes are closed, and the browser with the last one | allow (in untrusted sessions, click, type, select, press and hover ask; for navigate see [Reading the web](#reading-the-web)) |
| `browser_fill_secrets` | Sign in to a website with secrets the model never sees; see [Signing in to websites](setup/1password.md#signing-in-to-websites) | set per secret; always asks in untrusted sessions, refused in subagents |
| `browser_handover` | Ask you to do a step in the agent's tab that it cannot, such as a CAPTCHA; see [Take over the browser](#take-over-the-browser). Not for subagents | always asks: your answer is the step |
| `plugin_<name>__<tool>` | Tools from [plugins](plugins.md) in `DATA_DIR/plugins.json`, native engine only | read-only ones allow (ask in untrusted sessions), others ask |
| `mcp__<server>__<tool>` | Tools from MCP servers in `DATA_DIR/mcp.json` | ask |
| `mcp_<server>__<tool>` | Tools from [remote MCP servers](#remote-mcp-servers) added in the control UI. Each server's approval mode decides: `always` asks, `writes` asks for anything the server does not mark read-only and for every call from an untrusted session, `never` runs without asking. A `deny` rule in `policy.json` still blocks a tool, and subagents cannot queue approvals | per server |
| `delegate` | Run up to 10 subagents in parallel inside this run, each optionally in a `workdir`; see [Verified completion](#verified-completion) | allow |
| `spawn_task` | Start a durable background task in its own session; its report returns as a `task_result` event. `fork: true` starts it from a copy of this conversation; see [Forked tasks](#forked-tasks) | allow (ask in untrusted sessions) |
| `list_tasks`, `cancel_task` | List the background tasks this session started, and stop one; see [Stopping a task](#stopping-a-task). Not for subagents | allow |
| `search_sessions`, `read_skill`, `propose_skill` | Full-text search over past sessions, and the messages around a match; load skills, or propose a new one or a better version | allow |
| `search_memory` | Search the agent's own notes, goals and progress files by word, and [by meaning](configuration.md#search-by-meaning) when that is set up | allow |
| `list_secrets`, `proxied_request`, `run_with_secret` | Use a secret from 1Password, the local vault, or the environment in an HTTPS header or one sandboxed command's environment, without the model seeing it; see [1Password](setup/1password.md) | set per secret; refused in untrusted sessions and subagents |
| `wallet_balance` | Read the spend wallet (available, held, spent). The agent cannot add credits | allow |
| `read_memory`, `write_memory`, `mark_progress_complete` | Read and update memory notes and progress files. A run reads a note before it replaces it, so what another conversation or you wrote meanwhile is not lost. A session that read untrusted content cannot replace a trusted note | allow |
| `notify_user`, `record_silence`, `set_followup`, `request_approval` | Message you, finish quietly, schedule a follow-up, or ask for approval of a high-risk action such as an external send | allow |
| `save_routine`, `list_routines` | Propose a [routine](operations.md#routines-and-timers) on a schedule or an incoming event, and list the ones you have. The approval shows when it runs, its instruction and whether it replaces one of yours. `heartbeat` and `dream` cannot be changed this way. Not for subagents | `save_routine` always asks, whatever the policy says; `list_routines` allow |
| `set_goal`, `list_goals` | Create, update and list long-horizon goals; see [Goals and the heartbeat](#goals-and-the-heartbeat) | allow (`set_goal` asks in untrusted sessions) |
| `pause_routine` | Stop one of your routines; only you can resume it. The approval names the routine. Not for subagents | allow when you ask for it in a trusted conversation; asks in untrusted sessions and in runs you did not start |
| `offer_help`, `resolve_offer` | Send you an unsolicited suggestion within the [outreach budget](#outreach-budget), and record your answer | allow; `offer_help` is refused in untrusted sessions |
| `buffer_note`, `drop_buffer_notes` | Append a durable fact to the [dreaming buffer](#dreaming-buffer), and remove notes once the dream routine has merged them | allow; in untrusted sessions `buffer_note` writes to `notes/inferred.md` instead and dropping is refused |

Every call goes through the operator policy in `DATA_DIR/policy.json` (see [policy.json](configuration.md#policyjson)) and then your [permission rules](configuration.md#permission-rules). `ask` stores the exact arguments, sends you an approval request, and ends the run; once you approve, the stored arguments run at most once, and only while the [files that a command or a write names](operations.md#files-that-changed-while-an-approval-waited) are as they were when you were asked. A fixed blocklist of destructive commands is refused whatever the policy says.

Sessions that read webhook payloads, email, web pages, browser pages or MCP output are marked untrusted, and their writes, commands and browser actions are raised to `ask`. So is opening a web address the agent made up itself. See [Trust and taint](architecture.md#trust-and-taint).

To let the agent read your projects, add them to `FS_READ_ROOTS`. To let it change one, clone it into the workspace.

## Reading the web

The first page an agent reads makes its session untrusted. It can still read on without asking you, as long as it opens an address it was given: one in your message, in an email or webhook, or in a page or search result it read. An address the model put together itself waits for approval, because a page could trick it into writing private text into one (`https://evil.example/?data=...`). Subagents follow the same rule, and get a refusal where the main agent would ask.

`WEB_READ_UNTRUSTED` changes this: `ask` makes every fetch, search and page in an untrusted session wait for approval, and `any` lets it open any public address, which gives up that protection. A question mark that ends a sentence is not taken for part of the address. A search goes to your own search provider, so `links` allows it, but the provider sees the query.

## Browser control

The browser tools use Playwright with Chromium. On a native install, install the browser once as the service user, then its system libraries as root:

```sh
sudo -u nightporter env PLAYWRIGHT_BROWSERS_PATH=/var/lib/nightporter/ms-playwright bunx playwright-core install chromium
sudo bunx playwright-core install-deps chromium
```

Set `PLAYWRIGHT_BROWSERS_PATH` to the same folder in the service's env file, or point `BROWSER_EXECUTABLE` at an existing Chrome or Chromium. `BROWSER=false` removes the tools. The Docker image includes Chromium unless built with `INSTALL_BROWSER=false`.

- The agent sees each page as an outline with frames, shadow DOM, link addresses and element refs. It can choose from dropdowns, follow links into new tabs and switch between them, scroll, hover and wait. A confirmation dialog is dismissed unless the click said to accept it. Password fields read as `[hidden]`.
- An approval card for a browser action shows the page's address and the element, such as `button "Pay now"`. The name of an element is the page's own claim, so check the address. If the page or the element changed by the time you approve, nothing is done.
- Chromium reaches the network only through a proxy inside the runtime, which holds every connection to the same private-address rules as `web_fetch`: pages, redirects, form posts, frames, scripts and websockets. WebRTC connections beside the proxy, service workers and downloads are off. Uploading files is not supported.
- Page content is untrusted and taints the session unless its host, and the host of every frame in it, matches `BROWSER_TRUSTED_HOSTS` (globs, such as `*.mycompany.com`).
- To use sites that need a login, let the agent [sign in with a secret](setup/1password.md#signing-in-to-websites), sign in yourself under **Browser** in the control UI, or keep those sites behind `ask` rules. Cookies stay in `DATA_DIR/browser-profile`, which the agent's file tools and commands cannot read.
- Screenshots go to `screenshots/` in the workspace.

### Take over the browser

**Browser** in the control UI shows the pages the agent has open and lets you use them, also from your phone. Use it for what an agent cannot do: a CAPTCHA, a sign-in you confirm on your phone, a code only you have.

- **When the agent gets stuck**, it asks with `browser_handover`. You get an approval request that says what to do. Open the browser from it, press **Take over**, do the step, and press **I did it**. The agent continues from the page as you left it. **Skip it** lets it continue without.
- **To sign in ahead of time**, open an address under **Browser**. All of the agent's sessions share one browser profile, so they are signed in there afterwards.

This works on any site the agent can open. Tap to click, and use the text field to type. For a slider, a puzzle piece or a "press and hold" check, turn on **Drag or hold** and do it on the picture (with a mouse, just drag). The page gets the same movement when you let go. Checks embedded from another site and sign-in windows that open on their own work too.

While you have a page, the agent's tools leave it alone. It goes back to the agent when you hand it back, or after 10 minutes without a tap. The page is laid out for your screen while you have it. A page the agent waits for stays open for as long as the request does.

You see the page as pictures, about one every 1.5 seconds, and your taps and text are sent to it. Text you type is not logged or stored, but the page the agent reads next shows whatever the site displays. Passkeys and security keys do not work this way, because they are tied to the device in your hand. Neither do file uploads and downloads. Some sites refuse a sign-in from a browser that is controlled by a program, whoever does the typing.

## MCP servers

List servers in `DATA_DIR/mcp.json` (format in [mcp.json](configuration.md#mcpjson)). They start with the service, their tools appear as `mcp__<server>__<tool>`, and every call defaults to `ask`. A run waits up to 20 seconds for a server that has not started yet, or that does not answer, and goes on without its tools after that. Their output is untrusted and taints the session. A policy rule such as `{ "tool": "mcp__github__*", "decision": "ask" }` can be narrowed or widened per server. For a server that offers resources or prompts, the agent also gets `nightporter_read_resource` and `nightporter_get_prompt`. A server that cannot start is named on the Overview, and the **MCP servers** screen says why. [Supported standards](standards.md) says which parts of the protocol work.

## Custom agents and fan-out

Put agent definitions in `DATA_DIR/agents/*.md` (examples in [`examples/agents`](../examples/agents)). The frontmatter names the agent and sets its `description`, `tools` (names or globs), `model` and `max_turns`; the body is its prompt. A file whose limits cannot be read is not used (see [Configuration](configuration.md#agents)). `tools` holds in both engines: under `ENGINE=claude-agent-sdk` a native name also stands for the SDK's tool (`read_file` for `Read`, `run_command` for `Bash`), and the runtime's own tools for memory, goals and messages are always there. An agent whose `model` is of a provider that cannot be used now, which with that engine is every one but Anthropic, works on the main model.

- **In-run fan-out.** The main agent calls `delegate` with up to 10 tasks. Subagents run in parallel (`SUBAGENT_CONCURRENCY`, default 5), each with a fresh context, its own tool list and optionally a cheaper model, and only their final reports return. Subagents cannot message you, request approval, use secrets, write memory, set goals, make offers or touch the dreaming buffer; a call that needs approval is reported back to the parent. Subagents cannot spawn their own.
- **Durable fan-out.** `spawn_task` queues a task event in its own session. It survives restarts, can pause for approvals, and posts a `task_result` event back to the parent session when done.
- **Parallel sessions.** The worker keeps up to `WORKER_CONCURRENCY` sessions running at once (default 3), so a long task does not block chat.
- **Routines with agents.** `nightporter routine save --agent sysadmin health "cron:0 8 * * *" "Check machine health"`.
- **Fresh-eyes review.** [`examples/agents/reviewer.md`](../examples/agents/reviewer.md) is a read-only reviewer (read, outline, search and memory tools only). Delegate a draft, plan or diff to it before it goes out; it reports concrete problems with evidence and cannot change anything.

### Stopping a task

**Live runs** in the control UI lists the background tasks with their state: running, queued, needs your approval, waiting for a follow-up, done, failed or stopped. **Stop** ends an open one. The agent can do the same with `cancel_task`, for tasks its own session started.

- A run in progress is cut off, and nothing it does is saved after the stop. Its queued work, follow-ups and pending approvals are dropped, and so are the tasks it started itself.
- A stopped task stays stopped after a restart and cannot be resumed.
- When you stop a task, the session that started it is told once. When the agent stops one, no report comes back.
- An action already under way, such as a request to another service, may still finish. Changes the task published to the workspace earlier stay.

### Forked tasks

`spawn_task` with `fork: true` copies this session's conversation into the task's new session, so the task starts with the full context instead of only the `context` text. The task then works in its own session and reports back as a `task_result` as usual.

- The copy is taken when the task is queued, in the same transaction. It keeps only complete tool exchanges: the turn that called `spawn_task` (and any other call whose result has not arrived) keeps its text and loses its calls, and stray results are dropped, so the transcript is valid for every provider.
- The fork inherits the parent's untrusted mark. In an untrusted session `spawn_task` already needs approval; an approved fork copies the session as it was saved when the call was deferred.
- A conversation larger than 200,000 characters of JSON is not forked; the agent is told to pass a summary in `context` instead. Long forks are compacted on their first run like any session.
- Native engine only. Under `ENGINE=claude-agent-sdk` the runtime's `spawn_task` has no `fork` option.

### Verified completion

A subagent saying "done, tests pass" is not evidence, so `delegate` checks it outside the model:

- **Verify check.** An agent with `verify: <command>` in its frontmatter has that command run in the task's `workdir` (or the workspace) before it starts and after each final reply. It runs like `run_command`: in the sandbox, with no network and a scrubbed environment. Only exit code 0 counts. A failure goes back to the subagent with the output tail as a repair list, up to two times. Without either sandbox the check is skipped and the report says `unverified`, unless you set `SANDBOX=none` on purpose, as in Docker.
- **Regression ratchet.** When the check passed before the subagent started and fails at the end, the report's `verification.regression` is true.
- **Shortcut flags.** For agents that can write, the workspace is checkpointed before the subagent starts and its diff (limited to the `workdir`) is scanned afterwards for skipped or deleted tests, fewer assertions, new mocks and silenced type or lint checks. Flags send the report back as `needs_review` for the parent to look at; they are hints, not proof.

Each report has a `status`: `completed` (check passed, or no check, and nothing flagged), `needs_review`, `verify_failed`, `unverified`, `max_turns` or `error`. The main agent is told to treat everything but `completed` as not done. Only completed candidates can publish changes.

These gates apply to `delegate` in the native engine. The Claude Agent SDK engine runs subagents inside Claude Code and does not use them.

### Remote MCP servers

Add a server under **MCP servers** in the control UI: a name, its address, how to sign in (none, a bearer token, a key in a header, OAuth in your browser, client credentials, a private key, or your company's sign-in; see [Sign-in](standards.md#sign-in)) and when to ask you (every call, calls that change something, or never). **Test connection** reaches the server and lists what it offers. For OAuth, save first, then start the sign-in from the same page; it shows the redirect address to register with the provider. Leave the client ID empty to let the agent register itself, where the provider allows that. Until you have signed in, runs do not see that server's tools. When a sign-in can no longer be renewed, the server's error asks you to connect it again.

A run waits up to 20 seconds for a server to list its tools and goes on without them after that. A tool name that is longer than 64 characters with the `mcp_<server>__` prefix, or has a dot or slash in it, is offered under a rewritten name that ends in a short hash; use that name, as the tool-call log shows it, in rules. Of an answer over 16,000 characters the run gets the first 16,000 and a line that says how long it was, also after you approved the call. An answer over 16 MB fails the call.

A server may also ask you something during a call, if you allow that under **More options**. The question appears on the same page and on the Overview, you get a message on Discord or your delivery webhook that it is there, and the run waits for the answer. The form shows what the server says about each field and the limits it sets, and starts with its defaults; nothing is sent until you press **Send answer**. The words are the server's own, so they are shown as plain text. When the run ends first, the question goes away.

Tokens, client secrets and private keys are encrypted in `runtime.db` with the [vault key](configuration.md#budgets-and-limits) (`VAULT_KEY` or `DATA_DIR/secrets/vault.key`) and are never sent back to the browser. If the key changes, enter them again.

A saved token or client secret is not sent to a new address: when you change the server's address, enter it again (a client secret stays while the issuer you entered is the same). With OAuth, the server itself names the sign-in service. Fill in **Issuer** to accept only the one you expect; the sign-in is refused when the server names another. A server on the internet cannot point the runtime at a private or local address. If your own server's sign-in service has one, enter it as the issuer.

### Workspace snapshots

Native writable delegates, verification checks, background task batches and Docker commands use private copies. Verification side effects are discarded. Delegates publish only after completion and successful configured checks. A durable task publishes at a successful batch boundary, including when it pauses for approval. Nested delegates publish into their parent copy.

Snapshots support 16 MiB of ordinary file contents and 8,192 entries, including directories. The top-level `.git`, nested repositories, links, special files, `node_modules` folders and what the service's account may not read are left out of the copy and never touched on publication; the job is told which paths it cannot see. Use a dedicated workspace with a writable parent directory on the same filesystem. Keep dependencies in the toolchain image for large projects.

Publication compares contents and modes against the original base under the runtime lock, path by path. Jobs that changed different files both publish. A path that another job changed in a different way causes a conflict; rerun that job against the updated base. Changed files are staged and swapped, with every earlier swap undone on an I/O error. This is single-host coordination. Keep other writers out during publication. If the runtime is killed during one, you get a message that names the leftover `.nightporter-promote-*` directory, which holds the files it had replaced. Job copies a killed runtime left behind (`.nightporter-job-*`) are deleted after a day. The staging mechanism does not isolate unsandboxed host commands or external tool side effects.

### Stall guard

When a run makes the same tool call with the same arguments and gets the same result three times, the result carries a warning to change approach. Two repeats later the run stops and tells you why, so an unattended routine cannot spend its budget going in circles. Subagents stop with status `error`.

A custom agent that narrows its tool list still keeps the core tools a main run needs (memory, notifications, approvals, follow-ups, silence, session search and skills).

## Memory, skills and checkpoints

- **Memory.** `DATA_DIR/memory/` holds `instructions.md` and `notes/preferences.md` (yours; the agent cannot edit them), `notes/profile.md` (what it learned about you, at most 4,000 characters), one note per subject in `notes/`, and progress files. You can edit all of it under **Memory** in the control UI. A run can replace a note only as it has read it: when you or another conversation changed the note since, it has to read it again.
- **Recall.** Every run starts with the instructions, your preferences, the profile, a list of the notes with a line on each, and the newest notes not yet filed; older ones among those are found by a search. Single facts from the notes that match your message, such as one item of a list, are put next to it, up to 4,000 characters. The agent looks up the rest with `search_memory`. Matching is by word. With an embeddings service it is [by meaning too](configuration.md#search-by-meaning), so that "car" finds a note that only says "Skoda". What untrusted sessions wrote is never put in a prompt this way.
- **Learning.** The agent keeps what is worth remembering from your conversations without being asked; see [Learning](#learning).
- **Session search.** Every run is indexed in SQLite FTS5; the agent finds earlier conversations with `search_sessions`. With `ENGINE=claude-agent-sdk` the index holds what was asked and what the agent told you, not its tool calls and their results.
- **Compaction.** A session of more than 40 messages, or of more than half of [`CONTEXT_MAX_TOKENS`](configuration.md#budgets-and-limits), is compacted when its next run starts: at most the last 12 messages stay, up to a quarter of that limit, and the rest is replaced by a model-written summary, or by snippets of what was asked, said and returned when that model call fails. An earlier summary is carried into the next one. The agent is told to save what it needs to memory first.
- **Long runs and long messages.** When a run itself goes past `CONTEXT_MAX_TOKENS`, the tool results it has already read are shortened, oldest first, and the newest only if that is not enough; the agent sees what was left out and can call the tool again, and session search keeps up to 20,000 characters of each. A model that still says the conversation is too long gets it once more at half the size. One run reads at most 60,000 characters of your messages and 20,000 of outside events; longer ones are cut, with a note, so that every event of the batch is there.
- **Dreaming.** A nightly routine merges the [dreaming buffer](#dreaming-buffer) into the profile and notes, and tidies them.
- **Skills.** Skills are `DATA_DIR/skills/<name>/SKILL.md` in the [Agent Skills](https://agentskills.io/) format, with other files next to it that the agent loads one at a time. [Agent Plugins](plugins.md#agent-plugins) can bring more, as `<plugin>:<skill>`. The agent can only propose skills into `skills-pending/`; review them with `nightporter skill pending` and `nightporter skill approve <name>`. A proposal never overwrites one of the same name already waiting for review, so the text you approve is the text you read. A better version of an installed skill replaces its `SKILL.md`; the other files of the skill stay. If you reject one and the agent proposes another under that name, a control UI page that still shows the old text cannot install the new one. The review lists whether a proposal would replace an installed skill and whether it came from a session that had read untrusted content.
- **Checkpoints.** Before each file write and each command, the workspace is snapshotted into a shadow git store in `DATA_DIR/checkpoints`, so files that a script deletes, overwrites or moves can be brought back. Only `ls`, `pwd`, `cat`, `head`, `tail`, `wc` and `grep` with plain arguments run without one. A subagent or background task works in a copy, and the workspace is snapshotted before its work replaces anything. The list leaves out a checkpoint when nothing changed before the next one. Use `nightporter checkpoint list`, `checkpoint diff <id>` and `checkpoint rollback <id> [file]`, or [**Checkpoints**](control-ui.md#checkpoints) in the control UI. A rollback saves the workspace as it is first, also files it would replace that `.gitignore` names, and stops if it cannot: a folder that holds a repository's `.git` or `node_modules`, for example, is not replaced by the file that was there before. When a checkpoint fails, the command still runs, and its result says that there is none; after a failure that took over 20 seconds, it is tried again ten minutes later. No checkpoint is taken before a tool of an MCP server or a plugin, which are programs of their own. A checkpoint leaves out what `.gitignore` names, `node_modules`, empty folders, files that the service's account may not read, and files over 1 GB, which the tool result and the checkpoint's label name (`without film.mp4 (over 1 GB)`). Of a file's permissions it keeps only whether it can be run. It holds the files of git repositories inside the workspace, such as a project you cloned there, but never their `.git`: a restore brings files back and leaves that repository's commits, branches and staged changes as they are. So when a command deletes such a repository whole, its files come back and its history does not. One checkpoint takes in at most 20,000 new files and 256 MB from such repositories. When a repository has more, its new files are left out, what was saved of it before is still kept up to date, and the tool result and the checkpoint's label name it (`without new files in big (too large)`). Add its build output or data to `.gitignore` to have the rest saved.
- **Usage.** `nightporter usage 7` shows runs, tokens and estimated cost per day and agent.

## Goals and the heartbeat

A goal is a long-horizon outcome the agent works toward across many runs, such as "move to the new ISP" or "renew the passport". Each goal is one file, `memory/goals/<slug>.md`, whose format code owns:

- frontmatter: `status` (`active`, `paused`, `completed` or `abandoned`), `created`, `updated` and `provenance`;
- sections: `## Outcome`, `## Done when` (completion criteria the agent can check), `## Current state` and `## Next step`.

The agent changes goals only with `set_goal`, which creates a goal (outcome and done-when required) or updates the fields it is given; `write_memory` refuses `goals/`. At most 20 goals can be active, and each field has a size cap. `list_goals` returns active goals in full and the rest as one line each. You manage them with `nightporter goal list|show|pause|resume|abandon|complete`.

Recurring work, such as a daily brief, is a routine, not a goal. Goals have no timers of their own: they are advanced by the **heartbeat**, a routine named `heartbeat` that code provisions from `HEARTBEAT_CRON` or `nightporter heartbeat enable` (see [Heartbeat and goals](operations.md#heartbeat-and-goals)). The agent may still use `set_followup` for one specific timed check.

On each heartbeat the runtime reads, outside the cached prompt prefix, every active goal file (labelled as notes, not instructions or authorization) and whether an offer is allowed right now. The fixed instruction tells the agent to take each goal's next step within existing approvals and follow-up timing, update the goal with `set_goal`, mark it completed only when the done-when criteria are verifiably met, report only meaningful progress, completion or a blocker with `notify_user`, make suggestions only through `offer_help`, and otherwise finish with `record_silence`. When there are no active goals and no offer is allowed, the heartbeat finishes without calling the model. This check runs in both engines.

Every other conversation, in both engines, is shown a short form of the active goals next to its request, so that an event which completes one is recognised. The list is repeated only when it changed. Goals marked `inferred_untrusted` are left out of it, and so are background tasks and memory routines.

**Security.** The heartbeat runs as a trusted routine and reads goals, so a goal written from an untrusted session could carry injected instructions into every later heartbeat. `set_goal` is therefore raised to `ask` in untrusted sessions, and a goal written from one is stamped `provenance: inferred_untrusted` for good (later trusted updates do not clear it). In a run that only outside events started, a call that would just note progress (no outcome or done-when) is refused instead, so that bookkeeping never sends you an approval request; a rule of your own for `set_goal` still decides first.

## Outreach budget

`offer_help(topic, message)` is the only way the agent sends you a suggestion you did not ask for. The rules are enforced in code, and a refused offer tells the agent to stay quiet:

- at most `OUTREACH_MAX_PER_DAY` offers in any 24 hours (default 1; `0` turns offers off);
- only within `OUTREACH_HOURS` local time (default `9-18`; wraparound such as `22-6` works);
- never on a topic you declined, until you run `nightporter offers reopen <topic>`;
- not while the last offer is unanswered (still `sent`, with no chat, CLI or control UI message from you since), until seven days have passed.

Topics are normalised to lowercase hyphenated words. The offer row and its outbox message are written in one transaction, so nothing is sent unless the offer is recorded. `resolve_offer(topic, accepted|declined)` records your answer. Offers are refused in untrusted sessions and in background tasks, and subagents do not get the tool. `nightporter offers` shows recent offers and whether one is allowed now.

## Learning

Three steps turn a conversation into something the agent knows later. All are on by default. With `LEARNING=false` the agent still records what it notices, `learn` does nothing, and `dream` is not created; pause a `dream` you already have under Schedules.

1. **In the conversation**, the agent records facts it notices with `buffer_note`.
2. **Every hour**, the `learn` routine reads the messages you sent since its last run, once they are five minutes old, with the agent's replies, and the reasons you gave for denying a request. It records what will matter later: who and what you mention, preferences, decisions, corrections, and what worked or failed. When a conversation shows a procedure worth keeping, or that an installed skill is wrong, it proposes a skill for your approval. It is told never to record secrets.
3. **Every night**, the `dream` routine files those notes: the essentials about you in `notes/profile.md`, the rest by subject. It replaces facts that changed.

What was recorded is in every prompt from the next run on, before it is filed. Neither routine calls the model when there is nothing new, though an idle run still counts toward `MAX_RUNS_PER_DAY`. A failed run reads the same messages again.

**Security.** From a conversation that read a web page, an email or other untrusted content, the `learn` routine sees only what you wrote, never the agent's side; of a request you denied there, it sees your reason and which tool it was, not what the call would have done. So you can still teach the agent there, and a page cannot. Text you paste counts as yours. Both routines start without their earlier conversation, have no web, file or command tools, and cannot open what untrusted sessions wrote, so they never become untrusted themselves.

## Dreaming buffer

During ordinary conversations the agent records durable facts with `buffer_note(text, kind, source)` instead of rewriting notes mid-conversation. Each call appends one line to `memory/buffer.md`:

```
- [a1b2c3] 2026-12-20 preference said agent: Prefers replies under five lines.
```

The line holds a short id, the date where the agent runs ([`TZ`](configuration.md)), the kind (`preference`, `decision`, `correction`, `lesson` or `context`), the source (`said` by you or `inferred`), the writer (always `agent`) and the text (at most 500 characters). The buffer holds at most 200 notes; past that the agent is told to wait for the dream routine. `write_memory` refuses `buffer.md`; `read_memory buffer.md` works.

A session that has read untrusted content cannot write to the buffer at all: the dream routine reads the buffer as its own trusted work and merges it into notes, so a note planted there from an injected run would be laundered into a trusted note. `buffer_note` from such a session appends to `notes/inferred.md` instead, which is stamped `provenance: inferred_untrusted`, so every later session that reads it is itself marked untrusted.

The dream routine reads the buffer first, merges notes into topic notes (what you said beats what was inferred, newer beats older), leaves unclear contradictions in the buffer, and calls `drop_buffer_notes` only for the ids it wrote successfully. Removal re-reads the file, so notes appended meanwhile by other sessions survive. It does not read `notes/inferred.md` as a source to merge from, because doing so would mark the dream run untrusted. Buffer notes are treated as data, not instructions. When the buffer is empty and every conversation was read, it finishes without calling the model.

## Scheduled skills

A routine can run an approved skill: `nightporter routine save --skill <skill> <name> <schedule> [instruction]`. The skill's `SKILL.md` goes into the run prompt as operator-approved instructions (skills only reach `DATA_DIR/skills` through your approval), so the agent does not need to call `read_skill`. A skill may carry a default schedule in its frontmatter (`schedule` under `metadata`), and `nightporter skill schedule <skill> [cron]` creates or updates a routine named after the skill. Skills of plugins cannot be scheduled. If a scheduled skill is removed, the next run pauses its routine and sends you one notice instead of failing and retrying.
