import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { settingNames } from "../src/cli/settings.js";
import { loadConfig } from "../src/core/config.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { loadAgents } from "../src/agent/custom-agents.js";
import { loadPolicy } from "../src/policy/policy.js";
import { loadSecretCatalog } from "../src/secrets/catalog.js";
import { expandEnv, loadMcpConfig } from "../src/tools/mcp.js";
import { readFileTool } from "../src/tools/fs.js";
import { bwrapArgs, probeBwrap, runCommand } from "../src/tools/sandbox.js";

let root: string;
let before: NodeJS.ProcessEnv;

beforeEach(() => {
  before = { ...process.env };
  root = mkdtempSync(path.join(tmpdir(), "nightporter-config-"));
  Object.assign(process.env, {
    DATA_DIR: path.join(root, "data"),
    WORKSPACE_DIR: path.join(root, "workspace"),
    BRAIN: "mock",
    NIGHTPORTER_ENV_FILE: "none",
  });
});

afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
  Object.assign(process.env, before);
  rmSync(root, { recursive: true, force: true });
});

const file = (name: string, text: string): string => {
  const target = path.join(root, name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, text);
  return target;
};
const SECRET = "operator-secret-0123456789abcdef";

describe("settings that would start and then not work, or not protect", () => {
  const refused: ReadonlyArray<[Record<string, string>, string]> = [
    [{ MAX_RUNS_PER_DAY: "0" }, "MAX_RUNS_PER_DAY must be 1 or more"],
    [{ MAX_TOKENS_PER_DAY: "0" }, "no value for unlimited"],
    [{ MAX_TURNS_PER_RUN: "0" }, "MAX_TURNS_PER_RUN"],
    [{ MAX_TOKENS_PER_RUN: "0" }, "MAX_TOKENS_PER_RUN"],
    [{ MAX_BUDGET_USD_PER_RUN: "0" }, "above 0"],
    [{ MAX_WALL_MS_PER_RUN: "600" }, "in milliseconds"],
    [{ COMMAND_TIMEOUT_MS: "120" }, "in milliseconds"],
    [{ FS_READ_ROOTS: "~/notes" }, "~ is not expanded"],
    [{ DATA_DIR: "~/data" }, "~ is not expanded"],
    [{ APPROVAL_SECRET: SECRET, WEBHOOK_SECRET: SECRET }, "must differ"],
    [{ HOST: "10.0.0.5", APPROVAL_SECRET: SECRET, WEBHOOK_SECRET: "  " }, "Non-loopback HTTP requires"],
    [{ SOCKET_PATH: "/run/a.sock", TAILSCALE_SERVE_SOCKET: "/run/a.sock", APPROVAL_SECRET: SECRET }, "different files"],
    [{ OPENAI_BASE_URL: "localhost:11434/v1" }, "OPENAI_BASE_URL must be an http(s) URL"],
    [{ DISCORD_ALLOWED_USER_IDS: "alice" }, "can never match"],
    [{ DISCORD_CHANNEL_ID: "#general" }, "can never match"],
    [{ AGENTMAIL_ALLOWED_SENDERS: "example.com" }, "@example.com for a whole domain"],
    [{ ALLOWED_HOSTS: "https://agent.example.com" }, "can never match"],
    [{ TAILSCALE_USERS: "alice" }, "full login"],
    [{ ENGINE: "claude-agent-sdk", BRAIN: "openai", OPENAI_API_KEY: "k", ANTHROPIC_API_KEY: "k" }, "runs Claude only"],
    [{ ENGINE: "claude-agent-sdk", BRAIN: "auto", ANTHROPIC_API_KEY: "" }, "needs ANTHROPIC_API_KEY"],
  ];
  for (const [values, message] of refused) {
    it(`refuses ${Object.entries(values)
      .map(([name, value]) => `${name}=${value}`)
      .join(" ")}`, () => {
      Object.assign(process.env, values);
      expect(() => loadConfig()).toThrow(message);
    });
  }

  it("still takes the forms that work", () => {
    Object.assign(process.env, {
      DISCORD_ALLOWED_USER_IDS: "123456789012345678",
      AGENTMAIL_ALLOWED_SENDERS: "You@example.com,@example.org",
      ALLOWED_HOSTS: "agent.example.com:8443,[::1]:80",
      TAILSCALE_USERS: "alice@github",
      OPENAI_BASE_URL: "http://localhost:11434/v1",
      ENGINE: "claude-agent-sdk",
      BRAIN: "auto",
      ANTHROPIC_API_KEY: "k",
      RETENTION_DAYS: "0",
      BACKUP_KEEP: "0",
    });
    expect(loadConfig().agentmailAllowedSenders).toEqual(["you@example.com", "@example.org"]);
  });

  it("refuses a time zone that does not exist", () => {
    // In a new process: a running one keeps the zone it started with.
    const load = (TZ: string) =>
      Bun.spawnSync([process.execPath, "-e", 'import { loadConfig } from "./src/core/config.ts"; loadConfig()'], {
        cwd: path.join(import.meta.dir, ".."),
        env: { ...process.env, TZ },
      });
    expect(load("Australia/Sidney").stderr.toString()).toContain("not a known time zone");
    expect(load("Australia/Sydney").exitCode).toBe(0);
  });
});

