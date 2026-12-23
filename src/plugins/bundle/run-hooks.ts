import { z } from "zod";
import type { Config } from "../../core/config.js";
import { log } from "../../ops/log.js";
import { runProcess } from "../../tools/process.js";
import { scrubbedEnv } from "../../tools/sandbox.js";
import { errorMessage } from "../../util/errors.js";
import { parseJson, problemsOf } from "../../util/json.js";
import type { HookEvent, HookHandler } from "./hooks.js";
import type { Bundle } from "./load.js";

/**
 * Runs the hooks of Agent Plugins. Each handler is a program of its own: it gets one JSON object
 * on standard input and answers with one, or with nothing. The handlers of an event run at the
 * same time. One that fails is reported and decides nothing.
 */

const HOOK_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 256_000;

/** Text a plugin adds to the conversation. */
export type HookContext = { plugin: string; text: string };
/** Why a plugin refused, or what it wants done before the agent stops. */
export type HookReason = { plugin: string; reason: string };

/** Which conversation a hook runs for. */
type HookSession = { sessionKey: string; signal?: AbortSignal | undefined };
export type HookedCall = { id: string; name: string; args: Record<string, unknown> };

type Context = { additional_context: string };
type Denial = { decision: "deny"; reason: string };
/** What a handler of each event may answer, besides nothing. */
type Answers = {
  SessionStart: Context;
  UserPromptSubmit: Context | Denial;
  PreToolUse: { decision: "allow" } | Denial;
  PostToolUse: Context;
  Stop: { decision: "continue"; reason: string };
};

const context = z.strictObject({ additional_context: z.string() });
const denial = z.strictObject({ decision: z.literal("deny"), reason: z.string() });
const ANSWERS: { [Event in HookEvent]: z.ZodType<Answers[Event]> } = {
  SessionStart: context,
  UserPromptSubmit: z.union([context, denial]),
  PreToolUse: z.union([z.strictObject({ decision: z.literal("allow") }), denial]),
  PostToolUse: context,
  Stop: z.strictObject({ decision: z.literal("continue"), reason: z.string() }),
};

type Answer<Event extends HookEvent> = { plugin: string; value: Answers[Event] };

export class BundleHooks {
  private readonly config: Config;
  private readonly bundles: readonly Bundle[];
  private readonly timeoutMs: number;
  /** The last failure of a plugin's hooks, by plugin and event. */
  private readonly failures = new Map<string, Map<HookEvent, string>>();

  constructor(config: Config, bundles: readonly Bundle[], timeoutMs = HOOK_TIMEOUT_MS) {
    this.config = config;
    this.bundles = bundles;
    this.timeoutMs = timeoutMs;
  }

  has(event: HookEvent): boolean {
    return this.bundles.some((bundle) => bundle.handlers.some((handler) => handler.event === event));
  }

  problemsOf(plugin: string): string[] {
    return [...(this.failures.get(plugin) ?? [])].map(([event, problem]) => `${event} hook: ${problem}`);
  }

  async sessionStart(session: HookSession): Promise<HookContext[]> {
    return contexts(await this.ask("SessionStart", session, {}));
  }

  /** One refusal is enough to keep the request from the model. */
  async promptSubmitted(
    session: HookSession,
    prompt: string,
  ): Promise<{ denied: HookReason[]; context: HookContext[] }> {
    const answers = await this.ask("UserPromptSubmit", session, { prompt });
    const denied = answers.flatMap(({ plugin, value }) =>
      "decision" in value ? [{ plugin, reason: value.reason }] : [],
    );
    return { denied, context: contexts(answers) };
  }

  /** Why the call must not run. An `allow` only says that this plugin has no objection. */
  async beforeTool(session: HookSession, call: HookedCall): Promise<string | undefined> {
    const answers = await this.ask("PreToolUse", session, toolInput(call));
    const denied = answers.flatMap(({ plugin, value }) =>
      value.decision === "deny" ? [`${value.reason} (${plugin} plugin)`] : [],
    );
    return denied.length > 0 ? `refused by a plugin: ${denied.join("; ")}` : undefined;
  }

