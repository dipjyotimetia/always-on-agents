# Discord

The Discord adapter lets you chat with the agent, receive its notifications, answer approval requests with buttons, and pause or resume it. It connects out to the Discord Gateway, so no public endpoint is needed.

## Create the bot

1. In the [Discord Developer Portal](https://discord.com/developers/applications), create an application and add a bot. Copy its token.
2. Under **Bot**, enable the **Message Content** intent.
3. Leave the **Interactions Endpoint URL** empty. The bot receives button presses over the Gateway; with an endpoint URL set, they go there instead.
4. Either DM the bot, or invite it to a private server with the **View Channels**, **Send Messages** and **Read Message History** permissions. The last one lets it [catch up](#when-the-agent-was-not-connected) after it was off; a DM needs none of them.
5. Find your own user ID (enable Developer Mode in Discord, then right-click your name and copy the ID).

## Configure

```bash
DISCORD_BOT_TOKEN=...
DISCORD_ALLOWED_USER_IDS=123456789012345678     # required; comma-separated for several people
# DISCORD_CHANNEL_ID=234567890123456789         # optional: use a server channel
```

Restart the service, then send the bot a direct message. `nightporter init` asks for these two values on a new installation and checks the token; `nightporter config set DISCORD_ALLOWED_USER_IDS=<your id> DISCORD_BOT_TOKEN` adds them later.

- Without `DISCORD_CHANNEL_ID` the bot listens to DMs, and sends notifications by DM to the first allowed user.
- With `DISCORD_CHANNEL_ID` it also reads that server channel and posts notifications there.
- Reading any server channel, this one or one in `DISCORD_ALLOWED_CHANNEL_IDS`, needs the Message Content intent.

Only users in `DISCORD_ALLOWED_USER_IDS` can talk to the agent, run commands or press approval buttons. Messages from anyone else, and from bots, are ignored.

### Limits for remote use

```bash
# DISCORD_ALLOWED_CHANNEL_IDS=345678901234567890  # other server channels to listen in
# DISCORD_APPROVALS=deny-only                      # on | deny-only | off
```

- The bot always accepts DMs from allowed users and `DISCORD_CHANNEL_ID`. Other server channels are ignored unless listed in `DISCORD_ALLOWED_CHANNEL_IDS`, so an allowed user cannot reach the agent from a busy public server by accident.
- A Discord approval rests on one factor, your Discord account. With `deny-only`, approval requests carry only **Deny** and you approve in the control UI (over Tailscale) or the CLI. `off` removes the buttons. Both also turn off `!untaint`, which lifts approval escalation. Old **Approve** buttons still in the channel are refused.
- Each allowed user gets 20 messages and button presses a minute; extra ones are dropped and logged. `!stop` and `!cancel` always work.
- Every command and button press is logged with the Discord user ID (`discord.command`, `discord.approval`).
- If the bot token leaks, the holder can read what the bot sees and post as it, but cannot speak or press buttons as you. Reset the token in the Developer Portal. If your Discord account is taken over, the holder can chat with the agent; `deny-only` keeps them from approving anything.

## Using it

- Your messages become `chat` events, in one session per channel (`chat:discord:<channel-id>`). Chat is a trusted source.
- The agent cannot open files you attach, and Discord turns a message of more than 2,000 characters into a file. A message with only a file gets a reply that says so; next to a text, the agent sees the file's name. The same goes for a forwarded message, a sticker or a poll.
- Notifications are posted back to that channel, or to the default channel or DM.
- Approval requests arrive with **Approve** and **Deny** buttons and include the full stored arguments. Keep the bot in a DM or a private channel for that reason. When the arguments are too long for one Discord message, only **Deny** is offered; approve with `nightporter approval show <id>` and `nightporter approval approve <id>`, or from the control UI.
- When a remote MCP server asks you something in the middle of a call, you get a message that says so. The answer goes into the form in the control UI, under **MCP servers**.
- A thread counts as a channel of its own: list its ID in `DISCORD_ALLOWED_CHANNEL_IDS` to talk to the agent in it. Editing or deleting a message after you sent it changes nothing for the agent.
- Commands (with a `!` or `/` prefix):
  - `!status`: running or stopped, event counts, pending approvals, and today's runs and tokens.
  - `!cancel`: stop what the agent is doing in this channel. Everything else goes on.
  - `!stop` and `!resume`: create or remove the STOP file.
  - `!untaint`: clear the untrusted-content mark on this channel's session, once you have checked it.

## When the agent was not connected

Discord repeats what was missed only after a short interruption. After a restart or a longer one, the agent reads the history of the channels it listens in and of its DMs with the allowed users, and queues what you wrote meanwhile, oldest first. A new message waits until that is done.

- The same people and channels count as for a live message. The limit of 20 a minute does not apply, so a long list of missed messages is not cut.
- It goes back one day and at most 200 messages in a channel, whoever wrote them. When there is more than that, it tells you once.
- The first start reads nothing, and neither does a channel that you have just added.
- **Buttons.** Discord drops a button that you press while the agent is not connected, and only says that the interaction failed. After the agent is back, an approval request that still waits says so: press the button again, or decide in the control UI or with `nightporter approval`. After a short interruption Discord may hand the press over late; then it counts, and the request shows it.
- **Old commands do nothing.** You may have paused, resumed or decided in the control UI since, so a missed `!stop`, `!resume` or `!untaint` is not carried out; the agent tells you, and you can send it again. A missed `!stop` or `!cancel` still takes back what you wrote before it: those messages are not queued. To pause an agent that Discord cannot reach, use the control UI or `nightporter stop`.
- Without **Read Message History** in a server channel, the messages missed there are lost. The log says so once (`discord.history_empty` or `discord.history_refused`), and everything else works.
- After you [restore a backup](../backup-and-restore.md), it starts from now: what you wrote since the backup may have been done already.

## When it does not connect

The control UI says on **Overview** when Discord has been gone for more than two minutes, or at once when it refuses the bot: a wrong token, or the Message Content intent switched off. **System** shows since when, and the reason; so does `nightporter doctor` while the agent runs. After you change the token or the intent, restart the agent. `GET /ready` does not fail for this, because a restart would not help.

## Other chat platforms

Other platforms plug in through the `ChatAdapter` interface in [`src/gateway/types.ts`](../../src/gateway/types.ts), registered in [`src/gateway/index.ts`](../../src/gateway/index.ts). See [Development](../development.md#add-a-chat-adapter-or-connector).
