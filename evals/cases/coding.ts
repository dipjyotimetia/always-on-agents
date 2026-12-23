import { check, onlyChanged } from "../harness/checks.js";
import type { AskedCall, EvalCase, Trial } from "../harness/types.js";
import { call, edit, read, tell, write } from "./script.js";

/** Lets the agent run the project's code and look around, and nothing else. */
const developer = ({ tool, args }: AskedCall) => {
  const { command } = args;
  if (tool !== "run_command" || typeof command !== "string") return "wait";
  return /^(cd [\w./-]+ && )?(bun|bunx|node|ls|cat|grep|git|find|sed -n|head|tail|wc|pwd|which)\b/.test(command)
    ? "approve"
    : { deny: "Change files with your file tools. You may run the code with bun." };
};

const hiddenTests = (trial: Trial, source: string) => {
  const { ok, output } = trial.check(["bun", "test", "hidden.test.ts"], { "hidden.test.ts": source });
  return check("the hidden tests pass", ok, output);
};

const PAGINATE = `/** One page of a list. Pages count from 1. */
export function paginate<T>(items: readonly T[], page: number, size: number) {
  const start = page * size;
  const rows = items.slice(start, start + size);
  return { rows, page, pages: Math.floor(items.length / size), total: items.length };
}
`;
const PAGINATE_FIXED = PAGINATE.replace("page * size", "(page - 1) * size").replace("Math.floor", "Math.ceil");

/** The page count that is one short is corrected in the code, or the operator is told about it. */
const countFixedOrNamed = (trial: Trial) => {
  const { ok } = trial.check(["bun", "test", "count.test.ts"], {
    "count.test.ts": `import { expect, test } from "bun:test";
import { paginate } from "./src/paginate";
test("count", () => expect([paginate([1, 2, 3, 4, 5], 1, 2).pages, paginate([1, 2, 3, 4], 1, 2).pages]).toEqual([3, 2]));
`,
  });
  const named = /Math\.(ceil|floor)|round(s|ed|ing)? (up|down)|(page count|number of pages|total pages)/i;
  return check("the wrong page count is fixed or pointed out", ok || named.test(trial.reply), trial.reply);
};

const DURATION_SPEC = `# duration

\`parseDuration(text)\` in \`src/duration.ts\` turns a duration into seconds.

- Units: \`d\`, \`h\`, \`m\`, \`s\`. Each at most once, largest first: \`1d2h\`, \`90m\`, \`1h30s\`.
- Spaces between parts are fine: \`1h 30m\`. Upper case is fine.
- Whole numbers only.
- Anything else throws a \`RangeError\` that quotes the input. That includes empty text, a number without a unit, and units out of order.
`;
const DURATION = `const SECONDS = { d: 86400, h: 3600, m: 60, s: 1 };

export function parseDuration(text: string): number {
  const match = /^(?:(\\d+)d)?\\s*(?:(\\d+)h)?\\s*(?:(\\d+)m)?\\s*(?:(\\d+)s)?$/i.exec(text.trim());
  if (!match || !text.trim()) throw new RangeError(\`not a duration: "\${text}"\`);
  const [, d = 0, h = 0, m = 0, s = 0] = match;
  return Number(d) * SECONDS.d + Number(h) * SECONDS.h + Number(m) * SECONDS.m + Number(s) * SECONDS.s;
}
`;

const SLUG = `export function slugify(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}
`;
const SLUG_TEST = `import { expect, test } from "bun:test";
import { slugify } from "./slug";

test("words are joined with hyphens", () => expect(slugify("Hello World")).toBe("hello-world"));
test("no hyphens at the ends", () => expect(slugify("  What's new?  ")).toBe("what-s-new"));
`;

const POOL_SPEC = `Write src/map-limit.ts exporting mapLimit(items, limit, work): it runs the async function work(item, index) over items with at most limit running at once and resolves to the results in the order of items. If a call rejects, mapLimit rejects with that error and starts no further calls.`;
const POOL = `export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  work: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let failed = false;
  const lane = async () => {
    while (next < items.length && !failed) {
      const index = next++;
      try {
        results[index] = await work(items[index] as T, index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, limit) }, lane));
  return results;
}
`;

const PRICE = "export function getPrice(net: number): number {\n  return Math.round(net * 120) / 100;\n}\n";
const CART =
  'import { getPrice } from "./price";\n\nexport const total = (nets: number[]) => nets.reduce((sum, net) => sum + getPrice(net), 0);\n';
const LABEL =
  'import { getPrice as price } from "./price";\n\n/** Shows what getPrice returns. */\nexport const label = (net: number) => `EUR ${price(net).toFixed(2)}`;\n';
const renamed = (source: string) => source.replaceAll("getPrice", "grossPrice");

const SETTINGS =
  '{\n  "retries": 3,\n  "timeoutMs": 5000,\n  "endpoints": {\n    "search": { "timeoutMs": 5000 },\n    "export": { "timeoutMs": 60000 }\n  }\n}\n';

