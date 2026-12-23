import type { PluginStatus } from "../../http/ui/types.js";
import type { Skill } from "../../memory/skills.js";
import type { McpServerSpec } from "../../tools/mcp.js";
import type { Bundle } from "./load.js";
import type { BundleHooks } from "./run-hooks.js";

/** What the Agent Plugins that are turned on bring to the agent, and how each of them does. */
export class Bundles {
  readonly all: readonly Bundle[];
  readonly hooks: BundleHooks;
  /** Why an MCP server cannot be reached, asked of whoever connects to it. */
  serverProblem: (name: string) => string | undefined = () => undefined;
  /** Servers whose name the operator's own mcp.json already has. */
  private readonly hidden = new Set<string>();

  constructor(all: readonly Bundle[], hooks: BundleHooks) {
    this.all = all;
    this.hooks = hooks;
  }

  /** The plugins' skills, named `<plugin>:<skill>` so that none can take the place of another. */
  skills(): Skill[] {
    return this.all.flatMap((bundle) =>
      bundle.skills.map((skill) => ({ ...skill, name: `${bundle.name}:${skill.name}` })),
    );
  }

  /** The operator's MCP servers and the plugins'. The operator's own win a name. */
  withServers(own: Readonly<Record<string, McpServerSpec>>): Record<string, McpServerSpec> {
    const servers = { ...own };
    this.hidden.clear();
    for (const bundle of this.all) {
      for (const [name, spec] of bundle.servers) {
        if (Object.hasOwn(servers, name)) this.hidden.add(name);
        else servers[name] = spec;
      }
    }
    return servers;
  }

  /** What does not work, without what was only passed over. */
  problems(bundle: Bundle): string[] {
    const servers = [...bundle.servers.keys()].flatMap((name) => {
      const problem = this.hidden.has(name) ? "another server already has this name" : this.serverProblem(name);
      return problem === undefined ? [] : [`MCP server ${name}: ${problem}`];
    });
    return [...bundle.problems, ...servers, ...this.hooks.problemsOf(bundle.name)];
  }

  status(): PluginStatus[] {
    return this.all.map((bundle) => ({
      name: bundle.name,
      description: bundle.description || bundle.title,
      builtIn: false,
      state: "running",
      error: null,
      everySeconds: null,
      lastCheckAt: null,
      nextCheckAt: null,
      lastEventAt: null,
      tools: [],
      facts: [
        { label: "Format", value: "Agent Plugin" },
        ...(bundle.version === undefined ? [] : [{ label: "Version", value: bundle.version }]),
        ...listed(
          "Skills",
          bundle.skills.map((skill) => `${bundle.name}:${skill.name}`),
        ),
        ...listed("MCP servers", [...bundle.servers.keys()]),
        ...listed("Hooks", [...new Set(bundle.handlers.map((handler) => handler.event))]),
        ...bundle.notes.map((value, n) => ({ label: numbered("Ignored", n), value })),
        ...this.problems(bundle).map((value, n) => ({ label: numbered("Problem", n), value, problem: true })),
      ],
    }));
  }
}

function listed(label: string, names: readonly string[]): { label: string; value: string }[] {
  return names.length > 0 ? [{ label, value: names.join(", ") }] : [];
}

/** The page tells facts apart by their label. */
const numbered = (label: string, n: number) => (n === 0 ? label : `${label} ${n + 1}`);
