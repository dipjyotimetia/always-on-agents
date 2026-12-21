import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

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

export function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const [, header, rest] = match ?? [];
  if (header === undefined || rest === undefined) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of header.split(/\r?\n/)) {
    const [, key, value] = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/) ?? [];
    if (key !== undefined && value !== undefined) meta[key.toLowerCase()] = value.trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: rest.trim() };
}

function parseList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  return value.replace(/^\[|\]$/g, "").split(",").map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

export function loadAgents(dir: string, onError?: (file: string, error: unknown) => void): Map<string, AgentDefinition> {
  const agents = new Map<string, AgentDefinition>();
  if (!existsSync(dir)) return agents;
  for (const file of readdirSync(dir).filter((item) => item.endsWith(".md")).sort()) {
    let parsed: ReturnType<typeof parseFrontmatter>;
    try {
      parsed = parseFrontmatter(readFileSync(path.join(dir, file), "utf8"));
    } catch (error) {
      if (!onError) throw error;
      onError(file, error);
      continue;
    }
    const { meta, body } = parsed;
    const { name: metaName, description, model, max_turns: rawMaxTurns, tools: rawTools, verify } = meta;
    const name = metaName ?? file.replace(/\.md$/, "");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) {
      onError?.(file, new Error(`"${name.slice(0, 80)}" is not a valid agent name: use letters, digits, - and _`));
      continue;
    }
    const maxTurns = rawMaxTurns ? Number(rawMaxTurns) : undefined;
    const tools = parseList(rawTools);
    agents.set(name, {
      name,
      description: description ?? `Custom agent ${name}`,
      prompt: body || `You are the ${name} agent.`,
      ...(tools ? { tools } : {}),
      ...(model ? { model } : {}),
      ...(verify ? { verify } : {}),
      ...(maxTurns && Number.isSafeInteger(maxTurns) && maxTurns > 0 ? { maxTurns } : {}),
    });
  }
  return agents;
}

export const GENERAL_AGENT: AgentDefinition = {
  name: "general",
  description: "General-purpose worker for a focused, self-contained subtask.",
  prompt: "You are a focused worker agent. Complete the goal you are given, then reply with a concise report of what you found or did, including file paths and evidence.",
};
