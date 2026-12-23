// The whole app inside somebody else's sandbox: containers without Docker's marker
// file, published ports, networks whose only way out is a proxy, and fixed user ids.
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { sdkEnv } from "../src/agent/sdk/process.js";
import { healthChecks } from "../src/cli/doctor.js";
import { databaseSummary } from "../src/cli/data.js";
import { assessExposure } from "../src/ops/exposure.js";
import { installationDoctor } from "../src/cli/installation.js";
import { pricingDoctor } from "../src/ops/pricing-report.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { runningInContainer } from "../src/core/hosts.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { createIngressServer } from "../src/http/server.js";
import { networkEnv, proxyFor, webSocketProxy } from "../src/tools/proxy.js";
import { runCommand } from "../src/tools/sandbox.js";
import { assertPublicUrl, webFetch } from "../src/tools/web.js";

const SECRET = "test-operator-secret-0123456789";
const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((key) => [key, key.toLowerCase()]);
let root: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-sandboxes-"));
  saved = Object.fromEntries(PROXY_KEYS.map((key) => [key, process.env[key]]));
  for (const key of PROXY_KEYS) Reflect.deleteProperty(process.env, key);
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

const config = (extra: Partial<Config> = {}) =>
  loadConfig({
    dataDir: path.join(root, "data"),
    workspaceDir: path.join(root, "workspace"),
    brain: "mock",
    sandbox: "none",
    browser: false,
    approvalSecret: SECRET,
    webhookSecret: "hook",
    ...extra,
  });

