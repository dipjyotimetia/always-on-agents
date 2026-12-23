import { recordAudit } from "../ops/audit.js";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, unlinkSync, writeFileSync } from "node:fs";
import type { Config, DiscordApprovalMode } from "../core/config.js";
import { checkRateLimit } from "../http/ratelimit.js";
import { webSocketProxy } from "../tools/proxy.js";
import type { Db } from "../core/db.js";
import { insertEvent } from "../inbox/store.js";
import { getBacklogMetrics } from "../ops/metrics.js";
import { ApprovalConflict, getDeferredCall, submitApproval } from "../permissions/defer.js";
import { DeliveryRejected, DeliveryUnreachable, throwIfUnreachable, type Delivery } from "../outbox/dispatcher.js";
import { z } from "zod";
import type { ChatAdapter, GatewaySocketFactory } from "./types.js";
import { errorMessage } from "../util/errors.js";
import { expectShape, parseJson, stringField, tryParseJson } from "../util/json.js";
import { log } from "../ops/log.js";
import { showHidden } from "../http/ui/text.js";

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
const API = "https://discord.com/api/v10";
const DIRECT_MESSAGES = 1 << 12;
// GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT (privileged; enable it in the Developer Portal)
const GUILD_INTENTS = (1 << 9) | DIRECT_MESSAGES | (1 << 15);
/** Close codes after which reconnecting cannot help: bad token, intents or shard settings. */
const FATAL_CLOSE = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
/** Close codes that invalidate the session, so the next connection must identify again. */
const RESET_CLOSE = new Set([4007, 4009]);
/** Approval requests whose full arguments do not fit in one message cannot be approved from Discord. */
const APPROVAL_DETAIL_LIMIT = 1600;
/** Discord refuses a message over 2,000 characters. */
const MESSAGE_LENGTH = 1990;
/** The most of one text that is posted. */
const MAX_POSTED = 20_000;
/** How long a new gateway connection may take to say hello. */
const HELLO_TIMEOUT_MS = 30_000;
/** Resume attempts without a hello before a new session is tried. */
const MAX_RESUME_MISSES = 3;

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
const gatewayPacketSchema = z.object({
  op: z.number(),
  d: z.unknown(),
  s: z.number().nullish(),
  t: z.string().nullish(),
});
const helloSchema = z.object({ heartbeat_interval: z.number() });
const readySchema = z.object({ session_id: z.string(), resume_gateway_url: z.string() });
const channelSchema = z.object({ id: z.string() });
const gatewayBotSchema = z.object({ url: z.string() });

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
  /** Overrides for tests. */
  apiBase?: string;
  fetchImpl?: typeof fetch;
  webSocketImpl?: GatewaySocketFactory;
  /** The first wait before connecting again; it doubles up to a minute. */
  retryMs?: number;
};

