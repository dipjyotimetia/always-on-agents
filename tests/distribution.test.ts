/**
 * Standalone distribution: the per-user settings file, `init`, the version
 * commands, the embedded UI bundle and the asset checks of build-native.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadEnvFile, parseEnvFile, readSettings, updateEnvFile } from "../src/cli/env-file.js";
import { createUiHandler, readUiDir, UI_CSP } from "../src/http/ui/static.js";
import { collectUi, embedLibraryFiles, librariesLeftOut, referencedAssets } from "../scripts/build-native.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-dist-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("settings file", () => {
  it("parses KEY=VALUE lines, comments and quotes", () => {
    const values = parseEnvFile(
      "# comment\nA=1\n B = two \nC='three'\nD=\"four\"\nlower=x\nnot a line\nE=a=b\nexport F=6\n",
    );
    expect([...values]).toEqual([
      ["A", "1"],
      ["B", "two"],
      ["C", "three"],
      ["D", "four"],
      ["E", "a=b"],
      ["F", "6"],
    ]);
  });

  it("updates keys in place and keeps comments and export lines", () => {
    const file = path.join(root, "agent.env");
    writeFileSync(file, "# my notes\nexport OPENAI_API_KEY=sk-test\nPORT=1\n# BRAIN=openai\nPORT=2\n");
    updateEnvFile(
      file,
      new Map([
        ["PORT", "9000"],
        ["HOST", "127.0.0.1"],
      ]),
    );
    expect(readFileSync(file, "utf8")).toBe(
      "# my notes\nexport OPENAI_API_KEY=sk-test\nPORT=9000\n# BRAIN=openai\nHOST=127.0.0.1\n",
    );
  });

  it("fills in missing variables without overriding the environment", () => {
    const file = path.join(root, "agent.env");
    writeFileSync(file, "BRAIN=mock\nPORT=9999\n");
    const env: NodeJS.ProcessEnv = { NIGHTPORTER_ENV_FILE: file, PORT: "8000" };
    expect(loadEnvFile(env)).toBe(file);
    expect(env["BRAIN"]).toBe("mock");
    expect(env["PORT"]).toBe("8000");
    expect(loadEnvFile({ NIGHTPORTER_ENV_FILE: "none" })).toBeUndefined();
  });
});

describe("init and version commands", () => {
  async function cli(args: string[], extra: Record<string, string> = {}) {
    const proc = Bun.spawn([process.execPath, path.resolve("src/cli.ts"), ...args], {
      cwd: root,
      env: {
        HOME: root,
        PATH: process.env["PATH"] ?? "/usr/bin:/bin",
        ...extra,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, proc.stdout.text(), proc.stderr.text()]);
    return { code, stdout, stderr };
  }
  const envFile = () => path.join(root, ".nightporter", "config", "agent.env");

  it("prints the version", async () => {
    const plain = await cli(["--version"]);
    expect(plain.code).toBe(0);
    expect(plain.stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    const json = await cli(["version"]);
    expect(JSON.parse(json.stdout)).toMatchObject({ packaging: "source", version: expect.any(String) });
  });

  it("refuses a bare start without settings when not on a terminal", async () => {
    const result = await cli([]);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("nightporter init");
  });

  it("creates private per-user settings once and keeps them on rerun", async () => {
    const first = await cli(["init", "--non-interactive", "--provider", "anthropic", "--json"]);
    expect(first.code).toBe(0);
    const result: unknown = JSON.parse(first.stdout);
    expect(result).toMatchObject({
      created: true,
      provider: "anthropic",
      missing: ["ANTHROPIC_API_KEY"],
      passwordConfigured: false,
      dataDir: path.join(root, ".nightporter", "data"),
      existingState: false,
    });
    expect(statSync(envFile()).mode & 0o777).toBe(0o600);
    expect(statSync(path.dirname(envFile())).mode & 0o077).toBe(0);
    const text = readFileSync(envFile(), "utf8");
    const secrets = () => readSettings(envFile(), {}).secrets;
    const approval = secrets().get("APPROVAL_SECRET");
    expect(approval).toMatch(/^[0-9a-f]{64}$/);
    expect(text).not.toMatch(/SECRET=/);
    expect(text).toMatch(/^HOST=127\.0\.0\.1$/m);
    expect(first.stdout + first.stderr).not.toMatch(/[0-9a-f]{64}/);

    const again = await cli(["init", "--non-interactive", "--json"]);
    expect(again.code).toBe(0);
    expect(JSON.parse(again.stdout)).toMatchObject({ created: false, added: [], provider: "anthropic" });
    expect(readFileSync(envFile(), "utf8")).toBe(text);

    // An explicit flag replaces the saved value; secrets stay.
    const switched = await cli(["init", "--non-interactive", "--provider", "mock", "--port", "9000", "--json"]);
    expect(JSON.parse(switched.stdout)).toMatchObject({ provider: "mock", added: ["PORT", "BRAIN"] });
    const after = readFileSync(envFile(), "utf8");
    expect(after).toMatch(/^PORT=9000$/m);
    expect(JSON.parse(switched.stdout).url).toContain(":9000/ui");
    expect(secrets().get("APPROVAL_SECRET")).toBe(approval);
  });

  it("picks the provider whose key is in the environment", async () => {
    const result = await cli(["init", "--non-interactive", "--json"], { OPENAI_API_KEY: "sk-test" });
    expect(JSON.parse(result.stdout)).toMatchObject({ provider: "openai", missing: [] });
    expect(readFileSync(envFile(), "utf8")).not.toContain("sk-test");
  });

  it("rejects an out-of-range port and ignores a desktop BROWSER command", async () => {
    expect((await cli(["init", "--non-interactive", "--port", "70000"])).code).toBe(1);
    expect((await cli(["init", "--non-interactive", "--port", "0"])).code).toBe(1);
    expect((await cli(["init", "--non-interactive"], { BROWSER: "firefox" })).code).toBe(0);
    expect(readFileSync(envFile(), "utf8")).toMatch(/^BROWSER=false$/m);
  });

  it("honors explicit DATA_DIR and WORKSPACE_DIR and reports existing state", async () => {
    const dataDir = path.join(root, "custom", "data");
    const workspaceDir = path.join(root, "custom", "workspace");
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(dataDir, "runtime.db"), "");
    const result = await cli(["init", "--non-interactive", "--json"], {
      DATA_DIR: dataDir,
      WORKSPACE_DIR: workspaceDir,
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ dataDir, workspaceDir, existingState: true, provider: "mock" });
    expect(readFileSync(envFile(), "utf8")).toContain(`DATA_DIR=${dataDir}`);
  });

  it("does not replace a configured operator password", async () => {
    expect((await cli(["init", "--non-interactive"])).code).toBe(0);
    const setup = Bun.spawn([process.execPath, path.resolve("src/cli.ts"), "auth", "setup", "--password-stdin"], {
      cwd: root,
      env: { HOME: root },
      stdin: new Blob(["init-test-password-0123456789\n"]),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await setup.exited).toBe(0);
    const verifier = path.join(root, ".nightporter", "data", "secrets", "operator.argon2");
    const before = readFileSync(verifier, "utf8");
    const again = await cli(["init", "--non-interactive", "--json"]);
    expect(JSON.parse(again.stdout)).toMatchObject({ passwordConfigured: true });
    expect(readFileSync(verifier, "utf8")).toBe(before);
  });
});

describe("embedded control UI", () => {
  function writeUi(dir: string, files: Record<string, string>) {
    mkdirSync(path.join(dir, "assets"), { recursive: true });
    for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), body);
  }
  const INDEX =
    '<!doctype html><script type="module" src="/ui/assets/index-a1.js"></script><link rel="stylesheet" href="/ui/assets/style-b2.css">';

  it("finds assets referenced from index.html, stylesheets and chunks", () => {
    expect([...referencedAssets(INDEX)].sort()).toEqual(["index-a1.js", "style-b2.css"]);
    expect([...referencedAssets('url(./font-c3.woff2) import("./lazy-d4.js") "assets/chunk-e5.js"')].sort()).toEqual([
      "chunk-e5.js",
      "font-c3.woff2",
      "lazy-d4.js",
    ]);
  });

  it("leaves no file for a library to load from the folder of the build machine", () => {
    const lib = path.resolve("node_modules/playwright-core/lib");
    const bundle = embedLibraryFiles(readFileSync(path.join(lib, "coreBundle.js"), "utf8"));
    expect(bundle).toContain('require("../package.json")');
    expect(bundle).toContain('require("../browsers.json")');
    expect(bundle).not.toMatch(/require\([^"]*packageRoot/);

    const core = path.resolve("node_modules/@1password/sdk-core/nodejs/core.js");
    expect(embedLibraryFiles(readFileSync(core, "utf8"))).not.toContain("__dirname");

    const text = (file: string) => Buffer.from(`\0__dirname = "${path.resolve("node_modules")}/${file}"\0`);
    expect(librariesLeftOut(text("playwright-core/lib"))).toEqual([]);
    expect(librariesLeftOut(text("@1password/sdk-core/nodejs"))).toEqual(["@1password/sdk-core"]);
  });

  it("collects a complete build and leaves out source maps", () => {
    const dir = path.join(root, "ui");
    writeUi(dir, {
      "index.html": INDEX,
      "assets/index-a1.js": 'import("./lazy-d4.js")',
      "assets/lazy-d4.js": "1",
      "assets/style-b2.css": "a{}",
      "assets/index-a1.js.map": "{}",
    });
    const { assets } = collectUi(dir);
    expect([...assets.keys()].sort()).toEqual(["index-a1.js", "lazy-d4.js", "style-b2.css"]);
  });

  it("fails the build when a referenced asset is missing", async () => {
    const dir = path.join(root, "ui");
    writeUi(dir, { "index.html": INDEX, "assets/index-a1.js": 'import("./lazy-d4.js")', "assets/style-b2.css": "a{}" });
    const proc = Bun.spawn(
      [process.execPath, path.resolve("scripts/build-native.ts"), "--ui-dir", dir, "--outfile", path.join(root, "out")],
      {
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    expect(await proc.exited).toBe(1);
    expect(await proc.stderr.text()).toContain("lazy-d4.js");
  });

  it("serves an embedded bundle exactly like the directory build", async () => {
    const dir = path.join(root, "ui");
    writeUi(dir, {
      "index.html": INDEX,
      "assets/index-a1.js": "console.log(1)",
      "assets/style-b2.css": "a{}",
      "assets/notes.txt": "x",
    });
    const fromDir = readUiDir(dir);
    expect(fromDir?.assets.has("notes.txt")).toBe(false);
    const bundle = {
      index: Buffer.from(INDEX),
      assets: new Map([
        ["index-a1.js", Buffer.from("console.log(1)")],
        ["style-b2.css", Buffer.from("a{}")],
      ]),
    };

    const servers: Server[] = [];
    async function start(handler: ReturnType<typeof createUiHandler>) {
      const server = createServer((req, res) => {
        if (!handler(req, res, new URL(req.url ?? "/", "http://localhost"))) res.writeHead(418).end();
      });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("no port");
      return `http://127.0.0.1:${address.port}`;
    }
    try {
      const bases = [
        await start(createUiHandler({ uiDir: dir })),
        await start(createUiHandler({ uiDir: undefined }, bundle)),
      ];
      const snapshot = async (base: string) =>
        Promise.all(
          [
            "/ui",
            "/ui/assets/index-a1.js",
            "/ui/assets/style-b2.css",
            "/ui/assets/notes.txt",
            "/ui/assets/missing.js",
          ].map(async (route) => {
            const res = await fetch(base + route);
            return [
              route,
              res.status,
              res.headers.get("content-type"),
              res.headers.get("cache-control"),
              res.headers.get("content-security-policy"),
              res.headers.get("x-frame-options"),
              await res.text(),
            ];
          }),
        );
      const [a, b] = await Promise.all(bases.map(snapshot));
      expect(b).toEqual(a ?? []);
      expect(a?.[0]?.[4]).toBe(UI_CSP);
      expect(a?.[3]?.[1]).toBe(404);
      expect(a?.[4]?.[1]).toBe(404);
    } finally {
      for (const server of servers) server.close();
    }
  });
});
