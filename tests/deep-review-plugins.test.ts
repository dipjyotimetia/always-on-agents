import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { z } from "zod";
import { SECRET_TOOLS, SYSTEM_TOOLS } from "../src/agent/tool-sets.js";
import { APPROVABLE_RUNTIME_TOOLS, TOOL_DEFS } from "../src/agent/tool-registry.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { routeDelivery } from "../src/gateway/index.js";
import { DeliveryRejected, DeliveryUnreachable, runDispatcher } from "../src/outbox/dispatcher.js";
import { enqueueOutbox, resolveDelivery } from "../src/outbox/store.js";
import { PluginHost } from "../src/plugins/host.js";
import { DEFAULT_POLICY, evaluatePolicy } from "../src/policy/policy.js";
import { BROWSER_TOOLS } from "../src/tools/browser.js";
import { definePlugin, type Plugin, type PluginContext } from "../src/plugins/types.js";

let root: string;
let runtime: Runtime;
const stops: AbortController[] = [];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-deep-plugins-"));
  mkdirSync(path.join(root, "data"), { recursive: true, mode: 0o700 });
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      browser: false,
      approvalSecret: "test-operator-secret-0123456789",
    },
  });
});

afterEach(async () => {
  for (const stop of stops.splice(0)) stop.abort();
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

/** Lets a test pass what the types forbid. */
const untyped = <T>(value: unknown): T => z.custom<T>().parse(value);

/** Plugins by name. Their parts are unknown on purpose: a plugin file is not type-checked. */
function host(
  setups: Record<string, (context: PluginContext) => unknown>,
  timing: { checkTimeoutMs?: number; listenerUpMs?: number } = {},
): PluginHost {
  const plugins = Object.entries(setups).map(([name, setup]): Plugin =>
    definePlugin({
      apiVersion: 1,
      name,
      description: "d",
      settings: { parse: (value) => value },
      setup: (context) => untyped(setup(context)),
    }),
  );
  writeFileSync(
    runtime.config.pluginsConfigPath,
    JSON.stringify({ plugins: Object.fromEntries(plugins.map(({ name }) => [name, {}])) }),
  );
  return new PluginHost({ db: runtime.db, config: runtime.config, secrets: runtime.secrets, plugins, ...timing });
}

function start(plugins: PluginHost): { stop: () => Promise<void> } {
  const controller = new AbortController();
  stops.push(controller);
  const running = plugins.start(controller.signal);
  return {
    stop: () => {
      controller.abort();
      return running;
    },
  };
}

const within = <T>(work: Promise<T>, ms = 2_000): Promise<T | "still pending"> =>
  Promise.race([work, Bun.sleep(ms).then(() => "still pending" as const)]);
const never = () => new Promise<never>(() => undefined);
const nextIn = (plugins: PluginHost, name: string) =>
  Date.parse(plugins.status().find((row) => row.name === name)?.nextCheckAt ?? "") - Date.now();

describe("a check's retryAt", () => {
  const asking = (retryAt: number) => () => ({
    poll: { everySeconds: 300, run: () => Promise.reject(Object.assign(new Error("429"), { retryAt })) },
  });

  it("cannot stop the plugins, check in a tight loop or wait for ever", async () => {
    const plugins = host({
      nan: asking(Number.NaN),
      endless: asking(Number.POSITIVE_INFINITY),
      seconds: asking(Math.floor(Date.now() / 1000) + 900),
      far: asking(8.64e15),
      soon: asking(Date.now() + 3_600_000),
    });
    const { stop } = start(plugins);
    await Bun.sleep(30);
    const state = (name: string) => plugins.status().find((row) => row.name === name)?.state;
    expect([state("nan"), state("endless"), state("seconds"), state("far")]).toEqual([
      "failing",
      "failing",
      "waiting",
      "waiting",
    ]);
    expect(nextIn(plugins, "nan")).toBeGreaterThan(299_000);
    expect(nextIn(plugins, "seconds")).toBeGreaterThan(29_000);
    expect(nextIn(plugins, "seconds")).toBeLessThan(31_000);
    expect(nextIn(plugins, "far")).toBeLessThan(86_401_000);
    expect(nextIn(plugins, "soon")).toBeGreaterThan(3_500_000);
    expect(await within(stop())).toBeUndefined();
  });

  it("is not the only number checked", () => {
    const plugins = host({
      a: () => ({ poll: { everySeconds: Number.POSITIVE_INFINITY, run: async () => undefined } }),
    });
    expect(plugins.problems.join()).toContain("everySeconds");
  });

  it("aside, a failure the loops do not expect stays inside the host", async () => {
    // An error whose text cannot be read makes recording the failure fail too.
    const unreadable = Object.defineProperty(new Error("x"), "message", {
      get() {
        throw new Error("no message");
      },
    });
    const plugins = host({
      bad: () => ({ start: () => Promise.reject(unreadable) }),
      good: () => ({ poll: { everySeconds: 60, run: async () => undefined } }),
    });
    const { stop } = start(plugins);
    await Bun.sleep(30);
    expect(plugins.status().find((row) => row.name === "good")?.lastCheckAt).not.toBeNull();
    expect(await within(stop())).toBeUndefined();
  });
});

describe("a plugin that ignores its signal", () => {
  it("does not hold up a check or shutdown", async () => {
    const plugins = host(
      { hung: () => ({ poll: { everySeconds: 60, run: never }, start: never }) },
      { checkTimeoutMs: 50 },
    );
    const { stop } = start(plugins);
    await Bun.sleep(150);
    expect(plugins.status()[0]).toMatchObject({
      state: "failing",
      error: expect.stringContaining("did not finish within"),
    });
    expect(plugins.status()[0]?.lastCheckAt).not.toBeNull();
    const again = plugins.checkNow("hung").catch((error: unknown) => String(error));
    expect(await within(again)).toContain("did not finish");
    expect(await within(stop())).toBeUndefined();
  });

  it("does not hold up a run that calls its tool", async () => {
    const plugins = host({
      t: () => ({
        tools: [
          { name: "go", description: "d", input: { type: "object", properties: {} }, readOnly: true, run: never },
        ],
      }),
    });
    const call = plugins
      .callTool("plugin_t__go", {}, AbortSignal.timeout(50))
      .catch((error: unknown) => (error instanceof Error ? error.name : error));
    expect(await within(call)).toBe("TimeoutError");
  });
});

describe("plugin delivery", () => {
  const status = () =>
    runtime.db
      .query<{ status: string; attempts: number; meta: string }, []>(
        "SELECT status, attempts, meta FROM outbox ORDER BY id DESC",
      )
      .get();
  const dispatch = async (plugins: PluginHost) => {
    enqueueOutbox(runtime.db, {
      channel: "external",
      body: "To: @ann\n\nhi",
      meta: { external: { to: ["@ann"], body: "hi" } },
    });
    await runDispatcher({
      db: runtime.db,
      config: runtime.config,
      once: true,
      deliver: routeDelivery({ connectors: plugins.connectors() }),
    });
  };

  it("is retried only when the plugin says that nothing was sent", async () => {
    await dispatch(
      host({
        a: () => ({
          outbound: {
            accepts: () => true,
            deliver: () => Promise.reject(Object.assign(new Error("HTTP 429"), { notSent: true })),
          },
        }),
      }),
    );
    expect(status()).toMatchObject({ status: "pending", attempts: 1, meta: expect.stringContaining("HTTP 429") });
    await dispatch(
      host({ a: () => ({ outbound: { accepts: () => true, deliver: () => Promise.reject(new Error("lost")) } }) }),
    );
    expect(status()).toMatchObject({ status: "failed", meta: expect.stringContaining("uncertain") });
  });

  it("passes over a plugin whose accepts throws, and keeps this", async () => {
    class Sender {
      sent: string[] = [];
      accepts() {
        return true;
      }
      async deliver(message: { body: string }) {
        this.sent.push(message.body);
      }
    }
    const sender = new Sender();
    await dispatch(
      host({
        broken: () => ({
          outbound: {
            accepts: () => {
              throw new Error("no");
            },
            deliver: async () => undefined,
          },
        }),
        sender: () => ({ outbound: sender }),
      }),
    );
    expect(sender.sent).toEqual(["hi"]);
    expect(status()?.status).toBe("sent");
  });

  it("does not count attempts that reached nobody as refusals", async () => {
    const row = enqueueOutbox(runtime.db, { body: "hi" });
    const attempt = async (error: Error) => {
      runtime.db.run("UPDATE outbox SET updated_at = '2020-01-01T00:00:00.000Z'");
      await runDispatcher({
        db: runtime.db,
        config: runtime.config,
        once: true,
        deliver: () => {
          throw error;
        },
      });
      return status()?.status;
    };
    for (let at = 0; at < 6; at++) expect(await attempt(new DeliveryUnreachable("down"))).toBe("pending");
    for (let at = 0; at < 4; at++) expect(await attempt(new DeliveryRejected("no"))).toBe("pending");
    expect(await attempt(new DeliveryRejected("no"))).toBe("failed");
    // The operator's retry starts over.
    expect(resolveDelivery(runtime.db, row.id, "retry")).toBe(true);
    expect(await attempt(new DeliveryRejected("no"))).toBe("pending");
  });
});

describe("plugin health", () => {
  it("shows a connection that fails even when checks work", async () => {
    const plugins = host({
      s: () => ({
        poll: { everySeconds: 60, run: async () => undefined },
        start: () => Promise.reject(new Error("bad token")),
      }),
    });
    const { stop } = start(plugins);
    await Bun.sleep(30);
    await plugins.checkNow("s");
    expect(plugins.notWorking()).toEqual([{ name: "s", state: "failing", error: "bad token" }]);
    await stop();
  });

  it("clears a connection's failure once it has stayed open", async () => {
    let tries = 0;
    const plugins = host(
      { s: () => ({ start: () => (tries++ === 0 ? Promise.reject(new Error("refused once")) : never()) }) },
      { listenerUpMs: 50 },
    );
    const { stop } = start(plugins);
    await Bun.sleep(30);
    expect(plugins.status()[0]?.state).toBe("failing");
    await Bun.sleep(2_200);
    expect(tries).toBe(2);
    expect(plugins.status()[0]).toMatchObject({ state: "running", error: null });
    await stop();
  });
});

describe("mistakes in a plugin file", () => {
  const tool = {
    name: "go",
    description: "d",
    input: { type: "object", properties: {} },
    readOnly: true,
    run: async () => "x",
  };

  it("are found when it is set up", () => {
    const plugins = host({
      a: () => Promise.resolve({}),
      b: () => undefined,
      c: () => ({ tools: [{ ...tool, input: undefined }] }),
      d: () => ({ tools: [{ ...tool, run: "go" }] }),
      e: () => ({ tools: [tool] }),
    });
    expect(plugins.names).toEqual(["e"]);
    expect(plugins.problems).toEqual([
      expect.stringContaining("not a promise"),
      expect.stringContaining("must return an object"),
      expect.stringContaining("needs an input"),
      expect.stringContaining("needs a run function"),
    ]);
  });

  it("do not lose or half-save events", async () => {
    let context: PluginContext | undefined;
    host({
      a: (given) => {
        context = given;
        return {};
      },
    });
    const { emit, state, transaction } = context!;
    expect(() => emit(untyped({ topic: "t", title: "x", data: {} }))).toThrow("needs id");
    expect(() => emit({ id: "1", topic: "", title: "x", data: {} })).toThrow("needs topic");
    expect(() =>
      transaction(async () => {
        state.set("cursor", 9);
        await Bun.sleep(1);
        throw new Error("late");
      }),
    ).toThrow("must not be async");
    await Bun.sleep(10);
    expect(state.get("cursor")).toBeUndefined();
  });

  it("turn a result that is not text into text", async () => {
    const results: unknown[] = [{ ok: 1 }, undefined, 5n, "text"];
    const plugins = host({ a: () => ({ tools: [{ ...tool, run: async () => results.shift() }] }) });
    const call = () => plugins.callTool("plugin_a__go", {}, new AbortController().signal);
    expect([await call(), await call(), await call(), await call()]).toEqual(['{"ok":1}', "(no output)", "5", "text"]);
  });
});

describe("the service process", () => {
  const run = (serve: string, options = "") => {
    const file = path.join(root, "serve.ts");
    writeFileSync(
      file,
      `import { guardProcess } from ${JSON.stringify(path.join(import.meta.dir, "../src/ops/service-process.ts"))};
      await guardProcess(async () => { ${serve} }, { ${options} });`,
    );
    return Bun.spawn([process.execPath, file], { stdout: "pipe", stderr: "pipe" });
  };

  it("logs a forgotten rejection and goes on, then exits although a timer is left", async () => {
    const proc = run(
      `setInterval(() => {}, 1000); void Promise.reject(new Error("stray")); await Bun.sleep(100); console.log("still here");`,
    );
    expect(await within(proc.exited, 4_000)).toBe(0);
    expect(await new Response(proc.stdout).text()).toContain("still here");
    expect(await new Response(proc.stderr).text()).toContain("stray");
  });

  it("still exits on an uncaught exception", async () => {
    const proc = run(
      `setTimeout(() => { throw new Error("broken"); }, 10); await new Promise((resolve) => setTimeout(resolve, 60_000));`,
    );
    expect(await within(proc.exited, 4_000)).toBe(1);
  });

  it("exits after SIGTERM even when something never stops", async () => {
    const proc = run(
      `setInterval(() => {}, 1000); console.log("ready"); await new Promise(() => {});`,
      "stopLimitMs: 100",
    );
    await proc.stdout.getReader().read();
    proc.kill("SIGTERM");
    expect(await within(proc.exited, 4_000)).toBe(1);
  });
});

describe("the plugin interface", () => {
  const file = (name: string, source: string) => {
    const dir = path.join(runtime.config.dataDir, "plugins");
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true, mode: 0o755 });
    writeFileSync(path.join(dir, name), source, { mode: 0o644 });
  };
  const load = (...names: string[]) => {
    writeFileSync(
      runtime.config.pluginsConfigPath,
      JSON.stringify({ plugins: Object.fromEntries(names.map((name) => [name, {}])) }),
    );
    return new PluginHost({ db: runtime.db, config: runtime.config, secrets: runtime.secrets });
  };

  it("imports nothing, so that it stands on its own beside a plugin", () => {
    const types = path.join(import.meta.dir, "../src/plugins/types.ts");
    expect(new Bun.Transpiler({ loader: "ts" }).scanImports(readFileSync(types, "utf8"))).toEqual([]);
    expect(readFileSync(types, "utf8")).not.toMatch(/^import /m);
    file("own/plugin-api.ts", readFileSync(types, "utf8"));
    file("own/node_modules/dep/package.json", '{"name":"dep","type":"module","exports":"./index.js"}');
    file("own/node_modules/dep/index.js", 'export const label = "from a dependency";');
    file(
      "own/index.ts",
      `import { definePlugin } from "./plugin-api.ts"; import { label } from "dep";
      export default definePlugin<unknown>({ apiVersion: 1, name: "own", description: "d", settings: { parse: (value: unknown) => value },
        setup: () => ({ status: () => [{ label, value: "yes" }] }) });`,
    );
    const plugins = load("own");
    expect(plugins.problems).toEqual([]);
    expect(plugins.status()[0]?.facts).toEqual([{ label: "from a dependency", value: "yes" }]);
  });

  it("says that a plugin is for another version, whatever its shape, or that it names none", () => {
    file("next.ts", 'export default { apiVersion: 2, name: "next", create() {} };');
    file("none.ts", 'export default { name: "none", description: "d", settings: { parse() {} }, setup: () => ({}) };');
    expect(load("next", "none").problems).toEqual([
      expect.stringContaining("written for plugin API 2"),
      expect.stringContaining("needs apiVersion: 1"),
    ]);
  });

  it("runs the operator's own file when a built-in plugin has the same name", () => {
    file(
      "x.ts",
      'export default { apiVersion: 1, name: "x", description: "mine", settings: { parse() {} }, setup: () => ({}) };',
    );
    expect(load("x").status()).toEqual([
      expect.objectContaining({ name: "x", description: "mine", builtIn: false, state: "running" }),
    ]);
  });

  it("refuses what would silently do nothing, or run without asking", () => {
    const go = { name: "go", description: "d", input: { type: "object", properties: {} }, run: async () => "" };
    const plugins = host({
      a: () => ({ pol: { everySeconds: 60, run: async () => undefined } }),
      b: () => ({ poll: { everySeconds: 60 } }),
      c: () => ({ start: true }),
      d: () => ({ tools: [{ ...go, readOnly: "false" }] }),
    });
    expect(plugins.names).toEqual([]);
    expect(plugins.problems).toEqual(
      ["setup returned pol", "poll needs a run", "start must be", "needs readOnly"].map((text) =>
        expect.stringContaining(text),
      ),
    );
  });

  it("gives outbound the approved message, not the outbox's row", async () => {
    let seen: unknown;
    const [connector] = host({
      a: () => ({
        outbound: {
          accepts: () => true,
          deliver: async (message: unknown) => {
            seen = message;
          },
        },
      }),
    }).connectors();
    const row = {
      id: 1,
      inboxId: "default",
      channel: "external",
      body: "To: @ann",
      meta: { deferredId: "d", external: { to: ["@ann"], subject: "s", body: "hi" } },
      idempotencyKey: "k",
    };
    await connector?.deliver(row, new AbortController().signal);
    expect(seen).toEqual({ to: ["@ann"], cc: [], subject: "s", body: "hi", idempotencyKey: "k" });
  });

  it("logs under the plugin's name, without secrets", async () => {
    let context: PluginContext | undefined;
    host({
      a: (given) => {
        context = given;
        return {};
      },
    });
    process.env["DEEP_PLUGIN_KEY"] = "a-very-secret-key";
    const lines = spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await context?.secret("env:DEEP_PLUGIN_KEY");
      context?.log("with a-very-secret-key", { type: "audit", plugin: "b", url: "https://x/?key=a-very-secret-key" });
      context?.log("odd", { big: 5n });
      const written = lines.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(written).toEqual([
        expect.objectContaining({
          type: "plugin.log",
          plugin: "a",
          fields: expect.objectContaining({ type: "audit" }),
        }),
        expect.objectContaining({ type: "plugin.log", message: "odd" }),
      ]);
      expect(JSON.stringify(written)).not.toContain("a-very-secret-key");
    } finally {
      lines.mockRestore();
      delete process.env["DEEP_PLUGIN_KEY"];
    }
  });
});