describe("secrets in the environment", () => {
  it("names the setting whose file is missing or empty, and reads a blank value as not set", () => {
    process.env["ANTHROPIC_API_KEY_FILE"] = file("empty", "\n");
    expect(() => loadConfig()).toThrow("ANTHROPIC_API_KEY_FILE");
    process.env["ANTHROPIC_API_KEY_FILE"] = path.join(root, "none");
    expect(() => loadConfig()).toThrow("ANTHROPIC_API_KEY_FILE: cannot read");
    delete process.env["ANTHROPIC_API_KEY_FILE"];
    process.env["ANTHROPIC_API_KEY"] = "  ";
    expect(loadConfig().anthropicApiKey).toBeUndefined();
  });

  it("treats GOOGLE_API_KEY as a secret, so config list hides it", () => {
    expect(settingNames().get("GOOGLE_API_KEY")).toEqual({ secret: true });
  });

  it("keeps the files that hold them from the agent, inside a read root too", () => {
    const secret = file("keys/operator", SECRET);
    const settings = file("keys/agent.env", "OPENAI_API_KEY=x");
    Object.assign(process.env, {
      FS_READ_ROOTS: path.join(root, "keys"),
      APPROVAL_SECRET_FILE: secret,
      NIGHTPORTER_ENV_FILE: settings,
    });
    const config = loadConfig();
    for (const item of [secret, settings]) {
      expect(() => readFileTool(config, item)).toThrow("protected");
      const args = bwrapArgs(config, config.workspaceDir, {});
      expect(args[args.lastIndexOf(item) - 1]).toBe("/dev/null");
    }
  });

  it("refuses secret files and sockets the agent could replace", () => {
    process.env["APPROVAL_SECRET_FILE"] = file("workspace/secret", SECRET);
    expect(() => loadConfig()).toThrow("APPROVAL_SECRET_FILE is in WORKSPACE_DIR");
    delete process.env["APPROVAL_SECRET_FILE"];
    Object.assign(process.env, {
      APPROVAL_SECRET: SECRET,
      TAILSCALE_SERVE_SOCKET: path.join(root, "workspace", "ui.sock"),
    });
    expect(() => loadConfig()).toThrow("TAILSCALE_SERVE_SOCKET is in WORKSPACE_DIR");
  });
});

describe("folders that overlap", () => {
  it("follows links before comparing them with DATA_DIR", () => {
    mkdirSync(path.join(root, "data"));
    symlinkSync(root, path.join(root, "link"));
    process.env["FS_READ_ROOTS"] = path.join(root, "link");
    expect(() => loadConfig()).toThrow("would expose DATA_DIR");
    delete process.env["FS_READ_ROOTS"];
    symlinkSync(path.join(root, "data"), path.join(root, "ws-link"));
    process.env["WORKSPACE_DIR"] = path.join(root, "ws-link");
    expect(() => loadConfig()).toThrow("must not contain each other");
  });

  it("refuses to hide the workspace itself", () => {
    process.env["SANDBOX_HIDE_PATHS"] = root;
    expect(() => loadConfig()).toThrow("take the path out of SANDBOX_HIDE_PATHS");
  });

  it.if(probeBwrap().ok)("hides a folder also where a linked read root shows it", async () => {
    file("home/.ssh/id", "PRIVATE-KEY");
    file("home/notes", "plain");
    symlinkSync(path.join(root, "home"), path.join(root, "home-link"));
    const config = loadConfig({
      sandbox: "bwrap",
      readRoots: [path.join(root, "home-link")],
      sandboxHidePaths: [path.join(root, "home", ".ssh")],
    });
    const { stdout } = await runCommand(config, { command: `cat ${root}/home-link/notes ${root}/home-link/.ssh/id` });
    expect(stdout).toBe("plain");
  });
});

describe("policy.json", () => {
  const policy = (content: unknown) => () => loadPolicy(file("policy.json", JSON.stringify(content)));
  const deny = { tool: "web_fetch", decision: "deny" };

  it("refuses what it would otherwise ignore", () => {
    expect(policy({ rules: deny })).toThrow("rules");
    expect(policy({ rule: [deny] })).toThrow('"rule"');
    expect(policy({ rules: [{ ...deny, hosts: "*.x" }] })).toThrow('"hosts"');
    expect(policy({ rules: [{ tool: "run_command", command: "", decision: "allow" }] })).toThrow("command");
    expect(policy({ rules: [{ tool: "run_command", command: "(", decision: "deny" }] })).toThrow("regular expression");
    expect(policy({ rules: [{ tool: "write_file", path: "secrets/**", decision: "deny" }] })).toThrow("full path");
    expect(policy({ rules: [{ ...deny, host: "https://x.example" }] })).toThrow("host name");
    expect(policy([])).toThrow("policy.json");
  });

  it("loads the example, and paths and hosts that can match", () => {
    expect(loadPolicy(path.join(import.meta.dir, "../examples/policy.json")).rules.length).toBeGreaterThan(3);
    expect(
      policy({
        rules: [
          { tool: "write_file", path: "**/.env", decision: "deny" },
          { tool: "mcp__files__*", path: "notes/*", decision: "deny" },
          { ...deny, host: "[::1]" },
        ],
      })().rules,
    ).toHaveLength(3);
  });
});

