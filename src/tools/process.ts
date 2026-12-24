import { spawn, spawnSync } from "node:child_process";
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

/** Where a cut can go, best first: half a line can read as something else, and half a secret is not recognised as one. */
const BREAKS: readonly (readonly string[])[] = [["\n"], [",", ";", "&", "}"], [" ", "\t"]];
/** How far a cut moves for that. A single long line must not lose all that is known of it. */
const BREAK_WITHIN = 4_000;

/** The first or last break of the best kind that is near the cut end of TEXT, or -1. */
function nearestBreak(text: Buffer, end: "first" | "last"): number {
  for (const kind of BREAKS) {
    const found = kind
      .map((char) => (end === "first" ? text.indexOf(char) : text.lastIndexOf(char)))
      .filter((at) => at !== -1 && (end === "first" ? at : text.length - at) <= BREAK_WITHIN);
    if (found.length > 0) return end === "first" ? Math.min(...found) : Math.max(...found);
  }
  return -1;
}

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
    const lastBreak = nearestBreak(start, "last");
    const firstBreak = nearestBreak(end, "first");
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

/** What a program says its version is, or undefined when it does not say. */
export function programVersion(file: string, env: Record<string, string>): string | undefined {
  const { stdout } = spawnSync(file, ["--version"], { env, encoding: "utf8", timeout: 10_000 });
  return /\d+\.\d+\.\d+/.exec(stdout ?? "")?.[0];
}
