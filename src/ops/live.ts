import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { InboxEvent } from "../inbox/store.js";
import type { TokenUsage, ToolCall } from "../agent/types.js";

export type LiveEventType =
  | "run.start" | "run.agent" | "turn" | "text" | "tool.start" | "tool.end" | "run.end";

export type LiveEvent = {
  seq: number;
  at: string;
  runId: string;
  sessionKey: string;
  type: LiveEventType;
  /** 0 for the run itself, 1+ for its subagents. */
  depth: number;
  agent?: string;
  data: Record<string, unknown>;
};

export type ActiveRun = {
  id: string;
  sessionKey: string;
  agent: string;
  sources: string[];
  startedAt: string;
  turns: number;
  tokens: number;
  toolCalls: number;
  current?: string;
  lastActivityAt: string;
};

/** What a run reports while it works. Every method is cheap and never throws. */
export interface LiveRun {
  readonly id: string;
  agent(name: string): void;
  turn(usage: TokenUsage): void;
  text(content: string, depth?: number, agent?: string): void;
  toolStart(call: ToolCall, depth?: number, agent?: string): void;
  toolEnd(call: ToolCall, result: { ok: boolean; content: string; deferred?: boolean }, depth?: number, agent?: string): void;
  end(outcome: { type: string; [key: string]: unknown }): void;
}

const RECENT = 400;

function clip(value: unknown, max: number): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * In-process feed of run progress for the control UI. Nothing here is durable:
 * run_log, sessions and transcripts stay the record of what happened.
 */
export class LiveBus {
  private readonly emitter = new EventEmitter();
  private readonly runs = new Map<string, ActiveRun>();
  private readonly recentEvents: LiveEvent[] = [];
  private counter = 0;
  /** Changes on every restart so clients can tell a reset sequence from an old one. */
  readonly epoch = randomUUID();

  get seq(): number {
    return this.counter;
  }

  constructor() {
    this.emitter.setMaxListeners(100);
  }

  active(): ActiveRun[] {
    return [...this.runs.values()];
  }

  recent(sinceSeq = 0): LiveEvent[] {
    // A client from before a restart asks for a sequence this process never reached.
    const since = sinceSeq > this.counter ? 0 : sinceSeq;
    return this.recentEvents.filter((event) => event.seq > since);
  }

  subscribe(listener: (event: LiveEvent) => void): () => void {
    // One failing subscriber must not starve the others.
    const safe = (event: LiveEvent) => {
      try {
        listener(event);
      } catch {
        // ignored
      }
    };
    this.emitter.on("event", safe);
    return () => this.emitter.off("event", safe);
  }

  begin(input: { sessionKey: string; events: InboxEvent[] }): LiveRun {
    const id = randomUUID();
    const now = new Date().toISOString();
    const run: ActiveRun = {
      id,
      sessionKey: input.sessionKey,
      agent: "main",
      sources: [...new Set(input.events.map((event) => event.source))],
      startedAt: now,
      turns: 0,
      tokens: 0,
      toolCalls: 0,
      lastActivityAt: now,
    };
    this.runs.set(id, run);
    let ended = false;
    const emit = (type: LiveEventType, data: Record<string, unknown>, depth = 0, agent?: string) => {
      // Work still unwinding after an abort must not reopen a finished run.
      if (ended) return;
      try {
        run.lastActivityAt = new Date().toISOString();
        const event: LiveEvent = {
          seq: ++this.counter, at: run.lastActivityAt, runId: id, sessionKey: run.sessionKey, type, depth,
          agent: agent ?? run.agent, data,
        };
        this.recentEvents.push(event);
        if (this.recentEvents.length > RECENT) this.recentEvents.splice(0, this.recentEvents.length - RECENT);
        this.emitter.emit("event", event);
      } catch {
        // A broken listener must never break a run.
      }
    };
    emit("run.start", {
      sources: run.sources,
      eventIds: input.events.map((event) => event.id),
    });
    return {
      id,
      agent: (name) => {
        run.agent = name;
        emit("run.agent", { agent: name });
      },
      turn: (usage) => {
        run.turns += 1;
        run.tokens += usage.inputTokens + usage.outputTokens;
        emit("turn", { turn: run.turns, tokens: run.tokens });
      },
      text: (content, depth = 0, agent) => {
        if (content.trim()) emit("text", { text: clip(content, 4_000) }, depth, agent);
      },
      toolStart: (call, depth = 0, agent) => {
        run.toolCalls += 1;
        if (depth === 0) run.current = call.name;
        emit("tool.start", { id: call.id, name: call.name, arguments: clip(call.arguments, 1_200) }, depth, agent);
      },
      toolEnd: (call, result, depth = 0, agent) => {
        if (depth === 0) delete run.current;
        emit("tool.end", {
          id: call.id, name: call.name, ok: result.ok, deferred: Boolean(result.deferred),
          result: clip(result.content, 1_500),
        }, depth, agent);
      },
      end: (outcome) => {
        if (ended) return;
        const { type, ...rest } = outcome;
        emit("run.end", { outcome: type, detail: clip(rest, 800), turns: run.turns, tokens: run.tokens });
        ended = true;
        this.runs.delete(id);
      },
    };
  }
}
