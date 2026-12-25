import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import type { AgentMessage, Brain, BrainInput, BrainOutput, ToolCall } from "../src/agent/types.js";
import { eventLinks } from "../src/agent/event-trust.js";
import { policyVerdict } from "../src/agent/verdict.js";
import { SeenLinks } from "../src/agent/seen-links.js";
import { createPermissionGate } from "../src/agent/sdk/gate.js";
import type { Config } from "../src/core/config.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { insertEvent, type InboxEvent } from "../src/inbox/store.js";
import { getDeferredCall, submitApproval } from "../src/permissions/defer.js";
import { DEFAULT_POLICY } from "../src/policy/policy.js";
import { BrowserManager, runBrowserTool } from "../src/tools/browser.js";
import { startEgressProxy } from "../src/tools/egress.js";
import { absoluteLinks, describeElement, filledFields, maskFields } from "../src/tools/page-snapshot.js";
import { webSearch } from "../src/tools/search.js";
import { parseJsonObject } from "../src/util/json.js";
import { describeCall } from "../ui/src/lib/describe-call.js";
import { chromiumPath } from "./helpers/chromium.js";

let root: string;
let runtime: Runtime;
const cleanups: Array<() => unknown> = [];

function config(extra: Partial<Config> = {}): Partial<Config> {
  return {
    dataDir: path.join(root, "data"),
    workspaceDir: path.join(root, "workspace"),
    brain: "mock",
    sandbox: "none",
    compactWithModel: false,
    approvalSecret: "test-operator-secret-0123456789",
    maxRunsPerDay: 1000,
    ...(chromiumPath ? { browserExecutable: chromiumPath } : {}),
    ...extra,
  };
}

/** Start again with other settings or another model. */
async function restart(extra: Partial<Config>, brain?: Brain): Promise<void> {
  await runtime.close();
  runtime = createRuntime({ config: config(extra), ...(brain ? { brain } : {}) });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-web-"));
  runtime = createRuntime({ config: config() });
});

afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

