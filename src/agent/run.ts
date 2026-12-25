import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { type Db, nowIso } from "../core/db.js";
import type { InboxEvent } from "../inbox/store.js";
import type { LiveBus, LiveRun } from "../ops/live.js";
import { roundUsd } from "../ops/pricing.js";
import { currentTraceId, type SpanHandle } from "../ops/telemetry/spans.js";
import type { NoteMeanings } from "../tools/embeddings.js";
import type { PluginHost } from "../plugins/host.js";
import type { HookContext } from "../plugins/bundle/run-hooks.js";
import type { Policy } from "../policy/policy.js";
import type { SecretBroker } from "../secrets/broker.js";
import type { AttachmentReader } from "../tools/attachments.js";
import type { BrowserManager } from "../tools/browser.js";
import type { McpManager } from "../tools/mcp.js";
import type { BrainResolver } from "./brains/factory.js";
import type { AgentDefinition } from "./custom-agents.js";
import type { AgentMessage, Brain, ModelUsage, RunOutcome, TokenUsage } from "./types.js";

/*
 * What the two engines share: what a run is given, what it returns, its row in run_log and its transcript file.
 */

export interface RunServices {
  policy?: Policy;
  mcp?: McpManager;
  plugins?: PluginHost;
  agents?: Map<string, AgentDefinition>;
  brainFor?: BrainResolver;
  browser?: BrowserManager;
  /** Progress feed for the control UI. */
  live?: LiveBus;
  /** Secrets the agent may use without seeing them. */
  secrets?: SecretBroker;
  /** Search by meaning in the notes, when an embeddings service is set. */
  meanings?: NoteMeanings;
  /** Fetches attachments of received email. */
  readAttachment?: AttachmentReader;
}

/** Why a run that used up its wall time ended. It names the setting, because it reads like a network problem otherwise. */
export function outOfTime({ maxWallMsPerRun: limit }: Pick<Config, "maxWallMsPerRun">): Error {
  const time = limit % 60_000 === 0 ? `${limit / 60_000} min` : `${limit / 1000} s`;
  return new Error(`the run did not finish within ${time}, the limit in MAX_WALL_MS_PER_RUN`);
}

/** A run's summed usage; costUsd adds each call at the price of the model that answered it. */
export interface RunUsage extends TokenUsage {
  costUsd: number;
}

export interface RunResult {
  outcome: RunOutcome;
  transcript: AgentMessage[];
  eventIds: number[];
  usage: RunUsage;
}

/** A conversation while a run works on it. */
export interface RunSoFar {
  /** All of it, as the next run should find it. */
  kept: AgentMessage[];
  /** What this run added. */
  said: AgentMessage[];
}

export interface RunAgentOptions {
  db: Db;
  config: Config;
  brain: Brain;
  inboxId: string;
  sessionKey: string;
  events: InboxEvent[];
  onCommit?: (outcome: RunOutcome) => void;
  /** Called after every model call (turns, subagents, compaction) with its tokens and cost. */
  onUsage?: (usage: ModelUsage) => void;
  signal?: AbortSignal;
  guard?: <T>(work: () => T) => T;
  services?: RunServices;
  /** Reports progress while the run works; the caller ends it. */
  liveRun?: LiveRun;
  /** The run's root span, opened by the worker; the engine adds what only it knows. */
  runSpan?: SpanHandle;
  /** What plugins add to the request; set by withPromptHooks. */
  hookContext?: readonly HookContext[];
  /** Called once the conversation is ready, with a way to read it at any time, for a run that is cut off. */
  onConversation?: (read: () => RunSoFar) => void;
  /** Called once the run knows which custom agent it runs as. */
  onAgent?: (name: string) => void;
}

export function noUsage(): RunUsage {
  return { inputTokens: 0, outputTokens: 0, costUsd: 0 };
}

export function addUsage(total: RunUsage, call: ModelUsage): void {
  total.inputTokens += call.inputTokens;
  total.outputTokens += call.outputTokens;
  total.costUsd += call.costUsd;
}

/** The services an approved call may need to run; the rest serve the engine itself. */
export function callServices(services: RunServices): Omit<RunServices, "agents" | "brainFor" | "live"> {
  const { agents: _agents, brainFor: _brainFor, live: _live, ...rest } = services;
  return rest;
}

/**
 * Commit an outcome decided before any model call: a heartbeat with nothing to
 * do, or a routine whose skill is gone. The run log gets the same row a quiet
 * run would, and the events finish normally.
 */
export function finishWithoutModel(
  opts: Pick<RunAgentOptions, "db" | "config" | "inboxId" | "sessionKey" | "events" | "guard" | "onCommit" | "runSpan">,
  outcome: RunOutcome,
  effect?: () => void,
): RunResult {
  const usage = noUsage();
  const guard = opts.guard ?? (<T>(work: () => T): T => work());
  opts.runSpan?.set({ "nightporter.model_skipped": true, "nightporter.turns": 0 });
  guard(() => {
    effect?.();
    logRun(opts.db, { ...opts, outcome, usage });
    opts.onCommit?.(outcome);
  });
  return { outcome, transcript: [], eventIds: opts.events.map((event) => event.id), usage };
}

type FinishedRun = {
  inboxId: string;
  sessionKey: string;
  events: readonly InboxEvent[];
  outcome: RunOutcome;
  usage: RunUsage;
  /** The custom agent that ran it. */
  agent?: string | undefined;
};

/** What the log says of a run that did not simply finish: why it stayed quiet, or what went wrong. */
function outcomeNote(outcome: RunOutcome): string | null {
  if (outcome.type === "silence") return outcome.reason;
  if (outcome.type === "error") return outcome.error;
  if (outcome.type === "failed_approval") return JSON.stringify(outcome.result ?? null).slice(0, 500);
  return null;
}

/** Add a finished run to run_log, inside the run's commit transaction. */
export function logRun(db: Db, run: FinishedRun): void {
  db.query(
    `INSERT INTO run_log
      (inbox_id, session_key, event_ids, outcome, silence_reason, tokens_in, tokens_out, agent, cost_usd, trace_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    run.inboxId,
    run.sessionKey,
    JSON.stringify(run.events.map((event) => event.id)),
    run.outcome.type,
    outcomeNote(run.outcome),
    run.usage.inputTokens,
    run.usage.outputTokens,
    run.agent ?? null,
    roundUsd(run.usage.costUsd),
    currentTraceId() ?? null,
  );
}

/** One file for each run in DATA_DIR/transcripts, for people and the evals to read. */
export function persistTranscriptFile(
  config: Config,
  sessionKey: string,
  events: InboxEvent[],
  transcript: AgentMessage[],
  outcome: RunOutcome,
): void {
  mkdirSync(config.transcriptsDir, { recursive: true });
  const file = path.join(
    config.transcriptsDir,
    `${sessionKey.replaceAll(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80)}-${Date.now()}-${randomUUID()}.json`,
  );
  writeFileSync(
    file,
    JSON.stringify(
      {
        sessionKey,
        eventIds: events.map((e) => e.id),
        outcome,
        transcript,
        at: nowIso(),
      },
      null,
      2,
    ),
    "utf8",
  );
}
