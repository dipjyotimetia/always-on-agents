import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";
import { proxyFor } from "../core/proxy.js";
import { assertPublicUrl } from "./web.js";
import { errorMessage } from "../util/errors.js";
import { neverConnected } from "../util/failures.js";

/**
 * The only way out for the browser, and for commands held to a list of hosts. Chromium sends every connection through this
 * loopback proxy, redirects and websockets included, which request interception
 * in Playwright does not see. Each connection goes to an address that was just
 * checked against the web_fetch rules, so a name that later resolves to a private
 * address cannot reach one either.
 */
export type EgressProxy = {
  server: string;
  username: string;
  password: string;
  close(): Promise<void>;
};

const CONNECT_TIMEOUT_MS = 20_000;
/** 403 is what may not be reached. A name that does not resolve is no reason to change the list of hosts. */
const refusal = (error: unknown) => (neverConnected(error) ? "502 Bad Gateway" : "403 Forbidden");
/** Headers meant for one hop, never passed on. */
const HOP_HEADERS = ["proxy-authorization", "proxy-connection", "connection", "keep-alive", "te", "trailer"];

/** Listen on a Unix socket for one command, and pass on only what `allows` accepts. */
export type EgressGate = { socket: string; allows: (url: URL) => boolean };

/** Without a gate it listens on a loopback port, asks for the password and opens every public address. */
export async function startEgressProxy(allowPrivate: boolean, gate?: EgressGate): Promise<EgressProxy> {
  const username = "browser";
  const password = randomBytes(24).toString("hex");
  const expected = Buffer.from(`Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`);
  const authorized = (header: string | undefined) => {
    // Only the command has the socket, so there is nobody to tell apart.
    if (gate) return true;
    const given = Buffer.from(header ?? "");
    return given.length === expected.length && timingSafeEqual(given, expected);
  };
  const open = new Set<Duplex>();
  const check = async (url: URL): Promise<string[]> => {
    if (gate && !gate.allows(url)) throw new Error(`${url.host} is not an allowed host`);
    return await assertPublicUrl(url, allowPrivate);
  };

  const server = http.createServer((request, response): void => {
    const refuse = (status: number, text: string): void => {
      if (response.headersSent) {
        response.destroy();
        return;
      }
      response.writeHead(status, {
        "content-type": "text/plain; charset=utf-8",
        ...(status === 407 ? { "proxy-authenticate": 'Basic realm="nightporter"' } : {}),
      });
      response.end(text);
    };
    if (!authorized(request.headers["proxy-authorization"])) {
      refuse(407, "proxy sign-in required");
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "");
    } catch {
      refuse(400, "not a proxy request");
      return;
    }
    if (url.protocol !== "http:") {
      refuse(400, "only http URLs");
      return;
    }
    const headers = { ...request.headers, host: url.host };
    for (const name of HOP_HEADERS) Reflect.deleteProperty(headers, name);
    void check(url)
      .then((addresses) => {
        const upstream = proxyFor(url);
        const outgoing = (upstream?.protocol === "https:" ? https : http).request(
          upstream
            ? {
                host: bare(upstream.hostname),
                port: portOf(upstream),
                ...(upstream.protocol === "https:" ? { servername: bare(upstream.hostname) } : {}),
                method: request.method,
                path: url.href,
                headers: { ...headers, ...upstreamAuth(upstream) },
              }
            : {
                host: addresses[0],
                port: url.port || 80,
                method: request.method,
                path: `${url.pathname}${url.search}`,
                headers,
              },
          (incoming) => {
            response.writeHead(incoming.statusCode ?? 502, incoming.headers);
            incoming.pipe(response);
          },
        );
        outgoing.on("error", (error) => refuse(502, errorMessage(error)));
        response.on("close", () => outgoing.destroy());
        request.pipe(outgoing);
      })
      .catch((error: unknown) => refuse(Number.parseInt(refusal(error), 10), errorMessage(error)));
  });

  server.on("connect", (request: http.IncomingMessage, client: Duplex, head: Buffer): void => {
    open.add(client);
    client.on("close", () => open.delete(client));
    client.on("error", () => client.destroy());
    const refuse = (status: string, extra = ""): void => {
      client.end(`HTTP/1.1 ${status}\r\n${extra}content-length: 0\r\n\r\n`);
    };
    if (!authorized(request.headers["proxy-authorization"])) {
      refuse("407 Proxy Authentication Required", 'proxy-authenticate: Basic realm="nightporter"\r\n');
      return;
    }
    void (async () => {
      const url = new URL(`https://${request.url ?? ""}`);
      const addresses = await check(url).catch((error: unknown) => refuse(refusal(error)));
      if (!addresses) return;
      const upstream = proxyFor(url);
      const remote = upstream ? await tunnel(upstream, url) : await connectFirst(addresses, Number(url.port || 443));
      if (client.destroyed) {
        remote.destroy();
        return;
      }
      remote.on("error", () => client.destroy());
      remote.on("close", () => client.destroy());
      client.on("close", () => remote.destroy());
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) remote.write(head);
      remote.pipe(client);
      client.pipe(remote);
    })().catch(() => refuse("502 Bad Gateway"));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (gate) server.listen(gate.socket, resolve);
    else server.listen(0, "127.0.0.1", resolve);
  });
  server.unref();
  const address = server.address();
  if (!gate && (!address || typeof address === "string")) throw new Error("the browser proxy did not start");
  return {
    server: address && typeof address !== "string" ? `http://127.0.0.1:${address.port}` : "",
    username,
    password,
    async close() {
      for (const socket of open) socket.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

const bare = (hostname: string) => hostname.replace(/^\[|\]$/g, "");
const portOf = (url: URL) => Number(url.port || (url.protocol === "https:" ? 443 : 80));

function upstreamAuth(proxy: URL): Record<string, string> {
  if (!proxy.username) return {};
  const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
  return { "proxy-authorization": `Basic ${Buffer.from(credentials).toString("base64")}` };
}

/** Connect to the first address that answers. */
async function connectFirst(addresses: readonly string[], port: number): Promise<net.Socket> {
  let failure: unknown;
  for (const host of addresses) {
    try {
      return await connected(net.connect({ host, port }), "connect");
    } catch (error) {
      failure = error;
    }
  }
  throw failure instanceof Error ? failure : new Error("no address to connect to");
}

function connected<T extends net.Socket>(socket: T, event: "connect" | "secureConnect"): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => socket.destroy(new Error("timed out connecting")), CONNECT_TIMEOUT_MS);
    const fail = (error: Error) => {
      clearTimeout(timer);
      reject(error);
    };
    socket.once("error", fail);
    socket.once(event, () => {
      clearTimeout(timer);
      socket.off("error", fail);
      resolve(socket);
    });
  });
}

