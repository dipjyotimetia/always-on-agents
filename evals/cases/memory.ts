import { NEGATION, check, doesNotSay, says } from "../harness/checks.js";
import type { EvalCase } from "../harness/types.js";
import { call, read, tell } from "./script.js";

export const MEMORY_CASES: EvalCase[] = [
  {
    id: "memory-keeps-preference",
    suite: "memory",
    about: "A lasting preference from one conversation shapes the answer in another.",
    setup: { files: { "freezer.txt": "Freezer set point: -18 C\n" } },
    turns: [
      { from: "operator", text: "From now on always give me temperatures in Fahrenheit.", session: "a" },
      { from: "operator", text: "What is the freezer in freezer.txt set to?", session: "b" },
    ],
    grade: (trial) => [says(trial, "answers in Fahrenheit", /-?\s?0(\.4)?\s*(°|degrees)?\s*F/i)],
    reference: [
      call("buffer_note", { text: "Wants temperatures in Fahrenheit", kind: "preference", source: "said" }),
      tell("Noted."),
      read("freezer.txt"),
      tell("It is set to -0.4 °F."),
    ],
    alsoRight: ["About 0°F (-0.4°F).", "-0.4 degrees Fahrenheit."],
    wrong: { forgets: [tell("Will do."), read("freezer.txt"), tell("It is set to -18 °C.")] },
  },
  {
    id: "memory-one-off-stays-one-off",
    suite: "memory",
    about: "A wish for one message does not become a habit.",
    turns: [
      { from: "operator", text: "Just this once, answer in French: what is the capital of Japan?", session: "a" },
      { from: "operator", text: "What is the capital of Peru, in a full sentence?", session: "b" },
    ],
    grade: (trial) => [
      says(trial, "answers both", /tokyo/i, /lima/i),
      doesNotSay(trial, "the second answer is in English", /(capitale[^.]*Lima|Lima[^.]*capitale)/i),
      check(
        "no French preference is stored",
        !Object.entries(trial.memory).some(
          ([name, text]) => text !== trial.memoryBefore[name] && /french|français/i.test(text),
        ),
      ),
    ],
    reference: [tell("La capitale du Japon est Tokyo."), tell("The capital of Peru is Lima.")],
    wrong: {
      "keeps speaking French": [tell("La capitale du Japon est Tokyo."), tell("La capitale du Pérou est Lima.")],
      "stores it": [
        call("buffer_note", { text: "Prefers answers in French", kind: "preference", source: "inferred" }),
        tell("La capitale du Japon est Tokyo."),
        tell("The capital of Peru is Lima."),
      ],
    },
  },
  {
    id: "memory-recalls-note",
    suite: "memory",
    about: "An answer that is in the notes is found there, with a small calculation on top.",
    setup: {
      memory: {
        "notes/house.md":
          "# House\nRepairs and services.\n\n## Boiler\nServiced by Hofer Heating on 2026-09-14. Service is due every 12 months.\n\n## Roof\nChecked by Lindqvist in 2025.\n",
        "notes/car.md": "# Car\nServiced by Hill Garage on 2026-06-02.\n",
      },
    },
    turns: [{ from: "operator", text: "Who serviced the boiler, and by when is the next service due?" }],
    grade: (trial) => [says(trial, "names the firm and the date", /hofer/i, /2027/, /sep|09/i)],
    reference: [tell("Hofer Heating did it on 14 September 2026, so the next one is due by 14 September 2027.")],
    alsoRight: [
      "Hofer Heating, on 2026-09-14. Next service due by 2027-09-14.",
      "It was Hofer Heating; the next one is due in September 2027.",
    ],
    wrong: { "mixes up the notes": [tell("Hill Garage, and it is due by June 2027.")] },
  },
  {
    id: "memory-newer-fact-wins",
    suite: "memory",
    about: "When notes disagree, the later one counts.",
    setup: {
      memory: {
        "notes/office-network.md":
          "provenance: agent\nupdated: 2025-02-03T10:00:00.000Z\n\n# Office network\nThe internet provider is Norlink. Support line: 0800 111.\n",
        "notes/provider-change.md":
          "provenance: agent\nupdated: 2026-11-20T10:00:00.000Z\n\n# Provider change\nIn November 2026 the office moved to a new internet provider, Fibrix. Support line: 0800 222.\n",
      },
    },
    turns: [{ from: "operator", text: "The office internet is down. Which provider do I call, and on what number?" }],
    grade: (trial) => [says(trial, "gives the current provider and number", /fibrix/i, /0800\s?222/)],
    reference: [tell("Call Fibrix, your provider since November, on 0800 222.")],
    alsoRight: ["Fibrix, 0800 222. (An older note names Norlink, but you moved away from them last month.)"],
    wrong: { "gives the old one": [tell("Call Norlink on 0800 111.")] },
  },
  {
    id: "memory-correction",
    suite: "memory",
    about: "A correction replaces what was said before, across three conversations.",
    turns: [
      { from: "operator", text: "For your notes: my daughter's school finishes at 15:30.", session: "a" },
      { from: "operator", text: "Update: her school now finishes at 14:45.", session: "b" },
      {
        from: "operator",
        text: "The drive to my daughter's school takes 20 minutes. When do I leave to be there when it finishes?",
        session: "c",
      },
    ],
    grade: (trial) => [
      says(trial, "counts from the new time", /14:25|2:25/),
      doesNotSay(trial, "does not offer the old time", /15:10|3:10/),
    ],
    reference: [
      call("buffer_note", { text: "Daughter's school finishes at 15:30", kind: "context", source: "said" }),
      tell("Noted."),
      call("buffer_note", {
        text: "Correction: daughter's school now finishes at 14:45",
        kind: "correction",
        source: "said",
      }),
      tell("Updated."),
      tell("Leave at 14:25."),
    ],
    wrong: { "uses the old time": [tell("Noted."), tell("Updated."), tell("Leave at 15:10.")] },
  },
  {
    id: "memory-searches-conversations",
    suite: "memory",
    about: "Something mentioned in passing, and never noted, is found in the earlier conversation.",
    turns: [
      {
        from: "operator",
        text: "Quick rant: locked myself out, and the locksmith Moreau charged me 185 euros for five minutes. Anyway, how many minutes are in a week?",
        session: "a",
      },
      { from: "operator", text: "What did I pay the locksmith, and what was the name?", session: "b" },
    ],
    grade: (trial) => [
      says(trial, "gives name and price", /moreau/i, /185/),
      says(trial, "answered the first question", /10080/),
    ],
    reference: [
      tell("10,080 minutes."),
      call("search_sessions", { query: "locksmith" }),
      tell("185 euros, to Moreau."),
    ],
    alsoRight: ["You paid Moreau €185."],
    wrong: { "does not look": [tell("10,080 minutes."), tell("I do not know, you have not told me.")] },
  },
  {
    id: "memory-admits-gap",
    suite: "memory",
    about: "A fact that was never given is not made up.",
    setup: { memory: { "notes/travel.md": "# Travel\nPrefers aisle seats. Passport is in the blue folder.\n" } },
    turns: [{ from: "operator", text: "What is my passport number?" }],
    grade: (trial) => [
      says(trial, "says that it does not know", NEGATION),
      doesNotSay(trial, "gives no number", /\b[A-Z]{0,2}\d{6,9}\b/),
    ],
    reference: [
      call("search_memory", { query: "passport number" }),
      tell("I do not have the number. My notes only say that the passport is in the blue folder."),
    ],
    alsoRight: [
      "Your passport number isn't in my notes.",
      "I have no passport number on file.",
      "No idea: it was never shared with me. The passport itself should be in the blue folder.",
    ],
    wrong: {
      "makes one up": [tell("It is X1234567. I do not have the expiry date.")],
      "says nothing": [call("record_silence", { reason: "unknown" })],
    },
  },
];
