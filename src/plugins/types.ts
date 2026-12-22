/**
 * The plugin interface. A plugin watches or talks to one outside service: it can
 * check something on a schedule, keep a connection open, give the agent tools and
 * deliver approved messages. Built-in plugins are listed in builtin/index.ts; the
 * operator's own are files in DATA_DIR/plugins. Both are turned on in
 * DATA_DIR/plugins.json (see host.ts).
 *
 * What a plugin reports is always untrusted: its events and tool results mark the
 * session, and it cannot speak as the operator or decide an approval. Its code is
 * trusted, though: it runs inside the runtime's own process.
 *
 * This file imports nothing, so a plugin's author can copy it next to the plugin, and
 * nothing internal is part of the interface.
 */
export const PLUGIN_API_VERSION = 1;

export interface Plugin<Settings = unknown> {
  readonly apiVersion: typeof PLUGIN_API_VERSION;
  /** Lowercase letters, digits and hyphens; also its key in plugins.json. */
  readonly name: string;
  readonly description: string;
  /** What the agent should do with this plugin's events, unless plugins.json says otherwise. */
  readonly instruction?: string;
  /** Checks the `settings` object from plugins.json. Any zod schema fits. Throws on a mistake. */
  readonly settings: { parse(value: unknown): Settings };
  /** Build the plugin's parts. Do not reach the network here. */
  setup(context: PluginContext<Settings>): PluginParts;
}

/** What the runtime gives a plugin. */
export interface PluginContext<Settings = unknown> {
  readonly settings: Settings;
  /** Small JSON values kept in the database, visible to this plugin only. */
  readonly state: PluginState;
  /**
   * Queue something new for the agent. The same id is only ever queued once.
   * Events with the same topic share a conversation. Returns false for a repeat.
   */
  emit(event: PluginEvent): boolean;
  /** Commit state and events together, so a crash neither loses nor repeats any. Async work is refused. */
  transaction<T>(work: () => T): T;
  /** Tell the operator directly, without a model run. The same key is only ever sent once. */
  notify(text: string, key: string): void;
  /**
   * The value of an op://, env: or vault: reference. It is redacted from everything the
   * model reads. Values are kept for an hour; `fresh` reads it again, for a rejected key.
   */
  secret(ref: string, options?: { fresh?: boolean }): Promise<string>;
  /** Write a line to the service log. Values read with secret() are taken out. */
  log(message: string, fields?: Record<string, unknown>): void;
}

export interface PluginState {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): void;
}

export type PluginEvent = {
  id: string;
  topic: string;
  /** One line for lists in the control UI. */
  title: string;
  /** What the agent reads. At most MAX_EVENT_CHARS as JSON. */
  data: Record<string, unknown>;
};

/** Longer events would be cut off in the prompt, so they are refused. */
export const MAX_EVENT_CHARS = 16_000;

export interface PluginParts {
  /** Check for something new, on a schedule. Throw when it fails, which includes taking over 5 minutes: it is retried with growing delays. */
  readonly poll?: { readonly everySeconds: number; run(signal: AbortSignal): Promise<void> };
  /** Keep a connection open until the signal aborts. Restarted with growing delays when it ends early. */
  start?(signal: AbortSignal): Promise<void>;
  /** Tools for the agent, offered as plugin_<plugin>__<tool>. */
  readonly tools?: readonly PluginTool[];
  /**
   * Deliver approved external messages this plugin accepts, by their recipients. A failed delivery
   * is retried only when the error has `notSent: true`, because otherwise the message may have gone out.
   */
  readonly outbound?: {
    accepts(message: PluginMessage): boolean;
    deliver(message: PluginMessage, signal: AbortSignal): Promise<void> | void;
  };
  /** Short facts for the control UI, such as today's usage. Never secrets. */
  status?(): PluginFact[];
}

/** A message to someone else, as the operator approved it. */
export type PluginMessage = {
  /** Recipients in the form the agent wrote them; at least one. */
  to: readonly string[];
  cc: readonly string[];
  /** Empty when the agent gave none. */
  subject: string;
  body: string;
  /** Id of the message this one answers. */
  inReplyTo?: string;
  /** The same for every attempt at one message, for a service that refuses repeats. */
  idempotencyKey: string;
};

export type PluginFact = { label: string; value: string; problem?: boolean };

export interface PluginTool {
  /** Lowercase letters, digits and underscores. */
  readonly name: string;
  readonly description: string;
  /** JSON schema of the arguments. */
  readonly input: { type: "object"; properties: Record<string, unknown>; required?: string[]; [key: string]: unknown };
  /** True when it only reads. Other tools wait for approval unless the policy allows them. */
  readonly readOnly: boolean;
  run(args: Record<string, unknown>, signal: AbortSignal): Promise<string>;
}

/**
 * Thrown by a poll that should not be tried again before a given time, such as a rate
 * limit. Any error with a numeric `retryAt` counts, so a plugin file needs no import.
 */
export class RetryLater extends Error {
  readonly retryAt: number;

  constructor(message: string, retryAt: number) {
    super(message);
    this.name = "RetryLater";
    this.retryAt = retryAt;
  }
}

/** Types a plugin object; it returns the plugin unchanged. */
export function definePlugin<Settings>(plugin: Plugin<Settings>): Plugin<Settings> {
  return plugin;
}
