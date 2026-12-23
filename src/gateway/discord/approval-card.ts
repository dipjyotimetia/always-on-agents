import { createHash } from "node:crypto";
import type { DiscordApprovalMode } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import { showHidden } from "../../http/ui/text.js";
import type { Delivery } from "../../outbox/dispatcher.js";
import { getDeferredCall } from "../../permissions/defer.js";
import { parseJson } from "../../util/json.js";

/** Approval requests whose full arguments do not fit in one message cannot be approved from Discord. */
const APPROVAL_DETAIL_LIMIT = 1600;

/** An approval request as a Discord message, with the buttons that this mode allows. */
export function approvalCard(
  db: Db,
  message: Delivery,
  deferredId: string,
  approvals: DiscordApprovalMode,
): { content: string; extra: Record<string, unknown> } {
  const deferred = getDeferredCall(db, deferredId);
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
      `Too long to approve here. Review it with \`nightporter approval show ${deferredId}\` and approve there.`;
  const buttons = [
    ...(fits && approvals === "on" ? [{ type: 2, style: 3, label: "Approve", custom_id: `a:${deferredId}` }] : []),
    ...(approvals !== "off" ? [{ type: 2, style: 4, label: "Deny", custom_id: `d:${deferredId}` }] : []),
  ];
  const note = approvals === "on" ? "" : "\nApproving from Discord is off: approve it in the control UI or the CLI.";
  return {
    content: `${header}${detail}${fits ? note : ""}`,
    extra: buttons.length ? { components: [{ type: 1, components: buttons }] } : {},
  };
}
