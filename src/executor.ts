import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { dockerCommand, removeContainer } from "./tools/docker.js";
import { runProcess } from "./tools/process.js";
import { snapshot, treeSchema, unpack, validateName } from "./tools/workspace.js";
import type { CommandResult } from "./tools/sandbox.js";

// This process runs under its own account. Never load the agent config, database or credentials.
const requestSchema = z
  .object({
    command: z.string().min(1).max(65536),
    cwd: z.string().min(1).max(1024),
    tree: treeSchema,
    timeoutMs: z.number().int().positive(),
    outputLimit: z.number().int().positive(),
  })
  .strict();

type Command = { command: string; cwd: string; timeoutMs: number; outputLimit: number };
type Runner = (root: string, job: Command, signal: AbortSignal) => Promise<CommandResult>;

export function startExecutor(options: { socket: string; jobs: string; image: string }, runner?: Runner) {
  const { socket, jobs, image } = options;
  if (!path.isAbsolute(socket) || !path.isAbsolute(jobs) || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(image)) {
    throw new Error("Invalid executor configuration");
  }
  const execute: Runner =
    runner ??
    (async (root, job, signal) => {
      const plan = dockerCommand(
        {
          workspaceDir: root,
          dockerImage: image,
          dataDir: path.dirname(socket),
          sandboxHidePaths: [],
        },
        path.join(root, job.cwd),
        job.command,
        job.timeoutMs,
      );
      return runProcess("docker", plan.argv, {
        cwd: plan.cwd,
        env: plan.env,
        timeoutMs: job.timeoutMs,
        outputLimit: job.outputLimit,
        sandboxed: true,
        signal,
        cleanup: () => removeContainer(plan.name),
      });
    });
  mkdirSync(jobs, { recursive: true, mode: 0o700 });
  let active = 0;
  const server = Bun.serve({
    unix: socket,
    idleTimeout: 180,
    maxRequestBodySize: 32 * 1024 * 1024,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/run")
        return new Response(null, { status: 404 });
      if (request.headers.get("if-match") !== JSON.stringify(image)) return new Response(null, { status: 412 });
      if (active >= 2) return new Response(null, { status: 503 });
      active++;
      let root: string | undefined;
      try {
        const { tree, cwd, command, timeoutMs, outputLimit } = requestSchema.parse(await request.json());
        if (cwd !== ".") validateName(cwd);
        root = mkdtempSync(path.join(jobs, "job-"));
        unpack(root, tree);
        const result = await execute(
          root,
          {
            command,
            cwd,
            timeoutMs: Math.min(timeoutMs, 120000),
            outputLimit: Math.min(outputLimit, 1048576),
          },
          request.signal,
        );
        const publish = result.exitCode === 0 && !result.signal && !result.timedOut && !request.signal.aborted;
        return Response.json({ image, result, ...(publish ? { tree: snapshot(root) } : {}) });
      } catch {
        // Never reflect request contents, host paths or Docker diagnostics.
        return new Response(null, { status: root ? 422 : 400 });
      } finally {
        active--;
        if (root) rmSync(root, { recursive: true, force: true });
      }
    },
  });
  chmodSync(socket, 0o660);
  return server;
}

if (import.meta.main) {
  if (process.platform !== "linux") throw new Error("Run the Docker executor on Linux");
  process.umask(0o077);
  startExecutor({
    socket: process.env["EXECUTOR_SOCKET"] ?? "/run/nightporter-executor/command.sock",
    jobs: process.env["EXECUTOR_JOBS"] ?? "/var/lib/nightporter-executor",
    image: process.env["SANDBOX_DOCKER_IMAGE"] ?? "alpine:3.22",
  });
}
