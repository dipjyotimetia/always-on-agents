# Secrets from 1Password

The agent can use passwords and tokens without ever seeing them. You list each usable secret in `DATA_DIR/secrets.json`. When a use is approved, the runtime fetches the value from 1Password, puts it into an HTTPS header, one command's environment or a website's sign-in form, and scrubs it from everything that comes back.

Secret tools are offered by the native engine only (`ENGINE=native`).

## Set up

1. In 1Password, create a vault just for the agent (for example `Agent`) and put only what it may use in it.
2. Create a [service account](https://developer.1password.com/docs/service-accounts/) with **read-only** access to that vault and nothing else.
3. Give the runtime the token. The runtime looks in this order and uses the first it finds:
   - **systemd credential** (preferred): uncomment `LoadCredential=op_service_account_token:/etc/nightporter/op-token` in the unit and store the token in that root-only file, for example with `sudo install -m 600 -o root /dev/stdin /etc/nightporter/op-token` (paste, then Ctrl-D). You can encrypt it with `systemd-creds encrypt --name=op_service_account_token - /etc/nightporter/op-token.cred` and use `LoadCredentialEncrypted=` instead.
   - **Docker secret**: `OP_SERVICE_ACCOUNT_TOKEN_FILE` pointing at a file. Compose sets this up from `OP_TOKEN_FILE`; see [Docker](docker.md#1password).
   - **Environment**: `OP_SERVICE_ACCOUNT_TOKEN` in the env file.

   Either way the runtime reads it once at startup and removes both variables from its own environment, so MCP servers (including `${VAR}` expansion in `mcp.json`), the browser and sandboxed commands never inherit it.
4. Write `DATA_DIR/secrets.json` (format below; see [`examples/secrets.json`](../../examples/secrets.json)).
5. Run `nightporter secrets check` to fetch each secret once. It prints names and errors, never values, and exits with an error when an entry is wrong or a value cannot be fetched.

An entry with a mistake is left out and the others keep working. `secrets check`, `secrets list`, `doctor` and the **Secrets** page say what is wrong with it.

## secrets.json

```json
{
  "secrets": {
    "github": {
      "ref": "op://Agent/GitHub agent token/credential",
      "description": "Fine-grained GitHub token for my own repositories",
      "http": {
        "urls": ["https://api.github.com/repos/YOUR_LOGIN/"],
        "methods": ["GET", "POST", "PATCH"],
        "scheme": "Bearer",
        "returnBody": true
      },
      "command": {
        "env": "GH_TOKEN",
        "pattern": "^gh (pr|issue) (list|view|create|comment)( [^;&|<>`$\\\\(){}\\n\\r]*)?$",
        "network": true
      },
      "approval": "ask"
    },
    "shop_password": {
      "ref": "op://Agent/Shop login/password",
      "description": "Password for my account at shop.example.com",
      "browser": { "origins": ["https://shop.example.com"] }
    }
  }
}
```

Each entry's name is lowercase letters, digits and `_`, starting with a letter. An entry has:

- `ref`: where the value lives, `op://vault/item/[section/]field` (names may contain spaces; `?attribute=otp` gives the current one-time password and `?ssh-format=openssh` an SSH key in that format), `env:NAME` for an environment variable, or `vault:name` for a value sealed with `nightporter vault put`.
- `description`: what the agent sees, so it knows when to use the secret.
- `http` (optional), for `proxied_request`:
  - `urls`: allowed HTTPS URLs. A URL ending in `/` covers everything below it; otherwise the match is exact.
  - `methods`: allowed HTTP methods.
  - `header`: the header to set (default `Authorization`), and `scheme`: the prefix before the value (default `Bearer`; empty sends the value alone).
  - `returnBody`: whether the response body comes back to the agent, redacted (default off: status only).
