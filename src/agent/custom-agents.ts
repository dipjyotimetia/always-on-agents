import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "../util/frontmatter.js";

/**
 * Custom agents are markdown files in DATA_DIR/agents/<name>.md:
 *
 *   ---
 *   name: researcher
 *   description: Reads the web and the workspace and reports findings.
 *   tools: read_file, list_dir, search_files, web_fetch
 *   model: claude-haiku-5-5
 *   max_turns: 20
 *   verify: bun run check
 *   ---
 *   You are a careful researcher...
 *
 * `verify` is a shell command run in the sandbox, in the task's workdir, before
 * and after a delegated subagent works. Only exit code 0 counts as done.
 *
 * The same files feed the native engine (delegate / spawn_task) and the
 * Claude Agent SDK engine (as SDK agent definitions).
 */
export type AgentDefinition = {
  name: string;
  description: string;
  prompt: string;
  tools?: string[];
  model?: string;
  maxTurns?: number;
  /** Command that must exit 0 before a delegated subagent's work counts as complete. */
  verify?: string;
};

function parseList(value: string): string[] {
  return value
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

const KEYS = ["name", "description", "tools", "model", "max_turns", "verify"];

/** One agent file. Throws when a line in it would be ignored: an agent without its `tools` has every tool. */
function parseAgent(file: string, raw: string): AgentDefinition {
  const { meta, body } = parseFrontmatter(raw);
  if (Object.keys(meta).length === 0 && /^\s*---/.test(raw)) {
    throw new Error(
      "the header is not read: the file must start with a line ---, and another line --- must end the header",
    );
  }
  const unknown = Object.keys(meta).filter((key) => !KEYS.includes(key));
  if (unknown.length > 0)
    throw new Error(`unknown ${unknown.join(", ")} in the header; the keys are ${KEYS.join(", ")}`);
  const {
    name = file.replace(/\.md$/, ""),
    description,
    model,
    max_turns: rawMaxTurns,
    tools: rawTools,
    verify,
  } = meta;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) {
    throw new Error(`"${name.slice(0, 80)}" is not a valid agent name: use letters, digits, - and _`);
  }
  const tools = rawTools === undefined ? undefined : parseList(rawTools);
  if (tools?.length === 0)
    throw new Error("tools is empty; list the tools, or remove the line to give the agent every tool");
  const maxTurns = rawMaxTurns ? Number(rawMaxTurns) : undefined;
  if (maxTurns !== undefined && !(Number.isSafeInteger(maxTurns) && maxTurns > 0)) {
    throw new Error(`max_turns must be a whole number of 1 or more, got "${rawMaxTurns}"`);
  }
  return {
    name,
    description: description ?? `Custom agent ${name}`,
    prompt: body || `You are the ${name} agent.`,
    ...(tools ? { tools } : {}),
    ...(model ? { model } : {}),
    ...(verify ? { verify } : {}),
    ...(maxTurns ? { maxTurns } : {}),
  };
}

/** The agents in DIR. A file that cannot be used is left out and reported to onError, or thrown without one; the others work. */
export function loadAgents(
  dir: string,
  onError?: (file: string, error: unknown) => void,
): Map<string, AgentDefinition> {
  const agents = new Map<string, AgentDefinition>();
  if (!existsSync(dir)) return agents;
  for (const file of readdirSync(dir)
    .filter((item) => item.endsWith(".md"))
    .sort()) {
    try {
      const agent = parseAgent(file, readFileSync(path.join(dir, file), "utf8"));
      if (agents.has(agent.name)) throw new Error(`another file already defines the agent ${agent.name}`);
      agents.set(agent.name, agent);
    } catch (error) {
      if (!onError) throw error;
      onError(file, error);
    }
  }
  return agents;
}

/** Runs the learning and dreaming routines: the core tools and skills, nothing that reaches outside. */
export const MEMORY_AGENT: AgentDefinition = {
  name: "memory",
  description: "Maintains the agent's own memory.",
  prompt: "You maintain your own memory between conversations. Work only with the memory, search and skill tools.",
  tools: ["propose_skill"],
};

export const GENERAL_AGENT: AgentDefinition = {
  name: "general",
  description: "General-purpose worker for a focused, self-contained subtask.",
  prompt:
    "You are a focused worker agent. Complete the goal you are given, then reply with a concise report of what you found or did, including file paths and evidence.",
};
