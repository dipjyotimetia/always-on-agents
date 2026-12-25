import { globMatch } from "../../policy/policy.js";

/** The SDK's own tools that read files, and those that change them. */
export const READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead"]);
/** For what the servers in mcp.json offer beside tools. */
export const MCP_RESOURCE_TOOLS: ReadonlySet<string> = new Set(["ListMcpResourcesTool", "ReadMcpResourceTool"]);
export const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

/**
 * The SDK's own tools that a run is offered. Not its whole set: some need someone at its screen, or a process
 * that stays up between messages. A question would go unanswered, and a schedule would be gone when the run
 * ends, with the operator told that it stands. The runtime has its own ways to ask, to come back later, to
 * repeat work and to load a skill; the SDK's skills are its own, for its settings and its
 * screen. Named here, Grep and Glob are offered too; by itself the SDK leaves searching to commands, and those
 * wait for approval more often.
 */
export const RUN_TOOLS = [
  "Agent",
  "Bash",
  "Edit",
  "Glob",
  "Grep",
  "ListMcpResourcesTool",
  "Monitor",
  "NotebookEdit",
  "Read",
  "ReadMcpResourceTool",
  "SendMessage",
  "TaskStop",
  "ToolSearch",
  "WebFetch",
  "WebSearch",
  "Workflow",
  "Write",
] as const;

/** The SDK's built-in tools an agent file can list, with the native engine's name for the same tool. */
const BUILT_IN_TOOLS: ReadonlyMap<string, string> = new Map([
  ["Bash", "run_command"],
  ["Read", "read_file"],
  ["NotebookRead", "read_file"],
  ["LS", "list_dir"],
  ["Glob", "search_files"],
  ["Grep", "search_files"],
  ["Write", "write_file"],
  ["Edit", "edit_file"],
  ["MultiEdit", "edit_file"],
  ["NotebookEdit", "edit_file"],
  ["WebFetch", "web_fetch"],
  ["WebSearch", "web_search"],
  ["Agent", "delegate"],
  ["Task", "delegate"],
  ["Skill", "read_skill"],
  ["TodoWrite", "TodoWrite"],
]);

/** Whether an agent file's `tools:` list names a tool, by either engine's name for it. */
export function listsTool(patterns: readonly string[], name: string): boolean {
  const native = BUILT_IN_TOOLS.get(name);
  return patterns.some((pattern) => globMatch(pattern, name) || (native !== undefined && globMatch(pattern, native)));
}

/** An agent file's `tools:` list in the SDK's names. `runtime` holds the runtime's own tools a subagent may have. */
export function sdkTools(patterns: readonly string[], runtime: readonly string[] = []): string[] {
  return [
    ...new Set([
      ...[...BUILT_IN_TOOLS.keys()].filter((name) => listsTool(patterns, name)),
      ...runtime.filter((name) => listsTool(patterns, name)).map((name) => `mcp__runtime__${name}`),
      ...patterns,
    ]),
  ];
}

export function sdkToolName(toolName: string, server?: { name: string; source: string }): string {
  if (server?.source === "sdk" && server.name === "runtime") return toolName.replace(/^mcp__runtime__/, "");
  return toolName;
}
