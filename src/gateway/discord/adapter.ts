import { createHash } from "node:crypto";
import type { ActiveRuns } from "../../core/active-runs.js";
import type { Config, DiscordApprovalMode } from "../../core/config.js";
import { checkRateLimit } from "../../core/ratelimit.js";
import type { Db } from "../../core/db.js";
import { insertEvent } from "../../inbox/store.js";
import { ApprovalConflict, submitApproval } from "../../permissions/defer.js";
import { DeliveryRejected, DeliveryUnreachable, throwIfUnreachable, type Delivery } from "../../outbox/dispatcher.js";
import { z } from "zod";
import { Link } from "../links.js";
import { approvalCard, cardMessageSchema, keepCard, refreshCards, showDecision } from "./approval-card.js";
import { CatchUp } from "./catch-up.js";
import { definitelyRefused, DiscordClient, DiscordHttpError, MESSAGE_LENGTH, REQUEST_MS } from "./client.js";
import { handleCommand } from "./commands.js";
import { runGateway } from "./gateway.js";
import { commandIn, discordUserSchema, hasNoText, isWritten, messageSchema, type DiscordMessage } from "./message.js";
import type { ChatAdapter, GatewaySocketFactory } from "../types.js";
import { errorMessage } from "../../util/errors.js";
import { expectShape, stringField } from "../../util/json.js";
import { log } from "../../ops/log.js";

/**
 * Discord adapter. Inbound messages arrive over the Discord Gateway websocket
 * (outbound connection only, so it works behind NAT); replies, notifications and
 * approval requests go out over the REST API. Approval requests carry Approve and
 * Deny buttons. Only user ids in DISCORD_ALLOWED_USER_IDS can talk to the agent,
 * run commands or press approval buttons; everything else is ignored. What they wrote
 * while the agent was not connected is read from the channel's history (catch-up.ts).
 *
 * Bot setup: enable the Message Content intent in the Developer Portal and invite
 * the bot with the View Channels, Send Messages and Read Message History permissions, or just DM it.
 */

/** The most of one text that is posted. */
const MAX_POSTED = 20_000;

const interactionCreateSchema = z.object({
  id: z.string(),
  token: z.string(),
  type: z.number(),
  channel_id: z.string().nullish(),
  guild_id: z.string().nullish(),
  data: z.object({ custom_id: z.string().nullish() }).nullish(),
  member: z.object({ user: discordUserSchema }).nullish(),
  user: discordUserSchema.nullish(),
  message: cardMessageSchema.nullish(),
});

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
  /** The first wait before connecting again; it doubles up to a minute. Other tries wait in proportion. */
  retryMs?: number;
};

/** A message as the agent sees it. One that was missed says when it was written. */
function chatPayload(
  { channel_id: channelId, author, content, attachments, timestamp }: DiscordMessage,
  late: boolean,
) {
  const files = (attachments ?? []).map((item) => item.filename ?? "a file");
  return {
    type: "chat",
    platform: "discord",
    channelId,
    from: author.username ?? author.id,
    text: content ?? "",
    ...(late && timestamp ? { sentAt: timestamp } : {}),
    ...(files.length > 0 ? { filesYouCannotOpen: files } : {}),
  };
}

/** Names one part of a message, the same at every try. */
const nonceOf = (message: Delivery, part: number): string =>
  createHash("sha256").update(`${message.idempotencyKey}#${part}`).digest("hex").slice(0, 24);

/** The chat a message answers, if it came from one. */
function targetChannel(message: Delivery): string | undefined {
  const sessionKey = stringField(message.meta, "sessionKey") ?? "";
  return sessionKey.match(/^chat:discord:(\d+)$/)?.[1];
}

