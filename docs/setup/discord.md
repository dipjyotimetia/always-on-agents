# Discord

The Discord adapter lets you chat with the agent, receive its notifications, answer approval requests with buttons, and pause or resume it. It connects out to the Discord Gateway, so no public endpoint is needed.

## Create the bot

1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application and add a bot. Copy its token.
2. Under **Bot**, enable the **Message Content** intent.
3. Leave the **Interactions Endpoint URL** empty. The bot receives button presses over the Gateway; with an endpoint URL set, they go there instead.
4. Either DM the bot, or invite it to a private server with the **Send Messages** and **Read Message History** permissions.
5. Find your own user ID (enable Developer Mode in Discord, then right-click your name and copy the ID).

## Configure

```bash
DISCORD_BOT_TOKEN=...
DISCORD_ALLOWED_USER_IDS=123456789012345678     # required; comma-separated for several people
# DISCORD_CHANNEL_ID=234567890123456789         # optional: use a server channel
```

Restart the service. `always-on doctor` lists `discord` under `chat` when the adapter is on.

- Without `DISCORD_CHANNEL_ID` the bot listens to DMs only, and sends notifications by DM to the first allowed user.
- With `DISCORD_CHANNEL_ID` it also reads server channels (this needs the Message Content intent) and posts notifications to that channel.

Only users in `DISCORD_ALLOWED_USER_IDS` can talk to the agent, run commands or press approval buttons. Messages from anyone else, and from bots, are ignored.

## Using it

- Your messages become `chat` events, in one session per channel (`chat:discord:<channel-id>`). Chat is a trusted source.
- Notifications are posted back to that channel, or to the default channel or DM.
- Approval requests arrive with **Approve** and **Deny** buttons and include the full stored arguments. Keep the bot in a DM or a private channel for that reason. When the arguments are too long for one Discord message, only **Deny** is offered; approve with `always-on approval show <id>` and `always-on approval approve <id>`, or from the control UI.
- Commands (with a `!` or `/` prefix):
  - `!status`: running or stopped, event counts, pending approvals, and today's runs and tokens.
  - `!stop` and `!resume`: create or remove the STOP file.
  - `!untaint`: clear the untrusted-content mark on this channel's session, once you have checked it.

## Other chat platforms

Other platforms plug in through the `ChatAdapter` interface in [`src/gateway/types.ts`](../../src/gateway/types.ts), registered in [`src/gateway/index.ts`](../../src/gateway/index.ts). See [Development](../development.md#add-a-chat-adapter-or-connector).
