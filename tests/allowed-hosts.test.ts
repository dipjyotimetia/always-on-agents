import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readsUntrusted } from "../src/agent/sdk/gate.js";
import { sdkSandbox } from "../src/agent/sdk/process.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { hostAllowed } from "../src/tools/command-network.js";
import { allowedHostsProblem, commandsReachNetwork, probeBwrap, runCommand } from "../src/tools/sandbox.js";

let root: string;
const cleanups: Array<() => unknown> = [];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-hosts-"));
  mkdirSync(path.join(root, "workspace"));
});

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  rmSync(root, { recursive: true, force: true });
});

function config(extra: Partial<Config> = {}): Config {
  return loadConfig({
    dataDir: path.join(root, "data"),
    workspaceDir: path.join(root, "workspace"),
    brain: "mock",
    sandbox: "auto",
    ...extra,
  });
}

function withEnv(name: string, value: string): void {
  const before = process.env[name];
  process.env[name] = value;
  cleanups.push(() => {
    if (before === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = before;
  });
}

describe("the list of allowed hosts", () => {
  const allowed = (entry: string, url: string) => hostAllowed([entry], new URL(url));

  it("matches a name exactly, whatever its case or trailing dot", () => {
    expect(allowed("registry.npmjs.org", "https://Registry.npmjs.org./zod")).toBe(true);
    expect(allowed("registry.npmjs.org", "https://evil-registry.npmjs.org/")).toBe(false);
    expect(allowed("registry.npmjs.org", "https://registry.npmjs.org.evil.com/")).toBe(false);
    expect(allowed("npmjs.org", "https://registry.npmjs.org/")).toBe(false);
  });

  it("lets a wildcard cover the names below it only", () => {
    expect(allowed("*.example.com", "https://a.b.example.com/")).toBe(true);
    expect(allowed("*.example.com", "https://example.com/")).toBe(false);
    expect(allowed("*.example.com", "https://badexample.com/")).toBe(false);
  });

  it("holds an entry with a port to that port", () => {
    expect(allowed("example.com:443", "https://example.com/")).toBe(true);
    expect(allowed("example.com:443", "http://example.com/")).toBe(false);
    expect(allowed("example.com", "https://example.com:8443/")).toBe(true);
  });
});

describe("the setting", () => {
  it("reads names, wildcards and ports", () => {
    withEnv("SANDBOX_ALLOWED_HOSTS", "Registry.npmjs.org, *.example.com:443");
    expect(config().sandboxAllowedHosts).toEqual(["registry.npmjs.org", "*.example.com:443"]);
  });

  it.each(["*", "*.com", "https://example.com", "localhost", "example.com/path", "a.*.com"])("refuses %s", (entry) => {
    withEnv("SANDBOX_ALLOWED_HOSTS", entry);
    expect(() => config()).toThrow("SANDBOX_ALLOWED_HOSTS");
  });

  it("refuses combinations that would not hold", () => {
    const sandboxAllowedHosts = ["example.com"];
    expect(() => config({ sandboxAllowedHosts, sandboxNetwork: true })).toThrow("SANDBOX_NETWORK=true");
    expect(() => config({ sandboxAllowedHosts, sandbox: "none" })).toThrow("needs a sandbox");
    expect(() => config({ sandboxAllowedHosts, sandbox: "docker" })).toThrow("always offline");
  });

  it("makes command output untrusted for both engines", () => {
    expect(commandsReachNetwork(config())).toBe(false);
    const open = config({ sandboxAllowedHosts: ["example.com"] });
    expect(commandsReachNetwork(open)).toBe(true);
    expect(readsUntrusted("Bash", open)).toBe(true);
  });

  it("says when socat is missing", () => {
    const listed = config({ sandboxAllowedHosts: ["example.com"] });
    withEnv("PATH", root);
    expect(allowedHostsProblem(listed, "bwrap")).toContain("needs socat");
    expect(allowedHostsProblem(listed, "none")).toBeUndefined();
    expect(allowedHostsProblem({ ...listed, sandboxAllowedHosts: [] }, "bwrap")).toBeUndefined();
  });
});

const canRun = probeBwrap().ok && Bun.which("socat") !== null && Bun.which("curl") !== null;

describe.skipIf(!canRun)("a command held to the list", () => {
  function serve(): string {
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (request) => new Response(`got ${request.url}`),
    });
    cleanups.push(() => server.stop(true));
    return `127.0.0.1:${server.port}`;
  }
  /** Through the proxy also for a loopback address, which stands in for a host on the internet here. */
  const curl = (host: string, extra = "") => `curl -sS -m 10 --noproxy '' ${extra} http://${host}/x`;

  it("reaches a listed host, directly and through a tunnel", async () => {
    const host = serve();
    const listed = config({ sandboxAllowedHosts: [host], webFetchAllowPrivate: true });
    const result = await runCommand(listed, { command: `${curl(host)} && ${curl(host, "--proxytunnel")}` });
    expect(result).toMatchObject({ exitCode: 0, sandboxed: true, stderr: "" });
    expect(result.stdout.match(/got http/g)).toHaveLength(2);
  });

  it("refuses every other host, and names it in the output", async () => {
    const [host, other] = [serve(), serve()];
    const listed = config({ sandboxAllowedHosts: [host], webFetchAllowPrivate: true });
    const result = await runCommand(listed, { command: `${curl(other)}; ${curl(other, "--proxytunnel")}` });
    expect(result.stdout).not.toContain("got http");
    expect(result.stderr).toContain(`refused ${other}; the operator allows only`);
  });

  it("leaves no way around the proxy", async () => {
    const host = serve();
    const listed = config({ sandboxAllowedHosts: [host], webFetchAllowPrivate: true });
    const result = await runCommand(listed, { command: `curl -sS -m 5 --noproxy '*' http://${host}/x` });
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout).toBe("");
  });

  it("refuses a listed host at a private address unless those are allowed", async () => {
    const host = serve();
    const result = await runCommand(config({ sandboxAllowedHosts: [host] }), { command: curl(host) });
    expect(result.stdout).toContain("refusing to fetch a private or local address");
  });

  it("keeps a command that asked for no network offline", async () => {
    const host = serve();
    const listed = config({ sandboxAllowedHosts: [host], webFetchAllowPrivate: true });
    const result = await runCommand(listed, { command: "echo [$HTTPS_PROXY]; ls /run", network: false });
    expect(result.stdout.trim()).toBe("[]");
  });

  it("holds a command that carries a secret to the list too", async () => {
    const [host, other] = [serve(), serve()];
    const listed = config({ sandboxAllowedHosts: [host], webFetchAllowPrivate: true });
    const command = `echo $TOKEN; ${curl(host)}; ${curl(other)}`;
    const result = await runCommand(listed, { command, network: true, env: { TOKEN: "t0" }, requireSandbox: true });
    expect(result.stdout).toStartWith("t0\ngot http");
    expect(result.stderr).toContain(`refused ${other}`);
  });

  it("keeps the exit code, waits for nothing it started itself, and cleans up", async () => {
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("nightporter-net-"));
    const listed = config({ sandboxAllowedHosts: ["example.com"] });
    writeFileSync(path.join(root, "workspace", "a b.txt"), "x");
    const result = await runCommand(listed, { command: `wait; test -f "a b.txt" && echo 'it''s "$0"'; exit 7` });
    expect(result).toMatchObject({ exitCode: 7, timedOut: false, stderr: "" });
    const late = await runCommand(listed, { command: "sleep 30", timeoutMs: 300 });
    expect(late.timedOut).toBe(true);
    const left = readdirSync(tmpdir()).filter((name) => name.startsWith("nightporter-net-") && !before.includes(name));
    expect(left.filter((name) => existsSync(path.join(tmpdir(), name)))).toEqual([]);
  });

  it("gives the Claude Agent SDK the same list", () => {
    const network = (extra: Partial<Config>) => sdkSandbox(config(extra)).sandbox?.network;
    expect(network({ sandboxAllowedHosts: ["example.com"] })).toEqual({
      allowedDomains: ["example.com"],
      strictAllowlist: true,
    });
    expect(network({})).toEqual({ allowedDomains: [], strictAllowlist: true });
    expect(network({ sandboxNetwork: true })).toEqual({});
  });
});