describe("starting in a sandbox", () => {
  it("recognises containers and sandboxes that leave no Docker marker file", () => {
    for (const env of [
      { KUBERNETES_SERVICE_HOST: "10.0.0.1" },
      { container: "lxc" },
      { NIGHTPORTER_VERSION: "0.1.0" },
      { IS_SANDBOX: "1", SANDBOX_ID: "sbx-1" },
    ])
      expect(runningInContainer(env)).toBe(true);
  });

  it.skipIf(runningInContainer())("still refuses a wildcard bind on a plain machine", () => {
    expect(runningInContainer({})).toBe(false);
    // Set by hand on hosts to quiet other tools, so on its own it proves nothing.
    expect(runningInContainer({ IS_SANDBOX: "1" })).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("names the folder and the user when a volume is not writable", () => {
    const locked = path.join(root, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o500);
    expect(() => config({ dataDir: path.join(locked, "data") })).toThrow(
      /cannot write to .*locked.* as user \d+.*DATA_DIR/,
    );
  });

  it("answers on whatever loopback port the sandbox publishes, and nothing else", async () => {
    const runtime = createRuntime({ config: config() });
    const server = createIngressServer({ db: runtime.db, config: runtime.config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const status = (headers: Record<string, string>) =>
      new Promise<number>((resolve, reject) => {
        http
          .get({ host: "127.0.0.1", port, path: "/api/auth/status", headers }, (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          })
          .on("error", reject);
      });
    try {
      expect(await status({ host: "localhost:49153" })).toBe(200);
      expect(await status({ host: "localhost:49153", origin: "http://localhost:49153" })).toBe(200);
      expect(await status({ host: "localhost:49153", origin: "http://localhost:3000" })).toBe(403);
      expect(await status({ host: "rebound.example:49153" })).toBe(403);
      expect(await status({ host: "localhost.rebound.example:49153" })).toBe(403);
    } finally {
      server.closeAllConnections();
      server.close();
      await runtime.close();
    }
  });

  it("does not suggest installing bubblewrap where it is installed but refused", async () => {
    const runtime = createRuntime({ config: config({ sandbox: "auto" }) });
    const facts: Parameters<typeof healthChecks>[0] = {
      config: runtime.config,
      db: runtime.db,
      database: databaseSummary(runtime.config),
      exposure: assessExposure(runtime.config),
      pricing: pricingDoctor(runtime.config),
      sandbox: "none",
      sandboxProbe: "refused",
      probe: false,
      installation: { ...(await installationDoctor(runtime.config)), bubblewrap: "/usr/bin/bwrap" },
    };
    try {
      const check = (await healthChecks(facts)).find((item) => item.name === "Sandbox");
      expect(check?.detail).toContain("every shell command waits for your approval");
      expect(check?.fix).toContain("sandboxes.md");
    } finally {
      await runtime.close();
    }
  });
});

describe("a network whose only way out is a proxy", () => {
  /** A proxy that answers plain requests itself, for names this machine cannot resolve. */
  async function withProxy(work: (seen: string[]) => Promise<void>): Promise<void> {
    const seen: string[] = [];
    const proxy = http.createServer((req, res) => {
      seen.push(req.url ?? "");
      res.setHeader("content-type", "text/plain");
      res.end("through the proxy");
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address();
    process.env["HTTP_PROXY"] = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    try {
      await work(seen);
    } finally {
      proxy.closeAllConnections();
      proxy.close();
    }
  }

  it("reads a public page that only the proxy can resolve", async () => {
    await withProxy(async (seen) => {
      const page = await webFetch(config(), "http://no-such-name.invalid/page");
      expect(page.text).toBe("through the proxy");
      expect(seen).toEqual(["http://no-such-name.invalid/page"]);
    });
  });

  it("still refuses local names, private addresses and metadata behind a proxy", async () => {
    await withProxy(async (seen) => {
      for (const url of [
        "http://no-such-printer/",
        "http://no-such-nas.local/",
        "http://db.no-such.internal/",
        "http://db.no-such.internal./",
        "http://10.0.0.5/",
        "http://169.254.169.254/",
        "http://metadata.google.internal/",
      ])
        await expect(webFetch(config(), url)).rejects.toThrow(/refusing|blocked|ENOTFOUND|EAI_AGAIN/);
      expect(seen).toEqual([]);
    });
    // macOS takes five seconds to give up on a .local name.
  }, 20_000);

  it("fails as before when there is no proxy to resolve the name", async () => {
    await expect(assertPublicUrl(new URL("http://no-such-name.invalid/"), false)).rejects.toThrow();
  });

  it("follows NO_PROXY and hands websockets the proxy they need", () => {
    process.env["HTTPS_PROXY"] = "http://proxy.example:3128";
    process.env["NO_PROXY"] = "localhost, .corp.example,direct.example:8443";
    expect(proxyFor(new URL("https://api.example/"))?.host).toBe("proxy.example:3128");
    expect(proxyFor(new URL("https://git.corp.example/"))).toBeUndefined();
    expect(proxyFor(new URL("https://notcorp.example/"))).toBeDefined();
    expect(proxyFor(new URL("https://direct.example/"))).toBeDefined();
    expect(proxyFor(new URL("https://direct.example:8443/"))).toBeUndefined();
    expect(webSocketProxy("wss://gateway.discord.gg")).toEqual({ proxy: "http://proxy.example:3128/" });
    expect(webSocketProxy("wss://chat.corp.example")).toEqual({});
    process.env["NO_PROXY"] = "*";
    expect(webSocketProxy("wss://gateway.discord.gg")).toEqual({});
  });

  it("passes the proxy on to programs that need it, without its password where they must not see one", async () => {
    process.env["HTTPS_PROXY"] = "http://user:hunter2@proxy.example:3128";
    process.env["HTTP_PROXY"] = "http://proxy.example:3128";
    expect(sdkEnv(config(), root)["HTTPS_PROXY"]).toContain("hunter2");
    expect(networkEnv({ credentials: false })).toMatchObject({ HTTP_PROXY: "http://proxy.example:3128" });
    expect(networkEnv({ credentials: false })["HTTPS_PROXY"]).toBeUndefined();
    const { stdout } = await runCommand(config(), { command: "env" });
    expect(stdout).toContain("HTTP_PROXY=http://proxy.example:3128");
    expect(stdout).not.toContain("hunter2");
  });
});