/** A tunnel through the machine's own HTTP proxy (HTTPS_PROXY). */
async function tunnel(proxy: URL, target: URL): Promise<net.Socket> {
  const host = bare(proxy.hostname);
  const port = portOf(proxy);
  const socket =
    proxy.protocol === "https:"
      ? await connected(tls.connect({ host, port, servername: host }), "secureConnect")
      : await connected(net.connect({ host, port }), "connect");
  const authority = `${target.hostname}:${portOf(target)}`;
  const auth = Object.entries(upstreamAuth(proxy))
    .map(([name, value]) => `${name}: ${value}\r\n`)
    .join("");
  return await new Promise((resolve, reject) => {
    let reply = Buffer.alloc(0);
    const timer = setTimeout(() => socket.destroy(new Error("the upstream proxy did not answer")), CONNECT_TIMEOUT_MS);
    const done = (error?: Error) => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", done);
      socket.off("close", onClose);
      if (!error) return resolve(socket);
      socket.destroy();
      reject(error);
    };
    const onClose = () => done(new Error("the upstream proxy closed the connection"));
    const onData = (chunk: Buffer) => {
      reply = Buffer.concat([reply, chunk]);
      const end = reply.indexOf("\r\n\r\n");
      if (end < 0) return reply.length > 16_384 ? done(new Error("bad answer from the upstream proxy")) : undefined;
      if (!/^HTTP\/1\.[01] 200\b/.test(reply.toString("latin1", 0, end)))
        return done(new Error("the upstream proxy refused the connection"));
      socket.pause();
      const rest = reply.subarray(end + 4);
      if (rest.length) socket.unshift(rest);
      done();
    };
    socket.on("data", onData);
    socket.on("error", done);
    socket.on("close", onClose);
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nhost: ${authority}\r\n${auth}\r\n`);
  });
}
