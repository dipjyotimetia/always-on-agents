import path from "node:path";
import { z } from "zod";
import type { Config } from "../core/config.js";
import type { CommandResult } from "./sandbox.js";
import { captureWorkspace, promote, treeSchema } from "./workspace.js";

const reply = z.object({
  image: z.string(),
  result: z.object({
    exitCode: z.number().int().nullable(),
    signal: z.string().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    timedOut: z.boolean(),
    truncated: z.boolean(),
    sandboxed: z.literal(true),
  }),
  tree: treeSchema.optional(),
});

export async function executeRemote(
  config: Config,
  cwd: string,
  command: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<CommandResult> {
  const tree = captureWorkspace(config);
  const timer = AbortSignal.timeout(Math.min(2147483647, timeoutMs + 10000));
  const response = await fetch("http://executor/run", {
    unix: config.executorSocket,
    method: "POST",
    redirect: "error",
    signal: signal ? AbortSignal.any([timer, signal]) : timer,
    headers: { "content-type": "application/json", "if-match": JSON.stringify(config.dockerImage) },
    body: JSON.stringify({
      command,
      cwd: path.relative(config.workspaceDir, cwd) || ".",
      tree,
      timeoutMs: Math.ceil(timeoutMs),
      outputLimit: config.maxToolOutputBytes,
    }),
  });
  if (response.status === 412) throw new Error("Executor image mismatch");
  if (!response.ok) throw new Error(`Executor request failed (HTTP ${response.status})`);
  const job = reply.parse(await response.json());
  if (job.image !== config.dockerImage) throw new Error("Executor image mismatch");
  signal?.throwIfAborted();
  if (job.result.exitCode === 0 && !job.result.timedOut && !job.result.signal) {
    if (!job.tree) throw new Error("Executor did not return a workspace");
    promote(config, tree, job.tree);
  }
  return job.result;
}
