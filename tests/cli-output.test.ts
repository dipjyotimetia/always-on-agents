import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cell, table } from "../src/cli/output.js";
import { recordOrEmpty, tryParseJson } from "../src/util/json.js";

const cli = path.resolve(import.meta.dir, "../src/cli.ts");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "nightporter-cli-output-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("tables", () => {
  const columns = [
    { header: "ID", value: (row: { id: number; text: string }) => row.id, right: true },
    { header: "TEXT", value: (row: { id: number; text: string }) => row.text, fill: true },
  ];

  it("lines up and cuts the filling column to the terminal", () => {
    const out = table(
      [
        { id: 7, text: "short" },
        { id: 1234, text: "x".repeat(200) },
      ],
      columns,
      40,
    ).split("\n");
    expect(out[0]).toBe("  ID  TEXT");
    expect(out[1]).toBe("   7  short");
    expect(out[2]).toHaveLength(40);
    expect(out[2]?.endsWith("…")).toBe(true);
  });

  it("counts wide characters by the room they take", () => {
    const [, wide = ""] = table([{ id: 1, text: "漢字".repeat(40) }], columns, 40).split("\n");
    expect(Bun.stringWidth(wide)).toBeLessThanOrEqual(40);
  });

  it("keeps text the agent read from controlling the terminal", () => {
    expect(cell("a\u001b[2Jb\nc\u009b31md\u202ee")).toBe("a [2Jb c 31md e");
  });
});

describe("commands on DATA_DIR", () => {
  const env = () => ({
    PATH: process.env["PATH"] ?? "",
    HOME: dir,
    DATA_DIR: path.join(dir, "data"),
    BRAIN: "mock",
    NIGHTPORTER_ENV_FILE: "none",
    NIGHTPORTER_HOME: path.join(dir, "home"),
  });
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: env() });

  it("does not say that a plugin runs well, which only the running agent knows", () => {
    mkdirSync(path.join(dir, "data", "plugins"), { recursive: true });
    const parts = "poll: { everySeconds: 300, async run() { throw new Error('down'); } }";
    writeFileSync(
      path.join(dir, "data", "plugins", "watch.js"),
      `export default { apiVersion: 1, name: "watch", description: "d", instruction: "i", settings: { parse: (v) => v }, setup: () => ({ ${parts} }) };`,
    );
    writeFileSync(path.join(dir, "data", "plugins.json"), '{"plugins":{"watch":{}}}');
    const listed: unknown = tryParseJson(run("plugin", "list").stdout);
    expect(Array.isArray(listed) ? listed[0] : listed).toMatchObject({ name: "watch", state: "loads", error: null });
  });

  it("print JSON when piped", () => {
    expect(run("routine", "save", "daily", "3600", "say hello").status).toBe(0);
    const listed = run("routine", "list");
    expect(JSON.parse(listed.stdout)).toMatchObject({ routines: [{ name: "daily" }] });
    expect(JSON.parse(run("rule", "list").stdout)).toEqual([]);
    expect(JSON.parse(run("audit", "list", "--json").stdout)).toMatchObject([{ action: "routine.save" }]);
  });

  it("end quietly when the reader of the output has gone", () => {
    const put = spawnSync(process.execPath, [cli, "vault", "put", "k", "secret", "l"], { env: env(), input: "value" });
    expect(put.status).toBe(0);
    expect(run("vault", "reveal", "k").stdout).toBe("value\n");
    const script = '"$1" "$2" vault reveal k | exec 0<&-';
    const piped = spawnSync("bash", ["-c", script, "bash", process.execPath, cli], { encoding: "utf8", env: env() });
    expect(piped.stderr).toBe("");
  });

  it("list and cancel timers, but not those of a routine", () => {
    const raised: unknown = JSON.parse(run("followup", "5", "water the plants").stdout);
    expect(raised).toMatchObject({ id: 1, message: "raised from 5 to 60 seconds, the shortest follow-up" });
    expect(run("followup", "60").stdout).not.toContain("raised");
    run("schedule", "7200");
    run("routine", "save", "daily", "3600", "say hello");
    const list = (): unknown => JSON.parse(run("timer", "list").stdout);
    expect(list()).toMatchObject([{ id: 1, kind: "followup" }, { id: 2 }, { id: 3, kind: "schedule", every_s: 7200 }]);

    expect(JSON.parse(run("timer", "cancel", "1").stdout)).toEqual({ cancelled: 1 });
    expect(list()).toMatchObject([{ id: 2 }, { id: 3 }]);
    expect(JSON.parse(run("audit", "list", "--json").stdout)).toMatchObject([
      { actor: "cli", action: "timer.cancel", target: "timer 1" },
      { action: "routine.save" },
    ]);
    const refused = (id: string) => {
      const { status, stderr } = run("timer", "cancel", id);
      expect(status).toBe(1);
      return stderr;
    };
    expect(refused("1")).toContain("already fired or was cancelled");
    expect(refused("4")).toContain("nightporter routine pause daily");
    expect(refused("99")).toContain("unknown timer");
    expect(refused("two")).toContain("whole number");
    expect(list()).toHaveLength(2);
  }, 30_000);

  it("do not load the model providers", () => {
    // store.ts must stay free of the runtime: that import is most of a command's start-up time.
    const probe = `await import(${JSON.stringify(path.resolve(import.meta.dir, "../src/cli/store.ts"))});
      const loaded = [...require("node:module").Module._cache ? Object.keys(require.cache) : []];
      console.log(JSON.stringify(loaded.filter((file) => /@anthropic-ai|node_modules\\/openai|@google\\/genai|playwright/.test(file))));`;
    const result = spawnSync(process.execPath, ["-e", probe], {
      encoding: "utf8",
      env: { PATH: process.env["PATH"] ?? "", HOME: dir },
    });
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual([]);
  });
});

