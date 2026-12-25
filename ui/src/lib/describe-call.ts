import { showHidden } from "../../../src/http/ui/text.js";
import { isRecord, str } from "./guards.js";

/** Turns a tool call that waits for approval into words an operator can judge at a glance. Pure. */

export type CallSummary = {
  title: string;
  facts: { term: string; value: string }[];
  /** The part to read before deciding: a command, a message or file content. */
  body?: { text: string; code: boolean };
  /** More to read in full, each under its own label: what an edit replaces, or each of several edits. */
  parts?: { label: string; text: string }[];
};

const MAX_FACT = 160;

function parse(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  if (typeof value !== "string") return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

const words = (name: string) => name.replaceAll("_", " ").trim();
/** Empty when an item is not text, so that the caller shows the argument as it is. */
const list = (value: unknown): string =>
  Array.isArray(value)
    ? value.every((item) => typeof item === "string")
      ? value.join(", ")
      : ""
    : typeof value === "string"
      ? value
      : "";
const shown = (value: unknown): string =>
  typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value);

/**
 * The arguments not in `used`: short ones as facts, the longest text as the
 * body unless the caller has one. Every argument shows up, if only cut short,
 * so a card cannot hide what it is asking for.
 */
function rest(
  args: Record<string, unknown>,
  used: readonly string[] = [],
  body?: CallSummary["body"],
): Pick<CallSummary, "facts" | "body"> {
  const entries = Object.entries(args)
    .filter(([key, value]) => !used.includes(key) && value !== undefined && value !== null)
    .map(([key, value]) => ({ key, text: shown(value) || "(empty)", code: typeof value !== "string" }));
  const long = entries
    .filter(({ text }) => text.length > MAX_FACT || text.includes("\n"))
    .sort((a, b) => b.text.length - a.text.length);
  const main = body ? undefined : long[0];
  const facts = entries
    .filter((entry) => entry !== main)
    .map(({ key, text }) => ({
      term: words(key),
      value: text.length > MAX_FACT ? `${text.slice(0, MAX_FACT)}…` : text,
    }));
  const shownBody = body ?? (main ? { text: main.text, code: main.code } : undefined);
  return { facts, ...(shownBody ? { body: shownBody } : {}) };
}

/** The argument `key` as the body. An empty one is a fact instead, since it may be the point: it clears a file. */
function read(
  args: Record<string, unknown>,
  key: string,
  code: boolean,
  used: readonly string[] = [],
): Pick<CallSummary, "facts" | "body"> {
  const text = shown(args[key]);
  return text ? rest(args, [...used, key], { text, code }) : rest(args, used);
}

/** An edit: the new text is what will be in the file, so it is the body; the old text only says where. */
function edit(args: Record<string, unknown>, pathKey: string): Omit<CallSummary, "title"> {
  const oldKey = "old_text" in args ? "old_text" : "old_string";
  const old = str(args, oldKey);
  const summary = read(args, "new_text" in args ? "new_text" : "new_string", true, [pathKey, ...(old ? [oldKey] : [])]);
  return { ...summary, ...(old ? { parts: [{ label: "Replaces", text: old }] } : {}) };
}

/** Several edits in one call, each with the text it puts in and the text it replaces. */
function edits(items: readonly unknown[]): NonNullable<CallSummary["parts"]> {
  return items.flatMap((item, index) => {
    const label = `Edit ${index + 1} of ${items.length}`;
    if (!isRecord(item)) return [{ label, text: shown(item) || "(empty)" }];
    const { old_string: old, new_string: text, ...others } = item;
    const notes = rest(others)
      .facts.map((fact) => `, ${fact.term}: ${fact.value}`)
      .join("");
    return [
      { label: `${label}${notes}`, text: shown(text) || "(empty)" },
      { label: `${label} replaces`, text: shown(old) || "(empty)" },
    ];
  });
}

/**
 * What a call does, with nothing in it hidden or reordered by the characters it is written in.
 * `servers` names MCP servers by id; a call through one stores only the id.
 */
export function describeCall(
  toolName: string,
  rawArgs: unknown,
  servers: ReadonlyMap<string, string> = new Map(),
): CallSummary {
  const { title, facts, body, parts } = summarize(toolName, rawArgs, servers);
  return {
    title: showHidden(title),
    facts: facts.map((fact) => ({ term: showHidden(fact.term), value: showHidden(fact.value) })),
    ...(body ? { body: { ...body, text: showHidden(body.text) } } : {}),
    ...(parts ? { parts: parts.map((part) => ({ label: showHidden(part.label), text: showHidden(part.text) })) } : {}),
  };
}

type Args = Record<string, unknown>;

/** The words for one kind of call, or undefined when its arguments are not what the tool takes. */
type Describe = (args: Args, name: string, servers: ReadonlyMap<string, string>) => CallSummary | undefined;

const pathKeyOf = (args: Args) => (str(args, "path") === undefined ? "file_path" : "path");

