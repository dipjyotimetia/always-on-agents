import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { BundleHooks, HookedCall } from "../../plugins/bundle/run-hooks.js";
import { recordOrEmpty } from "../../util/json.js";
import { contextNote, continuation } from "../plugin-hooks.js";
import { sdkToolName } from "./tool-names.js";

/** The hooks of Agent Plugins as hooks of the Claude Agent SDK. */
export function pluginHooks(run: {
  hooks: BundleHooks | undefined;
  sessionKey: string;
  taint: { value: boolean };
  isTask: boolean;
  /** Whether a call waits for the operator: then the agent does not stop, it pauses. */
  isDeferred: () => boolean;
  redact?: (value: unknown) => unknown;
}): {
  askPlugins: (call: HookedCall) => Promise<string | undefined>;
  afterTool: HookCallback;
  stop: HookCallback;
} {
  const { hooks, sessionKey, taint } = run;
  let rounds = 0;
  return {
    askPlugins: async (call) => await hooks?.beforeTool({ sessionKey }, call),
    afterTool: async (input, _id, { signal }) => {
      if (input.hook_event_name !== "PostToolUse" && input.hook_event_name !== "PostToolUseFailure") return {};
      const name = sdkToolName(input.tool_name, input.mcp_server);
      const failed = input.hook_event_name === "PostToolUseFailure";
      // A call that waits for the operator, or that was cut off, has no result yet.
      if (!hooks?.has("PostToolUse") || name === "request_approval" || (failed && input.is_interrupt === true))
        return {};
      const answer: unknown = failed ? input.error : input.tool_response;
      const result = name.startsWith("mcp__") ? mcpResult(answer, failed) : answer;
      const context = await hooks.afterTool(
        { sessionKey, signal },
        { id: input.tool_use_id, name, args: recordOrEmpty(input.tool_input) },
        run.redact ? run.redact(result) : result,
      );
      if (context.length === 0) return {};
      return {
        hookSpecificOutput: {
          hookEventName: input.hook_event_name,
          additionalContext: contextNote(context, taint.value),
        },
      };
    },
    stop: async (input, _id, { signal }) => {
      if (input.hook_event_name !== "Stop" || run.isTask || run.isDeferred()) return {};
      const reason = await continuation(hooks, { sessionKey, signal }, rounds, taint.value);
      if (reason === undefined) return {};
      rounds += 1;
      return { decision: "block", reason };
    },
  };
}

/** The SDK hands on an MCP server's content without the object around it. */
function mcpResult(answer: unknown, isError: boolean): unknown {
  if (Array.isArray(answer)) return { content: answer, isError };
  if (typeof answer === "string") return { content: [{ type: "text", text: answer }], isError };
  return answer;
}
