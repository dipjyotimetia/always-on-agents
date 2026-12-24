import { createHash } from "node:crypto";
import { askOperator } from "../permissions/ask.js";
import { evaluatePolicy, type PolicyVerdict } from "../policy/policy.js";
import { applyStandingRules } from "../policy/rules.js";
import {
  describeUse,
  parseSecretFill,
  parseSecretUse,
  recordSecretAccess,
  type SecretBroker,
  type SecretUse,
} from "../secrets/broker.js";
import { checkSecretFill, performSecretFill, performSecretUse } from "../secrets/use.js";
import { secretFillTarget } from "../tools/browser.js";
import { errorMessage } from "../util/errors.js";
import { clip } from "./approval-summary.js";
import {
  fail,
  failedCall,
  stripIdempotency,
  succeed,
  succeedUntrusted,
  waiting,
  type DispatchContext,
  type SeenVerdict,
} from "./dispatch-context.js";
import { argText } from "./catalog/define.js";
import type { ToolCall, ToolResult } from "./types.js";
import { countRule } from "./verdict.js";

/**
 * Use a secret for the model without showing it the value. Refused outright in subagents
 * and in sessions that have read untrusted content, whatever the policy says; otherwise
 * the catalog must allow the exact URL or command, the policy must not deny it, and it
 * waits for approval unless both the policy and the secret's entry allow it.
 */
export async function dispatchSecretUse(
  ctx: DispatchContext,
  broker: SecretBroker,
  call: ToolCall,
  seen: SeenVerdict,
): Promise<ToolResult> {
  const args = stripIdempotency(call.arguments);
  const use = parseSecretUse(call.name, args);
  if (typeof use === "string") return fail(call.id, use);
  const audit = (outcome: "requested" | "denied" | "used" | "failed", detail?: string, deferredId?: string) =>
    ctx.guard(() =>
      recordSecretAccess(ctx.db, {
        secret: use.secret,
        inboxId: ctx.inboxId,
        sessionKey: ctx.sessionKey,
        tool: call.name,
        target: describeUse(use),
        outcome,
        ...(detail ? { detail } : {}),
        ...(deferredId ? { deferredId } : {}),
      }),
    );
  const refuse = (why: string) => {
    seen.verdict = { decision: "deny", reason: why };
    audit("denied", why);
    return fail(call.id, why);
  };
  if (ctx.subagent) return refuse("subagents cannot use secrets; report the need to the parent agent");
  if (ctx.taint.value) {
    return refuse(
      "secrets are off for this session because it has read untrusted content. Tell the operator what you need; they can start a fresh session.",
    );
  }
  if (use.kind === "command" && ctx.config.sandbox === "docker") {
    return refuse("Docker commands cannot receive secrets. Use an approved HTTP operation instead.");
  }
  const problem = broker.check(use);
  if (problem) return refuse(problem);
  const verdict = secretVerdict(ctx, call.name, policyArgs(use));
  if (verdict.decision === "deny") return refuse(`denied by policy: ${verdict.reason}`);
  const spec = broker.spec(use.secret);
  if (!spec) return refuse(`unknown secret: ${use.secret}`);
  if (verdict.decision === "ask" || spec.approval === "ask") {
    const reason = argText(call.arguments, "reason").slice(0, 300);
    return ctx.guard(() => {
      const id = askOperator(
        ctx.db,
        { inboxId: ctx.inboxId, sessionKey: ctx.sessionKey, toolName: call.name, args },
        (deferredId) =>
          `Approval required to use secret "${spec.name}" (${deferredId})${reason ? `: ${reason}` : ""}\n` +
          `${clip(describeUse(use), 1500)}\nfrom ${spec.ref}`,
        { arguments: args, secret: spec.name },
      );
      audit("requested", reason, id);
      return waiting(call.id, id);
    });
  }
  try {
    const out = await performSecretUse({
      config: ctx.config,
      broker,
      use,
      signal: ctx.signal,
      // With the run's first event: a call's id is unique only within the history that the model was sent, and
      // a run that is tried again can have taken in newer events.
      idempotencyKey: createHash("sha256")
        .update(`${ctx.sessionKey}:${ctx.eventIds?.length ? Math.min(...ctx.eventIds) : ""}:${call.id}`)
        .digest("hex")
        .slice(0, 24),
    });
    audit("used", out.status !== undefined ? `HTTP ${out.status}` : undefined);
    return out.untrusted ? succeedUntrusted(ctx, call, out.content) : succeed(call.id, out.content);
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    const message = broker.redact(errorMessage(error));
    audit("failed", message);
    return fail(call.id, message);
  }
}

