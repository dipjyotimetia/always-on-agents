import { z } from "zod";

/** The fields of Discord payloads this adapter reads; everything else is dropped. */
export const discordUserSchema = z.object({
  id: z.string(),
  username: z.string().nullish(),
  bot: z.boolean().nullish(),
});
export const messageSchema = z.object({
  id: z.string(),
  channel_id: z.string(),
  type: z.number().nullish(),
  guild_id: z.string().nullish(),
  content: z.string().nullish(),
  timestamp: z.string().nullish(),
  author: discordUserSchema,
  attachments: z.array(z.object({ filename: z.string().nullish() })).nullish(),
});
export type DiscordMessage = z.infer<typeof messageSchema>;

/** The command a message is, if it is one. */
export function commandIn({ content }: DiscordMessage): string | undefined {
  return /^[!/](stop|cancel|resume|status|untaint)(?!\S)/i.exec((content ?? "").trim())?.[1]?.toLowerCase();
}

/** Nothing to read: only a file, a forwarded message, a sticker or a poll. */
export const hasNoText = (message: DiscordMessage) => !message.content?.trim();

/** Written by a person, as a message (0) or a reply (19), and no notice such as "pinned a message". */
export const isWritten = ({ type, attachments }: DiscordMessage) =>
  type === 0 || type === 19 || Boolean(attachments?.length);

/* Discord ids hold the time they were made at, so they sort by age. */

const DISCORD_EPOCH = 1_420_070_400_000n;

/** The id a message sent at MS would have. */
export const idAt = (ms: number): string => String((BigInt(ms) - DISCORD_EPOCH) << 22n);

/** Below zero when A is the older of two ids. */
export const byAge = (a: string, b: string): number => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
