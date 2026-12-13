import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import type { DeliverFn } from "../outbox/dispatcher.js";
import { createAgentMailConnector } from "./agentmail.js";
import { createDiscordAdapter } from "./discord.js";
import type { ChatAdapter, Connector } from "./types.js";

export type { ChatAdapter, Connector } from "./types.js";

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

/** Build the third-party connectors (email) enabled by configuration. */
export function createConnectors(opts: { db: Db; config: Config; onEvent?: () => void }): Connector[] {
  const { config } = opts;
  const connectors: Connector[] = [];
  if (config.agentmailApiKey && config.agentmailInboxId) {
    connectors.push(createAgentMailConnector({
      db: opts.db,
      config,
      apiKey: config.agentmailApiKey,
      inboxId: config.agentmailInboxId,
      ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
    }));
  }
  return connectors;
}

/**
 * Route outbox messages. Notifications and approvals go to the first chat
 * adapter when one is configured. Approved external sends go to the first
 * connector that accepts them (email for email addresses), then the delivery
 * webhook, and last the chat, so the operator can deliver them by hand.
 */
export function routeDelivery(opts: {
  chat?: ChatAdapter | undefined;
  webhook?: DeliverFn | undefined;
  connectors?: readonly Connector[];
}): DeliverFn | undefined {
  const { chat, webhook, connectors = [] } = opts;
  if (!chat && !webhook && connectors.length === 0) return undefined;
  return async (message, signal) => {
    const target = message.channel === "external"
      ? connectors.find((connector) => connector.accepts(message))?.deliver ?? webhook ?? chat?.deliver
      : chat?.deliver ?? webhook;
    if (!target) throw new Error(`no delivery route for channel ${message.channel}`);
    await target(message, signal);
  };
}
