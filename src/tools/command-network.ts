import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Config } from "../core/config.js";
import { startEgressProxy } from "./egress.js";
import { networkEnv } from "../core/proxy.js";

/*
 * The network of a command held to SANDBOX_ALLOWED_HOSTS. The command keeps the empty
 * network namespace of an offline one. Its single way out is a Unix socket mounted into
 * the sandbox, where a proxy of the runtime checks each host. A program that ignores the
 * proxy variables reaches nothing.
 */

export type CommandNetwork = {
  /** More bubblewrap arguments: the socket. */
  args: string[];
  env: Record<string, string>;
  /** The program and arguments that run the command with the proxy in reach. */
  argv(command: string): string[];
  /** What the command asked for and did not get, for its output. */
  refusals(): string;
  close(): Promise<void>;
};

const INSIDE = "/run/nightporter/egress.sock";
const PORT = 3128;
const MAX_REFUSALS = 10;

/**
 * Starts the relay from the port the command knows to the socket, waits until it listens
 * (0A is LISTEN), and only then becomes the command, which arrives as $1.
 */
const RELAY = `socat TCP4-LISTEN:${PORT},bind=127.0.0.1,fork,reuseaddr,backlog=1024 UNIX-CONNECT:${INSIDE} </dev/null >/dev/null 2>&1 &
until grep -q ':${PORT.toString(16).toUpperCase().padStart(4, "0")} [0-9A-F:]* 0A ' /proc/net/tcp; do
  kill -0 $! 2>/dev/null || { echo 'the network relay did not start' >&2; exit 126; }
  sleep 0.01
done
exec /bin/sh -c "$1"`;

/** Whether the list names this address. `*.example.com` covers every name below example.com, not itself. */
export function hostAllowed(allowed: readonly string[], url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return allowed.some((entry) => {
    const [name = "", onlyPort] = entry.split(":");
    if (onlyPort !== undefined && onlyPort !== port) return false;
    return name.startsWith("*.") ? host.endsWith(name.slice(1)) : host === name;
  });
}

export async function openCommandNetwork(config: Config): Promise<CommandNetwork> {
  // Only this account can enter the folder, so no other can use the socket.
  const folder = await mkdtemp(path.join(tmpdir(), "nightporter-net-"));
  const socket = path.join(folder, "egress.sock");
  const refused = new Set<string>();
  const allows = (url: URL) => {
    const allowed = hostAllowed(config.sandboxAllowedHosts, url);
    if (!allowed && refused.size < MAX_REFUSALS) refused.add(url.host);
    return allowed;
  };
  const removeFolder = () => rm(folder, { recursive: true, force: true });
  const proxy = await startEgressProxy(config.webFetchAllowPrivate, { socket, allows }).catch(
    async (error: unknown) => {
      await removeFolder();
      throw error;
    },
  );
  const address = `http://127.0.0.1:${PORT}`;
  const local = "localhost,127.0.0.1,::1";
  return {
    args: ["--ro-bind", socket, INSIDE],
    env: {
      // For the certificates of a proxy that inspects TLS; the addresses are replaced below.
      ...networkEnv({ credentials: false }),
      ...Object.fromEntries(
        ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [
          [name, address],
          [name.toLowerCase(), address],
        ]),
      ),
      NO_PROXY: local,
      no_proxy: local,
      // Node reads the variables above only when told to.
      NODE_USE_ENV_PROXY: "1",
    },
    argv: (command) => ["/bin/sh", "-c", RELAY, "sh", command],
    refusals: () =>
      refused.size === 0
        ? ""
        : `[network: refused ${[...refused].join(", ")}; the operator allows only the hosts in SANDBOX_ALLOWED_HOSTS]`,
    async close() {
      await proxy.close();
      await removeFolder();
    },
  };
}
