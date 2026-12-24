import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { Config } from "../../core/config.js";
import type { LiveRun } from "../../ops/live.js";
import type { SpanHandle } from "../../ops/telemetry/spans.js";
import { errorMessage } from "../../util/errors.js";
import { addUsage as addToRun, noUsage } from "../run.js";
import type { ModelUsage, ToolCall } from "../types.js";
import { reportSdkProgress, SdkTrace } from "./trace.js";
import { addUsage, NOTHING, replyUsage, resultUsage, type Usage } from "./usage.js";

/** What the SDK says when the transcript of the session to resume is gone. */
const NO_TRANSCRIPT = /No conversation found with session ID/;

/** The SDK's side of a session as it was saved: its session id, and what its running totals held then. */
export type SavedSession = { id: string | null; total: Usage };

export type QueryImpl = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage>;

type ConversationOptions = {
  config: Config;
  query: QueryImpl;
  /** The custom agent this run works as. */
  agent: string;
  model: string;
  /** What to ask when the SDK resumes its own transcript, and when it has to be told the earlier conversation. */
  prompt: string;
  retold: string;
  saved: SavedSession;
  /** Start a new SDK session although one was saved. */
  fresh: boolean;
  /** Options for one query. Called for each, because an MCP server stays bound to the query it was first given to. */
  options: () => Options;
  signal: AbortSignal;
  /** Whether a call is waiting for the operator. The SDK then stops on purpose, which is no error. */
  isDeferred: () => boolean;
  onUsage: ((usage: ModelUsage) => void) | undefined;
  liveRun: LiveRun | undefined;
  runSpan: SpanHandle | undefined;
};

/**
 * One run of the SDK's query(): it follows the message stream, bills what the stream reports, and
 * starts over once when the transcript to resume is gone.
 */
export class SdkConversation {
  /** What this run used. */
  readonly usage = noUsage();
  finalText = "";
  /** Why the run failed, if it did. */
  error: string | undefined;
  /** Why the last call to Claude failed, such as rate_limit for a used-up plan. The SDK's own error is only the text. */
  apiFailure: string | undefined;
  /** The model replied, so the SDK has a transcript to resume. */
  answered = false;
  private saved: SavedSession;
  private resume: string | undefined;
  /** What the SDK's running totals hold that has been charged, by earlier runs and by this one. */
  private charged: Usage;
  private sessionId: string | undefined;
  /** Usage of each reply since the last result, by message id: all there is to bill when the run is cut off before the next one. */
  private readonly replies = new Map<string, ModelUsage>();
  private readonly liveCalls = new Map<string, ToolCall>();
  private readonly trace: SdkTrace;
  private readonly opts: ConversationOptions;

  constructor(opts: ConversationOptions) {
    this.opts = opts;
    this.saved = opts.saved;
    this.resume = opts.fresh ? undefined : (opts.saved.id ?? undefined);
    this.charged = this.resume === undefined ? NOTHING : opts.saved.total;
    this.trace = new SdkTrace(opts.agent, opts.config);
  }

  /** Follow the query to its end. Throws what the SDK threw, once everything it used is billed. */
  async run(): Promise<void> {
    try {
      try {
        await this.follow();
      } catch (error) {
        if (!this.lostTranscript(error)) throw error;
        // sdk-home was lost, for example in a restore: go on in a new SDK session rather than fail for good.
        this.resume = undefined;
        this.saved = { id: null, total: NOTHING };
        this.charged = NOTHING;
        this.sessionId = undefined;
        await this.follow();
      }
    } finally {
      this.trace.close();
      this.chargeCutOff();
    }
  }

  /** The SDK session as the next run must find it. */
  state(): SavedSession {
    return this.answered ? { id: this.sessionId ?? this.saved.id, total: this.charged } : this.saved;
  }

  /** The totals to save for a run that was stopped, when it added to a session that lives on. */
  chargedOnAbort(): Usage | undefined {
    return this.resume !== undefined && this.charged !== this.saved.total ? this.charged : undefined;
  }

  private lostTranscript(error: unknown): boolean {
    return (
      this.resume !== undefined &&
      !this.answered &&
      !this.opts.signal.aborted &&
      NO_TRANSCRIPT.test(errorMessage(error))
    );
  }

  private async follow(): Promise<void> {
    const { resume, opts } = this;
    const stream = opts.query({
      prompt: resume === undefined ? opts.retold : opts.prompt,
      options: { ...opts.options(), ...(resume === undefined ? {} : { resume }) },
    });
    for await (const message of stream) this.observe(message);
  }

  private observe(message: SDKMessage): void {
    if (message.type === "result" && message.subtype !== "success" && !this.answered) {
      const lost = message.errors?.find((item) => NO_TRANSCRIPT.test(item));
      if (lost !== undefined) throw new Error(lost);
    }
    if ("session_id" in message && typeof message.session_id === "string") this.sessionId = message.session_id;
    if (this.opts.liveRun) reportSdkProgress(this.opts.liveRun, message, this.liveCalls);
    this.trace.observe(message);
    if (message.type === "assistant") this.onReply(message);
    if (message.type === "result") this.onResult(message);
  }

  private onReply(message: Extract<SDKMessage, { type: "assistant" }>): void {
    this.answered = true;
    if (message.parent_tool_use_id === null) this.apiFailure = message.error;
    const reply = replyUsage(this.opts.config, message.message);
    const { outputTokens = 0 } = this.replies.get(message.message.id) ?? {};
    if (reply.outputTokens >= outputTokens) this.replies.set(message.message.id, reply);
  }

  private onResult(message: Extract<SDKMessage, { type: "result" }>): void {
    const { config, model, isDeferred, runSpan } = this.opts;
    const { usage, restarted } = resultUsage(config, model, message, this.charged);
    // After a crash the SDK may report zeros. Then the replies are what is left to bill.
    if (message.subtype === "success" || usage.inputTokens + usage.outputTokens > 0) {
      if (restarted) this.charged = NOTHING;
      this.charge(usage);
      this.replies.clear();
    }
    if (message.subtype === "success") {
      this.answered = true;
      // A refused call also ends in "success", with the refusal as its text.
      if (!message.is_error) this.finalText = message.result;
      else if (!isDeferred()) this.error = message.result;
    } else if (!isDeferred()) this.error = [message.subtype, ...(message.errors ?? [])].join(": ");
    runSpan?.set({ "nightporter.turns": message.num_turns, "nightporter.sdk.total_cost_usd": message.total_cost_usd });
  }

  private charge(turn: ModelUsage): void {
    addToRun(this.usage, turn);
    this.charged = addUsage(this.charged, turn);
    this.opts.onUsage?.(turn);
    this.opts.liveRun?.turn(turn);
  }

  /** A cut-off run is billed from its replies. The SDK's next total counts them too, so they count as charged. */
  private chargeCutOff(): void {
    for (const reply of this.replies.values()) this.charge(reply);
    this.replies.clear();
  }
}