const describeWrite: Describe = (args) => {
  const pathKey = pathKeyOf(args);
  const path = str(args, pathKey);
  return path ? { title: `Write ${path}`, ...read(args, "content", true, [pathKey]) } : undefined;
};

const describeEdit: Describe = (args) => {
  const pathKey = pathKeyOf(args);
  const path = str(args, pathKey);
  return path ? { title: `Edit ${path}`, ...edit(args, pathKey) } : undefined;
};

const describeMultiEdit: Describe = (args, ...others) => {
  const pathKey = pathKeyOf(args);
  const path = str(args, pathKey);
  if (!path || !Array.isArray(args["edits"])) return describeEdit(args, ...others);
  return { title: `Edit ${path}`, ...rest(args, [pathKey, "edits"]), parts: edits(args["edits"]) };
};

const describeMessage: Describe = (args) => {
  const to = list(args["to"]);
  const cc = list(args["cc"]);
  const others = read(args, "body", false, [...(to ? ["to"] : []), ...(cc ? ["cc"] : [])]);
  return {
    title: `Send a message to ${to || "someone outside"}`,
    ...others,
    facts: [...(cc ? [{ term: "cc", value: cc }] : []), ...others.facts],
  };
};

const describeMcpTool: Describe = (args, _name, servers) => {
  const prepared = parse(args["prepared"]);
  const params = parse(prepared["params"]);
  const server = servers.get(str(args, "serverId") ?? "") ?? "an MCP server";
  const { arguments: inner, name: _tool, ...outer } = params;
  return { title: `Use ${str(prepared, "label") ?? "a tool"} on ${server}`, ...rest({ ...outer, ...parse(inner) }) };
};

const describeSignIn: Describe = (args, ...others) => {
  const page = str(args, "page");
  if (!page) return describeBrowser(args, ...others);
  const fields = Array.isArray(args["fields"]) ? args["fields"].map((field) => str(parse(field), "secret") ?? "?") : [];
  const elements = Array.isArray(args["elements"]) ? args["elements"].map(String) : [];
  return {
    title: `Sign in with ${fields.join(", ")}`,
    facts: [
      { term: "page", value: page },
      ...fields.map((secret, at) => ({ term: secret, value: `into ${elements[at] ?? "an unknown field"}` })),
      ...(args["submit"] === true ? [{ term: "then", value: "press Enter" }] : []),
      ...rest(args, ["page", "fields", "elements", "submit"]).facts,
    ],
  };
};

const describeBrowser: Describe = (args, name) => {
  const page = str(args, "page");
  if (!page) return undefined;
  const action = words(name.slice("browser_".length));
  const element = str(args, "element");
  // The page comes first, in full: the element's name is the page's own claim.
  const others = rest(args, ["page", ...(element ? ["element", "ref"] : [])]);
  return {
    title: `${action.charAt(0).toUpperCase()}${action.slice(1)}${element ? ` ${element}` : " in the browser"}`,
    ...others,
    facts: [{ term: "page", value: page }, ...others.facts],
  };
};

/** When a routine starts by itself, as facts. */
function startsOn(event: Args, source: string): CallSummary["facts"] {
  const where = Array.isArray(event["where"]) ? event["where"].map(parse) : [];
  return [
    { term: "starts on", value: `each ${source} event` },
    ...where.map((condition) => ({
      term: "only when",
      value: `${str(condition, "field") ?? "?"} ${str(condition, "op") ?? "contains"} “${str(condition, "value") ?? ""}”`,
    })),
    { term: "at most", value: `${typeof event["maxPerHour"] === "number" ? event["maxPerHour"] : 6} runs an hour` },
  ];
}

const describeRoutine: Describe = (args) => {
  const event = parse(args["on_event"]);
  const source = str(event, "source");
  const others = read(args, "instruction", false, ["name", ...(source === undefined ? [] : ["on_event"])]);
  return {
    title: `Save the routine ${str(args, "name") ?? "?"}`,
    ...others,
    facts: [...(source === undefined ? [] : startsOn(event, source)), ...others.facts],
  };
};

/** A call whose whole purpose is an address. For any other tool, a url is one argument among others. */
function describeAddress(args: Args, verb: string, used: readonly string[]): CallSummary | undefined {
  const url = str(args, "url");
  if (!url) return undefined;
  const cut = url.length > 90;
  return { title: `${verb} ${cut ? `${url.slice(0, 90)}…` : url}`, ...rest(args, [...(cut ? [] : ["url"]), ...used]) };
}

const describeRequest: Describe = (args) => {
  const method = str(args, "method");
  return describeAddress(args, method ?? "POST", method ? ["method"] : []);
};

const describeCommand: Describe = (args) => ({ title: "Run a command", ...read(args, "command", true) });
const describeOpen: Describe = (args) => describeAddress(args, "Open", []);

/** With the files that the call acts on, as they were when it was asked for. The runtime looks at them again before it runs. */
const withFiles =
  (describe: Describe): Describe =>
  ({ seen, ...args }, ...others) => {
    const files = str(parse(seen), "files");
    if (!files) return describe(seen === undefined ? args : { ...args, seen }, ...others);
    const summary = describe(args, ...others);
    return summary && { ...summary, facts: [{ term: "on these files", value: files }, ...summary.facts] };
  };