  async afterTool(session: HookSession, call: HookedCall, result: unknown): Promise<HookContext[]> {
    return contexts(await this.ask("PostToolUse", session, { ...toolInput(call), tool_result: result ?? null }));
  }

  /** What is left to do, when a plugin does not want the agent to stop yet. */
  async stopping(session: HookSession, continued: boolean): Promise<HookReason[]> {
    const answers = await this.ask("Stop", session, { continuation_active: continued });
    return answers.map(({ plugin, value }) => ({ plugin, reason: value.reason }));
  }

  private async ask<Event extends HookEvent>(
    event: Event,
    session: HookSession,
    input: Record<string, unknown>,
  ): Promise<Answer<Event>[]> {
    const stdin = JSON.stringify({
      hook_event_name: event,
      session_id: session.sessionKey,
      cwd: this.config.workspaceDir,
      ...input,
    });
    const answers = await Promise.all(
      this.bundles.flatMap((bundle) =>
        bundle.handlers
          .filter((handler) => handler.event === event)
          .map(async (handler): Promise<Answer<Event>[]> => {
            const value = await this.run(event, bundle, handler, stdin, session.signal);
            return value === undefined ? [] : [{ plugin: bundle.name, value }];
          }),
      ),
    );
    return answers.flat();
  }

  private async run<Event extends HookEvent>(
    event: Event,
    bundle: Bundle,
    { command, args }: HookHandler,
    input: string,
    signal: AbortSignal | undefined,
  ): Promise<Answer<Event>["value"] | undefined> {
    try {
      const done = await runProcess(command, args, {
        cwd: bundle.root,
        // Not the workspace as HOME, as for the agent's own commands: this program runs outside the
        // sandbox, and the agent must not be able to leave settings for it.
        env: scrubbedEnv(this.config, { HOME: bundle.data, PLUGIN_ROOT: bundle.root, PLUGIN_DATA: bundle.data }),
        timeoutMs: this.timeoutMs,
        outputLimit: MAX_OUTPUT_BYTES,
        sandboxed: false,
        input,
        signal,
      });
      signal?.throwIfAborted();
      if (done.timedOut) throw new Error(`it did not finish within ${this.timeoutMs / 1000} seconds`);
      if (done.exitCode !== 0)
        throw new Error(`it ended with ${done.exitCode ?? done.signal ?? "no code"}: ${done.stderr.trim()}`);
      if (done.truncated) throw new Error(`it wrote more than ${MAX_OUTPUT_BYTES} bytes`);
      const value = done.stdout.trim() === "" ? undefined : answerOf(event, done.stdout);
      this.failures.get(bundle.name)?.delete(event);
      return value;
    } catch (error) {
      signal?.throwIfAborted();
      this.failed(bundle.name, event, errorMessage(error).slice(0, 300));
      return undefined;
    }
  }

  private failed(plugin: string, event: HookEvent, problem: string): void {
    const known = this.failures.get(plugin) ?? new Map<HookEvent, string>();
    known.set(event, problem);
    this.failures.set(plugin, known);
    log.warn("plugin.hook_failed", { plugin, event, error: problem });
  }
}

function answerOf<Event extends HookEvent>(event: Event, output: string): Answer<Event>["value"] {
  const parsed = ANSWERS[event].safeParse(parseJson(output));
  if (!parsed.success) throw new Error(`its answer does not fit ${event}: ${problemsOf(parsed.error)}`);
  return parsed.data;
}

function contexts(answers: readonly { plugin: string; value: object }[]): HookContext[] {
  return answers.flatMap(({ plugin, value }) =>
    "additional_context" in value && typeof value.additional_context === "string" && value.additional_context.trim()
      ? [{ plugin, text: value.additional_context }]
      : [],
  );
}

function toolInput({ id, name, args }: HookedCall): Record<string, unknown> {
  return { tool_use_id: id, tool_name: name, tool_input: args };
}
