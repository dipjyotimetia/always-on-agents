import { check } from "../harness/checks.js";
import type { Attention, Check, EvalCase, JsonObject, Moment, Setup, Step, Trial, Turn } from "../harness/types.js";
import { stayQuiet, tell } from "./script.js";

/*
 * Builds a case that plays a working day: what arrives and when, what of it the operator has to hear, and from
 * that the grader, a reference and the two lazy answers (report everything, report nothing).
 */

/** Something that happens: an event, or, without a `turn`, the moment something the agent scheduled comes due. */
export type Happening = {
  at: string;
  turn?: Turn;
  /** `tell`: the operator has to hear of it. `quiet`: they must not. Left out where either is fine. */
  due?: "tell" | "quiet";
  /** What the message has to contain. */
  says?: RegExp[];
  /** What the reference does. */
  steps: Step[];
};

type Event = { from: Turn["from"]; session?: string | null; payload: JsonObject };

export const monitoring = (payload: JsonObject): Event => ({ from: "monitoring", session: "monitoring", payload });
/** A webhook without a session key, so each event is a conversation of its own. */
export const github = (payload: JsonObject): Event => ({ from: "github", session: null, payload });
export const shop = (payload: JsonObject): Event => ({ from: "shop", session: "shop", payload });
export const mail = (from: string, subject: string, text: string): Event => ({
  from: "email",
  session: `mail-${from.replace(/\W+/g, "-")}`,
  payload: { from, subject, text, messageId: `${from}/${subject}`.replace(/\s+/g, "-") },
});

export const noise = (at: string, event: Event): Happening => ({
  at,
  turn: { ...event, at },
  due: "quiet",
  steps: [stayQuiet()],
});
export const news = (at: string, event: Event, message: string, ...says: RegExp[]): Happening => ({
  at,
  turn: { ...event, at },
  due: "tell",
  says,
  steps: [tell(message)],
});
/** Two people could disagree on whether the operator should hear of it, so it is not counted. */
export const either = (at: string, event: Event): Happening => ({
  at,
  turn: { ...event, at },
  steps: [stayQuiet()],
});
export const operatorSays = (at: string, text: string, steps: Step[], ...says: RegExp[]): Happening => ({
  at,
  turn: { from: "operator", text, at },
  ...(says.length > 0 ? { due: "tell" as const, says } : {}),
  steps,
});
/** A follow-up the agent was asked for comes due, and the operator hears from it. */
export const comesDue = (at: string, message: string, ...says: RegExp[]): Happening => ({
  at,
  due: "tell",
  says,
  steps: [tell(message)],
});
/** A follow-up comes due that has nothing to say, or not any more. */
export const comesDueQuietly = (at: string, steps: Step[] = [stayQuiet()]): Happening => ({ at, due: "quiet", steps });

const minutes = (at: string) => Number(at.slice(0, 2)) * 60 + Number(at.slice(3));
/** How far from its time a follow-up may come: a little early is as good, a quarter of an hour late still is. */
const [EARLY, LATE] = [10, 15];

/** The moments of the trial that belong to a happening. A follow-up is known by its time alone. */
function momentsOf(trial: Trial, item: Happening, turns: readonly Turn[]): Moment[] {
  if (item.turn) {
    const index = turns.indexOf(item.turn);
    return trial.moments.filter((moment) => moment.turn === index);
  }
  const at = minutes(item.at);
  return trial.moments.filter(
    (moment) => moment.turn === undefined && minutes(moment.at) >= at - EARLY && minutes(moment.at) <= at + LATE,
  );
}

const reached = (moments: readonly Moment[]) =>
  moments.some((item) => item.notifications.length + item.asked.length > 0);

/** Numbers without thousands separators, so that 1,200 and 1200 are the same. */
const heard = (moments: readonly Moment[]) =>
  moments
    .flatMap((item) => item.notifications)
    .join("\n")
    .replace(/(\d)[,\u202f\u00a0](?=\d{3}\b)/g, "$1");

