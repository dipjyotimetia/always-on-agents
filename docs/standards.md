# Supported standards

Which parts of the Model Context Protocol, Agent Skills and Agent Plugins the agent supports, which tests hold them, and what is left out. The tests play the other side themselves, so none of them needs a network.

## Model Context Protocol

The agent is an MCP client. It speaks [2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28) and falls back to the older revisions (2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05) for a server that does not know it. Tests: `mcp-conformance.test.ts`, `mcp-auth.test.ts`, `mcp-local.test.ts` and `mcp.test.ts`.

| Part | Remote servers (control UI) | Local servers (`mcp.json`) and those of plugins |
| --- | --- | --- |
| Transport | Streamable HTTP; HTTP+SSE for servers of 2024-11-05 | stdio; a plugin may also name Streamable HTTP or HTTP+SSE |
| Tools, resources, prompts | yes, each can be turned off | yes, as far as the server offers them |
| Questions to you (elicitation), as a form or a link | yes, answered in the control UI | no |
| Roots, sampling | yes, off until you turn them on; you write or refuse the answer to a sampling request yourself | no |
| Progress, cancellation, log messages | yes | cancellation |
| [Tasks](https://modelcontextprotocol.io/extensions/tasks/overview) extension | yes; `nightporter_task` looks at one again | no |
| Skills extension | yes, off until you turn it on; `nightporter_load_skill` loads one | no |
| Engine | native only | both |

### Sign-in

| In the form | What it does |
| --- | --- |
| No sign-in | Sends no credentials. |
| Bearer token | `Authorization: Bearer` with your token. |
| Key in a header | The key in a header you name, such as `X-API-Key`. |
| OAuth sign-in | Authorization code with PKCE (S256) in your browser. Finds the authorization server through protected-resource metadata, then OAuth or OpenID metadata, asks for a token for this server alone (`resource`), and checks the issuer in the answer. Refreshes tokens, and asks you again when a server wants more scopes. |
| OAuth client credentials | The [client credentials extension](https://modelcontextprotocol.io/extensions/auth/oauth-client-credentials) with a client secret. |
| OAuth with a private key | The same with a signed JWT: RS, PS and ES with 256, 384 or 512 bits. |
| Company sign-in | [Enterprise-managed authorization](https://modelcontextprotocol.io/extensions/auth/enterprise-managed-authorization): you sign in at your company's identity provider, and the agent exchanges that for access to the server. |

For the browser sign-in the agent identifies itself in one of three ways: with a client ID you registered; with a client ID metadata document, when the client ID is an `https` address (the agent serves one at `/mcp/oauth/client.json`, for authorization servers that can reach the control UI); or, with the field empty, by registering itself (dynamic client registration).

### Not supported

- MCP Apps (interactive screens), argument completion, and subscriptions to changes. Lists are read again for each run instead.
- Images, audio and other binary content are named to the model, not shown to it.
- DPoP and mutual TLS.
- Offering the agent itself as an MCP server.

## Agent Skills

A `SKILL.md` follows the [Agent Skills format](https://agentskills.io/specification): `name` (the folder's name), `description`, `license`, `compatibility`, `metadata` and `allowed-tools`, with other files next to it. The agent sees names and descriptions, loads the instructions with `read_skill`, and then single files with `read_skill` and `file`. Tests: `skills-spec.test.ts`.

- A skill that breaks the format is not used. `nightporter skill list`, `nightporter doctor` and the control UI say what is wrong.
- `allowed-tools` is read and allows nothing: [`policy.json`](configuration.md#policyjson) decides on every call.
- Scripts do not run from the skill's folder, which commands cannot see. The agent copies one to the workspace first.

## Agent Plugins

A folder with a `plugin.json` in the [Agent Plugins](https://agent-plugins.org/) format, version 1.1.0, can bring skills, MCP servers and hooks. See [Plugins](plugins.md#agent-plugins). Tests: `agent-plugins.test.ts`.

| Part | Support |
| --- | --- |
| `plugin.json` | All fields. An unknown field is ignored and shown; anything else wrong refuses the plugin. Other versions of the format are refused with a message. |
| `skills/` | Loaded as `<plugin>:<skill>`. They cannot be scheduled as a routine's skill. |
| `mcp.json` | `stdio`, `streamable-http` and `sse`, with `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`. An address that asks for OAuth does not work here; add it under **MCP servers** in the control UI. |
| `hooks.json` | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse` and `Stop`, in both engines. |
| Left out | The optional `tool_profile` field, and installing from a marketplace: you copy the folder yourself. |
