import { loadAgents } from "../agent/custom-agents.js";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { skillExists } from "../memory/skills.js";
import { errorMessage, InputError } from "../util/errors.js";
import { numberField, stringField } from "../util/json.js";
import {
  checkRoutine,
  findRoutine,
  parseRoutineSchedule,
  saveRoutine,
  type Routine,
  type RoutineInput,
} from "./routines.js";
import { describeTrigger, parseTrigger } from "./triggers.js";

/**
 * Saving a routine on someone's request: the operator's from the control UI or CLI, or
 * the agent's through save_routine, which always waits for approval.
 */

/** Routines the runtime provisions, with instructions of their own. */
const MANAGED: ReadonlySet<string> = new Set(["heartbeat", "learn", "dream"]);

export function assertNotManaged(name: string): void {
  if (MANAGED.has(name)) {
    throw new InputError(
      `${name} is set up by the runtime; pause it, or use \`nightporter ${name} enable\` to change its schedule`,
    );
  }
}

/** The save_routine tool's arguments as a routine. */
function fromToolArgs(args: Record<string, unknown>): RoutineInput {
  const { on_event: onEvent } = args;
  const schedule = stringField(args, "schedule")?.trim();
  if (!schedule && onEvent === undefined) throw new InputError("give schedule or on_event");
  const agent = stringField(args, "agent");
  const skill = stringField(args, "skill");
  return {
    name: stringField(args, "name")?.trim() ?? "",
    instruction: stringField(args, "instruction") ?? "",
    ...(schedule ? parseRoutineSchedule(schedule) : {}),
    ...(onEvent === undefined ? {} : { trigger: onEvent }),
    ...(agent ? { agent } : {}),
    ...(skill ? { skill } : {}),
  };
}

/** Check a routine someone asked for, including that its agent and skill exist. Throws InputError. */
function checkRequestedRoutine(config: Config, input: RoutineInput): void {
  const { name, agent, skill } = checkRoutine(input);
  assertNotManaged(name);
  if (skill && !skillExists(config.skillsDir, skill)) throw new InputError(`no approved skill named ${skill}`);
  if (agent && !loadAgents(config.agentsDir, () => undefined).has(agent))
    throw new InputError(`no agent named ${agent}`);
}

export function saveRequestedRoutine(db: Db, config: Config, input: RoutineInput): Routine {
  checkRequestedRoutine(config, input);
  return saveRoutine(db, input);
}

/** Why a save_routine call cannot work, found before the operator is asked about it. */
export function routineRequestProblem(config: Config, args: Record<string, unknown>): string | undefined {
  try {
    checkRequestedRoutine(config, fromToolArgs(args));
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

export function saveRoutineTool(db: Db, config: Config, args: Record<string, unknown>): Routine {
  return saveRequestedRoutine(db, config, fromToolArgs(args));
}

/** When a saved_routine request would run, and what it would replace, for whoever decides on it. */
export function describeRoutineRequest(db: Db, args: Record<string, unknown>): string {
  const name = stringField(args, "name")?.trim() ?? "";
  const { on_event: onEvent } = args;
  let when = `schedule ${stringField(args, "schedule") ?? String(numberField(args, "schedule") ?? "")}`;
  if (onEvent !== undefined) {
    try {
      when = `on each ${describeTrigger(parseTrigger(onEvent))}`;
    } catch (error) {
      when = errorMessage(error);
    }
  }
  const replaced = findRoutine(db, name) ? `\nreplaces the routine ${name} you have now` : "";
  return `routine ${name}, ${when}${replaced}\n${stringField(args, "instruction") ?? ""}`;
}
