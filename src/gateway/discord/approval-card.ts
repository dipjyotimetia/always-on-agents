import { createHash } from "node:crypto";
import { z } from "zod";
import type { DiscordApprovalMode } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { showHidden } from "../../http/ui/text.js";
import { log } from "../../ops/log.js";
import type { Delivery } from "../../outbox/dispatcher.js";
import { getDeferredCall } from "../../permissions/defer.js";
import { errorMessage } from "../../util/errors.js";
import { parseJson, tryParseJson } from "../../util/json.js";
import { forget, keep, keptUnder } from "../kept.js";
import { type DiscordClient, MESSAGE_LENGTH, REQUEST_MS } from "./client.js";

/** Approval requests whose full arguments do not fit in one message cannot be approved from Discord. */
const APPROVAL_DETAIL_LIMIT = 1600;
const HEADER_LIMIT = 300;
/** Discord drops a button press that nobody takes, and only says that it failed. */
const INTERRUPTED =
  "\nI was not connected to Discord for a while. If a button failed, press it again, " +
  "or decide in the control UI or with `nightporter approval`.";

/** Cards with buttons, by approval, so that they can be changed later. */
const CARDS = "discord_card:";
const cardSchema = z.object({ channel: z.string(), message: z.string(), body: z.string() });

/** An approval request as a Discord message, with the buttons that this mode allows. */
export function approvalCard(
  db: Db,
  message: Pick<Delivery, "body">,
  deferredId: string,
  approvals: DiscordApprovalMode,
  interrupted = "",
): { content: string; extra: Record<string, unknown> } {
  const deferred = getDeferredCall(db, deferredId);
  const header = showHidden(message.body.split("\n")[0] ?? "").slice(0, HEADER_LIMIT);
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
      `Too long to approve here. Review it with \`nightporter approval show ${deferredId}\` and approve there.`;
  const buttons = [
    ...(fits && approvals === "on" ? [{ type: 2, style: 3, label: "Approve", custom_id: `a:${deferredId}` }] : []),
    ...(approvals !== "off" ? [{ type: 2, style: 4, label: "Deny", custom_id: `d:${deferredId}` }] : []),
  ];
  const note = approvals === "on" ? "" : "\nApproving from Discord is off: approve it in the control UI or the CLI.";
  const rest = `${detail}${fits ? note : ""}${interrupted}`;
  return {
    content: `${header.slice(0, MESSAGE_LENGTH - rest.length)}${rest}`,
    extra: buttons.length ? { components: [{ type: 1, components: buttons }] } : {},
  };
}

export function keepCard(db: Db, deferredId: string, card: z.infer<typeof cardSchema>): void {
  keep(db, `${CARDS}${deferredId}`, JSON.stringify({ ...card, body: card.body.slice(0, HEADER_LIMIT) }));
}

/** The message a pressed button belongs to. */
export const cardMessageSchema = z.object({ id: z.string().nullish(), content: z.string().nullish() });

type Press = {
  deferredId: string;
  channel: string | null | undefined;
  message: z.infer<typeof cardMessageSchema> | null | undefined;
};

/** Say on the card what was decided, and remove its buttons. */
export async function showDecision(
  { db, client, answer }: { db: Db; client: DiscordClient; answer: (body: unknown) => Promise<unknown> },
  { deferredId, channel, message }: Press,
  decision: string,
): Promise<void> {
  forget(db, `${CARDS}${deferredId}`);
  const card = {
    content: `${(message?.content ?? "").replace(INTERRUPTED, "").slice(0, 1900)}\n\n${decision}`,
    components: [],
    allowed_mentions: { parse: [] },
  };
  try {
    await answer({ type: 7, data: card }); // update the message
  } catch (error) {
    // Discord takes an answer for three seconds, and a press repeated after a reconnect is older.
    if (!channel || !message?.id) throw error;
    await client.edit(channel, message.id, card, AbortSignal.timeout(REQUEST_MS));
  }
}

/**
 * After a new connection: a press while there was none is lost, and the card would look as if
 * nothing had happened. So the cards that still wait say what to do.
 */
export async function refreshCards(
  db: Db,
  client: DiscordClient,
  approvals: DiscordApprovalMode,
  signal: AbortSignal,
): Promise<void> {
  for (const [deferredId, value] of keptUnder(db, CARDS)) {
    const card = cardSchema.safeParse(tryParseJson(value));
    const status = () => getDeferredCall(db, deferredId)?.status;
    const waits = () => status() === "pending";
    if (!card.success || !waits()) {
      forget(db, `${CARDS}${deferredId}`);
      continue;
    }
    const { channel, message, body } = card.data;
    const { content, extra } = approvalCard(db, { body }, deferredId, approvals, INTERRUPTED);
    try {
      const limit = AbortSignal.any([signal, AbortSignal.timeout(REQUEST_MS)]);
      await client.edit(channel, message, { content, components: [], ...extra }, limit, waits);
      // Decided while this was on its way, which may have put the buttons back.
      if (!waits())
        await client.edit(
          channel,
          message,
          { content: `${content.replace(INTERRUPTED, "")}\n\nDecided: ${status() ?? "gone"}.`, components: [] },
          limit,
        );
    } catch (error) {
      if (signal.aborted) return;
      log.warn("discord.card_not_refreshed", { deferredId, error: errorMessage(error) });
    }
  }
}
