import { spawn } from "node:child_process";
import type { CommandResult } from "./sandbox.js";

type ProcessOptions = {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** Bytes kept of each stream, half from its start and half from its end. */
  outputLimit: number;
  /** Only reported in the result: the caller builds the sandbox into the command. */
  sandboxed: boolean;
  /** Written to standard input, which is then closed. Without it there is none. */
  input?: string;
  signal?: AbortSignal | undefined;
  /** Runs when the process was cut off, for what killing it leaves behind. */
  cleanup?: () => Promise<void>;
};

/** The first and the last bytes of a stream, within a limit: what a program says about its errors comes last. */
class StartAndEnd {
  /** How many bytes are left out so far. */
  left = 0;
  private readonly limit: number;
  private readonly start: Buffer[] = [];
  private readonly end: Buffer[] = [];
  private startSize = 0;
  private endSize = 0;

  constructor(limit: number) {
    this.limit = limit;
  }

  add(chunk: Buffer): void {
    const head = chunk.subarray(0, Math.max(0, Math.ceil(this.limit / 2) - this.startSize));
    const rest = chunk.subarray(head.length);
    this.startSize += head.length;
    this.endSize += rest.length;
    if (head.length > 0) this.start.push(head);
    if (rest.length > 0) this.end.push(rest);
    for (let over = this.endSize - Math.floor(this.limit / 2); over > 0;) {
      const oldest = this.end.shift();
      if (!oldest) break;
      if (oldest.length > over) this.end.unshift(oldest.subarray(over));
      const dropped = Math.min(over, oldest.length);
      this.left += dropped;
      this.endSize -= dropped;
      over -= dropped;
    }
  }

  text(): string {
    const start = Buffer.concat(this.start);
    const end = Buffer.concat(this.end);
    // Joined first, so that a character on the boundary stays whole.
    if (this.left === 0) return Buffer.concat([start, end]).toString("utf8");
    // Whole lines only: half of one can read as something else, and half of a secret is not recognised as one.
    const lastBreak = start.lastIndexOf(10);
    const firstBreak = end.indexOf(10);
    const head = lastBreak === -1 ? start : start.subarray(0, lastBreak + 1);
    const tail = firstBreak === -1 ? end : end.subarray(firstBreak + 1);
    const left = this.left + start.length - head.length + end.length - tail.length;
    return `${head.toString("utf8")}\n[${left} bytes left out here]\n${tail.toString("utf8")}`;
  }
}

export async function runProcess(
  file: string,
  argv: readonly string[],
  { cwd, env, timeoutMs, outputLimit, sandboxed, input, signal: abort, cleanup }: ProcessOptions,
): Promise<CommandResult> {
  abort?.throwIfAborted();
  return await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(file, argv, {
      cwd,
      env,
      stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      detached: true,
    });
    // A program that ends without reading its input is no error here.
    child.stdin?.on("error", () => undefined).end(input);
    let truncated = false;
    let timedOut = false;
    const capture = (stream: typeof child.stdout) => {
      const kept = new StartAndEnd(outputLimit);
      stream?.on("data", (chunk: Buffer) => {
        kept.add(chunk);
        if (kept.left > 0) truncated = true;
      });
      return () => kept.text();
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
