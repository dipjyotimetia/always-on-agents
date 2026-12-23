import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Config } from "../core/config.js";
import { realResolve } from "../util/paths.js";

const exec = promisify(execFile);

// Never inherit Docker contexts, CLI proxy configuration or provider credentials.
// Run the client outside the writable workspace, with only system executables.
const client = {
  cwd: "/",
  env: {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/nonexistent",
    DOCKER_CONFIG: "/nonexistent/.docker",
    DOCKER_HOST: "unix:///var/run/docker.sock",
  },
};

function contains(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== ".." && !rel.startsWith("../") && !path.isAbsolute(rel);
}

export function dockerCommand(
  config: Pick<Config, "workspaceDir" | "dataDir" | "sandboxHidePaths" | "dockerImage">,
  cwd: string,
  command: string,
  timeoutMs: number,
) {
  const root = realpathSync(config.workspaceDir);
  const dir = realpathSync(cwd);
  if (!contains(root, dir) || !statSync(dir).isDirectory()) throw new Error("cwd must be inside the workspace");
  if (root === "/" || /[,"\r\n]/.test(root)) throw new Error("unsupported Docker workspace path");
  for (const item of [config.dataDir, ...config.sandboxHidePaths]) {
    const hidden = realResolve(path.resolve(item));
    if (contains(root, hidden) || contains(hidden, root)) throw new Error("Docker workspace overlaps a protected path");
  }
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  if (!uid || !gid) throw new Error("Docker executor requires a non-root user and group");
  const name = `nightporter-command-${randomUUID()}`;
  const argv = [
    "run",
    "--rm",
    "--name",
    name,
    "--label",
    "nightporter.sandbox=true",
    "--pull=never",
    "--init",
    "--no-healthcheck",
    "--log-driver=none",
    "--user",
    `${uid}:${gid}`,
    "--read-only",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--network=none",
    "--pids-limit=128",
    "--cpus=1",
    "--memory=512m",
    "--memory-swap=512m",
    "--tmpfs",
    "/tmp:rw,nosuid,nodev,noexec,size=64m,mode=1777",
    "--mount",
    `type=bind,src=${root},dst=/workspace,bind-recursive=disabled`,
    "--workdir",
    "/workspace",
    "--env",
    "HOME=/tmp",
    "--entrypoint",
    "/bin/busybox",
    config.dockerImage,
    // Backstop if the runtime dies before it can remove the container.
    "timeout",
    "-s",
    "KILL",
    String(Math.ceil(timeoutMs / 1000) + 2),
    "/bin/sh",
    "-c",
    'cd "$1" && exec /bin/sh -c "$2"',
    "agent",
    path.posix.join("/workspace", path.relative(root, dir)),
    command,
  ];
  return { ...client, name, argv };
}

/** Killing the attached Docker CLI alone leaves its container running. */
export async function removeContainer(name: string): Promise<void> {
  try {
    await exec("docker", ["rm", "--force", name], { ...client, timeout: 5000, killSignal: "SIGKILL" });
  } catch (error) {
    if (error instanceof Error && error.message.includes("No such container")) return;
    throw new Error(`Docker cleanup failed. Check container ${name}`, { cause: error });
  }
}
