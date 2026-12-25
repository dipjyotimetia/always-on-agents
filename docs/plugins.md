# Plugins

A plugin connects the agent to one outside service. It can check something on a schedule, keep a connection open, give the agent tools, and deliver approved messages. The agent hears from a plugin only when there is something new, so a check that finds nothing costs no model run.

[X (Twitter)](setup/x.md) is built in. You can add your own as a single file. A folder in the open [Agent Plugins](#agent-plugins) format works too, and brings skills, MCP servers and hooks instead.

## Turn plugins on

List them in `DATA_DIR/plugins.json` and restart the agent. See [`examples/plugins.json`](../examples/plugins.json).

```json
{
  "plugins": {
    "x": {
      "enabled": true,
      "instruction": "One short digest: who, the gist, the link.",
      "settings": { "accounts": ["@example"], "bearerToken": "vault:x-bearer" }
    }
  }
}
```

| Field | Meaning |
| --- | --- |
| `enabled` | `false` keeps the settings but does not run it. Default `true`. |
| `instruction` | What the agent should do with this plugin's events, in your words. Replaces the plugin's own instruction. |
| `settings` | The plugin's own settings. Give keys and tokens as references (`op://vault/item/field`, `vault:name` or `env:NAME`), never as values. |

**Plugins** in the control UI shows each one: whether it runs, its last and next check, when it last had news, what is wrong with it, and a button to check now. `nightporter plugin list` says which ones load, but not how their checks go, which only the running agent knows, and `nightporter doctor` reports a plugin that cannot start. One broken plugin does not stop the others or the agent, as long as its code gives control back: a loop that never waits blocks the whole process.

A check that fails is tried again with growing delays, up to an hour. A check may take up to 5 minutes; one that has not finished by then is given up and counts as failed. A connection that fails is shown apart from the checks, until it has stayed open for a minute. After three failures in a row you get one message a day about it. While the agent is paused, plugins do not check.

## What a plugin may do

- **Its events are untrusted.** They reach the agent as data, in a session of their own (`plugin:<name>:<topic>`), and that session is marked untrusted: writes, commands and browser actions in it wait for your approval. Only your `instruction` counts as an instruction.
- **Its tools** appear as `plugin_<name>__<tool>`. A tool that only reads runs without asking in a trusted session. Everything else asks, and a rule in [`policy.json`](configuration.md#policyjson) can change either. Results are untrusted. The native engine offers these tools; events and instructions work with both engines.
- **Its code is trusted.** A plugin file runs inside the agent's own process with the same rights, outside the sandbox. Only install code you have read. The agent cannot install one: `DATA_DIR` is out of its reach, and the runtime refuses a file that other accounts can change or that links into the workspace.

## Agent Plugins

[Agent Plugins](https://agent-plugins.org/) is an open format that several agents read. Such a plugin holds no code for the runtime itself: it is a folder with a `plugin.json` and any of `skills/`, `mcp.json` and `hooks.json`.

1. Read what is in it. Its MCP servers and hooks run as programs under the service's account, outside the sandbox.
2. Copy the folder to `DATA_DIR/plugins/<name>/`. The folder has the name in `plugin.json`.
3. Add the name to `plugins.json` with `{}`, without `settings` or `instruction`, and restart the agent.

[`examples/plugins/careful-shell`](../examples/plugins/careful-shell) refuses forced git pushes and brings a checklist. **Plugins** in the control UI and `nightporter plugin list` show what each one brings and what was left out. A broken skill, server or hook is left out alone; a broken `plugin.json` refuses the plugin.

- **Skills** are called `<plugin>:<skill>` and are loaded with `read_skill`.
- **MCP servers** are called `<plugin>-<server>`, so a tool is `mcp__<plugin>-<server>__<tool>` and asks until a [policy rule](configuration.md#policyjson) allows it. A name that is too long or has other characters ends in a short hash. A server of the same name in your own `mcp.json` is used instead.
- **Hooks** are programs that run at five moments, get one JSON object on standard input and may answer with one:

| Hook | When | Possible answer |
| --- | --- | --- |
| `SessionStart` | A new conversation begins | `{"additional_context": "…"}` |
| `UserPromptSubmit` | Before the model sees a request: your messages, email, webhooks and plugin events, but not routines, follow-ups or background tasks | the same, or `{"decision": "deny", "reason": "…"}`. The request is then dropped, and you are told why when it was yours |
| `PreToolUse` | Before each tool call, also those of subagents | `{"decision": "allow"}` or `{"decision": "deny", "reason": "…"}` |
| `PostToolUse` | After a call that ran, also one that failed. For a call you had to approve, after it ran | `{"additional_context": "…"}` |
| `Stop` | Before a run ends, unless it waits for you or belongs to a background task | `{"decision": "continue", "reason": "…"}`, at most 3 times in a run |

A hook can only make things stricter: `allow` never replaces your approval or a rule in `policy.json`. One that fails, takes over 30 seconds or answers in another form decides nothing, so **a broken `PreToolUse` hook does not stop calls**; use `policy.json` for limits that must hold. The failure is shown next to the plugin. In an untrusted session, what a hook adds is marked as data.

Hooks and MCP servers get `PLUGIN_ROOT` and `PLUGIN_DATA`, a folder in `DATA_DIR/plugin-data/<name>/` that is kept and backed up, and none of the runtime's keys. Tool names are the engine's own: `run_command` in the native engine is `Bash` with the Claude Agent SDK.

[Supported standards](standards.md#agent-plugins) lists every part of the format.

## Write your own

Put `<name>.ts` or `<name>.js` (or a folder `<name>/` with an `index.ts`) in `DATA_DIR/plugins/`, export the plugin as the default export, and add its name to `plugins.json`. Start from [`examples/plugins/page-watch.ts`](../examples/plugins/page-watch.ts), which reports when a web page changes. A file with the name of a built-in plugin is used instead of it.

- **Types.** The interface is one file that imports nothing: [`src/plugins/types.ts`](../src/plugins/types.ts). Copy it next to your plugin, for example as `plugin-api.ts`, and import `Plugin`, `definePlugin` or `RetryLater` from there. The runtime itself cannot be imported by name.
- **Packages.** A plugin brings its own: use a folder, run `bun add <package>` in it, and keep its `node_modules`. This also works with the single-file executable. Nothing from the runtime's packages, such as zod, is there for a plugin.
- **Mistakes** are found at startup: a missing function, a part with another name or a tool without `readOnly` stops that plugin, and `nightporter plugin list` says why.

```ts
export default {
  apiVersion: 1,
  name: "my-plugin",                    // the file's name: lowercase letters, digits, hyphens
  description: "What it watches",
  instruction: "What the agent should do with its events",
  settings: { parse(value) { /* return the checked settings, or throw */ return value; } },
  setup(context) {
    return { /* any of the parts below */ };
  },
};
```

`setup` runs once at startup. It returns, without `async`, an object with the parts the plugin has and nothing else:

| Part | What it is for |
| --- | --- |
| `poll: { everySeconds, run(signal) }` | Check on a schedule (30 seconds or more), starting when the agent starts. Throw when it fails. An error with a `retryAt` time in milliseconds since 1970 waits until then, for a rate limit: at least 30 seconds and at most a day. `signal` aborts after 5 minutes and when the agent stops. |
| `start(signal)` | Keep a connection open until the signal aborts. It is started again if it ends. The agent does not wait for it when it stops, so clean up in the signal's `abort` event. |
| `tools: [{ name, description, input, readOnly, run(args, signal) }]` | Tools for the agent. `input` is a JSON schema with `type: "object"`, `readOnly` is `true` or `false`, and `run` returns text (anything else becomes JSON). When `signal` aborts, the agent stops waiting for the result. |
| `outbound: { accepts(message), deliver(message, signal) }` | Deliver `send_external` messages you approved, for the ones it accepts. A message has `to` and `cc` (lists), `subject`, `body`, `inReplyTo` when it answers one, and an `idempotencyKey` that stays the same when it is tried again. Accept by the form of `to`, such as `my-service:<user>`, and name that form in `instruction`, because the agent is not told it otherwise. Email addresses go to the email connector first, when there is one. An `accepts` that throws or returns a promise counts as no. A `deliver` that throws is not repeated, because the message may have gone out. When you know nothing was sent, throw an error with `notSent: true` and it is tried again, up to 5 times. |
| `status()` | Short facts for the control UI, such as today's usage. Return them directly, not as a promise. |

`context` holds what the runtime offers:

| Field | What it does |
| --- | --- |
| `settings` | What `settings.parse` returned. |
| `emit({ id, topic, title, data })` | Queue an event for the agent. `id`, `topic` and `title` are strings that are not empty. The same `id` is queued once. Events with one `topic` share a conversation. It becomes part of the conversation's name, so in a topic, characters other than letters, digits and `_ : . # @ / -` are replaced. Up to 16,000 characters; split longer news. |
| `state.get/set/delete` | Small JSON values kept in the database, such as the last item seen. Each plugin sees only its own. |
| `transaction(work)` | Save state and events together, so a crash neither loses nor repeats any. `work` must not be async: one that is throws, and what it saved so far is undone. |
| `secret(ref, { fresh })` | Read a secret reference. Its value is taken out of everything the model reads. It is kept for an hour; `fresh` reads it again when the service rejects a key. |
| `notify(text, key)` | Tell you something directly, without the agent. The same `key` is sent once. |
| `log(message, fields)` | Write a `plugin.log` line to the service log. Secrets read with `secret` are taken out. |

Plugins do not become your voice: a chat app whose messages count as yours is a [chat adapter](development.md#add-a-chat-adapter-or-connector) in the runtime itself.

`apiVersion` is the version of this interface. New optional parts and context fields keep the number; a change that would break a plugin raises it, and a file written for another version is refused with a message instead of failing half way. A plugin that returns a part this build does not know yet is refused too, so update the runtime first.

To ship a plugin with the runtime, see [Add a plugin](development.md#add-a-plugin).
