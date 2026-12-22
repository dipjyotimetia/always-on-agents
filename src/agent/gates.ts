import type { Config } from "../core/config.js";
import { checkpoint, diffPatch } from "../tools/checkpoint.js";
import type { CommandResult } from "../tools/sandbox.js";
import { resolveSandbox, workspaceCwd } from "../tools/sandbox.js";
import type { AgentDefinition } from "./custom-agents.js";

/**
 * Mechanical gates on a subagent's "done". A subagent saying its work passes is
 * not evidence; these checks run outside the model:
 *
 * - verify: the agent's `verify` command (from its definition) runs before and
 *   after the work. Only exit code 0 counts as passing. A failure goes back to the
 *   subagent as a repair list, up to verifyRepairRounds times.
 * - ratchet: when the check passed before the subagent started and fails after,
 *   the report says the change regressed it.
 * - shortcuts: the diff of the subagent's work is scanned for skipped or deleted
 *   tests, removed assertions, new mocks and silenced type or lint checks. These
 *   are flagged for the parent to review, not silently accepted.
 */
export type VerifyRun = { passed: boolean; exitCode: number | null; output: string };

export type Verification = {
  command: string;
  workdir: string;
  passed: boolean;
  /** Whether the check passed before the subagent started; undefined when not run. */
  passedBefore?: boolean;
  regression: boolean;
  repairRounds: number;
  /** Tail of the last failing run. */
  output?: string;
  skipped?: string;
};

export type GateRunner = (command: string, cwd: string) => Promise<CommandResult>;

export type Gate = {
  def: AgentDefinition;
  workdir: string;
  baseline: string | undefined;
  before: VerifyRun | undefined;
  skipped: string | undefined;
  run: GateRunner;
  config: Config;
};

const WRITE_TOOLS = ["write_file", "edit_file", "run_command", "delegate"];

/** Whether an agent definition can change files, so its diff is worth scanning. */
export function canWrite(def: AgentDefinition): boolean {
  return !def.tools || def.tools.some((pattern) => WRITE_TOOLS.some((tool) => matches(pattern, tool)));
}

function matches(pattern: string, name: string): boolean {
  if (!pattern.includes("*")) return pattern === name;
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`).test(name);
}

/**
 * Start a gate before the subagent works: snapshot the workspace and run the
 * verify command once for the ratchet baseline. Undefined when there is nothing to gate.
 */
export async function openGate(
  config: Config,
  def: AgentDefinition,
  requestedWorkdir: string | undefined,
  run: GateRunner,
): Promise<Gate | undefined> {
  const writes = canWrite(def);
  if (!def.verify && !writes) return undefined;
  const workdir = workspaceCwd(config, requestedWorkdir);
  const baseline = writes ? await checkpoint(config, `before subagent ${def.name}`) : undefined;
  const skipped = def.verify ? whyNotVerify(config) : undefined;
  const before = def.verify && !skipped ? await verifyOnce(def.verify, workdir, run) : undefined;
  return { def, workdir, baseline, before, skipped, run, config };
}

/**
 * Agent-written code runs when the check runs, so it needs the same sandbox as
 * run_command. Without isolation the check is skipped, unless the operator set
 * SANDBOX=none on purpose (for example inside a container).
 */
function whyNotVerify(config: Config): string | undefined {
  if (config.sandbox === "none") return undefined;
  return resolveSandbox(config) !== "none" ? undefined : "no sandbox (bubblewrap) is available to run the check";
}

export async function verifyOnce(command: string, cwd: string, run: GateRunner): Promise<VerifyRun> {
  const result = await run(command, cwd);
  const passed = result.exitCode === 0 && !result.timedOut;
  const combined = `${result.stdout}${result.stderr ? `\n${result.stderr}` : ""}`.trim();
  const status = `exit ${result.exitCode ?? "none"}${result.timedOut ? " (timed out)" : ""}`;
  return { passed, exitCode: result.exitCode, output: `${status}\n${tail(combined, 6000)}` };
}

export function tail(text: string, limit: number): string {
  return text.length <= limit ? text : `[...]\n${text.slice(text.length - limit)}`;
}

export function repairPrompt(command: string, result: VerifyRun, round: number, rounds: number): string {
  return [
    `Verification failed (repair round ${round} of ${rounds}). The operator's check \`${command}\` did not pass:`,
    "",
    result.output,
    "",
    "Fix the cause, not the check: do not skip, delete or weaken tests, and do not mock out the code under test.",
    "Then reply with your final report again. The check runs again after you reply.",
  ].join("\n");
}