/**
 * Type secrets into a login form. Unlike other secret uses this works after the
 * session has read untrusted pages, because it has just read the login page. The
 * value can only go into a page on the secret's own origins, and in an untrusted
 * session every fill waits for approval, whatever the secret's entry says.
 */
export async function dispatchSecretFill(ctx: DispatchContext, call: ToolCall, seen: SeenVerdict): Promise<ToolResult> {
  const { secrets: broker, browser } = ctx;
  if (!broker) return fail(call.id, "no secrets are configured");
  if (!browser) return fail(call.id, "browser control is turned off (BROWSER=false)");
  const fill = parseSecretFill(call.arguments);
  if (typeof fill === "string") return fail(call.id, fill);
  let page = "the browser";
  const audit = (outcome: "requested" | "denied" | "used" | "failed", detail?: string, deferredId?: string) =>
    ctx.guard(() => {
      for (const { secret } of fill.fields) {
        recordSecretAccess(ctx.db, {
          secret,
          inboxId: ctx.inboxId,
          sessionKey: ctx.sessionKey,
          tool: call.name,
          target: `fill a field on ${page}`,
          outcome,
          ...(detail ? { detail } : {}),
          ...(deferredId ? { deferredId } : {}),
        });
      }
    });
  const refuse = (why: string) => {
    seen.verdict = { decision: "deny", reason: why };
    audit("denied", why);
    return fail(call.id, why);
  };
  if (ctx.subagent) return refuse("subagents cannot use secrets; report the need to the parent agent");
  const key = ctx.browserKey ?? ctx.sessionKey;
  try {
    const target = await secretFillTarget(
      browser,
      key,
      fill.fields.map((field) => field.ref),
    );
    page = target.page;
    const problem = checkSecretFill(broker, fill, page);
    if (problem) return refuse(problem);
    const verdict = secretVerdict(ctx, call.name, { url: page });
    if (verdict.decision === "deny") return refuse(`denied by policy: ${verdict.reason}`);
    const asks = fill.fields.some((field) => broker.spec(field.secret)?.approval !== "allow");
    if (verdict.decision === "ask" || asks || ctx.taint.value) {
      const names = fill.fields
        .map((field, index) => `${field.secret} into ${target.elements[index] ?? field.ref}`)
        .join(", ");
      return ctx.guard(() => {
        const args = { fields: fill.fields, submit: fill.submit, page, elements: target.elements };
        const id = askOperator(
          ctx.db,
          { inboxId: ctx.inboxId, sessionKey: ctx.sessionKey, toolName: call.name, args },
          (deferredId) =>
            `Approval required to sign in with a secret (${deferredId})\nFill ${names}\non ${page}${fill.submit ? "\nthen press Enter" : ""}`,
        );
        audit("requested", undefined, id);
        return waiting(call.id, id);
      });
    }
    const out = await performSecretFill({ config: ctx.config, broker, browser, key, fill });
    audit("used");
    return out.untrusted ? succeedUntrusted(ctx, call, out.content) : succeed(call.id, out.content);
  } catch (error) {
    if (!ctx.signal.aborted) audit("failed", broker.redact(errorMessage(error)));
    return failedCall(ctx, call, error);
  }
}

/** What the policy and the standing rules say about using a secret. The secret's own entry can still ask. */
function secretVerdict(ctx: DispatchContext, tool: string, args: Record<string, unknown>): PolicyVerdict {
  const verdict = applyStandingRules(ctx.db, evaluatePolicy(ctx.policy, { tool, args }), {
    tool,
    args,
    tainted: ctx.taint.value,
  });
  countRule(ctx, verdict, tool);
  return verdict;
}

/** The arguments policy rules see: command for command rules, url for host rules. */
function policyArgs(use: SecretUse): Record<string, unknown> {
  return use.kind === "http"
    ? { secret: use.secret, url: use.url, method: use.method }
    : { secret: use.secret, command: use.command };
}
