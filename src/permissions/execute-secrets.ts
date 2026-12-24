import type { Config } from "../core/config.js";
import { type Db, isSessionTainted } from "../core/db.js";
import {
  describeUse,
  parseSecretFill,
  parseSecretUse,
  recordSecretAccess,
  type SecretBroker,
} from "../secrets/broker.js";
import { checkSecretFill, performSecretFill, performSecretUse } from "../secrets/use.js";
import type { BrowserManager } from "../tools/browser.js";
import { errorMessage, UntrustedError } from "../util/errors.js";
import { isStringArray, stringField } from "../util/json.js";
import { claimExecution, type DeferredCall, keptOutput, markDeferredExecuted, markDeferredFailed } from "./defer.js";

/**
 * Run an approved secret use. The catalog is checked again, since it may have changed
 * since the request, and the session must still be free of untrusted content.
 */
export async function executeSecretUse(opts: {
  db: Db;
  signal: AbortSignal;
  guard: <T>(work: () => T) => T;
  config?: Config;
  secrets: SecretBroker;
  row: DeferredCall;
  args: Record<string, unknown>;
  idemKey: string;
  denied: string | undefined;
}): Promise<{ ok: boolean; result: unknown }> {
  const { db, row, secrets } = opts;
  const use = parseSecretUse(row.tool_name, opts.args);
  const audit = (outcome: "used" | "failed" | "denied", detail?: string) => {
    if (typeof use === "string") return;
    opts.guard(() =>
      recordSecretAccess(db, {
        secret: use.secret,
        inboxId: row.inbox_id,
        sessionKey: row.session_key,
        tool: row.tool_name,
        target: describeUse(use),
        outcome,
        deferredId: row.id,
        ...(detail ? { detail } : {}),
      }),
    );
  };
  const failWith = (message: string, outcome: "failed" | "denied" = "failed") => {
    audit(outcome, message);
    opts.guard(() => markDeferredFailed(db, row.id, message));
    return { ok: false, result: { error: message } };
  };
  if (typeof use === "string") return failWith(use);
  if (opts.denied !== undefined) return failWith(opts.denied, "denied");
  if (!opts.config) return failWith("runtime config unavailable for approved tool");
  if (isSessionTainted(db, row.inbox_id, row.session_key)) {
    return failWith("secrets are off for this session because it has read untrusted content", "denied");
  }
  const problem = secrets.check(use);
  if (problem) return failWith(problem, "denied");
  // Side effects run at most once: a crash mid-call needs a fresh decision.
  if (!opts.guard(() => claimExecution(db, row.id)))
    return failWith("previous attempt outcome unknown; check the service or workspace before approving again");
  try {
    const out = await performSecretUse({
      config: opts.config,
      broker: secrets,
      use,
      signal: opts.signal,
      idempotencyKey: opts.idemKey,
    });
    const result = {
      tool: row.tool_name,
      secret: use.secret,
      output: keptOutput(out.content),
      untrusted: out.untrusted,
    };
    audit("used", out.status !== undefined ? `HTTP ${out.status}` : undefined);
    opts.guard(() => markDeferredExecuted(db, row.id, result));
    return { ok: true, result };
  } catch (err) {
    return failWith(secrets.redact(errorMessage(err)));
  }
}

/**
 * Fill secrets into the page the operator approved. The tab must still show that
 * page and those fields, and the catalog must still allow it.
 */
export async function executeSecretFill(opts: {
  db: Db;
  signal: AbortSignal;
  guard: <T>(work: () => T) => T;
  config?: Config;
  secrets?: SecretBroker;
  browser?: BrowserManager;
  row: DeferredCall;
  args: Record<string, unknown>;
  denied: string | undefined;
}): Promise<{ ok: boolean; result: unknown }> {
  const { db, row, args, secrets, browser, config } = opts;
  const fill = parseSecretFill(args);
  const page = stringField(args, "page") ?? "";
  const { elements } = args;
  const audit = (outcome: "used" | "failed" | "denied", detail?: string) => {
    if (typeof fill === "string") return;
    opts.guard(() => {
      for (const { secret } of fill.fields) {
        recordSecretAccess(db, {
          secret,
          inboxId: row.inbox_id,
          sessionKey: row.session_key,
          tool: row.tool_name,
          target: `fill a field on ${page}`,
          outcome,
          deferredId: row.id,
          ...(detail ? { detail } : {}),
        });
      }
    });
  };
  const failWith = (message: string, outcome: "failed" | "denied" = "failed", untrusted = false) => {
    audit(outcome, message);
    opts.guard(() => markDeferredFailed(db, row.id, message, untrusted));
    return { ok: false, result: untrusted ? { error: message, untrusted } : { error: message } };
  };
  if (typeof fill === "string") return failWith(fill);
  if (opts.denied !== undefined) return failWith(opts.denied, "denied");
  if (!config || !secrets || !browser) return failWith("secrets or browser control are turned off");
  if (!isStringArray(elements)) return failWith("the stored request does not name its fields");
  const problem = checkSecretFill(secrets, fill, page);
  if (problem) return failWith(problem, "denied");
  if (!opts.guard(() => claimExecution(db, row.id)))
    return failWith("previous attempt outcome unknown; look at the page before asking again");
  try {
    const out = await performSecretFill({
      config,
      broker: secrets,
      browser,
      key: row.session_key,
      fill,
      expected: { page, elements },
    });
    const result = { tool: row.tool_name, output: keptOutput(out.content), untrusted: out.untrusted };
    audit("used");
    opts.guard(() => markDeferredExecuted(db, row.id, result));
    return { ok: true, result };
  } catch (error) {
    return failWith(secrets.redact(errorMessage(error)), "failed", error instanceof UntrustedError);
  }
}