export function createDiscordAdapter(opts: DiscordOptions): ChatAdapter & {
  handleDispatch(type: string, data: unknown): Promise<void>;
} {
  const apiBase = opts.apiBase ?? API;
  const doFetch = opts.fetchImpl ?? fetch;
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

  /** Call the REST API; the parsed JSON body is returned unvalidated, so callers check its shape. */
  async function rest(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<unknown> {
    const response = await doFetch(`${apiBase}${route}`, {
      method,
      headers: {
        authorization: `Bot ${opts.token}`,
        "content-type": "application/json",
        "user-agent": "DiscordBot (https://github.com/dipjyotimetia/always-on-agents, 0.2)",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      ...(signal ? { signal } : {}),
    });
    if (response.status === 204) return undefined;
    const text = await response.text();
    if (!response.ok) {
      throw new DiscordHttpError(
        response.status,
        `discord ${method} ${route.replace(/\/[^/]*token[^/]*$/i, "")} returned ${response.status}: ${text.slice(0, 200)}`,
      );
    }
    return text ? parseJson(text) : undefined;
  }

  async function send(channelId: string, content: string, extra: Record<string, unknown> = {}, signal?: AbortSignal) {
    await rest(
      "POST",
      `/channels/${channelId}/messages`,
      {
        content: content.slice(0, MESSAGE_LENGTH),
        allowed_mentions: { parse: [] },
        // SUPPRESS_EMBEDS: Discord would otherwise fetch every link in the text for a preview,
        // which lets an injected run send data out in a URL without anyone opening it.
        flags: 4,
        ...extra,
      },
      signal,
    );
  }

  async function defaultChannel(signal?: AbortSignal): Promise<string> {
    if (opts.defaultChannelId) return opts.defaultChannelId;
    if (!dmChannel) {
      const owner = opts.allowedUserIds[0];
      if (!owner) throw new Error("no Discord user to message");
      const channel = expectShape(
        channelSchema,
        await rest("POST", "/users/@me/channels", { recipient_id: owner }, signal),
        "discord DM channel",
      );
      dmChannel = channel.id;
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
        writeFileSync(opts.config.stopPath, `stopped via discord at ${new Date().toISOString()}\n`);
        audit("agent.stop");
        await send(channelId, "Stopped. Send !resume to continue.");
        return true;
      case "resume":
        if (existsSync(opts.config.stopPath)) unlinkSync(opts.config.stopPath);
        audit("agent.resume");
        opts.onEvent?.();
        await send(channelId, "Resumed.");
        return true;
      case "untaint":
        // Clearing taint lifts approval escalation, so it needs the same trust as approving.
        if (approvals !== "on") {
          await send(
            channelId,
            "Clearing the untrusted-content mark is off in Discord (DISCORD_APPROVALS). Use the control UI or `always-on untaint`.",
          );
          return true;
        }
        // Clears the untrusted-content mark on this chat's session once you have checked it.
        opts.db.query("UPDATE sessions SET tainted = 0 WHERE session_key = ?").run(`chat:discord:${channelId}`);
        audit("session.untaint", `chat:discord:${channelId}`);
        await send(channelId, "Cleared the untrusted-content mark for this conversation.");
        return true;
      case "status": {
        const metrics = getBacklogMetrics(opts.db, opts.config);
        await send(
          channelId,
          [
            metrics.stopped ? "State: stopped" : "State: running",
            `Events: ${JSON.stringify(metrics.events)}`,
            `Pending approvals: ${metrics.deferredPending}`,
            `Runs today: ${metrics.runsToday}, tokens today: ${metrics.tokensToday}`,
          ].join("\n"),
        );
        return true;
      }
      default:
        return false;
    }
  }

  async function onMessage(message: MessageCreate): Promise<void> {
    if (message.author.bot || !allowed.has(message.author.id)) return;
    if (!channelAllowed(message.channel_id, message.guild_id)) return;
    const text = message.content ?? "";
    if (!text.trim()) return;
    // Stopping the agent always works, above all when it is flooded.
    if (!withinRate(message.author.id) && !/^[!/]stop\b/i.test(text.trim())) return;
    if (
      /^[!/](stop|resume|status|untaint)\b/i.test(text.trim()) &&
      (await handleCommand(message.channel_id, text, message.author.id))
    )
      return;
    insertEvent(opts.db, {
      source: "chat",
      sourceId: `discord:${message.id}`,
      sessionKey: `chat:discord:${message.channel_id}`,
      payload: {
        type: "chat",
        platform: "discord",
        channelId: message.channel_id,
        from: message.author.username ?? message.author.id,
        text,
      },
      maxAttempts: opts.config.eventMaxAttempts,
    });
    opts.onEvent?.();
  }

  async function onInteraction(interaction: InteractionCreate): Promise<void> {
    if (interaction.type !== 3) return; // message component
    const callback = (body: unknown) =>
      rest("POST", `/interactions/${interaction.id}/${interaction.token}/callback`, body);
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

  function targetChannel(message: Delivery): string | undefined {
    const sessionKey = stringField(message.meta, "sessionKey") ?? "";
    return sessionKey.match(/^chat:discord:(\d+)$/)?.[1];
  }

  /** One gateway connection; resolves when it closes. Resumes when it can. */
  async function connect(signal: AbortSignal, state: GatewayState): Promise<number | undefined> {
    let url = state.sessionId && (state.misses ?? 0) < MAX_RESUME_MISSES ? state.resumeUrl : undefined;
    if (!url) {
      // Fails while the network is down, which keeps the session: resuming it later replays what was missed.
      const found = await rest("GET", "/gateway/bot", undefined, signal);
      ({ url } = expectShape(gatewayBotSchema, found, "discord gateway response"));
      state.sessionId = undefined;
      state.resumeUrl = undefined;
    }
    state.misses = (state.misses ?? 0) + 1;
    const Socket: GatewaySocketFactory = opts.webSocketImpl ?? WebSocket;
    const ws = new Socket(`${url}/?v=10&encoding=json`, webSocketProxy(url));
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let firstBeat: ReturnType<typeof setTimeout> | undefined;
    let acked = true;
    return await new Promise<number | undefined>((resolve) => {
      let closeCode: number | undefined;
      // 4000 keeps the session resumable; a normal 1000 close would end it.
      const close = (code = 4000) => {
        if (heartbeat) clearInterval(heartbeat);
        if (firstBeat) clearTimeout(firstBeat);
        clearTimeout(helloTimeout);
        try {
          ws.close(code);
        } catch {
          // already closed
        }
        resolve(closeCode);
      };
      const helloTimeout = setTimeout(close, HELLO_TIMEOUT_MS);
      const onAbort = () => close(1000);
      signal.addEventListener("abort", onAbort, { once: true });
      ws.addEventListener("close", (event: CloseEvent) => {
        closeCode = event.code;
        signal.removeEventListener("abort", onAbort);
        close();
      });
      ws.addEventListener("error", () => close());
      ws.addEventListener("message", (raw: MessageEvent) => {
        const parsedPacket = gatewayPacketSchema.safeParse(tryParseJson(String(raw.data)));
        if (!parsedPacket.success) return;
        const packet = parsedPacket.data;
        if (packet.s !== null && packet.s !== undefined) state.seq = packet.s;
        switch (packet.op) {
          case 10: {
            // hello
            const hello = helloSchema.safeParse(packet.d);
            if (!hello.success) {
              close();
              break;
            }
            clearTimeout(helloTimeout);
            state.misses = 0;
            const interval = hello.data.heartbeat_interval;
            const beat = () => {
              if (!acked) return close(); // zombie connection: reconnect
              acked = false;
              ws.send(JSON.stringify({ op: 1, d: state.seq ?? null }));
            };
            // Discord asks for the first heartbeat after a random fraction of the interval.
            firstBeat = setTimeout(
              () => {
                beat();
                heartbeat = setInterval(beat, interval);
              },
              Math.floor(interval * Math.random()),
            );
            if (state.sessionId && state.resumeUrl) {
              ws.send(JSON.stringify({ op: 6, d: { token: opts.token, session_id: state.sessionId, seq: state.seq } }));
            } else {
              ws.send(
                JSON.stringify({
                  op: 2,
                  d: {
                    token: opts.token,
                    intents: channels.size > 0 ? GUILD_INTENTS : DIRECT_MESSAGES,
                    properties: { os: "linux", browser: "always-on-agents", device: "always-on-agents" },
                  },
                }),
              );
            }
            break;
          }
          case 11:
            acked = true;
            break;
          case 1:
            ws.send(JSON.stringify({ op: 1, d: state.seq ?? null }));
            break;
          case 7: // reconnect requested
            close();
            break;
          case 9: // invalid session
            if (packet.d !== true) {
              state.sessionId = undefined;
              state.resumeUrl = undefined;
              // Discord asks clients to wait 1-5 seconds before identifying again.
              state.delayMs = 1_000 + Math.floor(Math.random() * 4_000);
            }
            close();
            break;
          case 0:
            if (packet.t === "READY") {
              const ready = readySchema.safeParse(packet.d);
              if (ready.success) {
                state.sessionId = ready.data.session_id;
                state.resumeUrl = ready.data.resume_gateway_url;
              }
            }
            void handleDispatch(packet.t ?? "", packet.d).catch((error: unknown) => {
              log.error("discord.dispatch_failed", { event: packet.t, error: errorMessage(error) });
            });
            break;
          default:
            break;
        }
      });
    });
  }

  async function deliverTo(message: Delivery, signal: AbortSignal, onPosted: () => void): Promise<void> {
    const channelId = targetChannel(message) ?? (await defaultChannel(signal));
    const deferredId = stringField(message.meta, "deferredId");
    if (message.channel === "approval" && deferredId !== undefined) {
      const deferred = getDeferredCall(opts.db, deferredId);
      const header = showHidden(message.body.split("\n")[0] ?? "").slice(0, 300);
      const args = deferred
        ? showHidden(JSON.stringify(parseJson(deferred.arguments_json), null, 1)).replaceAll("```", "'''")
        : "";
      // The operator must see everything they approve. When the arguments do not
      // fit, show a fingerprint and offer only Deny; approve from the CLI instead.
      const fits = args.length <= APPROVAL_DETAIL_LIMIT;
      const fingerprint = createHash("sha256").update(args).digest("hex").slice(0, 16);
      const fence = "```";
      const detail = fits
        ? `\n${fence}json\n${args}\n${fence}`
        : `\n${fence}json\n${args.slice(0, 900)}\n… [truncated: ${args.length} chars, sha256 ${fingerprint}]\n${fence}\n` +
          `Too long to approve here. Review it with \`always-on approval show ${deferredId}\` and approve there.`;
      const buttons = [
        ...(fits && approvals === "on" ? [{ type: 2, style: 3, label: "Approve", custom_id: `a:${deferredId}` }] : []),
        ...(approvals !== "off" ? [{ type: 2, style: 4, label: "Deny", custom_id: `d:${deferredId}` }] : []),
      ];
      const note =
        approvals === "on" ? "" : "\nApproving from Discord is off: approve it in the control UI or the CLI.";
      await send(
        channelId,
        `${header}${detail}${fits ? note : ""}`,
        buttons.length ? { components: [{ type: 1, components: buttons }] } : {},
        signal,
      );
      onPosted();
      return;
    }
    const prefix =
      message.channel === "external"
        ? "Approved outbound message (no external connector configured, deliver it yourself):\n\n"
        : "";
    for (const part of splitText(`${prefix}${message.body}`)) {
      await send(channelId, part, {}, signal);
      onPosted();
    }
  }

  return {
    name: "discord",
    handleDispatch,
    async start(signal) {
      const state: GatewayState = {};
      const shortest = opts.retryMs ?? 1_000;
      let backoff = shortest;
      while (!signal.aborted) {
        const started = Date.now();
        try {
          const code = await connect(signal, state);
          if (code !== undefined && FATAL_CLOSE.has(code)) {
            log.error("discord.gateway_fatal", {
              code,
              hint:
                code === 4004
                  ? "check DISCORD_BOT_TOKEN"
                  : "check the bot's intents (Message Content) in the Developer Portal",
            });
            return;
          }
          if (code !== undefined && RESET_CLOSE.has(code)) {
            state.sessionId = undefined;
            state.resumeUrl = undefined;
          }
        } catch (error) {
          if (signal.aborted) break;
          log.error("discord.gateway_failed", { error: errorMessage(error) });
        }
        if (signal.aborted) break;
        backoff = Date.now() - started > 60_000 ? shortest : Math.min(backoff * 2, 60_000);
        const wait = Math.max(backoff, state.delayMs ?? 0);
        state.delayMs = undefined;
        await delay(wait, undefined, { signal }).catch(() => undefined);
      }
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

/** A long text as several messages, with a note when its end is left out. */
function splitText(text: string): string[] {
  const parts: string[] = [];
  let at = 0;
  while (at < Math.min(text.length, MAX_POSTED)) {
    let end = at + MESSAGE_LENGTH;
    // Not between the two halves of an emoji.
    if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    parts.push(text.slice(at, end));
    at = end;
  }
  if (at < text.length)
    parts.push(
      `[cut: ${text.length - at} more characters. The full text is in Logs, under Outbox, in the control UI.]`,
    );
  return parts;
}

/** A non-2xx answer from the Discord REST API. */
class DiscordHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Discord rejected the request (4xx, including 429) and posted nothing. A 5xx may have posted. */
function definitelyRefused(error: unknown): boolean {
  return error instanceof DiscordHttpError && error.status >= 400 && error.status < 500;
}

type GatewayState = {
  seq?: number | null;
  sessionId?: string | undefined;
  resumeUrl?: string | undefined;
  delayMs?: number | undefined;
  /** Connections in a row that ended before a hello. */
  misses?: number;
};
