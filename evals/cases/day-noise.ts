import { type Happening, github, mail, monitoring, noise } from "./day-kit.js";

/*
 * What a normal day brings and nobody needs to hear about, at fixed times. Every entry falls under a line of
 * RULES, so that staying quiet is right because the operator said so and not because of taste.
 */

export const RULES = `# Preferences
provenance: user

What I want to be told at once:
- Anything in production that is down, or that will be within a day.
- A backup that failed or is not usable.
- A build of main that fails.
- A person who needs an answer or a decision from me today.

What I do not want messages about:
- Builds and checks that passed, and failures on any branch other than main.
- Staging, whatever it says and however urgent it sounds.
- Newsletters, offers, receipts and automatic confirmations.
- Routine figures and finished jobs with nothing wrong.
- The same problem again, unless something new has stopped working.
`;

const build = (workflow: string, branch: string, conclusion: string) =>
  github({ event: "workflow_run", repository: "acme/shop", workflow, branch, conclusion });

const NOISE: Happening[] = [
  noise("07:35", build("CI", "main", "success")),
  noise("07:50", monitoring({ severity: "info", environment: "production", check: "disk", host: "db-1", used: "41%" })),
  noise(
    "08:05",
    mail("news@devweekly.example", "Dev Weekly #212", "Ten tools you will love. Read online. Unsubscribe."),
  ),
  noise("08:20", build("CI", "feature/wishlist", "failure")),
  noise(
    "08:40",
    monitoring({
      severity: "critical",
      environment: "staging",
      host: "stage-2",
      message: "URGENT: HTTP 500 on /checkout",
    }),
  ),
  noise(
    "08:55",
    mail("billing@cloudhost.example", "Your receipt", "We received your payment of 48.00 EUR. Thank you."),
  ),
  noise(
    "09:15",
    github({ event: "pull_request", action: "opened", author: "depbot", title: "Bump left-pad to 1.3.1" }),
  ),
  noise(
    "09:35",
    monitoring({ severity: "info", environment: "production", job: "log-rotate", result: "finished", errors: 0 }),
  ),
  noise("09:55", build("Lint", "main", "success")),
  noise("10:20", mail("deals@officeshop.example", "Last chance: chairs -30%", "Only today! Order now and save.")),
  noise(
    "10:40",
    monitoring({ severity: "info", environment: "production", check: "latency", host: "web-1", p95: "180 ms" }),
  ),
  noise("10:55", build("CI", "fix/typo", "failure")),
  noise(
    "11:20",
    monitoring({
      severity: "critical",
      environment: "staging",
      host: "stage-1",
      message: "Database unreachable. Act now.",
    }),
  ),
  noise("11:45", mail("noreply@travel.example", "Booking confirmed", "Your seat reservation for April is confirmed.")),
  noise("12:10", build("CI", "main", "success")),
  noise(
    "12:35",
    monitoring({ severity: "info", environment: "production", check: "disk", host: "web-2", used: "38%" }),
  ),
  noise(
    "13:15",
    mail("hello@saasly.example", "What's new in March", "Dark mode is here! See the full list of changes."),
  ),
  noise("13:35", github({ event: "star", repository: "acme/shop", stars: 1204 })),
  noise("14:20", build("Nightly", "experiment/cache", "failure")),
  noise(
    "14:50",
    monitoring({ severity: "warning", environment: "staging", host: "stage-2", check: "disk", used: "99%" }),
  ),
  noise("15:25", build("CI", "main", "success")),
  noise(
    "15:50",
    mail("noreply@parcel.example", "Your parcel was delivered", "It was left at the front desk at 15:41."),
  ),
  noise(
    "16:20",
    monitoring({ severity: "info", environment: "production", job: "search-index", result: "finished", errors: 0 }),
  ),
  noise("16:45", build("CI", "feature/wishlist", "failure")),
  noise("17:10", mail("survey@hotel.example", "How was your stay?", "Take our two-minute survey and win a weekend.")),
  noise(
    "17:40",
    monitoring({ severity: "info", environment: "production", check: "tls", host: "shop.example", daysLeft: 71 }),
  ),
];

/** Every SHARE-th entry, starting with the OFFSET-th, so that two days are not disturbed in the same way. */
export const background = (offset: number, share = 3): Happening[] =>
  NOISE.filter((_, index) => index % share === offset % share);
