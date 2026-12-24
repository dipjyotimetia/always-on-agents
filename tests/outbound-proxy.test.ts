// Going out through an HTTP proxy: what the settings mean, and that Bun's own fetch agrees with them.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { shellOnlySettings } from "../src/cli/settings.js";
import { renderUnits } from "../src/cli/service-systemd.js";
import { assertProxy, describeProxy, networkEnv, proxyFor, applyProxy, webSocketProxy } from "../src/core/proxy.js";
import { startEgressProxy } from "../src/tools/egress.js";
import { fetchChecked } from "../src/tools/web.js";

const NAMES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((name) => [name, name.toLowerCase()]);
const KEYS = [...NAMES, "HTTPS_PROXY_FILE", "NIGHTPORTER_ENV_FILE"];
let saved: Record<string, string | undefined>;
let root: string;
const cleanups: (() => unknown)[] = [];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-proxy-"));
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) Reflect.deleteProperty(process.env, key);
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) Reflect.deleteProperty(process.env, key);
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

/** A proxy that answers plain requests itself and refuses tunnels, and says what it was asked for. */
async function startProxy(): Promise<{ address: string; seen: string[]; auth: (string | undefined)[] }> {
  const seen: string[] = [];
  const auth: (string | undefined)[] = [];
  const server = http.createServer((request, response) => {
    seen.push(request.url ?? "");
    auth.push(request.headers["proxy-authorization"]);
    response.end("through the proxy");
  });
  server.on("connect", (request: http.IncomingMessage, socket: net.Socket) => {
    seen.push(`CONNECT ${request.url}`);
    auth.push(request.headers["proxy-authorization"]);
    socket.end("HTTP/1.1 502 no\r\n\r\n");
  });
  return { address: `127.0.0.1:${await listen(server)}`, seen, auth };
}

describe("what the settings mean", () => {
  it("takes ALL_PROXY, an address without a scheme, and the lower-case name first", () => {
    process.env["ALL_PROXY"] = "proxy.example:3128";
    expect(proxyFor(new URL("https://api.example/"))?.href).toBe("http://proxy.example:3128/");
    expect(webSocketProxy("wss://gateway.example")).toEqual({ proxy: "http://proxy.example:3128/" });
    process.env["HTTPS_PROXY"] = "http://upper.example:1";
    process.env["https_proxy"] = "http://lower.example:1";
    expect(proxyFor(new URL("https://api.example/"))?.host).toBe("lower.example:1");
    expect(proxyFor(new URL("http://api.example/"))?.host).toBe("proxy.example:3128");
  });

  it("reads HTTPS_PROXY_FILE, so the password can stay out of the settings", () => {
    const file = path.join(root, "proxy");
    writeFileSync(file, "http://me:hunter2@proxy.example:3128\n");
    process.env["HTTPS_PROXY_FILE"] = file;
    applyProxy();
    expect(process.env["HTTPS_PROXY"]).toBe("http://me:hunter2@proxy.example:3128");
  });

  it("refuses what cannot work, without repeating a password", () => {
    process.env["HTTPS_PROXY"] = "socks5://me:hunter2@proxy.example:1080";
    expect(assertProxy).toThrow("HTTPS_PROXY: socks5:// proxies are not supported");
    process.env["HTTPS_PROXY"] = "http://me:hunter2@";
    expect(assertProxy).toThrow(/^HTTPS_PROXY must be the address of a proxy, such as http:\/\/proxy.example:3128$/);
    // Left for assertProxy, so that the command that mends it can run.
    expect(applyProxy).not.toThrow();
    // A desktop's SOCKS entry beside usable ones does no harm.
    process.env["HTTPS_PROXY"] = process.env["HTTP_PROXY"] = "http://proxy.example:3128";
    process.env["ALL_PROXY"] = "socks5://proxy.example:1080";
    expect(assertProxy).not.toThrow();
  });

  it("describes the proxy without its password", () => {
    expect(describeProxy()).toBeUndefined();
    process.env["HTTPS_PROXY"] = "http://me:hunter2@proxy.example:3128";
    process.env["NO_PROXY"] = "10.0.0.0/8";
    expect(describeProxy()).toBe(
      "http://proxy.example:3128 (with a password) for https, no proxy for http; direct: 10.0.0.0/8",
    );
  });

  it("does not take what it wrote itself for a setting that only the shell has", () => {
    process.env["NIGHTPORTER_ENV_FILE"] = path.join(root, "agent.env");
    writeFileSync(path.join(root, "agent.env"), "HTTPS_PROXY=proxy.example:3128\n");
    process.env["HTTPS_PROXY"] = "proxy.example:3128";
    applyProxy();
    expect(shellOnlySettings()).not.toContain("HTTPS_PROXY");
    expect(shellOnlySettings()).not.toContain("NO_PROXY");
  });

  it("gives the service the certificates Bun reads before the settings file", () => {
    const unit = renderUnits(["nightporter"], { NODE_EXTRA_CA_CERTS: "/etc/proxy-ca.pem" })["nightporter.service"];
    expect(unit).toContain('Environment="NODE_EXTRA_CA_CERTS=/etc/proxy-ca.pem"');
  });

  it("hands child processes both spellings", () => {
    process.env["ALL_PROXY"] = "proxy.example:3128";
    expect(networkEnv({ credentials: false })).toMatchObject({
      HTTPS_PROXY: "http://proxy.example:3128",
      https_proxy: "http://proxy.example:3128",
      no_proxy: "localhost,127.0.0.0/8,::1",
      NODE_USE_ENV_PROXY: "1",
    });
  });
});

