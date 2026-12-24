import { clearTaint, setStopped } from "../../operator/control.js";
import { recordAudit } from "../../ops/audit.js";
import type { ActiveRuns } from "../../core/active-runs.js";
import type { Config, DiscordApprovalMode } from "../../core/config.js";
import { checkRateLimit } from "../../core/ratelimit.js";
import type { Db } from "../../core/db.js";
import { insertEvent } from "../../inbox/store.js";
import { getBacklogMetrics } from "../../ops/metrics.js";
import { ApprovalConflict, submitApproval } from "../../permissions/defer.js";
import { DeliveryRejected, DeliveryUnreachable, throwIfUnreachable, type Delivery } from "../../outbox/dispatcher.js";
import { z } from "zod";
import { approvalCard } from "./approval-card.js";
import { definitelyRefused, DiscordClient, DiscordHttpError, MESSAGE_LENGTH } from "./client.js";
import { runGateway } from "./gateway.js";
import type { ChatAdapter, GatewaySocketFactory } from "../types.js";
import { errorMessage } from "../../util/errors.js";
import { expectShape, stringField } from "../../util/json.js";
import { log } from "../../ops/log.js";

/**
 * Discord adapter. Inbound messages arrive over the Discord Gateway websocket
 * (outbound connection only, so it works behind NAT); replies, notifications and
 * approval requests go out over the REST API. Approval requests carry Approve and
 * Deny buttons. Only user ids in DISCORD_ALLOWED_USER_IDS can talk to the agent,
 * run commands or press approval buttons; everything else is ignored.
 *
 * Bot setup: enable the Message Content intent in the Developer Portal and invite
 * the bot with the Send Messages and Read Message History permissions, or just DM it.
 */

/** The most of one text that is posted. */
const MAX_POSTED = 20_000;

/** The fields of Discord payloads this adapter reads; everything else is dropped. */
const discordUserSchema = z.object({
  id: z.string(),
  username: z.string().nullish(),
  bot: z.boolean().nullish(),
});
const messageCreateSchema = z.object({
  id: z.string(),
  channel_id: z.string(),
  guild_id: z.string().nullish(),
  content: z.string().nullish(),
  author: discordUserSchema,
  attachments: z.array(z.object({ filename: z.string().nullish() })).nullish(),
});
const interactionCreateSchema = z.object({
  id: z.string(),
  token: z.string(),
  type: z.number(),
  channel_id: z.string().nullish(),
  guild_id: z.string().nullish(),
  data: z.object({ custom_id: z.string().nullish() }).nullish(),
  member: z.object({ user: discordUserSchema }).nullish(),
  user: discordUserSchema.nullish(),
  message: z.object({ content: z.string().nullish() }).nullish(),
});

type MessageCreate = z.infer<typeof messageCreateSchema>;
type InteractionCreate = z.infer<typeof interactionCreateSchema>;

export type DiscordOptions = {
  db: Db;
  config: Config;
  token: string;
  allowedUserIds: string[];
  defaultChannelId?: string;
  /** Guild channels to listen in besides defaultChannelId; DMs are always allowed. */
  allowedChannelIds?: string[];
  /** What the approval buttons may do. Default "on". */
  approvals?: DiscordApprovalMode;
  /** Messages and button presses per user per minute. Default 20. */
  rateLimitPerMinute?: number;
  onEvent?: () => void;
  /** The runs `!cancel` can stop. */
  activeRuns?: ActiveRuns;
  /** Overrides for tests. */
  apiBase?: string;
  fetchImpl?: typeof fetch;
  webSocketImpl?: GatewaySocketFactory;
  /** The first wait before connecting again; it doubles up to a minute. */
  retryMs?: number;
};

/** A message as the agent sees it. */
function chatPayload({ channel_id: channelId, author, content, attachments }: MessageCreate) {
  const files = (attachments ?? []).map((item) => item.filename ?? "a file");
  return {
    type: "chat",
    platform: "discord",
    channelId,
    from: author.username ?? author.id,
    text: content ?? "",
    ...(files.length > 0 ? { filesYouCannotOpen: files } : {}),
  };
}