describe("agent files", () => {
  const load = (text: string) => {
    const problems: string[] = [];
    rmSync(path.join(root, "agents"), { recursive: true, force: true });
    file("agents/reader.md", text);
    const agents = loadAgents(path.join(root, "agents"), (name, error) => {
      problems.push(`${name}: ${String(error)}`);
    });
    return { agent: agents.get("reader"), problem: problems.join() };
  };

  it("reads tools written as a YAML list", () => {
    expect(load('---\ntools:\n  - read_file\n  - "list_dir"  # look around\nmodel: m\n---\nRead.').agent).toMatchObject(
      { tools: ["read_file", "list_dir"], model: "m" },
    );
    expect(load("---\ntools:\n- read_file\n---\nRead.").agent?.tools).toEqual(["read_file"]);
    expect(load("---\ntools: [read_file, list_dir]\n---\nRead.").agent?.tools).toEqual(["read_file", "list_dir"]);
  });

  it("refuses a file whose limits would be ignored", () => {
    for (const [text, problem] of [
      ["---\ntools:\n---\nRead.", "tools is empty"],
      ["---\ntool: read_file\n---\nRead.", "unknown tool"],
      ["---\ndisallowedTools: Bash\n---\nRead.", "unknown disallowedtools"],
      ["---\nmax_turns: ten\n---\nRead.", "max_turns"],
      ["\n---\ntools: read_file\n---\nRead.", "header is not read"],
      ["---\ntools: read_file\nRead.", "header is not read"],
    ] as const) {
      const result = load(text);
      expect(result.agent).toBeUndefined();
      expect(result.problem).toContain(problem);
    }
  });

  it("leaves out only the broken file", async () => {
    file("data/agents/good.md", "---\ntools: read_file\n---\nRead.");
    file("data/agents/bad.md", "---\ntools:\n---\nRead.");
    file("data/agents/twice.md", "---\nname: good\n---\nEverything.");
    const runtime = createRuntime();
    expect([...(runtime.services().agents ?? [])].map(([name, agent]) => [name, agent.tools])).toEqual([
      ["good", ["read_file"]],
    ]);
    await runtime.close();
  });
});

describe("mcp.json and secrets.json", () => {
  const mcp = (content: unknown) => () => loadMcpConfig(file("mcp.json", JSON.stringify(content)));

  it("does not start a server that the file turns off, or miss one under a misspelled key", () => {
    expect(mcp({ servers: { a: { command: "x", disabled: true } } })).toThrow('"disabled"');
    expect(mcp({ server: { a: { command: "x" } } })).toThrow("unknown server");
    expect(mcp({ servers: {}, mcpServers: {} })).toThrow("keep one");
    expect(mcp({ mcpServers: { a: { type: "stdio", command: "x" } } })()).toEqual({ servers: { a: { command: "x" } } });
  });

  it("says which variable an MCP server lacks", () => {
    const lines: string[] = [];
    const { log, warn, error } = console;
    console.log =
      console.warn =
      console.error =
        (line: string) => {
          lines.push(line);
        };
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (line: string | Uint8Array) => {
      lines.push(String(line));
      return true;
    };
    try {
      expect(expandEnv({ TOKEN: "$".concat("{NOT_SET_ANYWHERE}") })["TOKEN"]).toBe("");
    } finally {
      Object.assign(console, { log, warn, error });
      process.stderr.write = write;
    }
    expect(lines.join("\n")).toContain("NOT_SET_ANYWHERE");
  });

  it("leaves out a secret with a limit it cannot read", () => {
    const command = { env: "GH_TOKEN", pattern: "^gh$" };
    const { catalog, problems } = loadSecretCatalog(
      file(
        "secrets.json",
        JSON.stringify({
          secrets: {
            good: { ref: "env:A", command },
            network: { ref: "env:A", command: { ...command, network: "false" } },
            typo: { ref: "env:A", command, aproval: "ask" },
            methods: { ref: "env:A", http: { urls: ["https://x.example/"], methods: "POST" } },
          },
        }),
      ),
    );
    expect([...catalog.keys()]).toEqual(["good"]);
    expect(problems.join("\n")).toMatch(
      /command\.network must be true or false[\s\S]*unknown aproval[\s\S]*http\.methods must be a list/,
    );
    expect(loadSecretCatalog(path.join(import.meta.dir, "../examples/secrets.json")).problems).toEqual([]);
  });
});