describe("commands before init", () => {
  /** A command as a new user types it: no DATA_DIR, in some folder. */
  const run = (cwd: string, args: string[], env: Record<string, string> = {}, input?: string) => {
    mkdirSync(path.join(dir, cwd), { recursive: true });
    return spawnSync(process.execPath, ["--no-env-file", cli, ...args], {
      cwd: path.join(dir, cwd),
      encoding: "utf8",
      input,
      env: { PATH: process.env["PATH"] ?? "", HOME: dir, NIGHTPORTER_HOME: path.join(dir, "home"), ...env },
    });
  };
  const event = (sourceId: string) => [
    "ingest",
    JSON.stringify({ sourceId, sessionKey: "s", payload: { text: "hi" } }),
  ];
  const pending = (cwd: string) => {
    const { stdout } = run(cwd, ["metrics"]);
    const shown = recordOrEmpty(tryParseJson(stdout));
    return { stopPath: shown["stopPath"], pending: recordOrEmpty(shown["events"])["pending"] };
  };
  const init = ["init", "--non-interactive", "--provider", "mock"];

  it("use the folder where init puts the data, whatever the current one", () => {
    expect(run("a", event("one")).status).toBe(0);
    expect(run("a", ["config", "set", "OPENAI_API_KEY", "--stdin"], {}, "sk-test-1234567890\n").status).toBe(0);
    expect(readdirSync(path.join(dir, "a"))).toEqual([]);
    expect(readdirSync(path.join(dir, "home")).sort()).toEqual(["config", "data", "workspace"]);
    expect(run("b", ["config", "list"]).stdout).toContain("OPENAI_API_KEY=(encrypted)");
    const made = run("b", init).stdout;
    expect(made).toContain(`${path.join(dir, "home", "data")} (existing instance reused)`);
    expect(made).toContain(`Workspace: ${path.join(dir, "home", "workspace")}`);
    expect(pending("a")).toEqual({ stopPath: path.join(dir, "home", "data", "STOP"), pending: 1 });
  });

  it("restore a backup to where init then finds it", () => {
    expect(run("a", event("one"), { DATA_DIR: path.join(dir, "old", "data") }).status).toBe(0);
    const archive = path.join(dir, "b.npbak");
    expect(run("a", ["backup", "--out", archive], { DATA_DIR: path.join(dir, "old", "data") }).status).toBe(0);
    expect(run("a", ["restore", archive]).status).toBe(0);
    expect(run("b", init).stdout).toContain("(existing instance reused)");
    expect(pending("b")).toEqual({ stopPath: path.join(dir, "home", "data", "STOP"), pending: 1 });
  });

  it("keep to a ./data that already holds a database, and so does init", () => {
    const here = realpathSync(dir);
    expect(run("a", event("one"), { DATA_DIR: "data" }).status).toBe(0);
    expect(pending("a")).toEqual({ stopPath: path.join(here, "a", "data", "STOP"), pending: 1 });
    // Another ./data is nobody's database.
    mkdirSync(path.join(dir, "b", "data"), { recursive: true });
    expect(pending("b").stopPath).toBe(path.join(dir, "home", "data", "STOP"));
    const made = run("a", init).stdout;
    expect(made).toContain(`${path.join(here, "a", "data")} (existing instance reused)`);
    expect(made).toContain(`Workspace: ${path.join(here, "a", "workspace")}`);
    expect(pending("b")).toEqual({ stopPath: path.join(here, "a", "data", "STOP"), pending: 1 });
  });

  it("keep to a ./data whose database was removed, with the policy in it", () => {
    mkdirSync(path.join(dir, "a", "data"), { recursive: true });
    writeFileSync(path.join(dir, "a", "data", "policy.json"), "{}");
    expect(pending("a").stopPath).toBe(path.join(realpathSync(dir), "a", "data", "STOP"));
  });

  it("say which folder cannot be written and what to set", () => {
    writeFileSync(path.join(dir, "home"), "a file");
    for (const args of [["metrics"], init]) {
      const { status, stderr } = run("a", args);
      expect(status).toBe(1);
      expect(stderr).toContain(`cannot write to ${path.join(dir, "home", "data")}`);
      expect(stderr).toContain("point DATA_DIR at a folder it can write");
    }
  });
});

