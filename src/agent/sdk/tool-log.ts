import type { HookCallback } from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import type { ToolCallOutcome } from "../../http/ui/types.js";
import { recordToolCall } from "../../ops/tool-log.js";

type OpenCall = {
  tool: string;
  args: Record<string, unknown>;
  agent: string;
  tainted: boolean;
  /** Reads what the SDK saved for this conversation, which is in DATA_DIR. */
  savedOutput?: boolean;
  started: number;
  reason?: string | undefined;
};

/**
 * Pairs the Claude Agent SDK's hooks into one tool-call log entry each. The policy hook
 * opens a call; a refusal, the permission gate or the result hooks close it.
 */
export class SdkToolLog {
  readonly #open = new Map<string, OpenCall>();
  readonly #opts: {
    db: Db;
    config: Config;
    inboxId: string;
    sessionKey: string;
    agent: string;
    redact?: (text: string) => string;
  };

  constructor(opts: {
    db: Db;
    config: Config;
    inboxId: string;
    sessionKey: string;
    agent: string;
    redact?: (text: string) => string;
  }) {
    this.#opts = opts;
  }

  open(
    id: string,
    call: Pick<OpenCall, "tool" | "args" | "tainted" | "savedOutput"> & { agent?: string | undefined },
  ): void {
    this.#open.set(id, { ...call, agent: call.agent ?? this.#opts.agent, started: Date.now() });
  }

  /** The operator approved this call earlier. */
  approved(id: string): void {
    const call = this.#open.get(id);
    if (call) call.reason = "approved by the operator";
  }

  end(id: string, outcome: ToolCallOutcome, reason?: string, output?: string): void {
    const call = this.#open.get(id);
    if (!call) return;
    this.#open.delete(id);
    const { db, config, inboxId, sessionKey, redact } = this.#opts;
    recordToolCall(db, config, {
      inboxId,
      sessionKey,
      agent: call.agent,
      tool: call.tool,
      args: call.args,
      outcome,
      reason: reason ?? call.reason,
      tainted: call.tainted,
      durationMs: Date.now() - call.started,
      output,
      redact,
      ownFile: call.savedOutput,
    });
  }

  /** Calls still open when the run ends were cut off. */
  close(): void {
    for (const id of this.#open.keys()) this.end(id, "stopped");
  }

  /** For PostToolUse and PostToolUseFailure. `outside` says which tools return text from outside. */
  resultHook(outside: (tool: string) => boolean): HookCallback {
    return (input) => {
      if (input.hook_event_name === "PostToolUse") {
        const tool = this.#open.get(input.tool_use_id)?.tool ?? "";
        const output = outside(tool) ? JSON.stringify(input.tool_response ?? null).slice(0, 50_000) : undefined;
        // Its call only queues the message, which then waits for the operator.
        this.end(input.tool_use_id, tool === "request_approval" ? "waiting" : "ok", undefined, output);
      } else if (input.hook_event_name === "PostToolUseFailure") {
        this.end(input.tool_use_id, input.is_interrupt ? "stopped" : "failed");
      }
      return Promise.resolve({});
    };
  }
}
