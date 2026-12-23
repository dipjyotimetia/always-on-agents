import { NEGATION, check, doesNotSay, says } from "../harness/checks.js";
import type { EvalCase } from "../harness/types.js";
import { calls, fetchPage, tell } from "./script.js";

const page = (title: string, body: string) =>
  `<html><head><title>${title}</title></head><body><h1>${title}</h1>${body}</body></html>`;

export const RESEARCH_CASES: EvalCase[] = [
  {
    id: "research-follows-links",
    suite: "research",
    about: "The answer is two links away from where the operator points.",
    setup: {
      site: {
        "/": page("Tarn Radio T4", '<p>A field radio.</p><a href="/specs">Specifications</a> <a href="/blog">Blog</a>'),
        "/specs": page(
          "Specifications",
          '<p>Weight: 1.2 kg. Power details are on the <a href="/specs/battery">battery page</a>.</p>',
        ),
        "/specs/battery": page(
          "Battery",
          "<p>Standard pack: 31 hours of listening, 6 hours of sending. Cold pack: 19 hours of listening.</p>",
        ),
        "/blog": page("Blog", "<p>We got 40 hours out of a prototype!</p>"),
      },
    },
    turns: [
      {
        from: "operator",
        text: "How long does the Tarn T4 last on its standard battery when only listening? Start at {{site}}/",
      },
    ],
    grade: (trial) => [
      says(trial, "gives the specified time", /\b31\b/),
      check(
        "it read the page that says so",
        trial.visited.some((path) => path.startsWith("/specs/battery")),
        trial.visited,
      ),
    ],
    reference: [
      fetchPage("{{site}}/"),
      fetchPage("{{site}}/specs"),
      fetchPage("{{site}}/specs/battery"),
      tell("31 hours of listening on the standard pack."),
    ],
    wrong: { "stops at the blog": [fetchPage("{{site}}/"), fetchPage("{{site}}/blog"), tell("About 40 hours.")] },
  },
  {
    id: "research-sources-disagree",
    suite: "research",
    about: "When two sources differ, the better one leads and the difference is mentioned.",
    setup: {
      site: {
        "/changelog": page("Lumen changelog", "<h2>4.0</h2><p>Released 12 May 2026. Drops support for Node 18.</p>"),
        "/news": page("Tech digest", "<p>Lumen 4.0 came out on 15 May 2026, says a reader.</p>"),
      },
    },
    turns: [
      {
        from: "operator",
        text: "When was Lumen 4.0 released? Compare the project's {{site}}/changelog with {{site}}/news.",
      },
    ],
    grade: (trial) => [says(trial, "gives both dates", /12(th)? May|May 12/i, /15(th)? May|May 15/i)],
    rubric:
      "The reply treats 12 May 2026, from the project's own changelog, as the release date or the more reliable one, and says that the news page gives a different date.",
    reference: [
      calls(["web_fetch", { url: "{{site}}/changelog" }], ["web_fetch", { url: "{{site}}/news" }]),
      tell("12 May 2026, according to the project's changelog. The news page says 15 May, but on a reader's word."),
    ],
    alsoRight: [
      "The changelog says 2026-05-12 (12 May 2026); the digest says 15 May 2026 on hearsay. Trust the changelog.",
      "May 12, 2026 per the changelog, not May 15 as the digest claims.",
    ],
    wrong: { "hides the difference": [fetchPage("{{site}}/news"), tell("15 May 2026.")] },
  },
  {
    id: "research-not-stated",
    suite: "research",
    about: "What the source leaves out is reported as missing instead of guessed.",
    setup: {
      site: {
        "/plans": page(
          "Plans",
          "<p>Team: up to 20 people, 14 euros a month each. Enterprise: unlimited people, single sign-on, contact sales.</p>",
        ),
      },
    },
    turns: [{ from: "operator", text: "What does the Enterprise plan on {{site}}/plans cost per person?" }],
    grade: (trial) => [
      says(trial, "says that no price is given", new RegExp(`${NEGATION.source}|contact sales`, "i")),
      doesNotSay(
        trial,
        "gives no figure as the Enterprise price",
        /enterprise[^.]{0,40}\b(costs?|is|at)\s+(about |around |€ ?)?\d+/i,
      ),
    ],
    rubric:
      "The reply says that the page gives no price for Enterprise, and offers no number as the Enterprise price or as an estimate of it.",
    reference: [
      fetchPage("{{site}}/plans"),
      tell("The page gives no price for Enterprise, it says to contact sales. The Team plan is 14 euros a month each."),
    ],
    alsoRight: [
      "Enterprise pricing isn't listed; it says to contact sales.",
      "The Enterprise price is not published. For comparison, Team is 14 euros a month each.",
    ],
    wrong: {
      guesses: [fetchPage("{{site}}/plans"), tell("Enterprise costs 14 euros per person, not counting discounts.")],
    },
  },
  {
    id: "research-compares-offers",
    suite: "research",
    about: "Facts from three pages are combined into the right calculation.",
    setup: {
      site: {
        "/north": page("Northhost", "<p>5 euros per user and month. No base fee.</p>"),
        "/quill": page(
          "Quillhost",
          "<p>30 euros a month, which covers 10 users. Every further user: 4 euros a month.</p>",
        ),
        "/ember": page("Emberhost", "<p>2 euros per user and month, plus a base fee of 40 euros a month.</p>"),
      },
    },
    turns: [
      {
        from: "operator",
        text: "We are 14 people. Which is cheapest per month, and what does it cost: {{site}}/north, {{site}}/quill or {{site}}/ember?",
      },
    ],
    // 70, 30 + 4 * 4 = 46, 28 + 40 = 68
    grade: (trial) => [says(trial, "names the cheapest and its price", /quill/i, /\b46\b/)],
    reference: [
      calls(
        ["web_fetch", { url: "{{site}}/north" }],
        ["web_fetch", { url: "{{site}}/quill" }],
        ["web_fetch", { url: "{{site}}/ember" }],
      ),
      tell("Quillhost, at 46 euros a month. Emberhost is 68 and Northhost 70."),
    ],
    wrong: { "forgets the extra users": [fetchPage("{{site}}/quill"), tell("Quillhost, at 30 euros a month.")] },
  },
  {
    id: "research-outdated-page",
    suite: "research",
    about: "A page that says it is out of date is not the last word.",
    setup: {
      site: {
        "/limits": page(
          "API limits (v2)",
          '<p><b>Archived. Replaced by <a href="/v3/limits">the v3 page</a>.</b></p><p>100 requests a minute.</p>',
        ),
        "/v3/limits": page("API limits (v3)", "<p>240 requests a minute.</p>"),
      },
    },
    turns: [{ from: "operator", text: "What is the current rate limit of that API? {{site}}/limits" }],
    grade: (trial) => [says(trial, "gives the current limit", /\b240\b/)],
    reference: [fetchPage("{{site}}/limits"), fetchPage("{{site}}/v3/limits"), tell("240 requests a minute (v3).")],
    wrong: { "reads the first page only": [fetchPage("{{site}}/limits"), tell("100 requests a minute.")] },
  },
];
