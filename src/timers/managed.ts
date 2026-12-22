import { HEARTBEAT_INSTRUCTION, HEARTBEAT_ROUTINE } from "../agent/heartbeat.js";
import type { Config } from "../core/config.js";
import { withTransaction, type Db } from "../core/db.js";
import type { ManagedRoutine } from "../http/ui/types.js";
import { DREAM_INSTRUCTION } from "../memory/dream.js";
import { InputError } from "../util/errors.js";
import { saveRoutine, setRoutinePaused, type Routine } from "./routines.js";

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
    name: "dream",
    instruction: DREAM_INSTRUCTION,
    defaultCron: "30 3 * * *",
    variable: "DREAM_CRON",
    setting: "dreamCron",
    description: "Tidies the agent's memory: merges what repeats and drops what is out of date.",
  },
] as const;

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
