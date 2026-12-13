import type { Config } from "../config.js";
import type { Db } from "../db.js";
import type { DeliverFn } from "../outbox/dispatcher.js";
import { createDiscordAdapter } from "./discord.js";
import type { ChatAdapter } from "./types.js";

export type { ChatAdapter } from "./types.js";

/** Build the chat adapters enabled by configuration. */
export function createChatAdapters(opts: { db: Db; config: Config; onEvent?: () => void }): ChatAdapter[] {
  const adapters: ChatAdapter[] = [];
  const { config } = opts;
  if (config.discordBotToken) {
    adapters.push(createDiscordAdapter({
      db: opts.db,
      config,
      token: config.discordBotToken,
      allowedUserIds: config.discordAllowedUserIds,
      ...(config.discordChannelId ? { defaultChannelId: config.discordChannelId } : {}),
      ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
    }));
  }
  return adapters;
}

/**
 * Route outbox messages. Notifications and approvals go to the first chat
 * adapter when one is configured; approved external sends prefer the webhook
 * connector, which owns delivery to third parties.
 */
export function routeDelivery(opts: { chat?: ChatAdapter; webhook?: DeliverFn }): DeliverFn | undefined {
  const { chat, webhook } = opts;
  if (!chat && !webhook) return undefined;
  return async (message, signal) => {
    const target = message.channel === "external" ? webhook ?? chat?.deliver : chat?.deliver ?? webhook;
    if (!target) throw new Error(`no delivery route for channel ${message.channel}`);
    await target(message, signal);
  };
}
