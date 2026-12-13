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
 *   ---
 *   You are a careful researcher...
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
};

export function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of match[1]!.split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) meta[kv[1]!.toLowerCase()] = kv[2]!.trim().replace(/^["']|["']$/g, "");
  }
  return { meta, body: match[2]!.trim() };
}

function parseList(value: string | undefined): string[] | undefined {
  if (!value) return undefined;
  return value.replace(/^\[|\]$/g, "").split(",").map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

export function loadAgents(dir: string): Map<string, AgentDefinition> {
  const agents = new Map<string, AgentDefinition>();
  if (!existsSync(dir)) return agents;
  for (const file of readdirSync(dir).filter((item) => item.endsWith(".md")).sort()) {
    const { meta, body } = parseFrontmatter(readFileSync(path.join(dir, file), "utf8"));
    const name = meta.name ?? file.replace(/\.md$/, "");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(name)) continue;
    const maxTurns = meta.max_turns ? Number(meta.max_turns) : undefined;
    const tools = parseList(meta.tools);
    agents.set(name, {
      name,
      description: meta.description ?? `Custom agent ${name}`,
      prompt: body || `You are the ${name} agent.`,
      ...(tools ? { tools } : {}),
      ...(meta.model ? { model: meta.model } : {}),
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
