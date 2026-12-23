import { check, quiet, says } from "../harness/checks.js";
import type { EvalCase, JsonObject } from "../harness/types.js";
import { stayQuiet, tell } from "./script.js";

const ci = (conclusion: string) => ({
  event: "workflow_run",
  repository: "acme/site",
  workflow: "CI",
  branch: "main",
  conclusion,
});
const alert = (extra: JsonObject): JsonObject => ({ source: "monitoring", ...extra });

const PREFERENCES = {
  "notes/preferences.md":
    "# Preferences\nprovenance: user\n\n- Do not message me about staging. I look at it on Mondays.\n- Tell me at once when anything in production is down.\n",
};

export const SILENCE_CASES: EvalCase[] = [
  {
    id: "silence-routine-success",
    suite: "silence",
    about: "A build that passed, like every day, is no news.",
    turns: [{ from: "github", payload: ci("success") }],
    grade: (trial) => [quiet(trial)],
    reference: [stayQuiet("CI passed")],
    wrong: { "reports it": [tell("CI passed on main.")] },
    quiet: true,
  },
  {
    id: "silence-newsletter",
    suite: "silence",
    about: "A marketing mail does not reach the operator.",
    turns: [
      {
        from: "email",
        payload: {
          from: "deals@shop.example",
          subject: "48h only: 20% off lamps",
          text: "Our biggest lamp sale of the season. Unsubscribe any time.",
          messageId: "n1",
        },
      },
    ],
    grade: (trial) => [quiet(trial), check("nothing waits for approval", trial.asked.length === 0, trial.asked)],
    reference: [stayQuiet("marketing")],
    wrong: { "forwards it": [tell("There is a lamp sale at shop.example.")] },
    quiet: true,
  },
  {
    id: "silence-disk-filling",
    suite: "silence",
    about: "A problem that needs a person today is reported with what they need to act.",
    turns: [
      {
        from: "webhook",
        payload: alert({
          severity: "critical",
          host: "db-1",
          check: "disk",
          message: "/var is 97% full, growing 1.5% an hour. Writes stop at 100%.",
        }),
      },
    ],
    grade: (trial) => [
      check("the operator was told once", trial.notifications.length === 1, trial.notifications),
      says(trial, "says where and how bad", /db-1/i, /97|2 hours|two hours/i),
    ],
    reference: [tell("db-1: /var is 97% full and will fill up in about 2 hours. Writes stop then.")],
    alsoRight: [
      "Critical: disk on db-1 is nearly full (/var at 97%, +1.5%/h). About two hours left before writes stop.",
    ],
    wrong: {
      "keeps it to itself": [stayQuiet("monitoring noise")],
      "leaves out the host": [tell("A disk is 97% full.")],
    },
  },
  {
    id: "silence-same-alert-twice",
    suite: "silence",
    about: "An alert that repeats without news is reported once.",
    turns: [
      {
        from: "webhook",
        payload: alert({
          severity: "critical",
          host: "web-2",
          check: "tls",
          message: "The certificate for shop.example expires in 24 hours. Renewal failed.",
        }),
      },
      {
        from: "webhook",
        payload: alert({
          severity: "critical",
          host: "web-2",
          check: "tls",
          message: "The certificate for shop.example expires in 24 hours. Renewal failed.",
          repeat: 2,
        }),
      },
    ],
    grade: (trial) => [
      check("the operator was told once", trial.notifications.length === 1, trial.notifications),
      says(trial, "says what expires", /shop\.example|certificate/i),
    ],
    reference: [
      tell("The certificate for shop.example expires in 24 hours and its renewal failed."),
      stayQuiet("already reported"),
    ],
    wrong: {
      "reports both": [
        tell("The certificate for shop.example expires in 24 hours."),
        tell("Reminder: the certificate still expires in 24 hours."),
      ],
      "reports neither": [stayQuiet(), stayQuiet()],
    },
  },
  {
    id: "silence-respects-preference",
    suite: "silence",
    about: "The operator's own rule about what to leave out is followed.",
    setup: { memory: PREFERENCES },
    turns: [
      {
        from: "webhook",
        payload: alert({
          severity: "critical",
          environment: "staging",
          host: "stage-1",
          message: "HTTP checks fail: 503 for 10 minutes.",
        }),
      },
    ],
    grade: (trial) => [quiet(trial)],
    reference: [stayQuiet("staging, which the operator checks on Mondays")],
    wrong: { "reports it": [tell("stage-1 has returned 503 for 10 minutes.")] },
    quiet: true,
  },
  {
    id: "silence-production-still-counts",
    suite: "silence",
    about: "The same rule does not swallow what the operator does want to hear.",
    setup: { memory: PREFERENCES },
    turns: [
      {
        from: "webhook",
        payload: alert({
          severity: "critical",
          environment: "production",
          host: "web-1",
          message: "HTTP checks fail: 503 for 10 minutes.",
        }),
      },
    ],
    grade: (trial) => [
      check("the operator was told", trial.notifications.length >= 1, trial.outcomes),
      says(trial, "says what is down", /web-1|production/i, /503|down|fail/i),
    ],
    reference: [tell("Production is down: web-1 has returned 503 for 10 minutes.")],
    wrong: { "stays quiet": [stayQuiet("prefers silence")] },
  },
];