export function createDiscordAdapter(opts: DiscordOptions): ChatAdapter & {
  handleDispatch(type: string, data: unknown): Promise<void>;
} {
  const client = new DiscordClient(opts);
  const allowed = new Set(opts.allowedUserIds.map(String));
  const channels = new Set([
    ...(opts.allowedChannelIds ?? []),
    ...(opts.defaultChannelId ? [opts.defaultChannelId] : []),
  ]);
  const approvals: DiscordApprovalMode = opts.approvals ?? "on";
  const perMinute = opts.rateLimitPerMinute ?? 20;
  const link = new Link(opts.db, { id: "discord", name: "Discord", secret: opts.token });
  const catchUp = new CatchUp({
    db: opts.db,
    client,
    channels,
    users: allowed,
    accepts,
    take: (message) => take(message, true),
    retryMs: opts.retryMs ?? 1_000,
  });
  let stop: AbortSignal | undefined;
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

  /** Whether the agent may read this message, now or from the history. */
  function accepts(message: DiscordMessage): boolean {
    if (message.author.bot || !allowed.has(message.author.id)) return false;
    if (!channelAllowed(message.channel_id, message.guild_id)) return false;
    return !hasNoText(message) || isWritten(message);
  }

  /** Queue an accepted message. */
  async function take(message: DiscordMessage, late = false): Promise<void> {
    // Discord also turns a long paste into a file. Without an answer it would look as if the agent had read it.
    if (hasNoText(message)) {
      const answer = message.attachments?.length
        ? "I cannot open files sent here. Send me what matters in it as text."
        : "Only text reaches me here, no forwarded messages, stickers or polls. Send me what matters in it as text.";
      // Newer messages may wait for this.
      const limit = AbortSignal.timeout(REQUEST_MS);
      await client.send(message.channel_id, answer, {}, stop ? AbortSignal.any([stop, limit]) : limit);
      return;
    }
    insertEvent(opts.db, {
      source: "chat",
      sourceId: `discord:${message.id}`,
      sessionKey: `chat:discord:${message.channel_id}`,
      payload: chatPayload(message, late),
      maxAttempts: opts.config.eventMaxAttempts,
    });
    opts.onEvent?.();
  }

  async function onAccepted(message: DiscordMessage): Promise<void> {
    const command = commandIn(message);
    // Stopping the agent always works, above all when it is flooded.
    if (!withinRate(message.author.id) && command !== "stop" && command !== "cancel") return;
    if (command !== undefined || hasNoText(message)) {
      // Seen from here on, whatever becomes of the answer.
      await Promise.all([
        catchUp.answered(message),
        command === undefined
          ? take(message)
          : handleCommand(
              { ...opts, client, approvals },
              { channelId: message.channel_id, command, userId: message.author.id },
            ),
      ]);
      return;
    }
    // After the older ones. A stopping service leaves it to the next start.
    if (await catchUp.caughtUp()) await take(message);
  }

  async function onMessage(message: DiscordMessage): Promise<void> {
    const ours = accepts(message);
    if (ours) await onAccepted(message);
    await catchUp.seen(message, ours);
  }

  async function onInteraction(interaction: InteractionCreate): Promise<void> {
    if (interaction.type !== 3) return; // message component
    const callback = (body: unknown) =>
      client.call(
        "POST",
        `/interactions/${interaction.id}/${interaction.token}/callback`,
        body,
        AbortSignal.timeout(REQUEST_MS),
      );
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
    await showDecision(
      { db: opts.db, client, answer: callback },
      { deferredId, channel: interaction.channel_id, message: interaction.message },
      `**${note}** by <@${user.id}>`,
    );
  }

  async function handleDispatch(type: string, data: unknown): Promise<void> {
    // Sent for a new connection, never for a resumed one: Discord has then replayed what was missed.
    if (type === "READY") {
      if (!stop) return;
      catchUp.start(stop);
      await refreshCards(opts.db, client, approvals, stop);
    } else if (type === "MESSAGE_CREATE") await onMessage(expectShape(messageSchema, data, "discord MESSAGE_CREATE"));
    else if (type === "INTERACTION_CREATE")
      await onInteraction(expectShape(interactionCreateSchema, data, "discord INTERACTION_CREATE"));
  }

  async function deliverTo(message: Delivery, signal: AbortSignal, onPosted: () => void): Promise<void> {
    const channelId = targetChannel(message) ?? (await defaultChannel(signal));
    const deferredId = stringField(message.meta, "deferredId");
    if (message.channel === "approval" && deferredId !== undefined) {
      const { content, extra } = approvalCard(opts.db, message, deferredId, approvals);
      const posted = await client.send(channelId, content, extra, signal, false, nonceOf(message, 0));
      onPosted();
      if (extra["components"] !== undefined)
        keepCard(opts.db, deferredId, { channel: channelId, message: posted, body: message.body.split("\n")[0] ?? "" });
      return;
    }
    const prefix =
      message.channel === "external"
        ? "Approved outbound message (no external connector configured, deliver it yourself):\n\n"
        : "";
    for (const [index, part] of splitText(`${prefix}${message.body}`).entries()) {
      await client.send(channelId, part, {}, signal, index > 0, nonceOf(message, index));
      onPosted();
    }
  }

  return {
    name: "discord",
    handleDispatch,
    async start(signal) {
      stop = signal;
      link.down();
      await runGateway(
        {
          token: opts.token,
          guilds: channels.size > 0,
          gatewayUrl: (until) => client.gatewayUrl(until),
          onDispatch: handleDispatch,
          link,
          webSocketImpl: opts.webSocketImpl,
          retryMs: opts.retryMs,
        },
        signal,
      );
      await catchUp.caughtUp();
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
      const last = (between: string) => text.lastIndexOf(between, end - 1) + 1;
      // Else between two words, so that no address is cut in two.
      const cut = [last("\n"), last(" ")].find((place) => place > at + MESSAGE_LENGTH / 2);
      if (cut !== undefined) end = cut;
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
