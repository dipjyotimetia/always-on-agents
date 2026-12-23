import { existsSync } from "node:fs";

/** HOST values that listen on every interface. */
export function isWildcardHost(host: string): boolean {
  return ["0.0.0.0", "::", "[::]", "*"].includes(host.trim());
}

/** True when HOST is loopback only. */
export function isLoopbackHost(host: string): boolean {
  return ["127.0.0.1", "::1", "localhost"].includes(host);
}

/**
 * True inside a container or sandbox, where binding every interface is the norm.
 * Docker and Podman leave a file. Others are known by what they set: `container`
 * (systemd-nspawn, LXC, Podman), Kubernetes, Docker Sandboxes, and NIGHTPORTER_VERSION,
 * which our own image carries into any runtime (containerd, gVisor, a microVM).
 */
export function runningInContainer(env: NodeJS.ProcessEnv = process.env): boolean {
  const { container, KUBERNETES_SERVICE_HOST, IS_SANDBOX, SANDBOX_ID, NIGHTPORTER_VERSION } = env;
  return (
    existsSync("/.dockerenv") ||
    existsSync("/run/.containerenv") ||
    Boolean(container || KUBERNETES_SERVICE_HOST || NIGHTPORTER_VERSION) ||
    (IS_SANDBOX === "1" && Boolean(SANDBOX_ID))
  );
}
