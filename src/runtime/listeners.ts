import { chmodSync, existsSync, unlinkSync } from "node:fs";
import type { Server } from "node:http";
import { connect } from "node:net";
import type { Config } from "../core/config.js";
import type { TailscaleClient } from "../ops/tailscale.js";
import { errorMessage } from "../util/errors.js";

/**
 * Listen where the settings say: on SOCKET_PATH or HOST and PORT, and on the socket
 * `tailscale serve` proxies to. `ingress(true)` builds the server for that socket.
 */
export async function openListeners(config: Config, ingress: (serveListener?: boolean) => Server): Promise<Server[]> {
  if (config.socketPath && (await socketAnswers(config.socketPath))) {
    throw new Error(`another process is already listening on ${config.socketPath}`);
  }
  const main = ingress();
  if (config.socketPath) await listenOnSocket(main, config.socketPath, 0o600);
  else
    await listening(main, (done) => main.listen(config.port, config.host, done)).catch((error: unknown) => {
      throw portTaken(error, config);
    });
  if (!config.tailscaleServeSocket) return [main];
  const serve = ingress(true);
  // Only root (tailscaled) may connect: not the agent, its commands or MCP servers.
  await listenOnSocket(serve, config.tailscaleServeSocket, 0o000);
  return [main, serve];
}

function portTaken(error: unknown, { host, port }: Config): unknown {
  if (!(error instanceof Error && "code" in error && error.code === "EADDRINUSE")) return error;
  return new Error(
    `another program already listens on port ${port} of ${host}. If it is this agent, it is running and there is nothing to do (\`nightporter doctor\`); otherwise set another PORT`,
    { cause: error },
  );
}

/** Stop listening and drop every open connection. */
export async function closeListeners(servers: readonly Server[]): Promise<void> {
  await Promise.all(
    servers.map((server) => {
      const done = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeAllConnections();
      return done;
    }),
  );
}

async function listenOnSocket(server: Server, file: string, mode: number): Promise<void> {
  if (existsSync(file)) unlinkSync(file);
  await listening(server, (done) =>
    server.listen(file, () => {
      chmodSync(file, mode);
      done();
    }),
  );
}

/** Settles once the server listens, or cannot. */
async function listening(server: Server, listen: (done: () => void) => unknown): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    listen(() => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** Whether a live process listens on a Unix socket, rather than a crashed one having left the file. */
function socketAnswers(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/**
 * Fills in HOST=tailscale (this machine's tailnet IPv4) and TAILSCALE_HOSTNAME=auto
 * (its MagicDNS name) from tailscaled, so the Host check accepts the tailnet name.
 */
export async function resolveTailnet(config: Config, tailscale: TailscaleClient): Promise<void> {
  const wantsSelf = config.host === "tailscale" || config.tailscaleHostname === "auto";
  if (!wantsSelf) return;
  const self = await tailscale.self().catch((error: unknown) => {
    throw new Error(`could not reach tailscaled at ${config.tailscaleSocket}: ${errorMessage(error)}`);
  });
  if (!self) throw new Error("tailscaled did not report this machine; is it logged in?");
  if (config.host === "tailscale") {
    const ipv4 = self.ips.find((ip) => ip.includes("."));
    if (!ipv4) throw new Error("this machine has no tailnet IPv4 address");
    config.host = ipv4;
    config.allowedHosts.push(ipv4, `${ipv4}:${config.port}`);
  }
  if (config.tailscaleHostname === "auto") {
    if (!self.dnsName)
      throw new Error("tailscaled reported no MagicDNS name; enable MagicDNS or set TAILSCALE_HOSTNAME");
    config.tailscaleHostname = self.dnsName;
  }
}
