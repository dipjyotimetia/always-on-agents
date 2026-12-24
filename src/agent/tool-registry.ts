import { BROWSER_TOOLS } from "./catalog/browser.js";
import { HOST_TOOLS } from "./catalog/host.js";
import { MEMORY_TOOLS } from "./catalog/memory.js";
import { OPERATOR_TOOLS } from "./catalog/operator.js";
import { SCHEDULE_TOOLS } from "./catalog/schedule.js";
import { TASK_TOOLS } from "./catalog/tasks.js";
import { errorMessage } from "../util/errors.js";
import { asRecord, parseJson, recordOrEmpty, stringField } from "../util/json.js";
import { type CatalogEntry, type ToolContext, argText, fail } from "./catalog/define.js";
import type { ToolCall, ToolDef, ToolResult } from "./types.js";

const CATALOG: readonly CatalogEntry[] = [
  ...MEMORY_TOOLS,
  ...SCHEDULE_TOOLS,
  ...OPERATOR_TOOLS,
  ...TASK_TOOLS,
  ...HOST_TOOLS,
  ...BROWSER_TOOLS,
];

export const TOOL_DEFS: ToolDef[] = CATALOG.map((entry) => entry.def);

const INPUT_SCHEMAS = new Map(TOOL_DEFS.map((def) => [def.name, def.inputSchema]));

/**
 * What is wrong with a built-in tool's arguments, if anything. Checked before the policy, since
 * a reply cut off in the middle of a write_file would otherwise empty the file. Lists and
 * objects are left to the tool, which knows their items.
 */
export function argumentProblem(call: ToolCall): string | undefined {
  if (call.unreadable) return "not run: the arguments are not a valid JSON object. Send the call again.";
  const schema = INPUT_SCHEMAS.get(call.name);
  if (!schema) return undefined;
  const missing = (schema.required ?? []).filter(
    (key) => call.arguments[key] === undefined || call.arguments[key] === null,
  );
  if (missing.length > 0) return `missing required argument: ${missing.join(", ")}`;
  for (const [key, property] of Object.entries(schema.properties)) {
    const value = call.arguments[key];
    const type = stringField(recordOrEmpty(property), "type");
    // Some models send null for an argument they leave out.
    if (value === undefined || value === null || (type !== "string" && type !== "number" && type !== "boolean"))
      continue;
    if (typeof value !== type) return `argument ${key} must be a ${type}`;
  }
  return undefined;
}

const HANDLERS = new Map(CATALOG.flatMap(({ def, execute }) => (execute ? [[def.name, execute] as const] : [])));

/** Runtime tools whose deferred calls can run after approval: all that run here, since policy.json can make any of them ask. */
export const APPROVABLE_RUNTIME_TOOLS: ReadonlySet<string> = new Set(
  [...HANDLERS.keys()].filter((name) => name !== "request_approval"),
);

/** The context for CALL, with what its query means when it searches the notes. */
export async function withMeaning<Ctx extends ToolContext>(
  ctx: Ctx,
  call: ToolCall,
  signal: AbortSignal,
): Promise<Ctx> {
  if (call.name !== "search_memory" || !ctx.meanings) return ctx;
  const meaning = await ctx.meanings.of(argText(call.arguments, "query"), signal);
  return meaning ? { ...ctx, meaning } : ctx;
}

export function executeTool(ctx: ToolContext, call: ToolCall): ToolResult {
  try {
    const replayKey = stringField(call.arguments, "idempotencyKey");
    // Replays are scoped to the inbox, session and tool, so a key reused elsewhere
    // never skips a different action.
    const scopedKey = replayKey ? JSON.stringify([ctx.inboxId, ctx.sessionKey, call.name, replayKey]) : undefined;

    if (scopedKey) {
      const cached = ctx.db
        .query<{ result_json: string }, [string]>(`SELECT result_json FROM tool_idempotency WHERE key = ?`)
        .get(scopedKey);
      const stored = cached ? parseStoredResult(cached.result_json) : undefined;
      // The replay answers this call, so it carries this call's id.
      if (stored) return { ...stored, toolCallId: call.id };
    }

    const result = executeToolInner(ctx, call);

    // A deferred result names an approval that may since have been decided: never replay it.
    if (scopedKey && result.ok && !result.deferred) {
      ctx.db
        .query(`INSERT OR IGNORE INTO tool_idempotency (key, tool_name, result_json) VALUES (?, ?, ?)`)
        .run(scopedKey, call.name, JSON.stringify(result));
    }
    return result;
  } catch (err) {
    return fail(call.id, errorMessage(err));
  }
}

function executeToolInner(ctx: ToolContext, call: ToolCall): ToolResult {
  const execute = HANDLERS.get(call.name);
  if (!execute) return fail(call.id, `unknown tool: ${call.name}`);
  return execute(ctx, call);
}

/** A tool result stored in tool_idempotency, or `undefined` when the row does not hold one. */
function parseStoredResult(text: string): ToolResult | undefined {
  const value = asRecord(parseJson(text));
  if (!value) return undefined;
  const { toolCallId, ok: succeeded, content, deferred, deferredId } = value;
  if (typeof toolCallId !== "string" || typeof succeeded !== "boolean" || typeof content !== "string") {
    return undefined;
  }
  return {
    toolCallId,
    ok: succeeded,
    content,
    ...(typeof deferred === "boolean" ? { deferred } : {}),
    ...(typeof deferredId === "string" ? { deferredId } : {}),
  };
}
