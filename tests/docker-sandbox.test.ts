import { afterEach, beforeEach, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Config, loadConfig } from "../src/core/config.js";
import { dockerCommand } from "../src/tools/docker.js";
import { writeFileTool } from "../src/tools/fs.js";
import { checkDocker, resolveSandbox, runCommand } from "../src/tools/sandbox.js";
import { openGate } from "../src/agent/gates.js";

let root: string;
let config: Config;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "aoa-docker-"));
  config = loadConfig({ dataDir: path.join(root, "data"), sandbox: "docker", brain: "mock" });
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
  const plan = dockerCommand({ ...config, readRoots: [root] }, dir, command, 500);
  expect(plan.argv.slice(-2)).toEqual(["/workspace/a b", command]);
  expect(plan.argv.filter(arg => arg.startsWith("type=bind"))).toEqual([
    `type=bind,src=${config.workspaceDir},dst=/workspace,bind-recursive=disabled`,
  ]);
  for (const flag of ["--pull=never", "--read-only", "--cap-drop=ALL", "--network=none", "--pids-limit=128",
    "--memory=512m", "--cpus=1", "--security-opt=no-new-privileges", "--rm"]) expect(plan.argv).toContain(flag);
  expect(Object.keys(plan.env).sort()).toEqual(["DOCKER_CONFIG", "DOCKER_HOST", "HOME", "PATH"]);
  expect(plan.argv).not.toContain("--privileged");
  expect(plan.name).not.toBe(dockerCommand(config, dir, command, 500).name);
});

it("runs the verification baseline in Docker mode", async () => {
  const gate = await openGate(config, { name: "check", description: "test", tools: [], verify: "pwd", prompt: "" },
    ".", async () => ({ stdout: "", stderr: "", exitCode: 0, signal: null, sandboxed: true, timedOut: false, truncated: false }));
  expect(gate?.before?.passed).toBe(true);
});

it("caps output by bytes on both streams", async () => {
  const result = await runCommand({ ...config, sandbox: "none", maxToolOutputBytes: 4 },
    { command: "printf 'ééx'; printf '12345' >&2" });
  expect(result.truncated).toBe(true);
  expect(result.stdout).toBe("éé");
  expect(result.stderr).toBe("1234");
});

const { TEST_DOCKER_SANDBOX } = process.env;
it.skipIf(TEST_DOCKER_SANDBOX !== "1")("isolates a real command and removes timed-out containers", async () => {
  await checkDocker(config);
  mkdirSync(path.join(config.workspaceDir, "sub dir"));
  const result = await runCommand(config, { cwd: "sub dir", command: [
    "set -eu", "test ! -e /var/run/docker.sock", "test ! -e /sys/class/net/eth0",
    "if printenv AOA_TEST_CANARY >/dev/null; then exit 1; fi", "test ! -w /etc", "grep -q '^CapEff:.*0000000000000000' /proc/self/status",
    "pwd > result", "echo test >&2", "exit 7",
  ].join("\n") });
  expect(result.stderr.trim()).toBe("test");
  expect(result.exitCode).toBe(7);
  expect(readFileSync(path.join(config.workspaceDir, "sub dir/result"), "utf8").trim()).toBe("/workspace/sub dir");
  const timeout = await runCommand(config, { command: "sleep 30", timeoutMs: 1500 });
  expect(timeout.timedOut).toBe(true);
  const cancelled = await runCommand(config, { command: "sleep 30", signal: AbortSignal.timeout(1500) });
  expect(cancelled.exitCode).not.toBe(0);
  expect(execFileSync("docker", ["ps", "-q", "--filter", "label=always-on-agents.sandbox=true"], { encoding: "utf8" }).trim()).toBe("");
  await expect(checkDocker({ ...config, dockerImage: "aoa-missing:never" })).rejects.toThrow("probe failed");
}, 30000);
