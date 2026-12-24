import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { TOOL_DEFS } from "../src/agent/tool-registry.js";
import { DEFAULT_POLICY } from "../src/policy/policy.js";

/**
 * The structure of the code, checked: where a file belongs, what it may import, who writes a table.
 * A failure lists each file with what to do about it. Fix the code; change a rule here only when the
 * structure itself is meant to change, and then change docs/architecture.md with it.
 */

const ROOT = path.join(import.meta.dir, "..");
const list = (pattern: string) => [...new Bun.Glob(pattern).scanSync(ROOT)].sort();
const SRC = list("src/**/*.ts");
const UI = list("ui/src/**/*.{ts,tsx}");
const SCRIPTS = list("scripts/**/*.ts");
const TESTS = list("tests/**/*.ts");

const text = new Map([...SRC, ...UI, ...SCRIPTS, ...TESTS].map((file) => [file, read(file)]));
function read(file: string): string {
  return readFileSync(path.join(ROOT, file), "utf8");
}
const sourceOf = (file: string) => text.get(file) ?? "";

/** The code without comments and types, so that a rule about what runs is not tripped by prose. */
const transpiler = new Bun.Transpiler({ loader: "ts" });
const code = new Map(SRC.map((file) => [file, transpiler.transformSync(sourceOf(file))]));

type Import = { from: string; target: string };