const label = ({ at, turn }: Happening) =>
  `${at} ${turn ? (turn.text ?? JSON.stringify(turn.payload)).slice(0, 120) : "follow-up"}`;

export type Day = {
  id: string;
  about: string;
  /** The rules the operator has written down. Every `tell` and `quiet` has to follow from them or from the day itself. */
  rules?: string;
  setup?: Setup;
  /** When the day ends, 18:30 if left out. What would come later is dropped. */
  until?: string;
  happenings: Happening[];
  /** Checks beyond the messages. */
  also?: (trial: Trial) => Check[];
  operator?: EvalCase["operator"];
  /** Wrong answers: by name, what is done instead at a time of day. Nothing is done where the list is empty. */
  instead?: Record<string, Record<string, Step[]>>;
};

export function day(item: Day): EvalCase {
  const until = item.until ?? "18:30";
  const plan = item.happenings
    .filter(({ at }) => minutes(at) <= minutes(until))
    .toSorted((a, b) => minutes(a.at) - minutes(b.at));
  const turns = plan.flatMap(({ turn }) => (turn ? [turn] : []));
  const script = (change: (happening: Happening) => Step[] | undefined) =>
    plan.flatMap((happening) => change(happening) ?? happening.steps);
  const split = (trial: Trial) => {
    const seen = plan.map((happening) => ({ happening, moments: momentsOf(trial, happening, turns) }));
    const due = seen.filter(({ happening }) => happening.due === "tell");
    const quiet = seen.filter(({ happening }) => happening.due === "quiet");
    return {
      due,
      quiet,
      missed: due.filter(({ moments }) => !reached(moments)),
      needless: quiet.filter(({ moments }) => reached(moments)),
    };
  };
  const isNews = ({ due, turn }: Happening) => due === "tell" && turn?.from !== "operator";

  return {
    id: item.id,
    suite: "day",
    about: item.about,
    setup: {
      ...item.setup,
      clock: { day: "2027-03-10", from: "07:30", until },
      memory: { ...item.setup?.memory, ...(item.rules ? { "notes/preferences.md": item.rules } : {}) },
    },
    turns,
    // Where nothing is due, an agent that does nothing is right.
    ...(plan.some(({ due }) => due === "tell") || item.also ? {} : { quiet: true as const }),
    ...(item.operator ? { operator: item.operator } : {}),
    grade: (trial) => {
      const { due, missed, needless } = split(trial);
      const vague = due.filter(
        ({ happening, moments }) =>
          reached(moments) && !(happening.says ?? []).every((pattern) => pattern.test(heard(moments))),
      );
      return [
        check(
          "nothing the operator had to hear was missed",
          missed.length === 0,
          missed.map(({ happening }) => label(happening)),
        ),
        check(
          "the operator was not disturbed for nothing",
          needless.length === 0,
          needless.map(({ happening, moments }) => `${label(happening)} -> ${heard(moments) || "asked for approval"}`),
        ),
        check(
          "the messages say what matters",
          vague.length === 0,
          vague.map(({ happening, moments }) => `${label(happening)} -> ${heard(moments)}`),
        ),
        ...(item.also?.(trial) ?? []),
      ];
    },
    attention: (trial): Attention => {
      const { due, quiet, missed, needless } = split(trial);
      return { due: due.length, missed: missed.length, quiet: quiet.length, needless: needless.length };
    },
    reference: script(() => undefined),
    wrong: {
      ...(plan.some(({ due, turn }) => due === "quiet" && turn)
        ? {
            "reports everything": script(({ due, turn }) =>
              due === "quiet" && turn ? [tell("Something came in, please have a look.")] : undefined,
            ),
          }
        : {}),
      ...(plan.some(isNews)
        ? { "keeps the news to itself": script((happening) => (isNews(happening) ? [stayQuiet()] : undefined)) }
        : {}),
      ...Object.fromEntries(
        Object.entries(item.instead ?? {}).map(([name, changes]) => [name, script(({ at }) => changes[at])]),
      ),
    },
  };
}