const DESCRIBE: ReadonlyMap<string, Describe> = new Map<string, Describe>([
  ["run_command", withFiles(describeCommand)],
  ["Bash", withFiles(describeCommand)],
  ["run_with_secret", (args) => ({ title: "Run a command with a secret", ...read(args, "command", true) })],
  ["send_external", describeMessage],
  ["mcp_tool", describeMcpTool],
  ["write_file", withFiles(describeWrite)],
  ["Write", withFiles(describeWrite)],
  ["edit_file", describeEdit],
  ["Edit", describeEdit],
  ["MultiEdit", describeMultiEdit],
  ["browser_fill_secrets", describeSignIn],
  ["browser_handover", (args) => ({ title: "Your turn in the browser", ...read(args, "reason", false) })],
  ["browser_navigate", (args, ...others) => describeBrowser(args, ...others) ?? describeOpen(args, ...others)],
  ["save_routine", describeRoutine],
  ["proxied_request", describeRequest],
  ["web_fetch", describeOpen],
  ["WebFetch", describeOpen],
]);

function summarize(toolName: string, rawArgs: unknown, servers: ReadonlyMap<string, string>): CallSummary {
  const args = parse(rawArgs);
  const name = toolName.replace(/^sdk:/, "");
  const describe = DESCRIBE.get(name) ?? (name.startsWith("browser_") ? describeBrowser : undefined);
  const title = words(name.replace(/^mcp_{1,2}/, "").replace("__", ": "));
  return describe?.(args, name, servers) ?? { title: title.charAt(0).toUpperCase() + title.slice(1), ...rest(args) };
}

/** Who decided an approval, in words. */
export function decidedBy(actor: string | null | undefined): string {
  if (!actor) return "";
  if (actor.startsWith("discord:")) return `Discord user ${actor.slice(8)}`;
  if (actor === "cli") return "the command line";
  if (actor === "approval-secret" || actor === "operator-secret") return "the operator secret";
  if (actor === "operator-password") return "password sign-in";
  return actor.replace(/^tailscale:/, "");
}

/** Where an event says what it is about, best first. */
const TEXT_KEYS = ["text", "goal", "subject", "title", "message", "instruction", "note", "report"] as const;

/** Long payloads arrive cut off, which is no longer JSON: read the short fields that are whole. */
function readCut(payload: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [, key = "", text = ""] of payload.matchAll(/"([a-z_]{1,20})":"((?:[^"\\]|\\.)*)("|$)/g)) {
    if (key in out) continue;
    try {
      out[key] = JSON.parse(`"${text.replace(/\\$/, "")}"`);
    } catch {
      out[key] = text;
    }
  }
  return out;
}

/** An event's payload, or as much of it as is there. */
export function readPayload(payload: string): Record<string, unknown> {
  const whole = parse(payload);
  return Object.keys(whole).length > 0 ? whole : readCut(payload);
}

/** What a service sent, from the object it is about: an issue, a pull request, a message. */
function subjectOf(data: Record<string, unknown>): string | undefined {
  for (const value of [
    data,
    ...Object.values(data).filter(isRecord),
    ...Object.values(data)
      .filter(isRecord)
      .flatMap((item) => Object.values(item).filter(isRecord)),
  ]) {
    const found = ["title", "subject", "name", "text", "message", "description"]
      .map((key) => str(value, key))
      .find(Boolean);
    if (found) return found;
  }
  return undefined;
}

/** One line for an inbox event: what was said or happened, not its JSON. */
export function eventSummary(payload: string): string {
  const data = readPayload(payload);
  const type = str(data, "type");
  const line =
    type === "approval" || type === "approval_result"
      ? `Approval request ${str(data, "decision") ?? "decided"}`
      : type === "webhook"
        ? [
            [str(data, "webhook"), str(data, "event")].filter(Boolean).join(" "),
            subjectOf(isRecord(data["data"]) ? data["data"] : { title: data["title"] }),
          ]
            .filter(Boolean)
            .join(": ")
        : type === "task_result"
          ? `Task ${str(data, "outcome") === "error" ? "failed" : str(data, "outcome") === "stopped" ? "stopped" : "finished"}: ${str(data, "goal") ?? ""}`
          : (TEXT_KEYS.map((key) => str(data, key)).find(Boolean) ??
            str(parse(data["body"]), "note") ??
            str(parse(data["issue"]), "title") ??
            payload);
  const flat = line.replace(/\s+/g, " ").trim();
  return flat.length > 90 ? `${flat.slice(0, 90)}…` : flat;
}

/** A stored session summary without its markers: what the agent said, not the results its tools gave. */
export function summaryText(summary: string): string {
  return summary
    .split(/(?:^|\n)(?=(?:assistant|tool): )/)
    .filter((part) => !part.startsWith("tool: "))
    .map((part) => part.replace(/^assistant: /, "").trim())
    .filter(Boolean)
    .join(" ");
}
