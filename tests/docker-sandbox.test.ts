import { afterEach, beforeEach, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  realpathSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Config, loadConfig } from "../src/core/config.js";
import { dockerCommand } from "../src/tools/docker.js";
import { writeFileTool } from "../src/tools/fs.js";
import { checkDocker, resolveSandbox, runCommand } from "../src/tools/sandbox.js";
import { startExecutor } from "../src/executor.js";
import { openGate } from "../src/agent/gates.js";

let root: string;
let config: Config;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "nightporter-docker-")));
  mkdirSync(path.join(root, "run"));
  config = loadConfig({
    dataDir: path.join(root, "data"),
    workspaceDir: path.join(root, "workspace"),
    executorSocket: path.join(root, "run", "job.sock"),
    sandbox: "docker",
    brain: "mock",
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("rejects incompatible backends, networking and malformed image references", async () => {
  const base = { sandbox: config.sandbox, dataDir: config.dataDir };
  expect(() => loadConfig({ ...base, engine: "claude-agent-sdk" })).toThrow("native");
  expect(() => loadConfig({ ...base, sandboxNetwork: true })).toThrow("NETWORK");
  expect(() => loadConfig({ ...base, dockerImage: "--privileged" })).toThrow("IMAGE");
  expect(resolveSandbox(config)).toBe("docker");
  await expect(runCommand(config, { command: "true", env: { SECRET: "x" } })).rejects.toThrow("environment");
  await expect(runCommand(config, { command: "true", network: true })).rejects.toThrow("networking");
  await expect(runCommand(config, { command: "true", signal: AbortSignal.abort() })).rejects.toThrow();
});

it("rejects escapes and protected workspace overlap, including aliases", () => {
  const link = path.join(config.workspaceDir, "alias");
  symlinkSync(config.dataDir, link);
  expect(() => dockerCommand(config, link, "true", 500)).toThrow("inside");
  const hidden = path.join(config.workspaceDir, ".private");
  const protectedConfig = { ...config, sandboxHidePaths: [hidden] };
  expect(() => dockerCommand(protectedConfig, config.workspaceDir, "true", 500)).toThrow("protected");
  expect(() => writeFileTool(protectedConfig, ".private/key", "x")).toThrow("protected");
  expect(() => dockerCommand({ ...config, workspaceDir: link }, link, "true", 500)).toThrow("protected");
});

it("keeps arguments after the image and mounts only the workspace", () => {
  const dir = path.join(config.workspaceDir, "a b");
  mkdirSync(dir);
  const command = "--privileged; echo hi";
  const plan = dockerCommand(config, dir, command, 500);
  expect(plan.argv.slice(-2)).toEqual(["/workspace/a b", command]);
  expect(plan.argv.filter((arg) => arg.startsWith("type=bind"))).toEqual([
    `type=bind,src=${config.workspaceDir},dst=/workspace,bind-recursive=disabled`,
  ]);
  for (const flag of [
    "--pull=never",
    "--read-only",
    "--cap-drop=ALL",
    "--network=none",
    "--pids-limit=128",
    "--memory=512m",
    "--cpus=1",
    "--security-opt=no-new-privileges",
    "--rm",
  ])
    expect(plan.argv).toContain(flag);
  expect(Object.keys(plan.env).sort()).toEqual(["DOCKER_CONFIG", "DOCKER_HOST", "HOME", "PATH"]);
  expect(plan.argv).not.toContain("--privileged");
  expect(plan.name).not.toBe(dockerCommand(config, dir, command, 500).name);
});

it("runs the verification baseline in Docker mode", async () => {
  const gate = await openGate(
    config,
    { name: "check", description: "test", tools: [], verify: "pwd", prompt: "" },
    ".",
    async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
      signal: null,
      sandboxed: true,
      timedOut: false,
      truncated: false,
    }),
  );
  expect(gate?.before?.passed).toBe(true);
});

it("caps output by bytes on both streams, and keeps the end, where the errors are", async () => {
  const run = (maxToolOutputBytes: number, command: string) =>
    runCommand({ ...config, sandbox: "none", maxToolOutputBytes }, { command });
  const long = await run(1_000, "seq 1 100000; echo 3 tests failed; seq 1 100000 >&2; echo exit 7 >&2");
  expect(long.truncated).toBe(true);
  expect(long.stdout).toStartWith("1\n2\n");
  // Lines are kept whole, and the note counts what is missing.
  expect(long.stdout).toMatch(/\n\d+\n\n\[587\d{3} bytes left out here\]\n9\d{4}\n/);
  expect(long.stdout).toEndWith("\n100000\n3 tests failed\n");
  expect(long.stderr).toEndWith("\n100000\nexit 7\n");
  expect(Buffer.byteLength(long.stdout)).toBeLessThan(1_050);
  // One long line keeps what is known of it, and is not cut in the middle of a value.
  const line = await run(
    20_000,
    `printf '{"n":['; for i in $(seq 1 9000); do printf '"value%s",' $i; done; printf '"last"]}'`,
  );
  expect(line.stdout.length).toBeGreaterThan(19_000);
  expect(line.stdout).toMatch(/"value\d+",\n\[\d+ bytes left out here\]\n"value\d+",/);
  expect(line.stdout).toEndWith('"last"]}');
  expect((await run(10_000, "head -c 50000 /dev/zero | tr '\\0' x")).stdout.length).toBeGreaterThan(9_900);
  expect(await run(5, "printf 'ééx'")).toMatchObject({ stdout: "ééx", truncated: false });
});