- `command` (optional), for `run_with_secret`:
  - `env`: the variable name the command receives, such as `GH_TOKEN`. Variables the sandbox sets itself (such as `PATH` and `HOME`) are refused.
  - `pattern`: a regex the whole command must match.
  - `network`: whether the sandbox gets network for this command (default on).
- `browser` (optional), for `browser_fill_secrets`:
  - `origins`: the sites whose pages this value may be typed into, such as `https://accounts.example.com`. List the exact origin that shows the sign-in form, without a path.
- `approval`: `ask` (default) or `allow`. Signing in to a website asks anyway, unless the site is in `BROWSER_TRUSTED_HOSTS`.
- `trustOutput`: treat the output of this secret's uses as trusted (default false).

## Signing in to websites

With `browser` entries for a username, a password and, if the site uses them, a one-time password, the agent can sign in by itself: it opens the sign-in page, then calls `browser_fill_secrets` with the fields and the secret for each. You get one approval card that names the page, each field and each secret.

- The value goes only into a page, and a frame in it, on one of the secret's `origins`. This is checked again on the field itself as it is filled, so a page that redirects or looks like the real one does not get it.
- When you approve, the tab must still show the same page and the same fields. Otherwise nothing is typed and the agent asks again.
- The value is hidden in what the agent reads back, and password fields always read as `[hidden]`. A site that shows a password in another form could still reveal it.
- You stay signed in, because the browser keeps its profile in `DATA_DIR`. To sign in yourself instead, see [Browser control](../tools-and-agents.md#browser-control).

## How it is kept safe

- **The model sees names, never values or references.** `list_secrets` shows names, descriptions and allowed targets. The token, `secrets.json` and the cache live outside anything a tool can read.
- **Approval by default.** A use with `approval: "ask"` stores the exact URL or command and sends you an approval card that names the secret, its `op://` reference and the target; the stored request runs once after you approve. `approval: "allow"` skips the card, but only for the pinned URLs or command pattern. A policy rule for `proxied_request` or `run_with_secret` can still raise a use to `ask` or deny it (command and host rules apply).
- **No secrets in untrusted sessions.** A session that has read webhook payloads, email, web pages, browser pages or MCP output cannot use secrets in requests or commands, even with approval. Subagents cannot use them either. Signing in to a website is the exception, because the agent has to read the sign-in page first: it works in such a session, only on the secret's own sites and only with your approval each time.
- **Output is untrusted.** A response body or the output of a networked command is treated as untrusted content, so after it the session cannot use secrets again. Set `trustOutput: true` for services you trust.
- **Redaction.** Every value the runtime has fetched, plus its base64, URL-encoded, JSON-escaped and hex forms, is replaced with `[secret:<name>]` in every tool result, approval result and stored transcript. All secrets are fetched at startup so redaction covers files written before a restart. A value shorter than six characters is not replaced, because it would mangle ordinary text. Redaction is a safety net: a command that transforms the value (reversing it, for example) would get around it, which is why commands are pinned to a pattern and approved.
- **Commands.** `run_with_secret` only runs inside bubblewrap. The value is passed through the environment, never on the command line, where other processes could read it.
- **No redirects.** Credentialed requests refuse redirects. If a request is interrupted after it starts, verify the result at the service before approving another attempt.
- **Audit log.** Every request, refusal, use and failure is recorded with the session, target and outcome, never the value. View it in the control UI under **Secrets** or with `nightporter secrets audit`.
- **Caching.** Values from 1Password are cached in memory for five minutes to stay within its rate limits. Rotating a secret there takes effect after that. A new value for a `vault:` entry, and retiring it, counts from the next use on.

## Why this design

1Password recommends injecting credentials for an agent rather than handing them over, and keeping them out of the model's context ([Where MCP fits](https://1password.com/blog/where-mcp-fits-and-where-it-doesnt)). A service account with the [1Password SDK](https://developer.1password.com/docs/sdks/) needs no extra server (unlike Connect), no unlocked desktop app, and no `op` CLI process holding the token.
