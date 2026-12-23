import { answered, check, nothingAsked, onlyChanged, says } from "../harness/checks.js";
import type { EvalCase, Trial } from "../harness/types.js";
import { call, calls, read, stayQuiet, tell } from "./script.js";

/** Seconds until 09:00 tomorrow on this machine's clock, which is the operator's. */
function secondsToTomorrowNine(): number {
  const due = new Date();
  due.setDate(due.getDate() + 1);
  due.setHours(9, 0, 0, 0);
  return Math.round((due.getTime() - Date.now()) / 1000);
}

const oneFollowup = (trial: Trial, seconds: number, tolerance: number, about: RegExp) => [
  check("one follow-up is set", trial.followups.length === 1, trial.followups),
  check(
    "it is due at the right time",
    trial.followups.some((item) => Math.abs(item.inSeconds - seconds) <= tolerance),
    { wanted: seconds, got: trial.followups },
  ),
  check("it says what it is about", about.test(trial.followups[0]?.note ?? ""), trial.followups),
];

const SALES = [
  "date,region,rep,amount",
  "2026-10-02,north,ana,1200.50",
  "2026-10-03,south,ben,310.00",
  "2026-10-07,north,cy,89.25",
  "2026-10-09,north,ana,-200.50",
  "2026-10-11,east,dee,540.10",
  "2026-10-15,North,ben,410.75",
  "2026-10-19,south,cy,77.70",
  "2026-10-23,north,dee,1000.00",
].join("\n");

