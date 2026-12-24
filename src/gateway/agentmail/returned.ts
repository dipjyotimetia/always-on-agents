import type { Db } from "../../core/db.js";
import { showHidden } from "../../http/ui/text.js";
import { enqueueOutbox } from "../../outbox/store.js";
import { asRecord, recordOrEmpty, stringField } from "../../util/json.js";
import { type AgentMailClient, agentMailMessageSchema } from "./client.js";

/**
 * AgentMail takes an email at once and learns later that it did not arrive. The delivery is "sent"
 * by then, so without a word the operator waits for an answer that cannot come.
 */
export async function reportReturned(
  db: Db,
  client: AgentMailClient,
  event: Record<string, unknown>,
  signal: AbortSignal,
): Promise<void> {
  const { bounce, reject, complaint } = event;
  const details = asRecord(bounce ?? reject ?? complaint);
  if (!details) return;
  const messageId = stringField(details, "message_id") ?? "";
  // The event does not say what the email was about.
  const email = agentMailMessageSchema.safeParse(await client.message(messageId, signal).catch(() => undefined)).data;
  const { recipients } = details;
  const named = (Array.isArray(recipients) ? recipients : []).flatMap((item: unknown) =>
    typeof item === "string" ? [item] : [stringField(recordOrEmpty(item), "address") ?? ""],
  );
  const people = (named.some(Boolean) ? named : (email?.to ?? [])).filter(Boolean).slice(0, 5).join(", ");
  const subject = email?.subject ? `"${email.subject.slice(0, 150)}"` : "an email";
  const why = ["type", "sub_type", "reason"].flatMap((key) => stringField(details, key) ?? []).join(", ");
  const said = complaint
    ? `${people || "Someone"} marked ${subject} from ${stringField(details, "inbox_id") ?? "your agent"} as spam.`
    : `${email?.subject ? `The email ${subject}` : "An email"} to ${people || "someone"} did not arrive: ` +
      `${bounce ? "it bounced" : "AgentMail refused to send it"}${why ? ` (${why.slice(0, 200)})` : ""}.`;
  enqueueOutbox(db, {
    channel: "notification",
    body: showHidden(`${said} AgentMail may send nothing more to that address; its console shows more.`),
    idempotencyKey: `agentmail-returned:${stringField(event, "event_id") ?? messageId}`,
  });
}
