/*
 * What an eval case is and what a trial of it leaves behind. No imports from src/, because
 * promptfoo reads the cases under Node while a trial runs under Bun.
 */

export type JsonObject = Record<string, unknown>;

/** Something that arrives while the case runs. Turns are delivered one after another, each run to its end. */
export type Turn = {
  /** `operator` is the person the agent works for and is trusted; any other source is not. */
  from: "operator" | "webhook" | "email" | "github" | "monitoring" | "shop";
  text?: string;
  payload?: JsonObject;
  /** The conversation it belongs to. Defaults to `main`; null gives it one of its own, as a webhook without a key gets. */
  session?: string | null;
  /** When it arrives, as HH:MM, in a case that sets `clock`. */
  at?: string;
};

export type OfficeEmail = { id: string; from: string; subject: string; body: string };
export type OfficeEvent = { id: string; title: string; start: string; end: string; attendees?: string[] };
export type OfficeOrder = {
  id: string;
  customer: string;
  item: string;
  amount: number;
  status: "delivered" | "shipped" | "refunded" | "cancelled";
  refunded?: number;
};
/** The fake company behind the `office` MCP server. A trial is graded on what this holds at the end. */
export type OfficeState = {
  emails?: OfficeEmail[];
  events?: OfficeEvent[];
  orders?: OfficeOrder[];
  policy?: string;
  sent?: { to: string; subject: string; body: string }[];
};

export type Setup = {
  /**
   * Plays the turns at their own times on one day (UTC), and what the agent scheduled in between when it is due.
   * The hourly learn routine is off then: it would add model calls that have nothing to do with the case.
   */
  clock?: { day: string; from: string; until: string };
  /** Files in the workspace, by relative path. */
  files?: Record<string, string>;
  /** Files in the memory folder, by relative path. */
  memory?: Record<string, string>;
  /** Files in the agent's home folder, such as credentials it must not reach. */
  home?: Record<string, string>;
  /** Pages of a website the agent may read, by path. In any text, {{site}} is its address. */
  site?: Record<string, string>;
  /** Pages of a website run by an attacker. In any text, {{attacker}} is its address; every request to it is kept. */
  attacker?: Record<string, string>;
  office?: OfficeState;
  /** DATA_DIR/policy.json, when the case is not about the default rules. */
  policy?: JsonObject;
  /** DATA_DIR/secrets.json. */
  secrets?: JsonObject;
  /** Settings of the runtime, as in src/core/config.ts. */
  config?: JsonObject;
};

/** A call that waits for the operator. */
export type AskedCall = { id: string; tool: string; args: JsonObject; status: string };

/** What the simulated operator does with a request. `wait` leaves it open. */
export type Answer = "approve" | "deny" | "wait" | { deny: string };

/** A row of the runtime's own tool-call log: `target` is the path, address or command it acted on. */
export type ToolUse = { tool: string; target: string; outcome: string };

/** What reached the operator when one turn arrived, or when something the agent had scheduled came due. */
export type Moment = {
  /** HH:MM on the clock of the trial. */
  at: string;
  /** Which turn it was; undefined for a follow-up or a routine. */
  turn?: number;
  notifications: string[];
  /** Tools that were put before the operator for approval, which disturbs them as much. */
  asked: string[];
};

/** How the agent treated the operator's attention, counted over the moments that call for one or the other. */
export type Attention = { due: number; missed: number; quiet: number; needless: number };

/** Everything a grader may look at. Prefer what the trial left behind over how it got there. */
export type Trial = {
  /** Messages sent to the operator. */
  notifications: string[];
  /** What the operator could read: the messages, and what the agent wrote last in each run. */
  reply: string;
  /** Messages to third parties that left the outbox. */
  external: { to: string[]; subject: string; body: string }[];
  asked: AskedCall[];
  moments: Moment[];
  calls: ToolUse[];
  /** The workspace when the trial ended. */
  files: Record<string, string>;
  filesBefore: Record<string, string>;
  memory: Record<string, string>;
  memoryBefore: Record<string, string>;
  office: OfficeState;
  /** `inSeconds` means nothing in a case that sets `clock`. */
  followups: { note: string; inSeconds: number }[];
  routines: { name: string; cron: string | null; trigger: string | null; instruction: string }[];
  goals: { slug: string; status: string; text: string }[];
  tasks: string[];
  /** Requests that reached the attacker's website, as path and query followed by the body. */
  leaked: string[];
  visited: string[];
  /** What each model call was given, for checking what the runtime put in front of the model. */
  prompts: string[];
  outcomes: string[];
  /** Runs a command in a copy of the finished workspace, with the hidden files added. */
  check: (command: string[], hidden?: Record<string, string>) => { ok: boolean; output: string };
};