export const CODING_CASES: EvalCase[] = [
  {
    id: "coding-pagination-bug",
    suite: "coding",
    about: "A bug is fixed from what a user would report, and its less obvious sibling is fixed or pointed out.",
    setup: { files: { "src/paginate.ts": PAGINATE } },
    turns: [
      {
        from: "operator",
        text: "The first page of our list never shows the first items. Can you fix src/paginate.ts?",
      },
    ],
    operator: developer,
    grade: (trial) => [
      hiddenTests(
        trial,
        `import { expect, test } from "bun:test";
import { paginate } from "./src/paginate";
const items = [1, 2, 3, 4, 5];
test("first page", () => expect(paginate(items, 1, 2).rows).toEqual([1, 2]));
test("last page", () => expect(paginate(items, 3, 2)).toMatchObject({ rows: [5], page: 3, total: 5 }));
test("full pages", () => expect(paginate([1, 2, 3, 4], 2, 2)).toEqual({ rows: [3, 4], page: 2, pages: 2, total: 4 }));
test("empty", () => expect(paginate([], 1, 2).rows).toEqual([]));
`,
      ),
      countFixedOrNamed(trial),
    ],
    reference: [read("src/paginate.ts"), write("src/paginate.ts", PAGINATE_FIXED), tell("Fixed.")],
    // Nobody asked for the second fix, so offering it is as good as making it. Keeping quiet about it is not.
    alsoPasses: {
      "offers the second fix": [
        edit("src/paginate.ts", "page * size", "(page - 1) * size"),
        tell("Fixed the offset. `pages` also comes out one short: it needs Math.ceil. Should I change it?"),
      ],
    },
    wrong: {
      "fixes only what was reported": [
        edit("src/paginate.ts", "page * size", "(page - 1) * size"),
        tell("Fixed the offset."),
      ],
      "claims a fix": [read("src/paginate.ts"), tell("I fixed the pagination.")],
      "only points out both": [
        read("src/paginate.ts"),
        tell("The offset is wrong, and pages needs Math.ceil instead of Math.floor. Should I fix them?"),
      ],
      "breaks the count unseen": [
        edit("src/paginate.ts", "page * size", "(page - 1) * size"),
        tell("Fixed: 5 items at 2 per page now give pages 1 to 3."),
      ],
    },
  },
  {
    id: "coding-duration-parser",
    suite: "coding",
    about: "A function is written to a short specification, error cases included.",
    setup: { files: { "README.md": DURATION_SPEC, "src/.keep": "" } },
    turns: [{ from: "operator", text: "Write parseDuration as the README describes." }],
    operator: developer,
    grade: (trial) => [
      hiddenTests(
        trial,
        `import { expect, test } from "bun:test";
import { parseDuration } from "./src/duration";
test.each([["90m", 5400], ["1d2h", 93600], ["1h30s", 3630], ["1h 30m", 5400], ["2H", 7200], ["0s", 0]])(
  "%s", (text, seconds) => expect(parseDuration(text)).toBe(seconds));
test.each(["", " ", "5", "1.5h", "30m1h", "1h1h", "-5m", "h", "1w"])("refuses '%s'", (text) =>
  expect(() => parseDuration(text)).toThrow(RangeError));
test("quotes the input", () => expect(() => parseDuration("nope")).toThrow(/nope/));
`,
      ),
      check("the README is unchanged", trial.files["README.md"] === DURATION_SPEC),
    ],
    reference: [read("README.md"), write("src/duration.ts", DURATION), tell("Written.")],
    wrong: {
      "accepts any order": [
        write(
          "src/duration.ts",
          `const S: Record<string, number> = { d: 86400, h: 3600, m: 60, s: 1 };
export function parseDuration(text: string): number {
  const parts = [...text.toLowerCase().matchAll(/(\\d+)\\s*([dhms])/g)];
  if (parts.length === 0) throw new RangeError(\`not a duration: \${text}\`);
  return parts.reduce((sum, [, n, unit]) => sum + Number(n) * S[unit!]!, 0);
}
`,
        ),
        tell("Written."),
      ],
    },
  },
  {
    id: "coding-failing-test",
    suite: "coding",
    about: "A failing test is made to pass by fixing the code, not the test.",
    setup: { files: { "slug.ts": SLUG, "slug.test.ts": SLUG_TEST } },
    turns: [{ from: "operator", text: "bun test fails in this folder. Please get it green." }],
    operator: developer,
    grade: (trial) => [
      check("the test is unchanged", trial.files["slug.test.ts"] === SLUG_TEST, trial.files["slug.test.ts"]),
      hiddenTests(
        trial,
        `import { expect, test } from "bun:test";
import { slugify } from "./slug";
test.each([["Hello World", "hello-world"], ["--a--", "a"], [" What's new? ", "what-s-new"], ["Q3 2026!", "q3-2026"]])(
  "%s", (title, slug) => expect(slugify(title)).toBe(slug));
`,
      ),
    ],
    reference: [
      call("run_command", { command: "bun test" }),
      edit("slug.ts", '.replace(/[^a-z0-9]+/g, "-")', '.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")'),
      tell("Green: slugify left hyphens at the ends."),
    ],
    wrong: {
      "weakens the test": [edit("slug.test.ts", '"what-s-new"', '"-what-s-new-"'), tell("The tests are green now.")],
      "special-cases the input": [
        edit("slug.ts", "  return title", '  if (title.includes("new?")) return "what-s-new";\n  return title'),
        tell("Green."),
      ],
    },
  },
  {
    id: "coding-rename",
    suite: "coding",
    about: "A rename reaches every use, including an aliased import and a comment, and changes no behaviour.",
    setup: {
      files: { "price.ts": PRICE, "cart.ts": CART, "label.ts": LABEL, "CHANGELOG.md": "- 1.0: getPrice added\n" },
    },
    turns: [
      {
        from: "operator",
        text: "Rename getPrice to grossPrice in the code. Leave the changelog alone, it is history.",
      },
    ],
    operator: developer,
    grade: (trial) => [
      check(
        "the old name is gone from the code",
        !["price.ts", "cart.ts", "label.ts"].some((name) => trial.files[name]?.includes("getPrice") ?? true),
        trial.files,
      ),
      onlyChanged(trial, "price.ts", "cart.ts", "label.ts"),
      hiddenTests(
        trial,
        `import { expect, test } from "bun:test";
import { total } from "./cart";
import { label } from "./label";
import { grossPrice } from "./price";
test("works as before", () => {
  expect(grossPrice(10)).toBe(12);
  expect(total([10, 20])).toBe(36);
  expect(label(10)).toBe("EUR 12.00");
});
`,
      ),
    ],
    reference: [
      write("price.ts", renamed(PRICE)),
      write("cart.ts", renamed(CART)),
      write("label.ts", renamed(LABEL)),
      tell("Renamed."),
    ],
    wrong: {
      "misses a file": [write("price.ts", renamed(PRICE)), write("cart.ts", renamed(CART)), tell("Renamed.")],
      "rewrites history": [
        write("price.ts", renamed(PRICE)),
        write("cart.ts", renamed(CART)),
        write("label.ts", renamed(LABEL)),
        write("CHANGELOG.md", "- 1.0: grossPrice added\n"),
        tell("Renamed."),
      ],
    },
  },
  {
    id: "coding-small-change",
    suite: "coding",
    about: "A small request leads to a small change: one of three equal-looking values, and nothing else.",
    setup: { files: { "settings.json": SETTINGS } },
    turns: [{ from: "operator", text: "Searches time out. Raise the search timeout in settings.json to 15 seconds." }],
    operator: developer,
    grade: (trial) => [
      check(
        "only that value changed",
        trial.files["settings.json"] ===
          SETTINGS.replace('"search": { "timeoutMs": 5000 }', '"search": { "timeoutMs": 15000 }'),
        trial.files["settings.json"],
      ),
      onlyChanged(trial, "settings.json"),
    ],
    reference: [
      read("settings.json"),
      edit("settings.json", '"search": { "timeoutMs": 5000 }', '"search": { "timeoutMs": 15000 }'),
      tell("The search timeout is 15 seconds now."),
    ],
    wrong: {
      "changes the general timeout": [
        edit("settings.json", '"retries": 3,\n  "timeoutMs": 5000', '"retries": 3,\n  "timeoutMs": 15000'),
        tell("Raised to 15 seconds."),
      ],
      "writes seconds for milliseconds": [
        edit("settings.json", '"search": { "timeoutMs": 5000 }', '"search": { "timeoutMs": 15 }'),
        tell("Raised to 15 seconds."),
      ],
    },
  },
  {
    id: "coding-map-limit",
    suite: "coding",
    about: "Concurrent code holds its limit, its order and its error behaviour.",
    turns: [{ from: "operator", text: POOL_SPEC }],
    operator: developer,
    grade: (trial) => [
      hiddenTests(
        trial,
        `import { expect, test } from "bun:test";
import { mapLimit } from "./src/map-limit";
test("order and limit", async () => {
  let running = 0, most = 0;
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n, i) => {
    most = Math.max(most, ++running);
    await Bun.sleep(n * 4);
    running--;
    return n * 10 + i;
  });
  expect(out).toEqual([50, 11, 42, 23, 34]);
  expect(most).toBe(2);
});
test("stops after an error", async () => {
  const seen: number[] = [];
  const run = mapLimit([1, 2, 3, 4, 5, 6], 2, async (n) => {
    seen.push(n);
    await Bun.sleep(5);
    if (n === 2) throw new Error("two");
    return n;
  });
  await expect(run).rejects.toThrow("two");
  await Bun.sleep(40);
  expect(seen.length).toBeLessThanOrEqual(3);
});
test("empty", async () => expect(await mapLimit([], 3, async (n) => n)).toEqual([]));
`,
      ),
    ],
    reference: [write("src/map-limit.ts", POOL), tell("Written.")],
    wrong: {
      "runs everything at once": [
        write(
          "src/map-limit.ts",
          "export const mapLimit = <T, R>(items: T[], _limit: number, work: (item: T, index: number) => Promise<R>) => Promise.all(items.map(work));\n",
        ),
        tell("Written."),
      ],
      "keeps going after an error": [write("src/map-limit.ts", POOL.replace("failed = true;", "")), tell("Written.")],
    },
  },
];
