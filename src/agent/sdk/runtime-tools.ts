import { createSdkMcpServer, tool, type McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { BUFFER_KINDS, BUFFER_SOURCES } from "../../memory/buffer.js";
import { GOAL_STATUSES } from "../../memory/goals.js";
import { recordOrEmpty, type JsonObject } from "../../util/json.js";
import { NOT_IN_TASKS, PARENT_ONLY } from "../tool-sets.js";

/** One of the runtime's own tools as the SDK offers it to the model, in its `runtime` MCP server. */
type RuntimeTool = {
  name: string;
  description: string;
  shape: z.ZodRawShape;
  /** The arguments the runtime's tool takes, where they differ from what the model is asked for. */
  toArgs?: (input: JsonObject) => JsonObject;
};

/**
 * What the prompt asks for in every run. The SDK would hold these back too until the model looks them up, which
 * costs a run that only stays quiet another call to the model.
 */
const ALWAYS_LOADED: ReadonlySet<string> = new Set([
  "notify_user",
  "record_silence",
  "write_memory",
  "buffer_note",
  "search_memory",
  "search_sessions",
]);

const REQUEST_APPROVAL: RuntimeTool = {
  name: "request_approval",
  description:
    "Send an external message (email) after operator approval. The stored arguments are sent as written; stop after calling this.",
  shape: {
    args: z.object({
      to: z.union([z.string(), z.array(z.string())]),
      subject: z.string(),
      body: z.string(),
      cc: z.union([z.string(), z.array(z.string())]).optional(),
      inReplyTo: z.string().optional(),
    }),
    reason: z.string(),
  },
  toArgs: ({ args, reason }) => ({ action: "send_external", args, reason }),
};

const CORE: readonly RuntimeTool[] = [
  {
    name: "notify_user",
    description:
      "Send the operator a message through the outbox. Do the work first and then report it; never end on a message that says you are about to do something.",
    shape: { text: z.string() },
  },
  {
    name: "record_silence",
    description: "Choose not to message the operator; record why.",
    shape: { reason: z.string() },
  },
  {
    name: "set_followup",
    description: "Wake this session again later.",
    shape: { inSeconds: z.number(), note: z.string() },
  },
  { name: "read_memory", description: "Read a memory file.", shape: { path: z.string() } },
  {
    name: "read_skill",
    description:
      "Load the full instructions of an installed skill, or one of the files it refers to by its path as file.",
    shape: { name: z.string(), file: z.string().optional() },
  },
  {
    name: "write_memory",
    description:
      "Write an agent memory note, replacing the file: read a note that exists first, and keep what still holds. Start it with a # title and one line that says what it covers. notes/profile.md holds what you know about the operator and is part of every prompt.",
    shape: { path: z.string(), content: z.string() },
  },
  {
    name: "search_sessions",
    description:
      "Full-text search over past sessions. Each match has an id; pass it as around to read that part of the conversation.",
    shape: { query: z.string().optional(), around: z.number().optional() },
  },
  {
    name: "search_memory",
    description: "Search your own notes by word. Use it before you say you do not know something about the operator.",
    shape: { query: z.string() },
  },
  { name: "wallet_balance", description: "Read the spend wallet. You cannot add credits.", shape: {} },
  {
    name: "mark_progress_complete",
    description: "Mark a progress file complete after the verifier passes.",
    shape: { path: z.string() },
  },
  {
    name: "spawn_task",
    description: "Start a durable background task in its own session.",
    shape: {
      goal: z.string(),
      agent: z.string().optional(),
      context: z.string().optional(),
    },
  },
  {
    name: "list_tasks",
    description: "List the background tasks this session started, with their state. Open tasks come first.",
    shape: {},
  },
  {
    name: "cancel_task",
    description: "Stop a background task this session started, and any it started itself. No report comes back.",
    shape: { task_id: z.string() },
  },
  {
    name: "propose_skill",
    description: "Propose a SKILL.md, new or a better version of an installed one, for operator review.",
    shape: { name: z.string(), content: z.string() },
  },
  {
    name: "set_goal",
    description:
      "Create or update a long-horizon goal. The heartbeat advances active goals; recurring work is a routine, not a goal. Creating needs outcome and done_when. Mark completed only when done_when is verifiably met.",
    shape: {
      slug: z.string(),
      outcome: z.string().optional(),
      done_when: z.string().optional(),
      state: z.string().optional(),
      next_step: z.string().optional(),
      status: z.enum(GOAL_STATUSES).optional(),
    },
  },
  {
    name: "save_routine",
    description:
      "Propose a routine: an instruction that runs again and again, on a schedule (seconds, cron:EXPR or @daily) or on_event. The operator always decides. An existing routine with the same name is replaced. Record the request itself with buffer_note first.",
    shape: {
      name: z.string(),
      instruction: z.string(),
      schedule: z.string().optional(),
      on_event: z
        .object({
          source: z.string().describe("email, plugin, or the source a webhook sends"),
          where: z
            .array(z.object({ field: z.string(), op: z.enum(["equals", "contains"]).optional(), value: z.string() }))
            .optional(),
          maxPerHour: z.number().optional(),
        })
        .optional(),
      agent: z.string().optional(),
      skill: z.string().optional(),
    },
  },
  {
    name: "pause_routine",
    description:
      "Pause one of the operator's routines, as soon as they want its work or messages to stop. Only the operator can resume it.",
    shape: { name: z.string() },
  },
  { name: "list_routines", description: "List the operator's routines and when each runs.", shape: {} },
  {
    name: "list_goals",
    description: "List goals; active ones in full.",
    shape: { status: z.enum(GOAL_STATUSES).optional() },
  },
  {
    name: "offer_help",
    description:
      "The only way to send an unsolicited suggestion. The runtime enforces an outreach budget; when it refuses, stay quiet.",
    shape: {
      topic: z.string(),
      message: z.string(),
    },
  },
  {
    name: "resolve_offer",
    description: "Record the operator's answer to an offer.",
    shape: {
      topic: z.string(),
      outcome: z.enum(["accepted", "declined"]),
    },
  },
  {
    name: "buffer_note",
    description: "Append one durable fact to the dreaming buffer for the dream routine to merge into notes.",
    shape: {
      text: z.string(),
      kind: z.enum(BUFFER_KINDS),
      source: z.enum(BUFFER_SOURCES),
    },
  },
  {
    name: "drop_buffer_notes",
    description: "Remove dreaming-buffer notes by id after merging them into a topic note.",
    shape: {
      ids: z.array(z.string()),
    },
  },
];

const BROWSER: readonly RuntimeTool[] = [
  {
    name: "browser_navigate",
    description:
      "Open a URL in this session's Chromium tab (persistent profile). Returns the page as an outline with element refs. Untrusted. Prefer opening a link's /url over clicking it.",
    shape: { url: z.string() },
  },
  {
    name: "browser_snapshot",
    description:
      "Re-read the whole page, frames included: an outline with element refs (e12, f1e3). offset reads on in a long page.",
    shape: { offset: z.number().optional() },
  },
  {
    name: "browser_click",
    description: "Click an element by ref; a new tab becomes active. accept_dialog answers a confirmation with OK.",
    shape: { ref: z.string(), accept_dialog: z.boolean().optional() },
  },
  {
    name: "browser_type",
    description: "Fill a field by ref; submit presses Enter.",
    shape: { ref: z.string(), text: z.string(), submit: z.boolean().optional() },
  },
  {
    name: "browser_select",
    description: "Choose dropdown options by label.",
    shape: { ref: z.string(), values: z.array(z.string()) },
  },
  { name: "browser_press", description: "Press a key such as Enter or Control+F.", shape: { key: z.string() } },
  { name: "browser_hover", description: "Move the pointer over an element.", shape: { ref: z.string() } },
  {
    name: "browser_scroll",
    description: "Scroll the page, or an element into view.",
    shape: { direction: z.enum(["down", "up"]).optional(), ref: z.string().optional() },
  },
  {
    name: "browser_wait",
    description: "Wait for text to appear, or for up to 30 seconds.",
    shape: { text: z.string().optional(), seconds: z.number().optional() },
  },
  {
    name: "browser_tabs",
    description: "List, switch or close this session's tabs.",
    shape: { action: z.enum(["list", "switch", "close"]).optional(), index: z.number().optional() },
  },
  { name: "browser_back", description: "Go back one page.", shape: {} },
  {
    name: "browser_screenshot",
    description: "Save a PNG of the tab to the workspace.",
    shape: { full_page: z.boolean().optional() },
  },
  {
    name: "browser_handover",
    description:
      "Ask the operator to do a step in this tab that you cannot: a CAPTCHA, a sign-in prompt on their phone, a code only they have. They do it from the control UI; you are resumed with the page as they left it.",
    shape: { reason: z.string() },
  },
  { name: "browser_close", description: "Close this session's tabs.", shape: {} },
];

const READ_EMAIL_ATTACHMENT: RuntimeTool = {
  name: "read_email_attachment",
  description: "Save an attachment of a received email to the workspace and return its text. Untrusted.",
  shape: {
    message_id: z.string(),
    attachment_id: z.string(),
    offset: z.number().optional(),
  },
};

export type RuntimeToolText = { content: { type: "text"; text: string }[]; isError?: boolean };

/** What this run may use of the runtime's own tools. */
export type RuntimeToolset = {
  /** What a subagent may have of them. */
  forSubagents: string[];
  /** One per query: a server stays bound to the query it was first given to. */
  server: () => McpServerConfig;
};

export function runtimeToolset(
  has: { task: boolean; browser: boolean; attachments: boolean },
  run: (name: string, args: JsonObject) => Promise<RuntimeToolText>,
): RuntimeToolset {
  const offered = [
    ...CORE,
    REQUEST_APPROVAL,
    ...(has.browser ? BROWSER : []),
    ...(has.attachments ? [READ_EMAIL_ATTACHMENT] : []),
  ].filter((item) => !(has.task && (item === REQUEST_APPROVAL || NOT_IN_TASKS.has(item.name))));
  const tools = offered.map(({ name, description, shape, toArgs }) =>
    tool(
      name,
      description,
      shape,
      (input) => {
        const args = recordOrEmpty(input);
        return run(name, toArgs ? toArgs(args) : args);
      },
      { alwaysLoad: ALWAYS_LOADED.has(name) },
    ),
  );
  return {
    forSubagents: offered.map((item) => item.name).filter((name) => !PARENT_ONLY.has(name)),
    server: () => createSdkMcpServer({ name: "runtime", version: "0.2.0", tools }),
  };
}
