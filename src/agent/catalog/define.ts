import type { Config } from "../../core/config.js";
import type { Db } from "../../core/db.js";
import type { MemoryProvenance } from "../../memory/store.js";
import type { Meaning } from "../../memory/notes.js";
import type { PluginHost } from "../../plugins/host.js";
import type { SecretBroker } from "../../secrets/broker.js";
import type { NoteMeanings } from "../../tools/embeddings.js";
import { textOf } from "../../util/json.js";
import type { AgentMessage, ToolCall, ToolDef, ToolInputSchema, ToolResult } from "../types.js";

export interface ToolContext {
  db: Db;
  config: Config;
  inboxId: string;
  sessionKey: string;
  /** Secrets from DATA_DIR/secrets.json (1Password or env); values never reach the model. */
  secrets?: SecretBroker;
  /** Plugins from plugins.json, for the tools, skills and hooks they add. */
  plugins?: PluginHost | undefined;
  /** Search by meaning in the notes, when an embeddings service is set. */
  meanings?: NoteMeanings | undefined;
  /** What this call's query means; asked for before the call, which cannot wait. */
  meaning?: Meaning;
  /** Shared by a run and its subagents; set once untrusted content enters the context. */
  taint?: { value: boolean };
  /** The version of each memory file this run has seen or written, so that it does not write over what it has not. */
  memoryRead?: Map<string, string>;
  /** Ids of the events this run handles; keeps spawn_task ids stable across retries. */
  eventIds?: number[];
  /**
   * The run's conversation so far, with only complete tool exchanges, for
   * spawn_task with fork. Set by the native engine only.
   */
  forkSnapshot?: () => AgentMessage[];
}

export function provenanceOf(ctx: ToolContext): MemoryProvenance {
  return ctx.taint?.value ? "inferred_untrusted" : "agent";
}

export const idempotencyKey = {
  type: "string",
  description: "Optional key so a retried call returns the stored result.",
};

function objectSchema(properties: Record<string, unknown>, required?: readonly string[]): ToolInputSchema {
  return {
    type: "object",
    properties: { ...properties, idempotencyKey },
    ...(required ? { required: [...required] } : {}),
    additionalProperties: false,
  };
}

interface ToolHandler {
  readonly def: ToolDef;
  execute(ctx: ToolContext, call: ToolCall): ToolResult;
}

export function defineTool<const Name extends string>(
  name: Name,
  description: string,
  properties: Record<string, unknown>,
  required: readonly string[] | undefined,
  execute: ToolHandler["execute"],
): ToolHandler & { readonly name: Name } {
  return {
    name,
    def: { name, description, inputSchema: objectSchema(properties, required) },
    execute,
  };
}

export function defineSchema<const Name extends string>(
  name: Name,
  description: string,
  properties: Record<string, unknown>,
  required?: readonly string[],
): { readonly name: Name; readonly def: ToolDef } {
  return {
    name,
    def: { name, description, inputSchema: objectSchema(properties, required) },
  };
}

export type CatalogEntry = { readonly def: ToolDef; execute?: ToolHandler["execute"] };

/** A tool argument as text, or the fallback when it is missing or null. */
export function argText(args: Record<string, unknown>, key: string, fallback = ""): string {
  return textOf(args[key] ?? fallback);
}

export function ok(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: true, content };
}

export function fail(toolCallId: string, content: string): ToolResult {
  return { toolCallId, ok: false, content };
}
