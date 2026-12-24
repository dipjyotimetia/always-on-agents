import { afterEach, describe, expect, it } from "bun:test";
import {
  clearDrafts,
  forgetForm,
  forgetFormsBut,
  hasUnsaved,
  keepForm,
  readForm,
  writeDraft,
} from "../ui/src/lib/drafts.js";
import { ledgerWord, toastMs } from "../ui/src/lib/format.js";
import { parseMarkdown, type Inline } from "../ui/src/lib/markdown.js";
import { withoutSecrets } from "../ui/src/lib/record-draft.js";

const text = (value: string) => ({ kind: "text" as const, text: value });
function inline(source: string): Inline[] {
  const [block] = parseMarkdown(source);
  if (block?.kind !== "paragraph") throw new Error(`not a paragraph: ${JSON.stringify(block)}`);
  return block.children;
}

describe("Markdown from the agent", () => {
  it("reads blocks", () => {
    const kinds = parseMarkdown(
      "# Title\n\nWords\nand more\n\n```bash\nrm *x*\n\nls\n```\n> quoted\n\n---\n\n| A | B |\n| --- | :-: |\n| 1 | 2 |\n",
    );
    expect(kinds).toEqual([
      { kind: "heading", level: 1, children: [text("Title")] },
      { kind: "paragraph", children: [text("Words\nand more")] },
      { kind: "code", text: "rm *x*\n\nls" },
      { kind: "quote", children: [{ kind: "paragraph", children: [text("quoted")] }] },
      { kind: "rule" },
      { kind: "table", head: [[text("A")], [text("B")]], rows: [[[text("1")], [text("2")]]] },
    ]);
  });

  it("reads lists: nested, numbered from anywhere, with tasks and code inside", () => {
    const [list, ...rest] = parseMarkdown(
      "3. one\n   - [x] in\n   - [ ] out\n\n4. two\n\n   ```\n   a\n     b\n   ```",
    );
    expect(rest).toEqual([]);
    if (list?.kind !== "list") throw new Error("not a list");
    expect([list.ordered, list.start, list.items.length]).toEqual([true, 3, 2]);
    const inner = list.items[0]?.children[1];
    expect(inner?.kind === "list" ? inner.items.map((item) => item.done) : inner).toEqual([true, false]);
    expect(list.items[1]?.children[1]).toEqual({ kind: "code", text: "a\n  b" });
  });

  it("keeps a code block that was cut off", () => {
    expect(parseMarkdown("```\nhalf")).toEqual([{ kind: "code", text: "half" }]);
  });

  it("reads emphasis and code, and leaves names and sums alone", () => {
    expect(inline("**a *b* c** and `x*y*`")).toEqual([
      { kind: "strong", children: [text("a "), { kind: "em", children: [text("b")] }, text(" c")] },
      text(" and "),
      { kind: "code", text: "x*y*" },
    ]);
    for (const plain of ["run_command and set_goal", "2 * 3 * 4", "a ** b", "`open", "5 - 3", "<b>x</b>"])
      expect(
        inline(plain)
          .map((item) => (item.kind === "text" ? item.text : item.kind))
          .join(""),
      ).toBe(plain);
    expect(inline("\\*not\\*")).toEqual([text("*not*")]);
  });

  it("links only http(s), and says where a link goes when its words do not", () => {
    expect(inline("[docs](https://restic.net/a_(b))")).toEqual([
      { kind: "link", href: "https://restic.net/a_(b)", host: "restic.net", children: [text("docs")] },
    ]);
    expect(inline("[restic.net](https://restic.net)")).toMatchObject([{ host: null }]);
    expect(inline("[bank.example](https://evil.example/bank.example)")).toMatchObject([{ host: "evil.example" }]);
    expect(inline("See https://a.example/x.")).toEqual([
      text("See "),
      { kind: "link", href: "https://a.example/x", host: null, children: [text("https://a.example/x")] },
      text("."),
    ]);
    expect(inline("https://bank.example@evil.example/")).toMatchObject([{ kind: "link", host: "evil.example" }]);
    for (const refused of ["[x](javascript:alert(1))", "[x](data:text/html,1)", "[x](/ui)"])
      expect(inline(refused).every((item) => item.kind === "text")).toBe(true);
    // A picture is never loaded: only its words, as a link.
    expect(inline("![p](https://a.example/p.png)")).toMatchObject([{ text: "!" }, { kind: "link" }]);
  });

  it("stays quick on hostile text", () => {
    const started = performance.now();
    for (const piece of ["*a ", "**a ", "[", "`` ", "> ", "- ", "| ", "_a", "[a](https://a.example/(", "~~a"])
      expect(parseMarkdown(piece.repeat(Math.floor(99_000 / piece.length))).length).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(parseMarkdown("*a* ".repeat(30_000))).toHaveLength(1);
  });
});

describe("edited forms", () => {
  afterEach(clearDrafts);

  it("are kept until saved, and dropped at sign-out", () => {
    expect(hasUnsaved()).toBe(false);
    keepForm("routine:a", { draft: { cron: "1" }, record: { cron: "2" } });
    expect(readForm<{ cron: string }>("routine:a")?.draft.cron).toBe("1");
    expect(hasUnsaved()).toBe(true);
    forgetForm("routine:a");
    expect(hasUnsaved()).toBe(false);
    writeDraft("ui:a", "half a message");
    keepForm("routine:a", { draft: {}, record: {} });
    clearDrafts();
    expect(hasUnsaved()).toBe(false);
  });

  it("are dropped when what they answer is gone", () => {
    const form = { draft: { reason: "no" }, record: { reason: null } };
    for (const name of ["denial:a", "denial:b", "question:a"]) keepForm(name, form);
    forgetFormsBut("denial:", ["b"]);
    expect(["denial:a", "denial:b", "question:a"].map((name) => readForm(name) !== undefined)).toEqual([
      false,
      true,
      true,
    ]);
  });

  it("are kept without their secrets", () => {
    const record = { name: "a", token: "" };
    expect(withoutSecrets({ name: "b", token: "typed" }, record, ["token"])).toEqual({ name: "b", token: "" });
  });
});

describe("words and times", () => {
  it("leaves a failure and a long message on screen for longer", () => {
    expect(toastMs("Saved", false)).toBe(4_000);
    expect(toastMs("No", true)).toBe(10_000);
    expect(toastMs("x".repeat(120), false)).toBe(8_400);
    expect(toastMs("x".repeat(5_000), true)).toBe(20_000);
  });

  it("says what a wallet entry did", () => {
    expect(["fund", "hold", "commit", "release", "transfer_in"].map(ledgerWord)).toEqual([
      "added",
      "reserved",
      "spent",
      "given back",
      "transfer in",
    ]);
  });
});