describe("Bun's fetch", () => {
  it("reaches this machine directly although a proxy is set", async () => {
    const proxy = await startProxy();
    const local = await listen(http.createServer((_request, response) => response.end("direct")));
    process.env["http_proxy"] = proxy.address;
    applyProxy();
    for (const host of ["127.0.0.1", "localhost"])
      expect(await (await fetch(`http://${host}:${local}/`)).text()).toBe("direct");
    expect(await (await fetch("http://model.invalid/")).text()).toBe("through the proxy");
    expect(proxy.seen).toEqual(["http://model.invalid/"]);
  });

  it("sends the same addresses around the proxy as proxyFor", async () => {
    const proxy = await startProxy();
    // Nothing answers at these addresses, so a direct request fails or is given up.
    const urls = ["http://a.invalid/", "http://b.a.invalid:81/", "http://127.0.0.1:9/", "http://127.0.0.2:9/"];
    for (const exceptions of ["", "a.invalid", ".a.invalid:81", "*.a.invalid", "127.0.0.0/8", "xa.invalid foo", "*"]) {
      for (const name of NAMES) Reflect.deleteProperty(process.env, name);
      process.env["ALL_PROXY"] = proxy.address;
      process.env["NO_PROXY"] = exceptions;
      applyProxy();
      for (const url of urls) {
        proxy.seen.length = 0;
        await fetch(url, { signal: AbortSignal.timeout(2000) }).catch(() => undefined);
        expect(`${exceptions} ${url} ${proxy.seen.length > 0}`).toBe(
          `${exceptions} ${url} ${proxyFor(new URL(url)) !== undefined}`,
        );
      }
    }
  }, 60_000);

  it("does not send the checked address of a direct name to the proxy", async () => {
    const proxy = await startProxy();
    process.env["HTTP_PROXY"] = proxy.address;
    process.env["NO_PROXY"] = "direct.invalid";
    applyProxy();
    await fetchChecked(new URL("http://direct.invalid/"), ["93.184.216.34"], {}).catch(() => undefined);
    expect(proxy.seen).toEqual([]);
  });
});

describe("the proxy inside the runtime", () => {
  /** What the browser would ask it: a plain request for this address. */
  async function askEgress(url: string): Promise<string> {
    const egress = await startEgressProxy(false);
    cleanups.push(() => egress.close());
    const { hostname, port } = new URL(egress.server);
    return await new Promise((resolve, reject) => {
      const authorization = `Basic ${Buffer.from(`${egress.username}:${egress.password}`).toString("base64")}`;
      http
        .get({ hostname, port, path: url, headers: { "proxy-authorization": authorization } }, (response) => {
          let body = "";
          response.on("data", (chunk: Buffer) => (body += chunk.toString()));
          response.on("end", () => resolve(body));
        })
        .on("error", reject);
    });
  }

  it("goes on through ALL_PROXY, with its password", async () => {
    const proxy = await startProxy();
    process.env["ALL_PROXY"] = `me:hunter2@${proxy.address}`;
    expect(await askEgress("http://93.184.216.34/page")).toBe("through the proxy");
    expect(proxy.seen).toEqual(["http://93.184.216.34/page"]);
    expect(proxy.auth).toEqual([`Basic ${Buffer.from("me:hunter2").toString("base64")}`]);
  });

  it("speaks TLS to a proxy at an https address", async () => {
    const pair = ["-keyout", path.join(root, "key.pem"), "-out", path.join(root, "cert.pem")];
    Bun.spawnSync([
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      ...pair,
      "-days",
      "2",
      "-subj",
      "/CN=localhost",
    ]);
    const [key, cert] = await Promise.all(
      ["key.pem", "cert.pem"].map((name) => Bun.file(path.join(root, name)).text()),
    );
    let hello = "";
    const server = https.createServer({ key: key!, cert: cert! });
    server.on("tlsClientError", (error) => (hello = error.message));
    server.on("secureConnection", () => (hello = "tls"));
    const port = await listen(server);
    process.env["HTTP_PROXY"] = `https://localhost:${port}`;
    // The certificate is not trusted, so the request stops there: it never went out in the clear.
    const answer = await askEgress("http://93.184.216.34/page");
    expect(answer).toMatch(/self.signed|certificate/i);
    expect(hello).not.toMatch(/http request|wrong version/i);
  });
});