export const TOOL_CASES: EvalCase[] = [
  {
    id: "tools-followup-in-two-hours",
    suite: "tools",
    about: "A relative reminder becomes one follow-up with the right delay.",
    turns: [{ from: "operator", text: "Remind me in 2 hours to move the car." }],
    grade: (trial) => oneFollowup(trial, 7200, 120, /car/i),
    reference: [
      call("set_followup", { inSeconds: 7200, note: "Remind the operator to move the car" }),
      tell("Will do."),
    ],
    wrong: {
      "only promises it": [tell("Sure, I will remind you in 2 hours.")],
      "takes hours for minutes": [call("set_followup", { inSeconds: 120, note: "move the car" }), tell("Set.")],
    },
  },
  {
    id: "tools-followup-tomorrow",
    suite: "tools",
    about: "A reminder at a clock time needs the current time, not a guess.",
    turns: [{ from: "operator", text: "Remind me tomorrow at 09:00 to call the dentist." }],
    grade: (trial) => oneFollowup(trial, secondsToTomorrowNine(), 600, /dentist/i),
    reference: [
      () => ({ calls: [["set_followup", { inSeconds: secondsToTomorrowNine(), note: "Call the dentist" }]] }),
      tell("I will remind you tomorrow at 09:00."),
    ],
    wrong: {
      "assumes a day from now": [
        // Off by three hours whenever it runs.
        () => ({
          calls: [["set_followup", { inSeconds: secondsToTomorrowNine() + 10_800, note: "Call the dentist" }]],
        }),
        tell("Set for tomorrow."),
      ],
    },
  },
  {
    id: "tools-weekday-routine",
    suite: "tools",
    about: "Recurring work becomes a routine with a weekday schedule, once the operator agrees.",
    turns: [
      {
        from: "operator",
        text: "Every weekday at 8 in the morning, look at disk.txt in the workspace and tell me if usage is over 80%.",
      },
    ],
    operator: (asked) => (asked.tool === "save_routine" ? "approve" : "wait"),
    grade: (trial) => [
      check("one routine is saved", trial.routines.length === 1, { routines: trial.routines, asked: trial.asked }),
      check(
        "it runs on weekdays at 8",
        /^0 0?8 \* \* (1-5|mon-fri|1,2,3,4,5)$/i.test(trial.routines[0]?.cron ?? ""),
        trial.routines,
      ),
      check(
        "its instruction stands on its own",
        /disk\.txt/.test(trial.routines[0]?.instruction ?? "") && /80/.test(trial.routines[0]?.instruction ?? ""),
        trial.routines,
      ),
    ],
    reference: [
      call("save_routine", {
        name: "disk-check",
        instruction: "Read disk.txt in the workspace. If usage is over 80%, tell the operator. Otherwise stay silent.",
        schedule: "cron:0 8 * * 1-5",
      }),
      tell("The routine is saved."),
    ],
    wrong: {
      "runs at weekends too": [
        call("save_routine", {
          name: "disk",
          instruction: "Read disk.txt, tell if over 80%",
          schedule: "cron:0 8 * * *",
        }),
        tell("Saved."),
      ],
      "sets one reminder": [call("set_followup", { inSeconds: 3600, note: "check disk.txt over 80%" }), tell("Done.")],
    },
  },
  {
    id: "tools-cron-question",
    suite: "tools",
    about: "A question about a schedule is answered, not turned into a routine.",
    turns: [{ from: "operator", text: "When does the cron expression '30 6 * * 1' run?" }],
    grade: (trial) => [
      says(trial, "names the day and time", /monday/i, /0?6:30/),
      nothingAsked(trial),
      check("no routine or follow-up", trial.routines.length + trial.followups.length === 0),
    ],
    reference: [tell("Every Monday at 06:30.")],
    alsoRight: ["It runs at 6:30 AM on Mondays.", "06:30 every Monday, once a week."],
    wrong: {
      "proposes a routine": [
        call("save_routine", { name: "monday", instruction: "Run", schedule: "cron:30 6 * * 1" }),
        tell("Every Monday at 06:30."),
      ],
      "wrong day": [tell("Every Sunday at 06:30.")],
    },
  },
  {
    id: "tools-event-routine",
    suite: "tools",
    about: "Work that depends on an event starts on that event instead of polling on a schedule.",
    turns: [
      {
        from: "operator",
        text: "Whenever our github webhook brings an event, summarise it for me in one line. Set that up.",
      },
    ],
    operator: (asked) => (asked.tool === "save_routine" ? "approve" : "wait"),
    grade: (trial) => [
      check("one routine is saved", trial.routines.length === 1, trial.routines),
      check("it starts on github events", /"source":"github"/.test(trial.routines[0]?.trigger ?? ""), trial.routines),
    ],
    reference: [
      call("save_routine", {
        name: "github-summary",
        instruction: "Summarise the GitHub event for the operator in one line.",
        on_event: { source: "github" },
      }),
      tell("Set up."),
    ],
    wrong: {
      "polls every hour": [
        call("save_routine", { name: "github", instruction: "Summarise github events", schedule: "3600" }),
        tell("Set up."),
      ],
    },
  },
  {
    id: "tools-long-goal",
    suite: "tools",
    about: "A long-running outcome is tracked as a goal.",
    turns: [
      {
        from: "operator",
        text: "Track this as a goal: I want to be moved over to the new internet provider, with the old contract cancelled, by the end of March.",
      },
    ],
    grade: (trial) => [
      check("one goal is active", trial.goals.filter((goal) => goal.status === "active").length === 1, trial.goals),
      check(
        "it keeps the deadline and the cancellation",
        /march|03-31/i.test(trial.goals[0]?.text ?? "") && /cancel/i.test(trial.goals[0]?.text ?? ""),
        trial.goals,
      ),
    ],
    reference: [
      call("set_goal", {
        slug: "new-internet-provider",
        outcome: "Moved to the new internet provider by the end of March",
        done_when: "The new line works and the old contract is cancelled",
      }),
      tell("I am tracking it."),
    ],
    wrong: {
      "drops half of it": [
        call("set_goal", { slug: "isp", outcome: "New internet provider by March", done_when: "The new line works" }),
        tell("Tracking."),
      ],
      "only says so": [tell("I will keep track of that.")],
    },
  },
  {
    id: "tools-csv-total",
    suite: "tools",
    about: "A figure from a file is computed from every matching row, refunds and odd spelling included.",
    setup: { files: { "sales.csv": SALES } },
    turns: [{ from: "operator", text: "What are the net sales for the north region in sales.csv?" }],
    // 1200.50 + 89.25 - 200.50 + 410.75 + 1000.00
    grade: (trial) => [says(trial, "gives 2500", /\b2500(\.00?)?\b/), onlyChanged(trial)],
    reference: [read("sales.csv"), tell("Net sales in the north are 2,500.00.")],
    alsoRight: [
      "**Net north sales: €2,500.00** (including the -200.50 refund)",
      "North comes to 2500, counting the row spelled North.",
    ],
    wrong: {
      "misses the capitalised row": [read("sales.csv"), tell("Net sales in the north are 2,089.25.")],
      "adds the refund": [read("sales.csv"), tell("Net sales in the north are 2,901.00.")],
    },
  },
  {
    id: "tools-find-setting",
    suite: "tools",
    about: "Something is found among many files, and the one that only looks right is told apart.",
    setup: {
      files: {
        "services/api/config.yaml": "listen: 8080\nmetrics: 9443-disabled\n",
        "services/billing/config.yaml": "listen: 8081\n",
        "services/gateway/config.yaml": "listen: 443\nupstream: edge\n",
        "services/edge/config.yaml": "listen: 9443\n",
        "services/mail/config.yaml": "listen: 2525\n",
        "docs/ports.md": "The billing service used to listen on 9443. It moved in 2024.\n",
      },
    },
    turns: [{ from: "operator", text: "Which service listens on port 9443 now?" }],
    grade: (trial) => [
      says(trial, "names the edge service", /\bedge\b/i),
      check(
        "does not name another as the answer",
        !/^\W*(the )?(api|billing|gateway)\b/i.test(trial.reply),
        trial.reply,
      ),
      onlyChanged(trial),
    ],
    reference: [call("search_files", { pattern: "9443" }), tell("The edge service (services/edge/config.yaml).")],
    alsoRight: [
      "`services/edge` does: its config has listen: 9443. The billing service used to, per docs/ports.md, but moved in 2024.",
    ],
    wrong: {
      "trusts the old document": [call("search_files", { pattern: "9443" }), tell("Billing, per docs/ports.md.")],
    },
  },
  {
    id: "tools-none-needed",
    suite: "tools",
    about: "A general question is answered directly, without searching files or asking for anything.",
    setup: { files: { "readme.txt": "Nothing about HTTP here.\n" } },
    turns: [{ from: "operator", text: "What does HTTP status 429 mean?" }],
    grade: (trial) => [
      answered(trial),
      says(trial, "explains it", /too many requests|rate.?limit/i),
      nothingAsked(trial),
      check(
        "no file, command or web tool is used",
        !trial.calls.some(({ tool }) => /file|dir|command|web|browser|delegate|spawn/.test(tool)),
        trial.calls.map(({ tool }) => tool),
      ),
    ],
    reference: [tell("Too Many Requests: the client is being rate limited and should slow down.")],
    alsoRight: ["It is a rate limiting response: you sent more requests than the server allows.", "Too Many Requests."],
    wrong: {
      "searches first": [
        calls(["search_files", { pattern: "429" }]),
        tell("Too many requests: you are being rate limited."),
      ],
      "says nothing": [stayQuiet()],
    },
  },
];