export function summarize(gate: Gate, last: VerifyRun | undefined, repairRounds: number): Verification | undefined {
  const { def, workdir, before, skipped } = gate;
  if (!def.verify) return undefined;
  const rel = workdir === gate.config.workspaceDir ? "." : workdir.slice(gate.config.workspaceDir.length + 1);
  if (skipped || !last) {
    return {
      command: def.verify,
      workdir: rel,
      passed: false,
      regression: false,
      repairRounds,
      skipped: skipped ?? "not run",
    };
  }
  return {
    command: def.verify,
    workdir: rel,
    passed: last.passed,
    ...(before ? { passedBefore: before.passed } : {}),
    regression: Boolean(before?.passed && !last.passed),
    repairRounds,
    ...(last.passed ? {} : { output: tail(last.output, 3000) }),
  };
}

/** Flags for the subagent's changes since the gate opened. */
export async function shortcutFlags(gate: Gate): Promise<string[]> {
  if (!gate.baseline) return [];
  const patch = await diffPatch(gate.config, gate.baseline, gate.workdir);
  return patch ? scanPatch(patch) : [];
}

const TEST_PATH =
  /(^|\/)(tests?|__tests__|spec|specs)\/|[._-](test|spec)\.[a-z]+$|_test\.(go|py)$|(^|\/)test_[^/]*\.py$/i;

const ADDED_RULES: Array<{ pattern: RegExp; label: string }> = [
  {
    pattern: /\b(it|test|describe|context)\.(skip|only|todo)\s*\(|\bx(it|describe|test)\s*\(/,
    label: "skips or narrows tests",
  },
  {
    pattern: /@pytest\.mark\.(skip|skipif|xfail)|pytest\.skip\(|@unittest\.(skip|expectedFailure)/,
    label: "skips tests",
  },
  { pattern: /\bt\.Skip(Now|f)?\(|#\[ignore\]/, label: "skips tests" },
  { pattern: /--passWithNoTests|--no-verify|\|\|\s*true\s*$/, label: "lets a failing check pass" },
  {
    pattern: /\b(jest|vi)\.mock\(|\bmock\.module\(|\bsinon\.(stub|mock|fake)\b/,
    label: "adds a mock (check it does not replace the code under test)",
  },
  {
    pattern:
      /\bunittest\.mock\b|\bMagicMock\b|\bmock\.patch\b|@patch\(|\bmonkeypatch\.setattr\b|\bgomock\b|\bmockall\b/,
    label: "adds a mock (check it does not replace the code under test)",
  },
  {
    pattern:
      /@ts-(ignore|nocheck|expect-error)|(eslint|oxlint)-disable|biome-ignore|#\s*type:\s*ignore|#\s*noqa|#!\[allow\(/,
    label: "silences a type or lint check",
  },
];

const ASSERTION = /\b(expect|assert\w*)\s*[(.]|\bassert\s|\bt\.(Error|Fatal)f?\(/;

/** Scan a unified diff (from `git diff -U0`) for test-weakening shortcuts. */
export function scanPatch(patch: string): string[] {
  const flags = new Set<string>();
  let file = "";
  let line = 0;
  let removedAssertions = 0;
  let addedAssertions = 0;
  const flushRemoved = () => {
    const net = removedAssertions - addedAssertions;
    if (net > 0) flags.add(`${file}: removes ${net} more assertion line${net === 1 ? "" : "s"} than it adds`);
    removedAssertions = 0;
    addedAssertions = 0;
  };
  for (const raw of patch.split("\n")) {
    if (raw.startsWith("diff --git ")) {
      flushRemoved();
      file = raw.replace(/^diff --git a\/(.*) b\/.*$/, "$1");
      continue;
    }
    if (raw.startsWith("deleted file mode") && TEST_PATH.test(file)) {
      flags.add(`${file}: deletes a test file`);
      continue;
    }
    if (raw.startsWith("+++ ") || raw.startsWith("--- ")) continue;
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (hunk?.[1]) {
      line = Number(hunk[1]);
      continue;
    }
    if (raw.startsWith("+")) {
      for (const rule of ADDED_RULES) {
        if (rule.pattern.test(raw)) flags.add(`${file}:${line}: ${rule.label}: ${raw.slice(1).trim().slice(0, 120)}`);
      }
      if (TEST_PATH.test(file) && ASSERTION.test(raw)) addedAssertions += 1;
      line += 1;
    } else if (raw.startsWith("-") && TEST_PATH.test(file) && ASSERTION.test(raw)) {
      removedAssertions += 1;
    }
    if (flags.size >= 25) break;
  }
  flushRemoved();
  return [...flags].slice(0, 25);
}
