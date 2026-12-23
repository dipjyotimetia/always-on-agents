import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "../../core/config.js";
import type { LiveRun } from "../../ops/live.js";
import { roundUsd } from "../../ops/pricing.js";
import { recordModelMetric, recordToolMetric } from "../../ops/telemetry/metrics.js";
import { openSpan, type OpenSpan } from "../../ops/telemetry/spans.js";
import { recordOrEmpty } from "../../util/json.js";
import type { ToolCall } from "../types.js";
import { sdkToolName } from "./tool-names.js";
import { replyUsage } from "./usage.js";

/**
 * Spans from the SDK message stream. The SDK runs the model loop itself, so a
 * model turn becomes a `chat` span from the previous stream message to the
 * assistant message, and a tool call an `execute_tool` span from its tool_use
 * block to its tool_result. Subagent work nests under the Task call that started it.
 */
export class SdkTrace {
  private lastAt = Date.now();
  private readonly tools = new Map<string, { span: OpenSpan; name: string; at: number }>();
  private readonly seen = new Set<string>();
  private readonly agent: string;
  private readonly config: Config;

  constructor(agent: string, config: Config) {
    this.agent = agent;
    this.config = config;
  }

  observe(message: SDKMessage): void {
    try {
      if (message.type === "assistant") this.assistant(message);
      else if (message.type === "user") this.toolResults(message);
    } catch {
      // Telemetry never breaks a run.
    }
  }

  private assistant(message: Extract<SDKMessage, { type: "assistant" }>): void {
    const parent = message.parent_tool_use_id ? this.tools.get(message.parent_tool_use_id)?.span : undefined;
    const depth = message.parent_tool_use_id ? 1 : 0;
    const body = message.message;
    // The SDK streams one content block per message; blocks of one API call share its id.
    if (!this.seen.has(body.id)) {
      this.seen.add(body.id);
      // Display only: Langfuse shows a per-generation cost. The run's cost comes from the SDK's total.
      const usage = replyUsage(this.config, body);
      const chat = openSpan(`chat ${body.model}`, {
        kind: "client",
        startTime: this.lastAt,
        ...(parent ? { parentSpan: parent } : {}),
        attributes: {
          "gen_ai.operation.name": "chat",
          "gen_ai.provider.name": "anthropic",
          "gen_ai.request.model": body.model,
          "gen_ai.response.model": body.model,
          "gen_ai.response.id": body.id,
          "gen_ai.usage.input_tokens": usage.inputTokens,
          "gen_ai.usage.output_tokens": usage.outputTokens,
          "gen_ai.agent.name": this.agent,
          "nightporter.depth": depth,
          "langfuse.observation.type": "generation",
          "langfuse.observation.model.name": body.model,
          "langfuse.observation.cost_details": JSON.stringify({ total: roundUsd(usage.costUsd) }),
        },
      });
      const text = body.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
      if (text)
        chat.content("gen_ai.output.messages", [{ role: "assistant", parts: [{ type: "text", content: text }] }]);
      chat.end();
      recordModelMetric(
        { operation: "chat", provider: "anthropic", model: body.model },
        Date.now() - this.lastAt,
        usage,
      );
    }
    for (const block of body.content) {
      if (block.type !== "tool_use") continue;
      const name = sdkToolName(block.name, { name: "runtime", source: "sdk" });
      const toolSpan = openSpan(`execute_tool ${name}`, {
        ...(parent ? { parentSpan: parent } : {}),
        attributes: {
          "gen_ai.operation.name": "execute_tool",
          "gen_ai.tool.name": name,
          "gen_ai.tool.call.id": block.id,
          "gen_ai.agent.name": this.agent,
          "nightporter.depth": depth,
          "langfuse.observation.type": name === "Task" || name === "Agent" ? "agent" : "tool",
        },
      });
      toolSpan.content("gen_ai.tool.call.arguments", block.input);
      this.tools.set(block.id, { span: toolSpan, name, at: Date.now() });
    }
    this.lastAt = Date.now();
  }

  private toolResults(message: Extract<SDKMessage, { type: "user" }>): void {
    const { content } = message.message;
    if (typeof content === "string") return;
    for (const block of content) {
      if (block.type !== "tool_result") continue;
      const open = this.tools.get(block.tool_use_id);
      if (!open) continue;
      this.tools.delete(block.tool_use_id);
      const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
      const deferred = /Deferred for operator approval/.test(text);
      const ok = block.is_error !== true;
      const outcome = deferred ? "deferred" : ok ? "ok" : "failed";
      open.span.set({
        "nightporter.tool.ok": ok,
        "nightporter.tool.deferred": deferred,
        "nightporter.tool.outcome": outcome,
      });
      if (!ok && !deferred) open.span.fail("the tool returned an error", "tool_error");
      open.span.content("gen_ai.tool.call.result", text);
      open.span.end();
      recordToolMetric({ tool: open.name, outcome }, Date.now() - open.at);
    }
    this.lastAt = Date.now();
  }

  /** End tool spans that never got a result (an interrupt or an abort). */
  close(): void {
    for (const open of this.tools.values()) {
      open.span.set({ "nightporter.tool.outcome": "unfinished" });
      open.span.end();
    }
    this.tools.clear();
  }
}

/** Mirrors SDK stream messages onto the control UI's live feed. */
export function reportSdkProgress(live: LiveRun, message: SDKMessage, calls: Map<string, ToolCall>): void {
  switch (message.type) {
    case "assistant": {
      const depth = message.parent_tool_use_id ? 1 : 0;
      for (const block of message.message.content) {
        if (block.type === "text") {
          live.text(block.text, depth);
        } else if (block.type === "tool_use") {
          const call: ToolCall = {
            id: block.id,
            name: sdkToolName(block.name, { name: "runtime", source: "sdk" }),
            arguments: recordOrEmpty(block.input),
          };
          calls.set(call.id, call);
          live.toolStart(call, depth);
        }
      }
      return;
    }
    case "user": {
      const depth = message.parent_tool_use_id ? 1 : 0;
      const { content } = message.message;
      if (typeof content === "string") return;
      for (const block of content) {
        if (block.type !== "tool_result") continue;
        const call = calls.get(block.tool_use_id);
        if (!call) continue;
        calls.delete(block.tool_use_id);
        const text = typeof block.content === "string" ? block.content : JSON.stringify(block.content ?? "");
        live.toolEnd(call, { ok: block.is_error !== true, content: text }, depth);
      }
      break;
    }
    default:
      break;
  }
}