describe("a built-in tool", () => {
  // docs/development.md, "Add a tool": what a forgotten step would leave broken without a word.
  const asks = (name: string, tainted: boolean) =>
    evaluatePolicy(DEFAULT_POLICY, { tool: name, args: {}, tainted }).decision === "ask";

  it("has a default policy, and can run after an approval when it may ask", () => {
    const names = TOOL_DEFS.map((def) => def.name);
    expect(names.filter((name) => !Object.hasOwn(DEFAULT_POLICY.defaults, name))).toEqual([]);
    const runs = new Set([...SYSTEM_TOOLS, ...BROWSER_TOOLS, ...SECRET_TOOLS, ...APPROVABLE_RUNTIME_TOOLS]);
    expect(names.filter((name) => (asks(name, false) || asks(name, true)) && !runs.has(name))).toEqual([]);
  });
});

describe("a plugin that answers with a promise where a value is needed", () => {
  const message = {
    id: 1,
    inboxId: "default",
    channel: "external",
    body: "hi",
    meta: { external: { to: ["@ann"], body: "hi" } },
    idempotencyKey: "k",
  };

  it("does not take every approved message", () => {
    const plugins = host({ a: () => ({ outbound: { accepts: async () => false, deliver: async () => undefined } }) });
    expect(plugins.connectors().map((connector) => connector.accepts(message))).toEqual([false]);
  });

  it("does not send the control UI facts it cannot list", () => {
    const plugins = host({ a: () => ({ status: async () => [] }), b: () => ({ status: () => ({ label: "x" }) }) });
    const facts = (name: string) => plugins.status().find((row) => row.name === name)?.facts;
    expect(facts("a")).toEqual([
      { label: "Status", value: expect.stringContaining("must not be async"), problem: true },
    ]);
    expect(facts("b")).toEqual([{ label: "Status", value: expect.stringContaining("list of facts"), problem: true }]);
  });

  it("is refused at setup when it could never deliver", () => {
    expect(host({ a: () => ({ outbound: { accepts: () => true } }) }).problems).toEqual([
      expect.stringContaining("deliver function"),
    ]);
  });
});