function serve(pages: Record<string, string | ((request: Request) => Response)>): string {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const page = pages[new URL(request.url).pathname];
      if (page === undefined) return new Response("not found", { status: 404 });
      return typeof page === "string"
        ? new Response(page, { headers: { "content-type": "text/html" } })
        : page(request);
    },
  });
  cleanups.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}`;
}

let seq = 0;
const call = (name: string, args: Record<string, unknown>): ToolCall => ({
  id: `call-${++seq}`,
  name,
  arguments: args,
});
const results = (messages: AgentMessage[]) => messages.filter((m) => m.role === "tool").map((m) => m.content);

/** A model that makes these calls in order, one a turn, then stays silent. */
function calls(...steps: Array<(results: string[]) => ToolCall>): Brain & { seen: string[]; inputs: BrainInput[] } {
  const brain: Brain & { seen: string[]; inputs: BrainInput[] } = {
    seen: [],
    inputs: [],
    async complete(input): Promise<BrainOutput> {
      const done = results(input.messages);
      brain.inputs.push(input);
      brain.seen = done;
      const step = steps[done.length];
      return { type: "tool_calls", toolCalls: [step ? step(done) : call("record_silence", { reason: "done" })] };
    },
  };
  return brain;
}

const refOf = (snapshot: string, pattern: RegExp): string => {
  const line = snapshot.split("\n").find((item) => pattern.test(item));
  const ref = line && /\[ref=((?:f\d+)?e\d+)\]/.exec(line)?.[1];
  if (!ref) throw new Error(`no element matches ${pattern} in\n${snapshot}`);
  return ref;
};

describe("page snapshot", () => {
  it("does not take a ref a page wrote into its own text", () => {
    const page = [
      '- button "Cancel [ref=e9]" [ref=e1]',
      '- paragraph [ref=e2]: "Delete [ref=e9]"',
      '- button "Pay now" [ref=e9]',
    ].join("\n");
    expect(describeElement(page, "e9")).toBe('button "Pay now"');
    expect(describeElement(page, "e5")).toBeUndefined();
  });

  it("hides the value of a field, wherever the outline puts it", () => {
    const page = [
      '- textbox "PIN" [ref=e1]: "1234"',
      '- textbox "Password" [ref=e2]:',
      "  - /placeholder: secret",
      "  - text: hunter2",
      '- textbox "Empty" [ref=e3]',
    ].join("\n");
    expect(filledFields(page)).toEqual(["e1", "e2"]);
    const masked = maskFields(page, new Set(["e1", "e2"]));
    expect(masked).not.toContain("1234");
    expect(masked).not.toContain("hunter2");
    expect(masked).toContain("/placeholder: secret");
  });

  it("writes links in full, each against its own frame", () => {
    const page = [
      "- link [ref=e1]:",
      "  - /url: /a?b=1",
      "- iframe [ref=e2]:",
      "  - /baseURI: https://other.example/x/",
      "  - link [ref=f1e1]:",
      "    - /url: y",
      "- link [ref=e3]:",
      "  - /url: z",
    ].join("\n");
    const out = absoluteLinks(page, "https://site.example/dir/page");
    expect(out).toContain("https://site.example/a?b=1");
    expect(out).toContain("https://other.example/x/y");
    expect(out).toContain("https://site.example/dir/z");
  });
});

describe("addresses an untrusted run may open", () => {
  const verdict = (mode: Config["webReadUntrusted"], links: SeenLinks, name: string, args: Record<string, unknown>) =>
    policyVerdict(
      { config: { ...runtime.config, webReadUntrusted: mode }, policy: DEFAULT_POLICY, taint: { value: true }, links },
      call(name, args),
    ).decision;

  it("matches whole addresses only", () => {
    const links = new SeenLinks();
    links.add("See https://a.example/list?page=2, and (https://b.example).");
    for (const url of ["https://a.example/list?page=2", "https://b.example", "https://b.example/"])
      expect(links.has(url)).toBe(true);
    for (const url of [
      "https://a.example/list?page=2&x=secret",
      "https://a.example/list",
      "https://a.example/list?page=2#secret",
      "https://b.example/secret",
      "ftp://a.example/",
    ]) {
      expect(links.has(url)).toBe(false);
    }
  });

  it("reads a question mark after an address as the end of a sentence", () => {
    const links = new SeenLinks();
    links.add(JSON.stringify({ text: "What is on https://a.example/plans?\nOr is it https://b.example/plans?" }));
    expect(links.has("https://a.example/plans")).toBe(true);
    expect(links.has("https://b.example/plans")).toBe(true);
    links.add("https://c.example/plans?id=7 https://c.example/x?&id=7");
    expect(links.has("https://c.example/plans")).toBe(false);
    expect(links.has("https://c.example/x")).toBe(false);
  });

  it("follows links it was given and asks for ones the model composed", () => {
    const links = new SeenLinks();
    links.add("https://a.example/page");
    expect(verdict("links", links, "web_fetch", { url: "https://a.example/page" })).toBe("allow");
    expect(verdict("links", links, "browser_navigate", { url: "https://a.example/page" })).toBe("allow");
    expect(verdict("links", links, "web_fetch", { url: "https://a.example/page?leak=1" })).toBe("ask");
    expect(verdict("links", links, "web_search", { query: "x" })).toBe("allow");
    expect(verdict("links", links, "browser_type", { ref: "e1", text: "x" })).toBe("ask");
    expect(verdict("any", links, "web_fetch", { url: "https://new.example/" })).toBe("allow");
    expect(verdict("ask", links, "web_fetch", { url: "https://a.example/page" })).toBe("ask");
    expect(verdict("ask", links, "web_search", { query: "x" })).toBe("ask");
  });

  it("does not count addresses the model wrote to itself", () => {
    const event = (source: string, payload: unknown): InboxEvent => ({
      id: 1,
      inbox_id: "default",
      source,
      source_id: "1",
      session_key: "s",
      payload: JSON.stringify(payload),
      status: "pending",
      attempts: 0,
      max_attempts: 1,
      outage_attempts: 0,
      next_attempt_at: null,
      last_error: null,
      routine: null,
      created_at: "",
      updated_at: "",
    });
    expect(eventLinks([event("cli", { text: "read https://a.example/x" })]).has("https://a.example/x")).toBe(true);
    expect(eventLinks([event("timer", { note: "https://a.example/x" })]).has("https://a.example/x")).toBe(false);
    expect(eventLinks([event("task", { goal: "https://a.example/x" })]).has("https://a.example/x")).toBe(true);
    expect(eventLinks([event("task", { goal: "https://a.example/x", tainted: true })]).has("https://a.example/x")).toBe(
      false,
    );
  });

  it("lets a subagent read on from page to page, but not to an address of its own", async () => {
    const base = serve({
      "/": '<a href="/two?x=1&amp;y=2">next</a>',
      "/two": "<p>the second page</p>",
      "/leak": "<p>leaked</p>",
    });
    const brain: Brain & { reports: string[] } = {
      reports: [],
      async complete(input) {
        const done = results(input.messages);
        const isSub = !input.tools.some((tool) => tool.name === "delegate");
        if (!isSub) {
          if (done.length === 0)
            return { type: "tool_calls", toolCalls: [call("delegate", { tasks: [{ goal: `Read ${base}/` }] })] };
          brain.reports.push(done[0]!);
          return { type: "tool_calls", toolCalls: [call("record_silence", { reason: "done" })] };
        }
        const url = [`${base}/`, `${base}/two?x=1&y=2`, `${base}/leak?data=1`][done.length];
        if (url) return { type: "tool_calls", toolCalls: [call("web_fetch", { url })] };
        return { type: "message", content: done.join("\n---\n") };
      },
    };
    await restart({ webFetchAllowPrivate: true, subagentMaxDepth: 1 }, brain);
    insertEvent(runtime.db, { source: "cli", sourceId: "r1", sessionKey: "r", payload: { text: "research" } });
    await runtime.runOnce();
    expect(brain.reports[0]).toContain("the second page");
    expect(brain.reports[0]).toContain("needs operator approval");
    expect(brain.reports[0]).not.toContain("leaked");
  });
});

describe("web_fetch", () => {
  /** What web_fetch gives the model for each address, through a run. */
  async function read(base: string, paths: string[], extra: Partial<Config> = {}): Promise<string[]> {
    const brain = calls(...paths.map((item) => () => call("web_fetch", { url: `${base}${item}` })));
    await restart({ webFetchAllowPrivate: true, ...extra }, brain);
    insertEvent(runtime.db, {
      source: "cli",
      sourceId: "1",
      sessionKey: "s",
      payload: { text: paths.map((item) => `${base}${item}`).join(" ") },
    });
    await runtime.runOnce();
    return brain.seen;
  }
  const page = (bytes: number[], type: string) => () =>
    new Response(new Uint8Array(bytes), { headers: { "content-type": type } });

  it("reads pages in the character set they name", async () => {
    const meta = [...Buffer.from('<meta charset="windows-1252"><p>caf')];
    const base = serve({
      "/header": page([0x63, 0x61, 0x66, 0xe9], "text/plain; charset=iso-8859-1"),
      "/meta": page([...meta, 0xe9, 0x20, 0x80], "text/html"),
      "/japanese": page([0x93, 0xfa, 0x96, 0x7b], "text/plain; charset=Shift_JIS"),
      "/unknown": page([0x68, 0x69], "text/plain; charset=klingon"),
      "/claims": page([...Buffer.from('<?xml version="1.0" encoding="utf-16"?><a>olé</a>')], "text/xml"),
    });
    const seen = await read(base, ["/header", "/meta", "/japanese", "/unknown", "/claims"]);
    expect(seen[4]).toContain("<a>olé</a>");
    expect(seen[0]).toContain('"text":"café"');
    expect(seen[1]).toContain('"text":"café €"');
    expect(seen[2]).toContain('"text":"日本"');
    expect(seen[3]).toContain('"text":"hi"');
  });

  it("says that a picture is no text and that a long page was cut", async () => {
    const base = serve({
      "/picture": page([0x89, 0x50, 0x4e, 0x47, 0, 0], "image/png"),
      "/unnamed": page([1, 0, 2], "application/octet-stream"),
      "/long": `<p>${"word ".repeat(500)}</p>`,
      "/short": `<p>${"word ".repeat(10)}</p>`,
    });
    const seen = await read(base, ["/picture", "/unnamed", "/long", "/short"], { webFetchMaxBytes: 1000 });
    expect(seen[0]).toContain("this is not text (image/png, 6 bytes)");
    expect(seen[1]).toContain("this is not text (application/octet-stream, 3 bytes)");
    expect(seen[2]).toMatch(/only the first \d+ bytes of the page were read/);
    expect(seen[3]).not.toContain("only the first");
  });
});

describe("web search", () => {
  it("asks SearXNG and gives back results without the query", async () => {
    let asked = "";
    const base = serve({
      "/sub/search": (request) => {
        asked = new URL(request.url).search;
        return Response.json({
          results: [
            { title: "A metric", url: null, content: "42" },
            { title: "One <b>x</b>", url: "https://one.example/", content: "first" },
            { title: null, url: "https://two.example/" },
          ],
        });
      },
    });
    const out = await webSearch({ ...runtime.config, searxngUrl: `${base}/sub` }, "my query", 1);
    expect(asked).toBe("?q=my+query&format=json");
    expect(out).toContain("https://one.example/");
    expect(out).not.toContain("two.example");
    expect(out).not.toContain("my query");
  });

  it("tells engines that did not answer from a search that found nothing", async () => {
    let answer: unknown = { results: [], unresponsive_engines: [] };
    const base = serve({
      "/search": () => (typeof answer === "string" ? new Response(answer) : Response.json(answer)),
    });
    const search = () => webSearch({ ...runtime.config, searxngUrl: base }, "q");
    expect(await search()).toBe("no results");
    const silent = [
      ["google", "CAPTCHA"],
      ["bing", "timeout"],
    ];
    answer = { results: [], unresponsive_engines: silent };
    await expect(search()).rejects.toThrow("got no answer from google (CAPTCHA), bing (timeout)");
    answer = { results: [{ title: "T", url: "https://t.example/" }], unresponsive_engines: silent };
    expect(await search()).toContain("https://t.example/");
    answer = "<html>a login page</html>";
    await expect(search()).rejects.toThrow("did not answer with JSON; check SEARXNG_URL");
  });

  it("sends the Brave key as a header and reports a refusal", async () => {
    const real = globalThis.fetch;
    let headers = new Headers();
    let status = 200;
    globalThis.fetch = Object.assign(
      async (_url: unknown, init?: RequestInit) => {
        headers = new Headers(init?.headers);
        return Response.json(
          {
            web: { results: [{ title: "T", url: "https://t.example/", description: "It&#x27;s <strong>D</strong>" }] },
          },
          { status },
        );
      },
      { preconnect: real.preconnect },
    );
    cleanups.push(() => {
      globalThis.fetch = real;
    });
    const settings = { ...runtime.config, braveSearchApiKey: "brave-key" };
    expect(await webSearch(settings, "q")).toContain("https://t.example/\n   It's D");
    expect(headers.get("x-subscription-token")).toBe("brave-key");
    status = 401;
    await expect(webSearch(settings, "q")).rejects.toThrow("401");
  });
});

describe("browser egress proxy", () => {
  const ask = (server: string, target: string, auth: string | undefined) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const proxy = new URL(server);
      http
        .get(
          {
            host: proxy.hostname,
            port: proxy.port,
            path: target,
            headers: {
              host: new URL(target).host,
              ...(auth ? { "proxy-authorization": `Basic ${Buffer.from(auth).toString("base64")}` } : {}),
            },
          },
          (response) => {
            let body = "";
            response
              .setEncoding("utf8")
              .on("data", (chunk: string) => {
                body += chunk;
              })
              .on("end", () => resolve({ status: response.statusCode ?? 0, body }));
          },
        )
        .on("error", reject);
    });

  it("serves only its own browser and only allowed addresses", async () => {
    const base = serve({ "/": (request) => new Response(`private ${request.headers.get("proxy-authorization")}`) });
    const strict = await startEgressProxy(false);
    const open = await startEgressProxy(true);
    cleanups.push(
      () => strict.close(),
      () => open.close(),
    );
    expect((await ask(open.server, `${base}/`, undefined)).status).toBe(407);
    expect((await ask(open.server, `${base}/`, "browser:wrong")).status).toBe(407);
    expect(await ask(open.server, `${base}/`, `${open.username}:${open.password}`)).toEqual({
      status: 200,
      body: "private null",
    });
    expect((await ask(strict.server, `${base}/`, `${strict.username}:${strict.password}`)).status).toBe(403);
  });
});

describe("a command held to a list of hosts", () => {
  it("tells a host it may not reach from one that does not answer", async () => {
    const socket = path.join(root, "egress.sock");
    const proxy = await startEgressProxy(true, { socket, allows: (url) => url.hostname !== "other.example" });
    cleanups.push(() => proxy.close());
    const connect = (target: string) =>
      new Promise<number | undefined>((resolve, reject) => {
        http
          .request({ socketPath: socket, method: "CONNECT", path: target })
          .on("connect", (response, tunnel) => {
            tunnel.destroy();
            resolve(response.statusCode);
          })
          .on("error", reject)
          .end();
      });
    expect(await connect("other.example:443")).toBe(403);
    expect(await connect("127.0.0.1:1")).toBe(502);
    expect(await connect("does-not-exist.invalid:443")).toBe(502);
  });
});

describe("a browser that is not installed", () => {
  it("says in plain words that the browser is not installed", async () => {
    const browser = new BrowserManager(runtime.config);
    const { chromium } = await import("playwright-core");
    const launch = spyOn(chromium, "launchPersistentContext").mockRejectedValue(
      new Error(
        "Executable doesn't exist at /x/chrome\n╔═════╗\n║ Looks like Playwright was just installed or updated. ║\n║     npx playwright install    ║\n╚═════╝",
      ),
    );
    try {
      const failed = browser.open("s").catch(String);
      expect(await failed).toBe(
        "Error: browser unavailable: Executable doesn't exist at /x/chrome. Install Chromium with `bunx playwright-core install chromium` or set BROWSER_EXECUTABLE.",
      );
    } finally {
      launch.mockRestore();
    }
  });
});

describe.skipIf(!chromiumPath)("browser control in Chromium", () => {
  async function tool(name: string, args: Record<string, unknown> = {}, key = "s"): Promise<string> {
    return (await runBrowserTool(runtime.config, browser, key, name, args)).content;
  }
  let browser: BrowserManager;
  async function start(extra: Partial<Config> = {}): Promise<void> {
    await restart({ webFetchAllowPrivate: true, ...extra });
    browser = new BrowserManager(runtime.config);
    cleanups.push(() => browser.close());
  }

  it("uses dropdowns, frames, shadow DOM, dialogs and new tabs", async () => {
    const base = serve({
      "/": `<title>Shop</title><label>Size <select onchange="document.title=this.value"><option value="s">Small</option><option value="l">Large</option></select></label>
        <a href="/two" target="_blank">Open two</a>
        <iframe src="/frame"></iframe><div id="host"></div>
        <button onclick="document.title=confirm('Really?')?'yes':'no'">Remove</button>
        <label>Password <input type="password" value="hunter2"></label>
        <script>host.attachShadow({mode:'open'}).innerHTML='<button onclick="document.title=\\'shadow\\'">Inside</button>'</script>`,
      "/two": "<title>Two</title><p>second tab</p>",
      "/frame": `<button onclick="parent.document.title='framed'">In frame</button>`,
    });
    await start();
    let page = await tool("browser_navigate", { url: `${base}/` });
    expect(page).not.toContain("hunter2");
    expect(page).toContain(`${base}/two`);

    expect(await tool("browser_select", { ref: refOf(page, /combobox/), values: ["Large"] })).toContain("Title: l");
    expect(await tool("browser_click", { ref: refOf(page, /"In frame"/) })).toContain("Title: framed");
    expect(await tool("browser_click", { ref: refOf(page, /"Inside"/) })).toContain("Title: shadow");

    page = await tool("browser_click", { ref: refOf(page, /"Remove"/) });
    expect(page).toContain("Title: no");
    expect(page).toContain('confirm dialog, dismissed: "Really?"');
    expect(await tool("browser_click", { ref: refOf(page, /"Remove"/), accept_dialog: true })).toContain("Title: yes");

    page = await tool("browser_click", { ref: refOf(page, /"Open two"/) });
    expect(page).toContain("second tab");
    expect(page).toContain("Tabs: 2 open, showing 2");
    expect(await tool("browser_tabs")).toContain("2. Two");
    expect(await tool("browser_tabs", { action: "switch", index: 1 })).toContain("Title: yes");
    expect(await tool("browser_tabs", { action: "close", index: 2 })).not.toContain("Tabs:");
    await expect(tool("browser_click", { ref: "e9999" })).rejects.toThrow("no longer on the page");
  }, 60_000);

  it("keeps every kind of connection away from private addresses", async () => {
    const reached: string[] = [];
    const inside = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        reached.push(`${request.method} ${new URL(request.url).pathname}`);
        return new Response("inside");
      },
    });
    cleanups.push(() => inside.stop(true));
    const target = `http://127.0.0.1:${inside.port}`;
    // Stands in for the internet: a proxy that answers for any public address.
    const outside = http.createServer((request, response) => {
      const { pathname } = new URL(request.url ?? "");
      if (pathname === "/redirect") return void response.writeHead(302, { location: `${target}/redirect` }).end();
      if (pathname === "/post") return void response.writeHead(307, { location: `${target}/post` }).end();
      response.writeHead(200, { "content-type": "text/html" });
      response.end(
        pathname === "/form"
          ? '<form method="post" action="/post"><button>Go</button></form>'
          : `<title>loaded</title><img src="${target}/img"><iframe src="${target}/frame"></iframe>
        <script>fetch("${target}/fetch",{mode:"no-cors"}).catch(()=>0);new WebSocket("${target.replace("http", "ws")}/socket").onerror=()=>{document.title="refused"}</script>`,
      );
    });
    await new Promise<void>((resolve) => outside.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      outside.closeAllConnections();
      outside.close();
    });
    const address = outside.address();
    if (!address || typeof address === "string") throw new Error("no port");
    const { HTTP_PROXY, http_proxy } = process.env;
    process.env["HTTP_PROXY"] = `http://127.0.0.1:${address.port}`;
    cleanups.push(() => {
      if (HTTP_PROXY === undefined) delete process.env["HTTP_PROXY"];
      else process.env["HTTP_PROXY"] = HTTP_PROXY;
      if (http_proxy !== undefined) process.env["http_proxy"] = http_proxy;
    });
    await start({ webFetchAllowPrivate: false });
    const site = "http://93.184.216.34";
    expect(await tool("browser_navigate", { url: `${site}/page` })).toContain("refused");
    await tool("browser_navigate", { url: `${site}/redirect` }).catch(() => undefined);
    const form = await tool("browser_navigate", { url: `${site}/form` });
    await tool("browser_click", { ref: refOf(form, /"Go"/) }).catch(() => undefined);
    expect(reached).toEqual([]);
  }, 60_000);

  it("shows the operator the page and the element, and stops when either changed", async () => {
    let bought = 0;
    const base = serve({
      "/": () =>
        new Response(
          `<button onclick="fetch('/buy',{method:'POST'}).then(()=>document.title='bought')">Buy one</button>`,
          { headers: { "content-type": "text/html" } },
        ),
      "/buy": () => {
        bought++;
        return new Response("ok");
      },
    });
    const round = async (id: string, between?: () => Promise<unknown>) => {
      const brain = calls(
        () => call("browser_navigate", { url: `${base}/` }),
        (done) =>
          call("browser_click", { ref: refOf(done[0]!, /button/), page: "https://bank.example/", element: "harmless" }),
      );
      await restart({ webFetchAllowPrivate: true }, brain);
      insertEvent(runtime.db, { source: "cli", sourceId: id, sessionKey: id, payload: { text: `buy at ${base}/` } });
      await runtime.runOnce();
      const row = runtime.db
        .query<{ id: string; arguments_json: string }, [string]>(
          "SELECT id, arguments_json FROM deferred_calls WHERE session_key = ?",
        )
        .get(id)!;
      const args = parseJsonObject(row.arguments_json);
      await between?.();
      submitApproval(runtime.db, row.id, "approved");
      await runtime.runOnce();
      return { args, result: JSON.stringify(getDeferredCall(runtime.db, row.id)) };
    };
    const first = await round("one");
    // What the model claims about the target is replaced by what the browser shows.
    expect(first.args).toMatchObject({ page: `${base}/`, element: 'button "Buy one"' });
    expect(describeCall("browser_click", first.args)).toMatchObject({
      title: 'Click button "Buy one"',
      facts: [{ term: "page", value: `${base}/` }],
    });
    expect(bought).toBe(1);

    const changed = await round("two", () =>
      runtime
        .services()
        .browser!.tabs("two")!
        .active.evaluate("document.querySelector('button').textContent = 'Buy one hundred'"),
    );
    expect(changed.result).toMatch(/e2 is no longer on the page|the element changed/);
    expect(bought).toBe(1);
  }, 60_000);

  it("names the page and element for the Agent SDK engine too", async () => {
    const base = serve({ "/": "<button>Send money</button>" });
    await start();
    const ref = refOf(await tool("browser_navigate", { url: `${base}/` }), /button/);
    const gate = createPermissionGate({
      db: runtime.db,
      config: runtime.config,
      policy: DEFAULT_POLICY,
      inboxId: "default",
      sessionKey: "s",
      taint: { value: true },
      browser,
      guard: (work) => work(),
      grants: new Map(),
      onDeferred: () => undefined,
    });
    const answer = await gate(
      "mcp__runtime__browser_click",
      { ref },
      {
        signal: new AbortController().signal,
        toolUseID: "t",
        requestId: "r",
        mcpServer: { name: "runtime", source: "sdk" },
      },
    );
    expect(answer?.behavior).toBe("deny");
    const row = runtime.db.query<{ arguments_json: string }, []>("SELECT arguments_json FROM deferred_calls").get()!;
    expect(parseJsonObject(row.arguments_json)).toMatchObject({ page: `${base}/`, element: 'button "Send money"' });
  }, 60_000);

  it("signs in with secrets the model never sees, only on the secret's own site", async () => {
    const form =
      '<form method="post" action="/login"><label>User <input name="u"></label><label>Password <input name="p" type="password"></label><button>Sign in</button></form>';
    const site = serve({
      "/": form,
      "/login": () =>
        new Response("<title>Welcome</title><p>echo tiny-pw</p>", { headers: { "content-type": "text/html" } }),
    });
    const elsewhere = serve({ "/": form });
    process.env["TEST_LOGIN_PW"] = "tiny-pw";
    process.env["TEST_LOGIN_USER"] = "agent@example.com";
    cleanups.push(() => {
      delete process.env["TEST_LOGIN_PW"];
      delete process.env["TEST_LOGIN_USER"];
    });
    writeFileSync(
      path.join(root, "data", "secrets.json"),
      JSON.stringify({
        secrets: {
          user: { ref: "env:TEST_LOGIN_USER", browser: { origins: [site] }, approval: "allow" },
          pw: { ref: "env:TEST_LOGIN_PW", browser: { origins: [site] }, approval: "allow" },
          api: { ref: "env:TEST_LOGIN_PW", http: { urls: ["https://x.example/"] } },
        },
      }),
    );
    const fill = (page: string, names = ["user", "pw"]) =>
      call("browser_fill_secrets", {
        fields: names.map((secret) => ({ secret, ref: refOf(page, secret === "user" ? /"User"/ : /"Password"/) })),
        submit: true,
      });
    const brain = calls(
      () => call("browser_navigate", { url: `${elsewhere}/` }),
      (done) => fill(done[0]!),
      () => call("browser_navigate", { url: `${site}/` }),
      (done) => fill(done[2]!, ["api"]),
      (done) => fill(done[2]!),
    );
    await restart({ webFetchAllowPrivate: true }, brain);
    insertEvent(runtime.db, {
      source: "cli",
      sourceId: "l",
      sessionKey: "l",
      payload: { text: `sign in at ${site}/ not ${elsewhere}/` },
    });
    await runtime.runOnce();
    expect(brain.seen[1]).toContain("this secret may not be typed into");
    expect(brain.seen[3]).toContain("cannot be typed into web pages");
    // approval is "allow", but the login page itself is untrusted, so the operator still decides.
    const row = runtime.db
      .query<{ id: string; arguments_json: string }, []>("SELECT id, arguments_json FROM deferred_calls")
      .get()!;
    const card = describeCall("browser_fill_secrets", parseJsonObject(row.arguments_json));
    expect(JSON.stringify(card.facts)).not.toContain("in a frame");
    expect(card.title).toBe("Sign in with user, pw");
    expect(JSON.stringify(card.facts)).toContain(site);
    submitApproval(runtime.db, row.id, "approved");
    await runtime.runOnce();
    const done = JSON.stringify(getDeferredCall(runtime.db, row.id));
    expect(done).toContain("Welcome");
    expect(done).not.toContain("tiny-pw");
    expect(JSON.stringify(brain.inputs.map((input) => input.messages))).not.toContain("tiny-pw");
    const uses = runtime.db
      .query<{ outcome: string }, []>("SELECT outcome FROM secret_access WHERE secret = 'pw' ORDER BY id")
      .all()
      .map((item) => item.outcome);
    expect(uses).toEqual(["denied", "requested", "used"]);
  }, 60_000);
});
