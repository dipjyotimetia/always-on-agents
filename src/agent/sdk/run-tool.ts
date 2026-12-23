import { randomUUID } from "node:crypto";
import { wrapUntrusted } from "../../policy/untrusted.js";
import { saveAttachment } from "../../tools/attachments.js";
import { BROWSER_TOOLS, runBrowserTool, type BrowserTarget } from "../../tools/browser.js";
import { errorMessage, UntrustedError } from "../../util/errors.js";
import { stringField, type JsonObject } from "../../util/json.js";
import type { AgentDefinition } from "../custom-agents.js";
import type { RunServices } from "../run.js";
import type { SeenLinks } from "../seen-links.js";
import { executeTool, withMeaning } from "../tool-registry.js";
import { argText, type ToolContext } from "../catalog/define.js";
import type { ToolCall } from "../types.js";
import { grantKey } from "./gate.js";
import type { RuntimeToolText } from "./runtime-tools.js";

/** What the runtime's tools did that decides how the run ends. */
export type RunEffects = { deferredId?: string; notified?: string; silenceReason?: string };

export type RunToolContext = {
  tools: ToolContext & { taint: { value: boolean } };
  services: RunServices;
  agents: ReadonlyMap<string, AgentDefinition>;
  links: SeenLinks;
  /** The page and element the operator approved for a browser call; each is used once. */
  targets: Map<string, BrowserTarget>;
  effects: RunEffects;
  guard: <T>(work: () => T) => T;
  signal: AbortSignal;
};

const reply = (text: string, isError?: boolean): RuntimeToolText => ({
  content: [{ type: "text", text }],
  ...(isError === undefined ? {} : { isError }),
});

/** Run one of the runtime's own tools. As in the native engine, a result never shows a secret's value. */
export async function runRuntimeTool(ctx: RunToolContext, name: string, args: JsonObject): Promise<RuntimeToolText> {
  const result = await runUnredacted(ctx, name, args);
  const { secrets } = ctx.services;
  if (!secrets) return result;
  return { ...result, content: result.content.map((block) => ({ ...block, text: secrets.redact(block.text) })) };
}

async function runUnredacted(ctx: RunToolContext, name: string, args: JsonObject): Promise<RuntimeToolText> {
  if (BROWSER_TOOLS.has(name)) return await runBrowser(ctx, name, args);
  if (name === "read_email_attachment") return await readAttachment(ctx, args);
  const spawnAgent = name === "spawn_task" ? stringField(args, "agent") : undefined;
  if (spawnAgent && !ctx.agents.has(spawnAgent)) return reply(`unknown agent: ${spawnAgent}`, true);

  const call: ToolCall = { id: randomUUID(), name, arguments: args };
  const tools = await withMeaning(ctx.tools, call, ctx.signal);
  const result = ctx.guard(() => executeTool(tools, call));
  const { effects } = ctx;
  if (result.deferred && result.deferredId) {
    effects.deferredId = result.deferredId;
    return reply(
      `Deferred for operator approval (${result.deferredId}). Stop now; you will be resumed with the decision.`,
    );
  }
  if (name === "notify_user" && result.content === "enqueued") effects.notified = argText(args, "text");
  if (name === "offer_help" && result.ok) effects.notified = argText(args, "message");
  if (name === "record_silence" && result.ok) effects.silenceReason = result.content.replace(/^silence:/, "");
  return reply(result.content, !result.ok);
}

async function runBrowser(ctx: RunToolContext, name: string, args: JsonObject): Promise<RuntimeToolText> {
  const { taint, config, sessionKey } = ctx.tools;
  const { browser } = ctx.services;
  if (!browser) return reply("browser control is turned off", true);
  try {
    const key = grantKey(name, args);
    const target = ctx.targets.get(key);
    ctx.targets.delete(key);
    const result = await runBrowserTool(config, browser, sessionKey, name, args, target);
    ctx.links.add(result.content);
    if (result.untrusted) taint.value = true;
    return reply(result.untrusted ? wrapUntrusted(result.content) : result.content);
  } catch (error) {
    const untrusted = error instanceof UntrustedError;
    if (untrusted) taint.value = true;
    const text = errorMessage(error);
    return reply(untrusted ? wrapUntrusted(text) : text, true);
  }
}

async function readAttachment(ctx: RunToolContext, args: JsonObject): Promise<RuntimeToolText> {
  const { readAttachment: reader } = ctx.services;
  if (!reader) return reply("email is not configured", true);
  try {
    const text = await saveAttachment(ctx.tools.config, reader, args, ctx.signal);
    ctx.tools.taint.value = true;
    return reply(wrapUntrusted(text));
  } catch (error) {
    return reply(errorMessage(error), true);
  }
}
