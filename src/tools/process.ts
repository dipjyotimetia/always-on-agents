import { spawn } from "node:child_process";
import type { CommandResult } from "./sandbox.js";

export async function runProcess(
  file: string,
  argv: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  limit: number,
  sandboxed: boolean,
  abort?: AbortSignal,
  cleanup?: () => Promise<void>,
): Promise<CommandResult> {
  abort?.throwIfAborted();
  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(file, argv, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let truncated = false;
    let timedOut = false;
    // Bound bytes per stream, including when UTF-8 spans multiple chunks.
    const capture = (stream: typeof child.stdout) => {
      const chunks: Buffer[] = [];
      let remaining = limit;
      stream.on("data", (chunk: Buffer) => {
        if (chunk.length > remaining) truncated = true;
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        remaining = Math.max(0, remaining - chunk.length);
      });
      return () => Buffer.concat(chunks).toString("utf8");
    };
    const stdout = capture(child.stdout);
    const stderr = capture(child.stderr);
    let cancelled = false;
    const kill = () => {
      cancelled = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    const onAbort = () => kill();
    abort?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      clearTimeout(timer);
      abort?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.on("close", (exitCode, signal) => {
      clearTimeout(timer);
      abort?.removeEventListener("abort", onAbort);
      const result = { exitCode, signal, stdout: stdout(), stderr: stderr(), timedOut, truncated, sandboxed };
      if (cleanup && (cancelled || signal || exitCode === 125)) {
        void cleanup().then(() => resolve(result), reject);
      } else resolve(result);
    });
  });
}
