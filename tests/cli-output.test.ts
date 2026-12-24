import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cell, table } from "../src/cli/output.js";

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
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      env: {
        PATH: process.env["PATH"] ?? "",
        HOME: dir,
        DATA_DIR: path.join(dir, "data"),
        BRAIN: "mock",
        NIGHTPORTER_ENV_FILE: "none",
        NIGHTPORTER_HOME: path.join(dir, "home"),
      },
    });

  it("print JSON when piped", () => {
    expect(run("routine", "save", "daily", "3600", "say hello").status).toBe(0);
    const listed = run("routine", "list");
    expect(JSON.parse(listed.stdout)).toMatchObject({ routines: [{ name: "daily" }] });
    expect(JSON.parse(run("rule", "list").stdout)).toEqual([]);
    expect(JSON.parse(run("audit", "list", "--json").stdout)).toMatchObject([{ action: "routine.save" }]);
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
