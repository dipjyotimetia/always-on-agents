import { createHash } from "node:crypto";
import { withTransaction } from "../../core/db.js";
import { parseExternalArgs } from "../../outbox/external.js";
import { MAX_OFFER_MESSAGE, normalizeTopic, outreachState, recordOffer, resolveOffer } from "../../outbox/offers.js";
import { enqueueOutbox } from "../../outbox/store.js";
import { askOperator } from "../../permissions/ask.js";
import { asRecord } from "../../util/json.js";
import { inboxAccount, walletView } from "../../wallet/ledger.js";
import type { ToolCall, ToolResult } from "../types.js";
import { type CatalogEntry, type ToolContext, argText, defineTool, fail, ok } from "./define.js";

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, 500);
}

function deferApproval(ctx: ToolContext, call: ToolCall): ToolResult {
  const action = argText(call.arguments, "action", "send_external");
  if (action !== "send_external") return fail(call.id, "unsupported approval action");
  const { args: nested } = call.arguments;
  const args = asRecord(nested);
  if (!args) return fail(call.id, "approval arguments must be an object");
  const message = parseExternalArgs(args);
  if (typeof message === "string") return fail(call.id, message);
  // Who it goes to comes from the stored call; the reason is only the agent's word.
  const target = oneLine(`to ${[...message.to, ...message.cc].join(", ")}, subject "${message.subject}"`);
  const warning = ctx.taint?.value ? "Careful: this conversation has read untrusted content. " : "";
  const id = askOperator(
    ctx.db,
    { inboxId: ctx.inboxId, sessionKey: ctx.sessionKey, toolName: action, args },
    (deferredId) =>
      `Approval required for ${action} (${deferredId}): ${target}. ` +
      `${warning}The agent's reason: ${oneLine(argText(call.arguments, "reason"))}`,
  );
  return { toolCallId: call.id, ok: true, content: `deferred:${id}`, deferred: true, deferredId: id };
}

