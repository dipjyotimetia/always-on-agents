# Email with AgentMail

Give the agent its own email inbox with [AgentMail](https://agentmail.to). Inbound mail becomes untrusted events; every outbound email needs your approval.

## Configure

1. In AgentMail, create an inbox and an API key.
2. Set both variables (setting only one stops startup):

```bash
AGENTMAIL_API_KEY=...
AGENTMAIL_INBOX_ID=my-agent@agentmail.to
# AGENTMAIL_ALLOWED_SENDERS=you@example.com,@yourcompany.com
```

On a native installation, `nightporter config set AGENTMAIL_INBOX_ID=my-agent@agentmail.to AGENTMAIL_API_KEY` asks for the key and saves both. In a script, add `--stdin` and pipe the key in.

For the EU region, also set `AGENTMAIL_BASE_URL=https://api.agentmail.eu` and `AGENTMAIL_WEBSOCKET_URL=wss://ws.agentmail.eu`. `AGENTMAIL_API_KEY_FILE` reads the key from a file.

Restart the service. `nightporter doctor --json` shows the inbox, whether the websocket is on, the poll interval and the allowed senders.

## How mail arrives

The connector checks the inbox every minute and subscribes to AgentMail's websocket so new mail is picked up within seconds. Both are outbound connections, so no public endpoint is needed. Set `AGENTMAIL_WEBSOCKET_URL` empty to poll only. Mail that arrived before the first start is not replayed.

When the inbox cannot be checked for more than two minutes, or AgentMail refuses the key, **Overview** in the control UI says so, and **System** and `nightporter doctor` show since when and why.

## Mail that does not reach the agent

AgentMail sorts out spam, blocked senders and mail that fails sender authentication, and its Agent Armor scan can hold a message for a person to check. None of that mail is given to the agent. The runtime looks for it every 10 minutes and sends you one notice a day at most, with how many messages there were, why, and up to five claimed senders. Open the AgentMail console to read them. With `AGENTMAIL_ALLOWED_SENDERS` set, only mail claiming to be from those senders is counted.

Once you release a held message, the agent gets it within 10 minutes, or sooner if other mail arrives. The notice needs an API key that may list this mail; without that permission everything else still works and the log says so.

## Inbound mail is untrusted

Each message becomes an `email` event in a session per email thread, with the sender, subject, text and attachment names. An HTML-only message is turned into text that keeps the address of every link. The event taints its session: secrets are off, risky tools escalate to approval, and the content is wrapped as data. `AGENTMAIL_ALLOWED_SENDERS` (addresses or `@domain` entries) limits which senders become events at all; empty accepts all.

## Attachments

`read_email_attachment` saves one attachment of a received message (up to 20 MB) to `attachments/` in the workspace and gives the agent its text, when AgentMail could extract some or the file is text. Attachments are untrusted like the message, and nothing in them is run. That stays true of the saved file: a session that reads it from `attachments/` later becomes untrusted too.

## Outbound mail always needs approval

The agent replies with `request_approval` using the `send_external` action and `{ to, cc, subject, body, inReplyTo }`. You see the full message in Discord or the control UI. Once approved, it goes out from the inbox, as a reply in the same thread when `inReplyTo` names the message. Each send carries an `Idempotency-Key`, so a retried delivery never sends the same email twice.

When an email that was sent bounces, is refused by AgentMail or is marked as spam by whoever got it, you get a message that says which one and why. AgentMail reports this over its websocket, so it needs `AGENTMAIL_WEBSOCKET_URL`, and what it reports while the agent is not connected is only in the AgentMail console.

The connector sends only approved external messages whose recipients are all email addresses. Other external sends still go to `DELIVERY_WEBHOOK_URL` or the chat.

## Other providers

Other providers plug in through the `Connector` interface in [`src/gateway/types.ts`](../../src/gateway/types.ts). See [Development](../development.md#add-a-chat-adapter-or-connector).