it("says why the executor kept nothing of a command, or did not take it", async () => {
  let ran = 0;
  let finish: () => void = () => undefined;
  const waiting = new Promise<void>((resolve) => (finish = resolve));
  const done = {
    stdout: "",
    stderr: "",
    exitCode: 0,
    signal: null,
    sandboxed: true,
    timedOut: false,
    truncated: false,
  };
  await expect(checkDocker(config)).rejects.toThrow("Is its service running?");
  const server = startExecutor(
    { socket: config.executorSocket, jobs: path.join(root, "jobs"), image: config.dockerImage },
    async (job, { command }) => {
      ran++;
      if (command === "link") symlinkSync("/etc/passwd", path.join(job, "link"));
      else await waiting;
      return done;
    },
  );
  try {
    await expect(runCommand(config, { command: "link" })).rejects.toThrow("a link, a special file");
    const slow = [runCommand(config, { command: "wait" }), runCommand(config, { command: "wait" })];
    while (ran < 3) await Bun.sleep(5);
    await expect(runCommand(config, { command: "third" })).rejects.toThrow("two other commands");
    finish();
    expect((await Promise.all(slow)).map((result) => result.exitCode)).toEqual([0, 0]);
  } finally {
    await server.stop(true);
  }
});

const containers = () =>
  execFileSync("docker", ["ps", "-q", "--filter", "label=nightporter.sandbox=true"], { encoding: "utf8" }).trim();

const { TEST_DOCKER_SANDBOX } = process.env;
it.skipIf(TEST_DOCKER_SANDBOX !== "1")(
  "isolates a real command and removes timed-out containers",
  async () => {
    const server = startExecutor({
      socket: config.executorSocket,
      jobs: path.join(root, "jobs"),
      image: config.dockerImage,
    });
    try {
      await checkDocker(config);
      mkdirSync(path.join(config.workspaceDir, "sub dir"));
      const result = await runCommand(config, {
        cwd: "sub dir",
        command: [
          "set -eu",
          "test ! -e /var/run/docker.sock",
          "test ! -e /sys/class/net/eth0",
          "if printenv NIGHTPORTER_TEST_CANARY >/dev/null; then exit 1; fi",
          "test ! -w /etc",
          "grep -q '^CapEff:.*0000000000000000' /proc/self/status",
          "pwd > result",
          "echo test >&2",
          "exit 7",
        ].join("\n"),
      });
      expect(result.stderr.trim()).toBe("test");
      expect(result.exitCode).toBe(7);
      expect(existsSync(path.join(config.workspaceDir, "sub dir/result"))).toBe(false);
      const success = await runCommand(config, { cwd: "sub dir", command: "pwd > result" });
      expect(success.exitCode).toBe(0);
      expect(readFileSync(path.join(config.workspaceDir, "sub dir/result"), "utf8").trim()).toBe("/workspace/sub dir");
      const timeout = await runCommand(config, { command: "sleep 30", timeoutMs: 1500 });
      expect(timeout.timedOut).toBe(true);
      // A timeout is reported once its container is gone.
      expect(containers()).toBe("");
      await expect(runCommand(config, { command: "sleep 30", signal: AbortSignal.timeout(1500) })).rejects.toThrow();
      // An abort returns at once, and Docker removes the container behind it: up to 5 seconds on a busy machine.
      // The container's own time limit is far later, so only the removal can end it here.
      const deadline = Date.now() + 8_000;
      while (containers() !== "" && Date.now() < deadline) await Bun.sleep(200);
      expect(containers()).toBe("");
      await expect(checkDocker({ ...config, dockerImage: "nightporter-missing:never" })).rejects.toThrow(
        "image mismatch",
      );
    } finally {
      await server.stop(true);
    }
  },
  45_000,
);

it("only sends job data to the executor and rejects caller-selected host options", async () => {
  const jobs = path.join(root, "jobs");
  let runs = 0;
  const server = startExecutor({ socket: config.executorSocket, jobs, image: config.dockerImage }, async (dir, job) => {
    runs++;
    expect(dir.startsWith(jobs + "/job-")).toBe(true);
    expect(job.cwd).toBe(".");
    expect(readFileSync(path.join(dir, "input"), "utf8")).toBe("before");
    writeFileSync(path.join(dir, "output"), "done");
    return { exitCode: 0, signal: null, stdout: "ok", stderr: "", sandboxed: true, timedOut: false, truncated: false };
  });
  try {
    const input = { cwd: ".", command: "true", tree: [], timeoutMs: 50, outputLimit: 10 };
    for (const extra of [
      { mount: "/" },
      { image: "bad" },
      { cwd: "../outside" },
      { env: {} },
      { tree: [{ name: "../outside", data: "", mode: 420 }] },
    ]) {
      const response = await fetch("http://executor/run", {
        unix: config.executorSocket,
        method: "POST",
        headers: { "if-match": JSON.stringify(config.dockerImage) },
        body: JSON.stringify({ ...input, ...extra }),
      });
      expect(response.ok).toBe(false);
    }
    expect(runs).toBe(0);
    writeFileSync(path.join(config.workspaceDir, "input"), "before");
    await runCommand(config, { command: "true" });
    expect(runs).toBe(1);
    expect(readFileSync(path.join(config.workspaceDir, "output"), "utf8")).toBe("done");
  } finally {
    await server.stop(true);
  }
  await expect(runCommand(config, { command: "true" })).rejects.toThrow();
});