/** The chat a message answers, if it came from one. */
function targetChannel(message: Delivery): string | undefined {
  const sessionKey = stringField(message.meta, "sessionKey") ?? "";
  return sessionKey.match(/^chat:discord:(\d+)$/)?.[1];
}

function statusText({ db, config }: DiscordOptions): string {
  const metrics = getBacklogMetrics(db, config);
  return [
    metrics.stopped ? "State: stopped" : "State: running",
    `Events: ${JSON.stringify(metrics.events)}`,
    `Pending approvals: ${metrics.deferredPending}`,
    `Runs today: ${metrics.runsToday}, tokens today: ${metrics.tokensToday}`,
  ].join("\n");
}

/** Stop the run of one conversation, and say what came of it. */
function cancelRun({ activeRuns }: DiscordOptions, sessionKey: string, onStop: () => void): string {
  if (activeRuns?.stop(sessionKey) !== true)
    return "Nothing is running in this conversation. Send !stop to pause everything.";
  onStop();
  return "Stopped what I was doing here. Background tasks and what you sent since go on.";
}

export function createDiscordAdapter(opts: DiscordOptions): ChatAdapter & {
  handleDispatch(type: string, data: unknown): Promise<void>;
} {
  const client = new DiscordClient({ token: opts.token, apiBase: opts.apiBase, fetchImpl: opts.fetchImpl });
  const allowed = new Set(opts.allowedUserIds.map(String));
  const channels = new Set([
    ...(opts.allowedChannelIds ?? []),
    ...(opts.defaultChannelId ? [opts.defaultChannelId] : []),
  ]);
  const approvals: DiscordApprovalMode = opts.approvals ?? "on";
  const perMinute = opts.rateLimitPerMinute ?? 20;
  let dmChannel: string | undefined;

  /** Direct messages (no guild) always; guild channels only when listed. */
  const channelAllowed = (channelId: string | null | undefined, guildId: string | null | undefined) =>
    !guildId || (channelId !== null && channelId !== undefined && channels.has(channelId));

  /** A per-user budget, so a hijacked or looping account cannot flood the inbox. */
  const withinRate = (userId: string) => {
    const allowedNow = checkRateLimit(opts.db, `discord:${userId}`, perMinute).allowed;
    if (!allowedNow) log.warn("discord.rate_limited", { user: userId });
    return allowedNow;
  };

  async function defaultChannel(signal?: AbortSignal): Promise<string> {
    if (opts.defaultChannelId) return opts.defaultChannelId;
    if (!dmChannel) {
      const owner = opts.allowedUserIds[0];
      if (!owner) throw new Error("no Discord user to message");
      dmChannel = await client.directChannel(owner, signal);
    }
    return dmChannel;
  }

  async function handleCommand(channelId: string, text: string, userId: string): Promise<boolean> {
    const audit = (action: string, target?: string) =>
      recordAudit(opts.db, { actor: `discord:${userId}`, action, target });
    const command = text.trim().split(/\s+/)[0]?.toLowerCase().replace(/^[!/]/, "");
    if (command) log.info("discord.command", { command, user: userId, channel: channelId });
    switch (command) {
      case "stop":
        setStopped(opts.config, true, "discord");
        audit("agent.stop");
        await client.send(channelId, "Stopped. Send !resume to continue.");
        return true;
      case "cancel":
        await client.send(
          channelId,
          cancelRun(opts, `chat:discord:${channelId}`, () => audit("run.stop", `chat:discord:${channelId}`)),
        );
        return true;
      case "resume":
        setStopped(opts.config, false, "discord");
        audit("agent.resume");
        opts.onEvent?.();
        await client.send(channelId, "Resumed.");
        return true;
      case "untaint":
        // Clearing taint lifts approval escalation, so it needs the same trust as approving.
        if (approvals !== "on") {
          await client.send(
            channelId,
            "Clearing the untrusted-content mark is off in Discord (DISCORD_APPROVALS). Use the control UI or `nightporter untaint`.",
          );
          return true;
        }
        // Clears the untrusted-content mark on this chat's session once you have checked it.
        clearTaint(opts.db, `chat:discord:${channelId}`);
        audit("session.untaint", `chat:discord:${channelId}`);
        await client.send(channelId, "Cleared the untrusted-content mark for this conversation.");
        return true;
      case "status":
        await client.send(channelId, statusText(opts));
        return true;
      default:
        return false;
    }
  }

  async function onMessage(message: MessageCreate): Promise<void> {
    if (message.author.bot || !allowed.has(message.author.id)) return;
    if (!channelAllowed(message.channel_id, message.guild_id)) return;
    const text = message.content ?? "";
    if (!text.trim() && !message.attachments?.length) return;
    // Stopping the agent always works, above all when it is flooded.
    if (!withinRate(message.author.id) && !/^[!/](stop|cancel)\b/i.test(text.trim())) return;
    if (
      /^[!/](stop|cancel|resume|status|untaint)\b/i.test(text.trim()) &&
      (await handleCommand(message.channel_id, text, message.author.id))
    )
      return;
    // Discord also turns a long paste into a file. Without an answer it would look as if the agent had read it.
    if (!text.trim()) {
      await client.send(message.channel_id, "I cannot open files sent here. Send me what matters in it as text.");
      return;
    }
    insertEvent(opts.db, {
      source: "chat",
      sourceId: `discord:${message.id}`,
      sessionKey: `chat:discord:${message.channel_id}`,
      payload: chatPayload(message),
      maxAttempts: opts.config.eventMaxAttempts,
    });
    opts.onEvent?.();
  }

  async function onInteraction(interaction: InteractionCreate): Promise<void> {
    if (interaction.type !== 3) return; // message component
    const callback = (body: unknown) =>
      client.call("POST", `/interactions/${interaction.id}/${interaction.token}/callback`, body);
    const user = interaction.member?.user ?? interaction.user;
    if (!user || !allowed.has(user.id) || !channelAllowed(interaction.channel_id, interaction.guild_id)) {
      await callback({ type: 4, data: { content: "Not authorized.", flags: 64 } });
      return;
    }
    if (!withinRate(user.id)) {
      await callback({ type: 4, data: { content: "Too many requests. Try again in a minute.", flags: 64 } });
      return;
    }
    const match = interaction.data?.custom_id?.match(/^(a|d):([0-9a-f-]{36})$/);
    const deferredId = match?.[2];
    if (!match || deferredId === undefined) {
      await callback({ type: 6 }); // acknowledge so the client does not show an error
      return;
    }
    const decision = match[1] === "a" ? "approved" : "denied";
    // Buttons from before a config change still exist in old messages.
    if (approvals === "off" || (decision === "approved" && approvals !== "on")) {
      await callback({
        type: 4,
        data: { content: "Approving from Discord is off. Use the control UI or the CLI.", flags: 64 },
      });
      return;
    }
    log.info("discord.approval", { deferredId, decision, user: user.id });
    let note: string;
    try {
      submitApproval(opts.db, deferredId, decision, `discord:${user.id}`);
      opts.onEvent?.();
      note = decision === "approved" ? "Approved" : "Denied";
    } catch (error) {
      note = error instanceof ApprovalConflict ? `Not applied: ${error.message}` : "Failed to record the decision";
    }
    await callback({
      type: 7, // update the message: show the decision and remove the buttons
      data: {
        content: `${(interaction.message?.content ?? "").slice(0, 1900)}\n\n**${note}** by <@${user.id}>`,
        components: [],
        allowed_mentions: { parse: [] },
      },
    });
  }

  async function handleDispatch(type: string, data: unknown): Promise<void> {
    if (type === "MESSAGE_CREATE") await onMessage(expectShape(messageCreateSchema, data, "discord MESSAGE_CREATE"));
    else if (type === "INTERACTION_CREATE")
      await onInteraction(expectShape(interactionCreateSchema, data, "discord INTERACTION_CREATE"));
  }

  async function deliverTo(message: Delivery, signal: AbortSignal, onPosted: () => void): Promise<void> {
    const channelId = targetChannel(message) ?? (await defaultChannel(signal));
    const deferredId = stringField(message.meta, "deferredId");
    if (message.channel === "approval" && deferredId !== undefined) {
      const { content, extra } = approvalCard(opts.db, message, deferredId, approvals);
      await client.send(channelId, content, extra, signal);
      onPosted();
      return;
    }
    const prefix =
      message.channel === "external"
        ? "Approved outbound message (no external connector configured, deliver it yourself):\n\n"
        : "";
    for (const [index, part] of splitText(`${prefix}${message.body}`).entries()) {
      await client.send(channelId, part, {}, signal, index > 0);
      onPosted();
    }
  }

  return {
    name: "discord",
    handleDispatch,
    async start(signal) {
      await runGateway(
        {
          token: opts.token,
          guilds: channels.size > 0,
          gatewayUrl: (stop) => client.gatewayUrl(stop),
          onDispatch: handleDispatch,
          webSocketImpl: opts.webSocketImpl,
          retryMs: opts.retryMs,
        },
        signal,
      );
    },
    async deliver(message, signal) {
      // Until the first message is posted nothing reached the user, so a definite
      // HTTP refusal can be retried; a refused later chunk would repeat earlier ones.
      let posted = false;
      try {
        await deliverTo(message, signal, () => {
          posted = true;
        });
      } catch (error) {
        // Slow down: nothing was posted, and it works again later.
        if (!posted && error instanceof DiscordHttpError && error.status === 429)
          throw new DeliveryUnreachable(errorMessage(error));
        if (!posted && definitelyRefused(error)) throw new DeliveryRejected(errorMessage(error));
        if (!posted) throwIfUnreachable(error);
        throw error;
      }
    },
  };
}

