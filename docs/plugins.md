# Plugins

A plugin connects the agent to one outside service. It can check something on a schedule, keep a connection open, give the agent tools, and deliver approved messages. The agent hears from a plugin only when there is something new, so a check that finds nothing costs no model run.

[X (Twitter)](setup/x.md) is built in. You can add your own as a single file.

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

**Plugins** in the control UI shows each one: whether it runs, its last and next check, when it last had news, what is wrong with it, and a button to check now. `always-on plugin list` prints the same list, and `always-on doctor` reports a plugin that cannot start. One broken plugin never stops the others or the agent.

A check that fails is tried again with growing delays, up to an hour. After three failures in a row you get one message a day about it. While the agent is paused, plugins do not check.

## What a plugin may do

- **Its events are untrusted.** They reach the agent as data, in a session of their own (`plugin:<name>:<topic>`), and that session is marked untrusted: writes, commands and browser actions in it wait for your approval. Only your `instruction` counts as an instruction.
- **Its tools** appear as `plugin_<name>__<tool>`. A tool that only reads runs without asking in a trusted session. Everything else asks, and a rule in [`policy.json`](configuration.md#policyjson) can change either. Results are untrusted. The native engine offers these tools; events and instructions work with both engines.
- **Its code is trusted.** A plugin file runs inside the agent's own process with the same rights, outside the sandbox. Only install code you have read. The agent cannot install one: `DATA_DIR` is out of its reach, and the runtime refuses a file that other accounts can change or that links into the workspace.

## Write your own

Put `<name>.ts` or `<name>.js` (or a folder `<name>/` with an `index.ts`) in `DATA_DIR/plugins/`, export the plugin as the default export, and add its name to `plugins.json`. Start from [`examples/plugins/page-watch.ts`](../examples/plugins/page-watch.ts), which reports when a web page changes.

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

`setup` runs once at startup and returns the parts the plugin has:

| Part | What it is for |
| --- | --- |
| `poll: { everySeconds, run(signal) }` | Check on a schedule (30 seconds or more), starting when the agent starts. Throw when it fails. An error with a `retryAt` time in milliseconds waits until then, for a rate limit. |
| `start(signal)` | Keep a connection open until the signal aborts. It is started again if it ends. |
| `tools: [{ name, description, input, readOnly, run(args, signal) }]` | Tools for the agent. `input` is a JSON schema, and `run` returns text. |
| `outbound: { accepts(message), deliver(message) }` | Deliver `send_external` messages you approved, for the ones it accepts. |
| `status()` | Short facts for the control UI, such as today's usage. |

`context` holds what the runtime offers:

| Field | What it does |
| --- | --- |
| `settings` | What `settings.parse` returned. |
| `emit({ id, topic, title, data })` | Queue an event for the agent. The same `id` is queued once. Events with one `topic` share a conversation. Up to 16,000 characters; split longer news. |
| `state.get/set/delete` | Small JSON values kept in the database, such as the last item seen. Each plugin sees only its own. |
| `transaction(work)` | Save state and events together, so a crash neither loses nor repeats any. |
| `secret(ref, { fresh })` | Read a secret reference. Its value is taken out of everything the model reads. It is kept for an hour; `fresh` reads it again when the service rejects a key. |
| `notify(text, key)` | Tell you something directly, without the agent. The same `key` is sent once. |
| `log(message, fields)` | Write to the service log. |

Plugins do not become your voice: a chat app whose messages count as yours is a [chat adapter](development.md#add-a-chat-adapter-or-connector) in the runtime itself.

`apiVersion` is the version of this interface. New optional parts keep the number; a change that would break a plugin raises it, and a file written for another version is refused with a message instead of failing half way.

To ship a plugin with the runtime, see [Add a plugin](development.md#add-a-plugin).