export const OPERATOR_TOOLS: readonly CatalogEntry[] = [
  defineTool(
    "offer_help",
    "The only way to send the operator an unsolicited suggestion. The runtime enforces an outreach budget (a daily cap, local hours, no repeat of a declined topic, a backoff after an unanswered offer). When it refuses, stay quiet: do not send the suggestion another way.",
    {
      topic: {
        type: "string",
        description: "Short topic label, such as tidy-downloads. Declined topics stay blocked.",
      },
      message: { type: "string", description: `The suggestion, brief and specific (max ${MAX_OFFER_MESSAGE} chars).` },
    },
    ["topic", "message"],
    (ctx, call) => {
      if (ctx.taint?.value) {
        return fail(
          call.id,
          "offer_help is off in sessions that read untrusted content. Do not send the suggestion another way; finish with record_silence.",
        );
      }
      const topic = normalizeTopic(argText(call.arguments, "topic"));
      const message = argText(call.arguments, "message").trim();
      if (!message) return fail(call.id, "message is required");
      if (message.length > MAX_OFFER_MESSAGE)
        return fail(call.id, `message is longer than ${MAX_OFFER_MESSAGE} characters`);
      return withTransaction(ctx.db, () => {
        const state = outreachState(ctx.db, ctx.config, new Date(), { inboxId: ctx.inboxId, topic });
        if (!state.allowed) {
          return fail(
            call.id,
            `offer not sent: ${state.reason ?? "not allowed"}. Stay quiet about it: do not use notify_user for this suggestion; finish with record_silence.`,
          );
        }
        const { offer } = recordOffer(ctx.db, { inboxId: ctx.inboxId, sessionKey: ctx.sessionKey, topic, message });
        return ok(call.id, `offer ${offer.id} sent about ${topic}`);
      });
    },
  ),
  defineTool(
    "resolve_offer",
    "Record the operator's answer to an offer. A declined topic is never offered again unless the operator reopens it.",
    {
      topic: { type: "string", description: "The offer's topic." },
      outcome: { type: "string", enum: ["accepted", "declined"], description: "The operator's answer." },
    },
    ["topic", "outcome"],
    (ctx, call) => {
      const { outcome } = call.arguments;
      if (outcome !== "accepted" && outcome !== "declined")
        return fail(call.id, "outcome must be accepted or declined");
      if (outcome === "accepted" && ctx.taint?.value) {
        return fail(call.id, "an acceptance cannot be recorded in a session that read untrusted content");
      }
      const offer = resolveOffer(ctx.db, {
        inboxId: ctx.inboxId,
        topic: normalizeTopic(argText(call.arguments, "topic")),
        outcome,
      });
      return ok(call.id, `offer ${offer.id} about ${offer.topic} marked ${outcome}`);
    },
  ),
  defineTool(
    "notify_user",
    "Send the operator a message through the outbox. The run ends after the turn that calls this, so do the work first and then report it. If the message says that you are about to do something, make that call in the same turn, or it will not happen.",
    { text: { type: "string", description: "Message the user should see." } },
    ["text"],
    (ctx, call) => {
      const text = argText(call.arguments, "text").trim();
      if (!text) return fail(call.id, "empty notification");
      const hash = createHash("sha256").update(text).digest("hex").slice(0, 16);
      // Scope the key to this run's events: a retried run dedupes, but the same
      // text in a later run (a routine's "nothing new today") is delivered again. An
      // approved call has no events, and its id is that of the approval.
      const runScope = ctx.eventIds?.length ? [...ctx.eventIds].sort((a, b) => a - b).join(",") : call.id;
      const key = `notify:${ctx.sessionKey}:${runScope}:${hash}`;
      const existing = ctx.db
        .query<{ status: string }, [string, string]>(
          "SELECT status FROM outbox WHERE inbox_id = ? AND idempotency_key = ?",
        )
        .get(ctx.inboxId, key);
      if (existing) return ok(call.id, "suppressed: already in outbox");
      enqueueOutbox(ctx.db, {
        inboxId: ctx.inboxId,
        channel: "notification",
        body: text,
        meta: { sessionKey: ctx.sessionKey },
        idempotencyKey: key,
      });
      return ok(call.id, "enqueued");
    },
  ),
  defineTool(
    "request_approval",
    "Defer a high-risk action until an authenticated approval event arrives. Stored args are executed later — not regenerated. " +
      "This ends the run. When there is more to tell the operator than the request itself, such as what you found, did or decided against, call notify_user in the same reply, before this.",
    {
      action: {
        type: "string",
        enum: ["send_external"],
        description: "Action to execute after approval. Defaults to send_external.",
      },
      args: {
        type: "object",
        description:
          "Stored arguments: to, subject and body; optional cc. " +
          "To answer an email, set inReplyTo to its messageId so the reply stays in the thread.",
        additionalProperties: true,
      },
      reason: { type: "string", description: "Why approval is required." },
    },
    undefined,
    deferApproval,
  ),
  defineTool(
    "record_silence",
    "Explicitly choose not to message the user; records a reason.",
    { reason: { type: "string", description: "Why nothing was sent." } },
    undefined,
    (_ctx, call) => ok(call.id, `silence:${argText(call.arguments, "reason", "unspecified")}`),
  ),
  defineTool(
    "wallet_balance",
    "Read the spend wallet for this inbox: available, held and spent USD. You cannot add credits. When no wallet has been funded, daily run and token caps still apply and this reports the wallet as closed.",
    {},
    undefined,
    (ctx, call) => {
      const view = walletView(ctx.db, inboxAccount(ctx.inboxId));
      return ok(
        call.id,
        JSON.stringify({
          open: view.open,
          availableUsd: view.availableUsd,
          heldUsd: view.heldUsd,
          spentUsd: view.spentUsd,
          creditedUsd: view.creditedUsd,
        }),
      );
    },
  ),
];
