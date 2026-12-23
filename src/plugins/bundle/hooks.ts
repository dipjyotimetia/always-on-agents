import { z } from "zod";
import { errorMessage } from "../../util/errors.js";
import { isRecord, problemsOf } from "../../util/json.js";
import { commandPath, expandFolders, extensionsSchema, readObject, schemaUrl, type PluginFolders } from "./manifest.js";

/** hooks.json of an Agent Plugin: the programs to run at five moments of a session. */

const HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop"] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

export type HookHandler = { event: HookEvent; command: string; args: string[] };

const handlerSchema = z.strictObject({
  command: z.string(),
  args: z.array(z.string()).optional(),
  extensions: extensionsSchema.optional(),
});

export function readHooks(folders: PluginFolders): { handlers: HookHandler[]; problems: string[] } {
  const handlers: HookHandler[] = [];
  const problems: string[] = [];
  const { $schema, hooks, ...others } = readObject(folders.root, "hooks.json");
  if ($schema !== schemaUrl("hooks")) throw new Error("hooks.json: $schema is not the one that goes with plugin.json");
  const unknown = Object.keys(others);
  if (unknown.length > 0) throw new Error(`hooks.json: ${unknown.join(", ")} is not a known field`);
  if (!isRecord(hooks)) throw new Error("hooks.json needs a hooks object");
  for (const [name, list] of Object.entries(hooks)) {
    const event = HOOK_EVENTS.find((item) => item === name);
    if (!event) problems.push(`hook ${name}: there is no such event`);
    else if (!Array.isArray(list) || list.length === 0) problems.push(`hook ${name}: it needs a list of handlers`);
    else {
      for (const [index, entry] of list.entries()) {
        try {
          handlers.push(handlerOf(event, entry, folders));
        } catch (error) {
          problems.push(`hook ${name}, handler ${index + 1}: ${errorMessage(error)}`);
        }
      }
    }
  }
  return { handlers, problems };
}

function handlerOf(event: HookEvent, entry: unknown, folders: PluginFolders): HookHandler {
  const parsed = handlerSchema.safeParse(entry);
  if (!parsed.success) throw new Error(problemsOf(parsed.error));
  return {
    event,
    command: commandPath(folders.root, parsed.data.command),
    args: (parsed.data.args ?? []).map((arg) => expandFolders(arg, folders)),
  };
}
