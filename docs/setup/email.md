# Email with AgentMail

Give the agent its own email inbox with [AgentMail](https://agentmail.to). Inbound mail becomes untrusted events; every outbound email needs your approval.

## Configure

1. In AgentMail, create an inbox and an API key.
2. Set both variables (setting only one stops startup):

```bash
AGENTMAIL_API_KEY=...
AGENTMAIL_INBOX_ID=my-agent@agentmail.to
# AGENTMAIL_ALLOWED_SENDERS=you@example.com,@yourcompany.com
# AGENTMAIL_POLL_SECONDS=60
```

For the EU region, also set `AGENTMAIL_BASE_URL=https://api.agentmail.eu` and `AGENTMAIL_WEBSOCKET_URL=wss://ws.agentmail.eu`. `AGENTMAIL_API_KEY_FILE` reads the key from a file.

Restart the service. `always-on doctor` shows the inbox, whether the websocket is on, the poll interval and the allowed senders.

## How mail arrives

The connector checks the inbox every `AGENTMAIL_POLL_SECONDS` (default 60, at least 10) and subscribes to AgentMail's websocket so new mail is picked up within seconds. Both are outbound connections, so no public endpoint is needed. Set `AGENTMAIL_WEBSOCKET_URL` empty to poll only. Mail that arrived before the first start is not replayed.

## Inbound mail is untrusted

Each message becomes an `email` event in a session per email thread, with the sender, subject, text and attachment names. The event taints its session: secrets are off, risky tools escalate to approval, and the content is wrapped as data. `AGENTMAIL_ALLOWED_SENDERS` (addresses or `@domain` entries) limits which senders become events at all; empty accepts all.

## Outbound mail always needs approval

The agent replies with `request_approval` using the `send_external` action and `{ to, cc, subject, body, inReplyTo }`. You see the full message in Discord or the control UI. Once approved, it goes out from the inbox, as a reply in the same thread when `inReplyTo` names the message. Each send carries an `Idempotency-Key`, so a retried delivery never sends the same email twice.

The connector sends only approved external messages whose recipients are all email addresses. Other external sends still go to `DELIVERY_WEBHOOK_URL` or the chat.

## Other providers

Other providers plug in through the `Connector` interface in [`src/gateway/types.ts`](../../src/gateway/types.ts). See [Development](../development.md#add-a-chat-adapter-or-connector).
