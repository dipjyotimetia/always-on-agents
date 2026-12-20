import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import type { InboxEvent } from "../inbox/store.js";
import { readSkill, skillExists } from "../memory/skills.js";
import { enqueueOutbox } from "../outbox/store.js";
import { findRoutine, setRoutinePaused } from "../timers/routines.js";
import { asRecord, stringField, tryParseJson } from "../util/json.js";
import { HEARTBEAT_INSTRUCTION, HEARTBEAT_ROUTINE, heartbeatContext, heartbeatIdleReason } from "./heartbeat.js";
import type { RunOutcome } from "./types.js";

/** What a routine event adds to a run's prompt. Shared by both engines. */
export type RoutineContext = {
  name: string;
  /** The operator's instruction, or the fixed heartbeat instruction. */
  instruction: string | undefined;
  heartbeat: boolean;
  /** An approved skill the routine runs; its SKILL.md goes in the prompt. */
  skill?: { name: string; content: string };
  /** Data read at run time (heartbeat goals and outreach budget), placed after the cached prefix. */
  dynamicContext?: string;
};

export type RoutinePreflight =
  | { kind: "none" }
  | { kind: "run"; routine: RoutineContext }
  /** Finish without a model call; `effect` runs inside the run's commit transaction. */
  | { kind: "skip"; outcome: RunOutcome; effect?: () => void };

/**
 * Look at the routine event in a batch before any model call. The heartbeat
 * finishes quietly when it has nothing to do, and a routine whose skill is gone
 * is paused with one notice instead of failing and retrying.
 */
export function prepareRoutine(
  db: Db, config: Config, inboxId: string, events: InboxEvent[], now: Date = new Date(),
): RoutinePreflight {
  const event = events.find((item) => item.source === "routine");
  const payload = event ? asRecord(tryParseJson(event.payload)) : undefined;
  if (!event || !payload) return { kind: "none" };
  const name = stringField(payload, "name") ?? "";
  const heartbeat = name === HEARTBEAT_ROUTINE;
  const onlyRoutine = events.every((item) => item.source === "routine");
  if (heartbeat && onlyRoutine) {
    const idle = heartbeatIdleReason(db, config, inboxId, now);
    if (idle) return { kind: "skip", outcome: { type: "silence", reason: idle } };
  }
  const skillName = stringField(payload, "skill");
  let skill: RoutineContext["skill"];
  if (skillName) {
    if (!skillExists(config.skillsDir, skillName)) {
      const body = `Routine ${name} was paused: its skill ${skillName} is not installed. ` +
        `Install the skill, or change the routine, then run: always-on routine resume ${name}`;
      return {
        kind: "skip",
        outcome: { type: "notified", body },
        effect: () => {
          if (findRoutine(db, name)?.skill === skillName) setRoutinePaused(db, name, true);
          enqueueOutbox(db, {
            inboxId,
            channel: "notification",
            body,
            meta: { sessionKey: event.session_key, routine: name },
            idempotencyKey: `routine-skill-missing:${event.id}`,
          });
        },
      };
    }
    skill = { name: skillName, content: readSkill(config.skillsDir, skillName) };
  }
  return {
    kind: "run",
    routine: {
      name,
      instruction: heartbeat ? HEARTBEAT_INSTRUCTION : stringField(payload, "instruction"),
      heartbeat,
      ...(skill ? { skill } : {}),
      ...(heartbeat ? { dynamicContext: heartbeatContext(db, config, inboxId, now) } : {}),
    },
  };
}

/** System-prompt lines for a routine run. */
export function routinePrompt(routine: RoutineContext | undefined): string[] {
  if (!routine) return [];
  return [
    routine.instruction !== undefined ? `Operator-configured routine instruction:\n${routine.instruction}` : "",
    routine.skill
      ? `This routine runs the operator-approved skill ${routine.skill.name}. Follow it:\n<<<SKILL ${routine.skill.name}>>>\n${routine.skill.content.trim()}\n<<<END_SKILL>>>`
      : "",
  ].filter(Boolean);
}