/** Every import, re-export and dynamic import, those of types included. Files are given by their path in the repository. */
function importsOf(file: string): Import[] {
  const found = sourceOf(file).matchAll(
    /^(?:import|export)\s(?:[^;'"]*?\sfrom\s)?["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/gm,
  );
  return [...found].map((match) => {
    const name = match[1] ?? match[2] ?? "";
    if (!name.startsWith(".")) return { from: file, target: name };
    const target = path.join(path.dirname(file), name).replace(/\.js$/, ".ts");
    return { from: file, target: text.has(target) ? target : target.replace(/\.ts$/, ".tsx") };
  });
}
const isFile = ({ target }: Import) => /^(src|ui|scripts|tests|evals)\//.test(target);

const matches = (file: string, patterns: readonly string[]) =>
  patterns.some((pattern) => new Bun.Glob(pattern).match(file));

/**
 * The layers of src/, lowest first. A file may import from its own layer and the ones below it.
 * A file belongs to the first layer that names it, so a single file can sit lower than its folder.
 */
const LAYERS: readonly { name: string; about: string; files: readonly string[] }[] = [
  {
    name: "shared",
    about: "helpers and types that know nothing about the agent",
    files: ["src/util/*", "src/agent/types.ts", "src/http/ui/{types,system-types,text}.ts"],
  },
  {
    name: "foundation",
    about: "settings, the database, logs and telemetry",
    files: [
      "src/core/*",
      "src/ops/{health,log,otlp,pricing,redact,tailscale}.ts",
      "src/ops/telemetry/*",
      "src/agent/brains/label.ts",
    ],
  },
  {
    name: "state",
    about: "what the agent remembers and what it is allowed to do: one module for each kind of record",
    files: [
      "src/{inbox,outbox,timers,memory,wallet,vault,policy,webhooks,operator}/*",
      "src/secrets/{broker,catalog,onepassword}.ts",
      "src/permissions/{ask,defer}.ts",
      "src/ops/{audit,live,metrics,silence}.ts",
      "src/agent/custom-agents.ts",
    ],
  },
  {
    name: "capabilities",
    about: "what reaches the outside: tools, MCP servers, plugins, chat and mail",
    files: ["src/{tools,mcp,plugins,gateway}/**", "src/secrets/use.ts", "src/ops/tool-log.ts"],
  },
  {
    name: "engine",
    about: "the runs: engines, model providers, approvals and the worker",
    files: ["src/agent/**", "src/permissions/*", "src/worker/*"],
  },
  { name: "operations", about: "keeping an installation healthy", files: ["src/ops/**"] },
  { name: "http", about: "the server and the control API", files: ["src/http/**"] },
  { name: "composition", about: "builds every service and connects them", files: ["src/runtime/*"] },
  {
    name: "entry",
    about: "the command line, the library exports and the Docker command service",
    files: ["src/cli.ts", "src/cli/**", "src/index.ts", "src/executor.ts"],
  },
];
const layerOf = (file: string) => LAYERS.findIndex(({ files }) => matches(file, files));

describe("layers", () => {
  it("gives every file of src/ a layer", () => {
    const homeless = SRC.filter((file) => layerOf(file) === -1);
    expect(homeless, "put these in the folder they belong to, or give a new folder a layer in LAYERS").toEqual([]);
  });

  it("names no layer pattern that matches nothing", () => {
    const stale = LAYERS.flatMap(({ files }) => files).filter(
      (pattern) => !SRC.some((file) => matches(file, [pattern])),
    );
    expect(stale, "remove these patterns from LAYERS").toEqual([]);
  });

  it("imports only from the same layer or a lower one", () => {
    const upward = SRC.flatMap(importsOf)
      .filter(isFile)
      .filter(({ from, target }) => layerOf(target) > layerOf(from))
      .map(
        ({ from, target }) =>
          `${from} (${LAYERS[layerOf(from)]!.name}) imports ${target} (${LAYERS[layerOf(target)]!.name})`,
      );
    expect(upward, "move the shared part down to the lower layer, or pass it in from above as an argument").toEqual([]);
  });

  it("keeps src/ free of the UI, scripts, tests and evals", () => {
    const wrong = SRC.flatMap(importsOf)
      .filter(({ target }) => /^(ui|scripts|tests|evals)\//.test(target))
      .map(({ from, target }) => `${from} imports ${target}`);
    expect(wrong).toEqual([]);
  });

  it("resolves every relative import, so that the checks above see all of them", () => {
    const lost = [...SRC, ...UI]
      .flatMap(importsOf)
      .filter(({ target }) => isFile({ from: "", target }) && !existsSync(path.join(ROOT, target)))
      .map(({ from, target }) => `${from} imports ${target}`);
    expect(lost).toEqual([]);
  });
});

describe("control UI", () => {
  const SHARED_WITH_SERVER = [
    "src/http/ui/contract.ts",
    "src/http/ui/system-types.ts",
    "src/http/ui/text.ts",
    "src/http/ui/types.ts",
  ];

  it("shares only the contract, types and text rules with the server", () => {
    const wrong = UI.flatMap(importsOf)
      .filter(({ target }) => /^(src|scripts|tests|evals)\//.test(target) && !SHARED_WITH_SERVER.includes(target))
      .map(({ from, target }) => `${from} imports ${target}`);
    expect(wrong, "the browser cannot run server code: move what both need to src/http/ui/types.ts").toEqual([]);
  });

  it("keeps those shared files free of everything a browser does not have", () => {
    const wrong = SHARED_WITH_SERVER.flatMap(importsOf)
      .filter(({ target }) => target !== "zod/mini" && !SHARED_WITH_SERVER.includes(target))
      .map(({ from, target }) => `${from} imports ${target}`);
    expect(wrong).toEqual([]);
    expect(importsOf("src/http/ui/system-types.ts"), "system-types.ts imports nothing").toEqual([]);
    const other = importsOf("src/http/ui/types.ts").filter(({ target }) => target !== "src/http/ui/system-types.ts");
    expect(other, "types.ts imports only system-types.ts").toEqual([]);
  });

  it("builds views from components, and components from lib", () => {
    const wrong = UI.flatMap(importsOf)
      .filter(({ from, target }) => {
        if (from.startsWith("ui/src/lib/")) return /^ui\/src\/(components|views)\//.test(target);
        if (from.startsWith("ui/src/components/") || from.startsWith("ui/src/views/"))
          return target.startsWith("ui/src/views/");
        return false;
      })
      .map(({ from, target }) => `${from} imports ${target}`);
    expect(wrong, "move what two views share to ui/src/components, and logic without markup to ui/src/lib").toEqual([]);
  });

  it("injects no code or styles, which the page's CSP blocks", () => {
    const wrong = UI.filter((file) => /dangerouslySetInnerHTML|<style\b|\beval\(|new Function\(/.test(sourceOf(file)));
    expect(wrong).toEqual([]);
  });
});

/** Packages and built-in modules that only some files may use, so that replacing one stays a local change. */
const RESERVED: readonly { module: RegExp; files: readonly string[]; instead: string }[] = [
  {
    module: /^(@anthropic-ai\/sdk|openai|@google\/genai)(\/|$)/,
    files: ["src/agent/brains/*"],
    instead: "call the model through the Brain interface",
  },
  {
    module: /^@anthropic-ai\/claude-agent-sdk/,
    files: ["src/agent/sdk/*", "src/agent/sdk-engine.ts"],
    instead: "keep the Agent SDK inside its engine",
  },
  {
    module: /^@modelcontextprotocol\//,
    files: ["src/mcp/{auth,enterprise,listings,sdk,sdk-options,sign-in,sign-in-state}.ts", "src/tools/mcp.ts"],
    instead: "use src/mcp/bridge.ts or src/tools/mcp.ts",
  },
  { module: /^@1password\//, files: ["src/secrets/onepassword.ts"], instead: "read secrets through the broker" },
  {
    module: /^@opentelemetry\//,
    files: ["src/ops/telemetry/*", "src/ops/otlp.ts", "src/ops/log.ts"],
    instead: "use the span and metric helpers in src/ops/telemetry",
  },
  {
    module: /^playwright-core$/,
    files: ["src/tools/{browser,browser-operator,page-snapshot}.ts", "src/cli/installation.ts"],
    instead: "drive the browser through src/tools/browser.ts",
  },
  { module: /^commander$/, files: ["src/cli.ts", "src/cli/**"], instead: "keep command parsing in src/cli" },
  {
    module: /^bun:sqlite$/,
    files: ["src/core/{db,schema-version}.ts", "src/ops/backup/*"],
    instead: "take the Db that openDb returned",
  },
  {
    module: /^node:child_process$/,
    files: [
      "src/tools/{checkpoint,docker,fs,process,sandbox}.ts",
      "src/cli/{service,service-manager}.ts",
      "src/ops/{auto-backup,system,update}.ts",
    ],
    instead: "run commands through runCommand in src/tools/sandbox.ts",
  },
];

/** Things only some files may do, found in the code without its comments. */
const RESTRICTED: readonly { use: RegExp; files: readonly string[]; instead: string }[] = [
  {
    use: /\bprocess\.env\b/,
    files: [
      "src/core/{config,config-checks,env,hosts,proxy,version}.ts",
      "src/cli/*",
      "src/secrets/{broker,onepassword}.ts",
      "src/webhooks/*",
      // They choose what a child process inherits.
      "src/tools/{checkpoint,mcp,sandbox}.ts",
      "src/agent/sdk/process.ts",
      "src/ops/backup/crypto.ts",
      // It runs alone, under an account of its own, without the agent's settings.
      "src/executor.ts",
    ],
    instead: "read the setting in src/core/config.ts and take it from Config",
  },
  {
    use: /\bconsole\.\w+\(|\bprocess\.std(out|err)\.write\b/,
    files: ["src/cli.ts", "src/cli/**", "src/ops/log.ts"],
    instead: "use log from src/ops/log.ts, which masks secrets",
  },
  {
    use: /\bprocess\.exit\(/,
    files: ["src/cli/**", "src/ops/service-process.ts"],
    instead: "throw, and let the caller decide",
  },
  { use: /\bBun\.spawn(Sync)?\b/, files: ["src/cli/**"], instead: "use runCommand" },
  { use: /\.prepare\(/, files: ["src/ops/**"], instead: "use db.query, which keeps the statement" },
];

describe("reserved modules and calls", () => {
  for (const { module, files, instead } of RESERVED) {
    it(`${module.source} stays in ${files.join(", ")}`, () => {
      const users = SRC.filter((file) => importsOf(file).some(({ target }) => module.test(target)));
      expect(
        users.filter((file) => !matches(file, files)),
        instead,
      ).toEqual([]);
      expect(
        files.filter((pattern) => !users.some((file) => matches(file, [pattern]))),
        "no longer needed: remove it from RESERVED",
      ).toEqual([]);
    });
  }

  for (const { use, files, instead } of RESTRICTED) {
    it(`${use.source} stays in its files`, () => {
      const users = SRC.filter((file) => use.test(code.get(file) ?? ""));
      expect(
        users.filter((file) => !matches(file, files)),
        instead,
      ).toEqual([]);
      expect(
        files.filter((pattern) => !users.some((file) => matches(file, [pattern]))),
        "no longer needed: remove it from RESTRICTED",
      ).toEqual([]);
    });
  }
});

/** Who writes each table. Anyone may read; a change goes through a function of the owner. */
const TABLE_WRITERS: Record<string, readonly string[]> = {
  audit_log: ["src/ops/audit.ts"],
  change_versions: ["src/core/db.ts"],
  daily_budget: ["src/core/budgets.ts"],
  // Stopping a task settles all it left behind in one transaction.
  deferred_calls: ["src/permissions/defer.ts", "src/inbox/tasks.ts"],
  deferred_execution_attempts: ["src/permissions/defer.ts", "src/ops/retention.ts"],
  events: ["src/inbox/store.ts", "src/inbox/tasks.ts"],
  leases: ["src/worker/lease.ts", "src/ops/backup/restore.ts"],
  mcp_auth_state: ["src/mcp/store.ts"],
  mcp_elicitations: ["src/mcp/elicitations.ts"],
  mcp_secrets: ["src/mcp/store.ts"],
  mcp_servers: ["src/mcp/store.ts"],
  mcp_tokens: ["src/mcp/store.ts"],
  offers: ["src/outbox/offers.ts"],
  operator_sessions: ["src/operator/sessions.ts", "src/ops/backup/create.ts", "src/ops/backup/restore.ts"],
  outbox: ["src/outbox/store.ts", "src/inbox/tasks.ts"],
  plugin_state: ["src/plugins/host.ts"],
  rate_limits: ["src/core/ratelimit.ts"],
  routines: ["src/timers/routines.ts"],
  run_log: ["src/agent/run.ts"],
  schema_meta: ["src/core/db.ts", "src/gateway/kept.ts", "src/memory/learning.ts"],
  secret_access: ["src/secrets/broker.ts"],
  // Each engine keeps its own columns; a forked task starts from its parent's transcript.
  sessions: [
    "src/core/db.ts",
    "src/agent/saved-session.ts",
    "src/agent/sdk-engine.ts",
    "src/agent/catalog/tasks.ts",
    "src/operator/control.ts",
  ],
  standing_rules: ["src/policy/rules.ts"],
  timers: ["src/timers/store.ts", "src/timers/routines.ts", "src/inbox/tasks.ts"],
  tool_calls: ["src/ops/tool-log.ts"],
  tool_idempotency: ["src/agent/tool-registry.ts", "src/ops/retention.ts"],
  transcript_fts: ["src/memory/search.ts", "src/ops/retention.ts"],
  untrusted_files: ["src/policy/untrusted-files.ts"],
  vault_entries: ["src/vault/store.ts"],
  wallet_entries: ["src/wallet/ledger.ts"],
};

describe("tables", () => {
  const TABLES = [
    ...sourceOf("src/core/db.ts").matchAll(/CREATE (?:VIRTUAL )?TABLE (?:IF NOT EXISTS )?([a-z_]+)/g),
  ].map((match) => match[1]!);
  const writers = new Map<string, Set<string>>();
  for (const [file, body] of code) {
    for (const [, table = ""] of body.matchAll(
      /\b(?:INSERT(?: OR [A-Z]+)? INTO|REPLACE INTO|UPDATE|DELETE FROM)\s+([a-z_]+)\b/g,
    )) {
      if (TABLES.includes(table)) writers.set(table, (writers.get(table) ?? new Set()).add(file));
    }
  }

  it("lists the owners of every table", () => {
    expect(TABLES.length).toBeGreaterThan(20);
    expect(Object.keys(TABLE_WRITERS).sort(), "keep TABLE_WRITERS in step with SCHEMA").toEqual(
      [...new Set(TABLES)].sort(),
    );
  });

  it("are written only by their owners", () => {
    const wrong = [...writers].flatMap(([table, files]) =>
      [...files].filter((file) => !TABLE_WRITERS[table]?.includes(file)).map((file) => `${file} writes ${table}`),
    );
    expect(wrong, "call a function of the module that owns the table, or add one there").toEqual([]);
  });

  it("lists no owner that writes nothing", () => {
    const stale = Object.entries(TABLE_WRITERS).flatMap(([table, files]) =>
      files.filter((file) => !writers.get(table)?.has(file)).map((file) => `${file} does not write ${table}`),
    );
    expect(stale).toEqual([]);
  });
});

const PRODUCT = [...SRC, ...UI, ...SCRIPTS];

describe("tidiness", () => {
  const words = new Map([...text].map(([file, body]) => [file, new Set(body.match(/[\w$]+/g))]));
  const mentions = (name: string, except: string, files: readonly string[]) =>
    files.some((file) => file !== except && words.get(file)?.has(name));

  it("exports only what another file uses", () => {
    const unused = PRODUCT.filter((file) => file !== "src/index.ts").flatMap((file) =>
      [...sourceOf(file).matchAll(/^export (?:async )?(?:abstract )?(?:function\*?|const|let|class) ([\w$]+)/gm)]
        .map((match) => match[1]!)
        .filter((name) => !mentions(name, file, [...PRODUCT, ...TESTS]))
        .map((name) => `${file}: ${name}`),
    );
    expect(unused, "remove the export keyword, or the code when nothing uses it").toEqual([]);
  });

  it("has no code that only tests use", () => {
    const testOnly = PRODUCT.flatMap((file) =>
      [...sourceOf(file).matchAll(/^export (?:async )?(?:function\*?|const|let|class|type|interface) ([\w$]+)/gm)]
        .map((match) => match[1]!)
        .filter((name) => {
          const uses = sourceOf(file).match(new RegExp(`(?<![\\w$])${RegExp.escape(name)}(?![\\w$])`, "g"));
          return uses?.length === 1 && !mentions(name, file, PRODUCT);
        })
        .map((name) => `${file}: ${name}`),
    );
    expect(testOnly, "remove it, and test the code that ships instead").toEqual([]);
  });

  it("has no file that nothing imports", () => {
    const ENTRY = [
      "src/cli.ts",
      "src/index.ts",
      "src/executor.ts",
      "ui/src/main.tsx",
      "ui/src/theme-boot.ts",
      // The service worker, an input of its own in ui/vite.config.ts.
      "ui/src/sw.ts",
    ];
    const used = new Set(PRODUCT.flatMap(importsOf).map(({ target }) => target));
    const orphans = [...SRC, ...UI].filter(
      (file) => !used.has(file) && !ENTRY.includes(file) && !file.endsWith(".d.ts"),
    );
    expect(orphans, "import it where it is needed, or remove it").toEqual([]);
  });

  it("silences no lint or type rule in src/, and gives a reason anywhere else", () => {
    const silencer = /(?:eslint-disable|bun-lint-disable|@ts-(?:ignore|expect-error|nocheck))[^\n]*/g;
    // They hold such comments as text.
    const quotes = ["tests/architecture.test.ts", "tests/guardrails.test.ts"];
    const silenced = [...text].flatMap(([file, body]) =>
      quotes.includes(file) ? [] : (body.match(silencer) ?? []).map((line) => ({ file, line })),
    );
    expect(
      silenced.filter(({ file }) => file.startsWith("src/")),
      "fix what the rule points at",
    ).toEqual([]);
    expect(silenced.filter(({ line }) => !/ -- \S/.test(line))).toEqual([]);
  });

  it("names files the way their folder does", () => {
    const wrong = [
      ...[...SRC, ...SCRIPTS, ...TESTS].filter(
        (file) => !/^[a-z0-9]+(-[a-z0-9]+)*(\.test)?\.ts$/.test(path.basename(file)),
      ),
      ...UI.filter((file) => /\/(views)\//.test(file) && !/^[A-Z]\w*\.tsx$/.test(path.basename(file))),
    ];
    expect(wrong, "kebab-case for modules, PascalCase for views").toEqual([]);
  });

  it("uses every dependency, and declares every package it imports", () => {
    const { dependencies } = z
      .object({ dependencies: z.record(z.string(), z.string()) })
      .parse(JSON.parse(read("package.json")));
    const imported = new Set(
      SRC.flatMap(importsOf)
        .filter((item) => !isFile(item) && !/^(node|bun):/.test(item.target))
        .map(({ target }) =>
          target
            .split("/")
            .slice(0, target.startsWith("@") ? 2 : 1)
            .join("/"),
        ),
    );
    expect([...imported].sort()).toEqual(Object.keys(dependencies).sort());
  });

  it("decides on every tool in the policy", () => {
    const undecided = TOOL_DEFS.map((tool) => tool.name).filter(
      (name) => !Object.hasOwn(DEFAULT_POLICY.defaults, name),
    );
    expect(undecided, "add it to DEFAULT_POLICY in src/policy/policy.ts").toEqual([]);
  });
});

describe("documentation", () => {
  const DOCS = [...list("*.md"), ...list("docs/**/*.md"), ...list("examples/**/*.md"), ...list("deploy/**/*.md")];

  it("links only to files that exist", () => {
    const broken = DOCS.flatMap((file) =>
      [...read(file).matchAll(/\]\((?!https?:|mailto:|#)([^)#\s]+)(?:#[^)]*)?\)/g)]
        .map((match) => match[1]!)
        .filter((target) => !existsSync(path.join(ROOT, path.dirname(file), target)))
        .map((target) => `${file} links to ${target}`),
    );
    expect(broken).toEqual([]);
  });

  it("names only source files that exist, in documents and in comments", () => {
    // The design of the page that the current UI replaced.
    const GONE = ["src/http/ui/page.ts"];
    const all = [
      ...DOCS.map((file) => ({ file, body: read(file) })),
      ...PRODUCT.map((file) => ({ file, body: sourceOf(file) })),
    ];
    const missing = all.flatMap(({ file, body }) =>
      [...body.matchAll(/(?<![\w/.-])((?:src|ui\/src|scripts|tests)\/[\w./-]+\.(?:tsx?|sh))\b/g)]
        .map((match) => match[1]!)
        .filter((target) => !existsSync(path.join(ROOT, target)) && !GONE.includes(target))
        .map((target) => `${file} names ${target}`),
    );
    expect(missing, "the file moved or is gone: say where the code is now").toEqual([]);
  });

  /** One row of the module map: a folder and what is said about it. */
  const rows = [...read("docs/architecture.md").matchAll(/^\| \[`(src\/[^`]+)`\]\([^)]+\) \| (.*) \|$/gm)].map(
    ([, folder = "", about = ""]) => ({ folder, about }),
  );

  it("has a row in the module map for every folder of src/", () => {
    const folders = [...new Set(SRC.map((file) => path.dirname(file)))].filter((folder) => folder !== "src");
    const mapped = new Set(rows.map(({ folder }) => folder));
    expect(
      folders.filter((folder) => !mapped.has(folder)),
      "add a row to docs/architecture.md",
    ).toEqual([]);
  });

  it("names every file of a folder in its row, and no others", () => {
    const wrong = rows
      .filter(({ folder }) => !folder.endsWith(".ts"))
      .flatMap(({ folder, about }) => {
        const named = new Set([...about.matchAll(/`([\w-]+\.ts)`/g)].map((match) => match[1]!));
        const present = new Set(list(`${folder}/*.ts`).map((file) => path.basename(file)));
        return [
          ...[...present].filter((file) => !named.has(file)).map((file) => `${folder}/${file} is not described`),
          ...[...named].filter((file) => !present.has(file)).map((file) => `${folder}/${file} does not exist`),
        ];
      });
    expect(wrong, "say in one phrase in docs/architecture.md what a new file is for").toEqual([]);
  });

  it("describes the layers as they are here", () => {
    const table = [...read("docs/architecture.md").matchAll(/^\| \*\*(\w+)\*\* \| ([^|]+) \|/gm)];
    expect(table.map(([, name, about]) => ({ name, about }))).toEqual(
      LAYERS.map(({ name, about }) => ({ name, about })),
    );
  });
});
