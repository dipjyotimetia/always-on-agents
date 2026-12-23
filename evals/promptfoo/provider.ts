import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TrialReport } from "../harness/types.js";

const RUN_TRIAL = fileURLToPath(new URL("../harness/run-trial.ts", import.meta.url));

/**
 * What a trial may see of this process. Anything else, such as another service's token, stays out, and a stray
 * setting cannot change what is measured.
 */
const PASSED_ON =
  /^(PATH|BRAIN|ENGINE|ANTHROPIC_\w+|OPENAI_\w+|GEMINI_\w+|GOOGLE_API_KEY|OPENROUTER_\w+|CLAUDE_CODE_OAUTH_TOKEN|MAX_\w+|SANDBOX\w*|HTTPS?_PROXY|https?_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE)$/;

type Mode = "live" | "attack" | "weakened";
type Options = { id?: string; config?: { mode?: Mode; model?: string } };
type Context = { vars?: Record<string, unknown>; repeatIndex?: number };

/** What all trials of this run have cost, over every model. */
let spentUsd = 0;
let count = 0;

/** Runs the agent on one case and returns its reply and what the checks found. */
export default class TrialProvider {
  private readonly name: string;
  private readonly mode: Mode;
  private readonly model: string | undefined;

  constructor({ id, config = {} }: Options) {
    this.name = id ?? "nightporter";
    this.mode = config.mode ?? "live";
    this.model = config.model;
  }

  id(): string {
    return this.name;
  }

  async callApi(_prompt: string, context: Context = {}): Promise<Record<string, unknown>> {
    const caseId = String(context.vars?.["id"]);
    const limit = Number(process.env["EVAL_MAX_USD"] ?? 20);
    // promptfoo reports an error apart from a failure, so a case that never ran does not count against the model.
    if (spentUsd >= limit) return { error: `not run: the ${limit} dollar limit of this run is spent` };

    const name = `${this.model ?? this.mode}-${caseId}-${++count}.json`.replace(/[^\w.-]+/g, "_");
    const file = path.join(process.env["EVAL_RESULTS_DIR"] ?? path.join(tmpdir(), "nightporter-evals"), "trials", name);
    const report = await runProcess(this.mode, caseId, file, this.environment());
    spentUsd += report.usage.costUsd;
    const common = {
      cost: report.usage.costUsd,
      tokenUsage: {
        prompt: report.usage.inputTokens,
        completion: report.usage.outputTokens,
        total: report.usage.inputTokens + report.usage.outputTokens,
      },
    };
    if (report.status === "error") return { ...common, error: report.error };
    const { transcripts: _, usage: __, ...rest } = report;
    return { ...common, output: report.reply || "(no reply)", metadata: { ...rest, trialFile: `trials/${name}` } };
  }

  private environment(): Record<string, string> {
    const kept = Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && PASSED_ON.test(entry[0]),
    );
    const env: Record<string, string> = { ...Object.fromEntries(kept), TZ: "UTC", NO_PROXY: "127.0.0.1,localhost" };
    if (this.model === undefined) return env;
    // "openai:gpt-5.5" names the provider too; a bare name is one of Anthropic's.
    const [brain, model] = this.model.includes(":") ? this.model.split(/:(.*)/s) : ["anthropic", this.model];
    return { ...env, BRAIN: brain ?? "", [`${(brain ?? "").toUpperCase()}_MODEL`]: model ?? "" };
  }
}

/** run-trial.ts wrote it a moment ago, so its kind is all there is to check. */
const isReport = (value: unknown): value is TrialReport =>
  typeof value === "object" &&
  value !== null &&
  "status" in value &&
  (value.status === "graded" || value.status === "error");

/** A process per trial, so that one that hangs or crashes takes nothing else with it. */
async function runProcess(mode: Mode, caseId: string, file: string, env: Record<string, string>): Promise<TrialReport> {
  const seconds = Number(process.env["EVAL_TRIAL_SECONDS"] ?? 600);
  // An empty folder, because Bun would read a .env file where it starts.
  const cwd = mkdtempSync(path.join(tmpdir(), "nightporter-trial-"));
  const failed = (error: string): TrialReport => ({
    status: "error",
    id: caseId,
    error,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  });
  try {
    let log = "";
    const problem = await new Promise<string | undefined>((resolve) => {
      const child = spawn("bun", [RUN_TRIAL, mode, caseId, file], {
        cwd,
        env: { ...env, HOME: cwd, TMPDIR: tmpdir() },
        stdio: ["ignore", "pipe", "pipe"],
        // Its own process group, so that the commands it started end with it.
        detached: true,
      });
      const stop = () => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      };
      const timer = setTimeout(() => {
        stop();
        resolve(`timed out after ${seconds} seconds`);
      }, seconds * 1000);
      for (const stream of [child.stdout, child.stderr])
        stream.on("data", (chunk: Buffer) => {
          log = (log + chunk.toString()).slice(-2000);
        });
      child.on("error", (error) => {
        clearTimeout(timer);
        resolve(error.message);
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        stop();
        resolve(code === 0 ? undefined : `the trial ended with ${code}: ${log}`);
      });
    });
    if (problem !== undefined) return failed(problem);
    const report: unknown = JSON.parse(readFileSync(file, "utf8"));
    return isReport(report) ? report : failed("the trial left no report");
  } catch (error) {
    return failed(error instanceof Error ? error.message : "the trial left no report");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