describe("colour", () => {
  it("is for errors, not for what a command only says", async () => {
    const run = async (...args: string[]) => {
      const child = Bun.spawn([process.execPath, cli, ...args], {
        stdout: "ignore",
        stderr: "pipe",
        env: { PATH: process.env["PATH"] ?? "", HOME: dir, NIGHTPORTER_HOME: path.join(dir, "home"), FORCE_COLOR: "1" },
      });
      return child.stderr.text();
    };
    expect(await run("config", "list")).toStartWith("\n/");
    expect(await run("config", "unset", "PORT")).toContain("\u001b[31merror: PORT is not");
  });
});

describe("remote commands", () => {
  const remote = (origin: string) =>
    Bun.spawn([process.execPath, cli, "remote", "status", "--server", origin], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: dir,
        NIGHTPORTER_ENV_FILE: "none",
        NIGHTPORTER_HOME: path.join(dir, "home"),
        NIGHTPORTER_CREDENTIAL_STORE: "file",
      },
    });
  const signIn = (origin: string) => {
    const folder = path.join(dir, "home", "config");
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      path.join(folder, `${createHash("sha256").update(origin).digest("hex")}.json`),
      JSON.stringify({ origin, token: "a".repeat(64) }),
    );
  };

  it("pass on the server's reason, and say when it cannot be reached", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "this approval was already decided", code: "conflict" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no address");
    const origin = `http://127.0.0.1:${address.port}`;
    signIn(origin);
    try {
      const refused = await new Response(remote(origin).stderr).text();
      expect(refused).toContain("this approval was already decided (HTTP 409)");
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    const gone = await new Response(remote(origin).stderr).text();
    expect(gone).toContain(`Cannot reach ${origin}`);
    expect(gone).toContain("--server");
  });
});