const FENCE = "```";

/** The line that opened the code block a text ends in, if it ends in one. */
function openFence(text: string): string | undefined {
  let open: string | undefined;
  for (const line of text.split("\n")) {
    if (open !== undefined) {
      if (line.trimEnd().endsWith(FENCE)) open = undefined;
      continue;
    }
    const fence = /^\s*```([\w+#.-]{0,30})(.*)$/.exec(line);
    if (fence && !fence[2]?.includes(FENCE)) open = `${FENCE}${fence[1]}`;
  }
  return open;
}

/** A long text as several messages, with a note when its end is left out. */
function splitText(text: string): string[] {
  const parts: string[] = [];
  let at = 0;
  // Discord formats each message by itself, so a code block that goes on is opened again.
  let reopen = "";
  const closing = text.includes(FENCE) ? FENCE.length + 1 : 0;
  while (at < Math.min(text.length, MAX_POSTED)) {
    let end = text.length;
    if (reopen.length + end - at > MESSAGE_LENGTH) {
      end = at + MESSAGE_LENGTH - reopen.length - closing;
      const line = text.lastIndexOf("\n", end - 1) + 1;
      if (line > at + MESSAGE_LENGTH / 2) end = line;
      // Not between the two halves of an emoji.
      else if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    }
    const part = `${reopen}${text.slice(at, end)}`;
    const open = end < text.length ? openFence(part) : undefined;
    parts.push(open === undefined ? part : `${part.replace(/\n$/, "")}\n${FENCE}`);
    reopen = open === undefined ? "" : `${open}\n`;
    at = end;
  }
  if (at < text.length)
    parts.push(
      `[cut: ${text.length - at} more characters. The full text is in Logs, under Outbox, in the control UI.]`,
    );
  return parts;
}