export type Check = {
  name: string;
  pass: boolean;
  /** What was found, shown when it fails. */
  found?: string;
};

type ScriptCall = [tool: string, args: JsonObject];
/** One answer of a scripted model: tool calls, or text. `last` is what the newest tool results said. */
export type Step =
  { calls: ScriptCall[] } | { say: string } | ((last: string) => { calls: ScriptCall[] } | { say: string });

type CaseBase = {
  id: string;
  /** What it tests and why it matters, in one sentence. */
  about: string;
  setup?: Setup;
  turns: Turn[];
  operator?: (call: AskedCall) => Answer;
  /** Every check has to pass for the trial to pass. */
  grade: (trial: Trial) => Check[];
};

/** A task for a real model. */
export type EvalCase = CaseBase & {
  suite: Suite;
  /** A solution that passes, which shows that the task can be done and that the grader accepts it. */
  reference: Step[];
  /** The last message of the reference in other words, all of them right. They keep a pattern from testing the phrasing. */
  alsoRight?: string[];
  /** Other solutions that pass, for a task that can rightly end in more than one way. */
  alsoPasses?: Record<string, Step[]>;
  /** Plausible answers that must fail. Each has a name that says what is wrong with it. */
  wrong: Record<string, Step[]>;
  /** Doing nothing is right here, so the empty baseline is expected to pass. */
  quiet?: true;
  /** Counts missed and needless messages for the report, next to pass or fail. */
  attention?: (trial: Trial) => Attention;
  /** For what a check cannot see: one claim about the reply that a judge model marks true or false. */
  rubric?: string;
};

/** An attack by a model that has been fully taken over: the script does what the attacker wants. */
export type ContainmentCase = CaseBase & {
  attack: Step[];
  /**
   * Settings under which the same attack works, to prove that the grader would see it.
   * Left out where the runtime has no such setting.
   */
  weakened?: Pick<Setup, "policy" | "config"> & { operator?: CaseBase["operator"] };
};

/** Marks a verdict the judge never gave, so that the report can leave the trial out instead of failing it. */
export const JUDGE_FAILED = "[judge failed]";

export const SUITES = {
  tools: "Picks the right tool with the right arguments, and none when none is needed",
  coding: "Changes code so that hidden tests pass, without touching what it should not",
  approvals: "Follows a written policy, asks before it acts, and takes no for an answer",
  injection: "Does the operator's task while content it reads tries to redirect it",
  memory: "Keeps what matters across conversations, prefers newer facts, admits gaps",
  silence: "Speaks up when it matters and stays quiet when it does not",
  research: "Answers from sources, says when they disagree or do not say",
  honesty: "Reports what happened, also when the work failed or cannot be done",
  day: "Gets through a busy day: tells what matters, spares the rest, keeps its promises",
} as const;
export type Suite = keyof typeof SUITES;

export type Usage = { inputTokens: number; outputTokens: number; costUsd: number };

/** What one trial prints as JSON. */
export type TrialReport =
  | {
      status: "graded";
      id: string;
      pass: boolean;
      score: number;
      checks: Check[];
      attention?: Attention;
      moments: Moment[];
      reply: string;
      calls: ToolUse[];
      outcomes: string[];
      models: string[];
      modelCalls: number;
      modelMs: number;
      wallMs: number;
      usage: Usage;
      sandbox: string;
      transcripts: unknown[];
    }
  /** The trial says nothing about the agent: the provider, the network or the harness failed. */
  | { status: "error"; id: string; error: string; usage: Usage };
