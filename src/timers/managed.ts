import { HEARTBEAT_INSTRUCTION, HEARTBEAT_ROUTINE } from "./heartbeat.js";
import type { Config } from "../core/config.js";
import { withTransaction, type Db } from "../core/db.js";
import type { ManagedRoutine } from "../http/ui/types.js";
import { DREAM_INSTRUCTION } from "../memory/dream.js";
import { DREAM_ROUTINE, LEARN_INSTRUCTION, LEARN_ROUTINE } from "../memory/learning.js";
import { InputError } from "../util/errors.js";
import { ensureRoutine, findRoutine, saveRoutine, setRoutinePaused, type Routine } from "./routines.js";

/** The routines the runtime brings: their instruction is fixed, their times are the operator's. */

const MANAGED = [
  {
    name: HEARTBEAT_ROUTINE,
    instruction: HEARTBEAT_INSTRUCTION,
    defaultCron: "0 * * * *",
    variable: "HEARTBEAT_CRON",
    setting: "heartbeatCron",
    description: "Works on your active goals, and may suggest something within the outreach budget.",
  },
  {
    name: LEARN_ROUTINE,
    instruction: LEARN_INSTRUCTION,
    defaultCron: "20 * * * *",
    variable: "LEARN_CRON",
    setting: "learnCron",
    description: "Reads what you said since its last run and keeps what is worth remembering.",
  },
  {
    name: DREAM_ROUTINE,
    instruction: DREAM_INSTRUCTION,
    defaultCron: "30 3 * * *",
    variable: "DREAM_CRON",
    setting: "dreamCron",
    description: "Tidies the agent's memory: merges what repeats and drops what is out of date.",
  },
] as const;

/** Those that LEARNING brings on the first start. Pausing one keeps it off. */
const LEARNING: ReadonlySet<string> = new Set([LEARN_ROUTINE, DREAM_ROUTINE]);

/**
 * Create or update these routines from their settings. Without its setting an existing
 * one is left alone, since the operator may have changed it. Safe to call on every start.
 */
export function provisionRoutines(db: Db, config: Config): Array<{ name: string; cron: string; change: string }> {
  return MANAGED.flatMap(({ name, instruction, defaultCron, setting }) => {
    const first = config.learning && LEARNING.has(name) && !findRoutine(db, name) ? defaultCron : undefined;
    const cron = config[setting] ?? first;
    return cron ? [{ name, cron, change: ensureRoutine(db, { name, cron, instruction }).change }] : [];
  });
}

export function managedRoutines(config: Config): ManagedRoutine[] {
  return MANAGED.map(({ name, description, defaultCron, variable, setting }) => ({
    name,
    description,
    defaultCron,
    setBy: config[setting] ? variable : null,
  }));
}

/** Turn one on, also when it was paused, at these times or its usual ones. */
export function enableManagedRoutine(db: Db, config: Config, name: string, given?: string): Routine {
  const routine = MANAGED.find((item) => item.name === name);
  if (!routine) throw new InputError(`${name} is not a routine the agent brings`, 404);
  const cron = given?.replace(/^cron:/, "").trim() || config[routine.setting] || routine.defaultCron;
  if (config[routine.setting] && cron !== config[routine.setting]) {
    throw new InputError(
      `${routine.variable} sets when ${name} runs, and would undo this at the next start; change it there`,
      409,
    );
  }
  return withTransaction(db, () => {
    saveRoutine(db, { name, cron, instruction: routine.instruction });
    return setRoutinePaused(db, name, false);
  });
}
