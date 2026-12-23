/**
 * The Markdown the agent writes, as a tree that components/Markdown.tsx draws with React elements. Pure.
 *
 * The text can come from a model that read a hostile page, so there is no HTML, no picture (loading one would tell
 * its server that you read this), and only http(s) links. What is not understood stays as it was written.
 */

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong" | "em" | "del"; children: Inline[] }
  /** `host` is set when the words do not say where the link goes. */
  | { kind: "link"; href: string; host: string | null; children: Inline[] };

export type Block =
  | { kind: "paragraph"; children: Inline[] }
  | { kind: "heading"; level: number; children: Inline[] }
  | { kind: "code"; text: string }
  | { kind: "quote"; children: Block[] }
  | { kind: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { kind: "table"; head: Inline[][]; rows: Inline[][][] }
  | { kind: "rule" };

/** `done` is set on a task ("- [x] …"). */
export type ListItem = { done: boolean | null; children: Block[] };

/** Longer text is shown as it is, and marks further apart than this do not pair up: both keep hostile text cheap. */
const MAX_TEXT = 100_000;
const MAX_SPAN = 2_000;
const MAX_DEPTH = 6;

const FENCE = /^ {0,3}(`{3,}|~{3,})([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*)$/;
const RULE = /^ {0,3}(?:(?:- *){3,}|(?:\* *){3,}|(?:_ *){3,})$/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const QUOTE = /^ {0,3}> ?/;
const DIVIDER = /^ *\|? *:?-+:? *(?:\| *:?-+:? *)*\|? *$/;

const LINK = /\[([^\]\n]{1,500})\]\((https?:\/\/(?:[^\s()<>]|\([^\s()<>]{0,200}\)){1,2000})(?: +"[^"\n]{0,200}")?\)/y;
const ADDRESS = /https?:\/\/[^\s<>"'`]{1,2000}/y;

export function parseMarkdown(text: string): Block[] {
  if (text.length > MAX_TEXT) return [{ kind: "paragraph", children: [{ kind: "text", text }] }];
  return blocks(text.replaceAll("\r\n", "\n").replaceAll("\t", "    ").split("\n"), 0);
}

const isTable = (lines: readonly string[], at: number) =>
  (lines[at] ?? "").includes("|") && (lines[at + 1] ?? "").includes("|") && DIVIDER.test(lines[at + 1] ?? "");

/** Whether a line ends the paragraph above it. */
function startsBlock(lines: readonly string[], at: number): boolean {
  const line = lines[at] ?? "";
  return (
    !line.trim() ||
    FENCE.test(line) ||
    HEADING.test(line) ||
    RULE.test(line) ||
    QUOTE.test(line) ||
    ITEM.test(line) ||
    isTable(lines, at)
  );
}

type Read = { block: Block; next: number };

function blocks(lines: readonly string[], depth: number): Block[] {
  if (depth > MAX_DEPTH) return [{ kind: "paragraph", children: [{ kind: "text", text: lines.join("\n") }] }];
  const out: Block[] = [];
  let at = 0;
  while (at < lines.length) {
    if (!(lines[at] ?? "").trim()) {
      at += 1;
      continue;
    }
    const { block, next } = readBlock(lines, at, depth);
    out.push(block);
    at = next;
  }
  return out;
}

function readBlock(lines: readonly string[], at: number, depth: number): Read {
  const line = lines[at] ?? "";
  const fence = FENCE.exec(line)?.[1];
  if (fence) return readCode(lines, at, fence);
  const heading = HEADING.exec(line);
  if (heading) {
    const words = (heading[2] ?? "").replace(/ +#+ *$/, "");
    return { block: { kind: "heading", level: heading[1]?.length ?? 1, children: inline(words) }, next: at + 1 };
  }
  if (RULE.test(line)) return { block: { kind: "rule" }, next: at + 1 };
  if (QUOTE.test(line)) {
    const end = endOf(lines, at, (next) => QUOTE.test(next));
    const inner = lines.slice(at, end).map((item) => item.replace(QUOTE, ""));
    return { block: { kind: "quote", children: blocks(inner, depth + 1) }, next: end };
  }
  if (ITEM.test(line)) return readList(lines, at, depth);
  if (isTable(lines, at)) {
    const end = endOf(lines, at + 2, (next) => next.includes("|"));
    const head = cells(line);
    const rows = lines.slice(at + 2, end).map((row) => {
      const found = cells(row);
      return head.map((_, column) => found[column] ?? []);
    });
    return { block: { kind: "table", head, rows }, next: end };
  }
  let end = at + 1;
  while (end < lines.length && !startsBlock(lines, end)) end += 1;
  return { block: { kind: "paragraph", children: inline(lines.slice(at, end).join("\n").trim()) }, next: end };
}

function endOf(lines: readonly string[], from: number, belongs: (line: string) => boolean): number {
  let end = from;
  while (end < lines.length && belongs(lines[end] ?? "")) end += 1;
  return end;
}

/** Up to the closing fence, or to the end when a reply was cut off. */
function readCode(lines: readonly string[], at: number, fence: string): Read {
  const closes = (line: string) => {
    const mark = line.trim();
    return mark.length >= fence.length && mark === (fence[0] ?? "`").repeat(mark.length);
  };
  const end = endOf(lines, at + 1, (line) => !closes(line));
  return { block: { kind: "code", text: lines.slice(at + 1, end).join("\n") }, next: end + 1 };
}

/** The other lines of an item: those further in than its mark, blank ones between them, and a paragraph that wraps. */
function itemEnd(lines: readonly string[], at: number, indent: number): number {
  const inside = (line: string | undefined) => (line ?? "").search(/\S/) > indent + 1;
  let end = at + 1;
  while (end < lines.length) {
    const wraps = (lines[end - 1] ?? "").trim() !== "" && !startsBlock(lines, end);
    const between = (lines[end] ?? "").trim() === "" && inside(lines[end + 1]);
    if (!inside(lines[end]) && !between && !wraps) break;
    end += 1;
  }
  return end;
}

function readList(lines: readonly string[], from: number, depth: number): Read {
  const first = ITEM.exec(lines[from] ?? "");
  const indent = first?.[1]?.length ?? 0;
  const ordered = /\d/.test(first?.[2] ?? "");
  const items: ListItem[] = [];
  let at = from;
  while (at < lines.length) {
    const item = ITEM.exec(lines[at] ?? "");
    const own = item?.[1]?.length ?? 0;
    if (!item || own < indent || own > indent + 1 || /\d/.test(item[2] ?? "") !== ordered) break;
    const end = itemEnd(lines, at, indent);
    const task = /^\[([ xX])\] +/.exec(item[3] ?? "");
    const rest = lines.slice(at + 1, end);
    const step = Math.min(...rest.filter((line) => line.trim()).map((line) => line.search(/\S/)));
    const words = (item[3] ?? "").slice(task?.[0].length ?? 0);
    items.push({
      done: task ? task[1] !== " " : null,
      children: blocks([words, ...rest.map((line) => line.slice(Math.min(step, indent + 4)))], depth + 1),
    });
    at = end;
    // One blank line between items keeps them in one list.
    if (!(lines[at] ?? "").trim() && ITEM.test(lines[at + 1] ?? "")) at += 1;
  }
  return { block: { kind: "list", ordered, start: Number.parseInt(first?.[2] ?? "1", 10) || 1, items }, next: at };
}

function cells(row: string): Inline[][] {
  return row
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => inline(cell.trim().replaceAll("\\|", "|")));
}

const MARKS = [
  { mark: "**", kind: "strong" },
  { mark: "__", kind: "strong" },
  { mark: "~~", kind: "del" },
  { mark: "*", kind: "em" },
  { mark: "_", kind: "em" },
] as const;

const isWord = (char: string | undefined) => char !== undefined && /[\p{L}\p{N}_]/u.test(char);

function inline(text: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let plain = "";
  const push = (item: Inline) => {
    if (plain) out.push({ kind: "text", text: plain });
    plain = "";
    out.push(item);
  };
  let at = 0;
  while (at < text.length) {
    const char = text[at] ?? "";
    const next = text[at + 1];
    if (char === "\\" && next && /[\\`*_~[\]()#+\-.!|>]/.test(next)) {
      plain += next;
      at += 2;
      continue;
    }
    const found = depth > MAX_DEPTH ? undefined : readInline(text, at, depth);
    if (found) {
      push(found.item);
      at = found.next;
    } else {
      plain += char;
      at += 1;
    }
  }
  if (plain) out.push({ kind: "text", text: plain });
  return out;
}

type ReadInline = { item: Inline; next: number };

function readInline(text: string, at: number, depth: number): ReadInline | undefined {
  switch (text[at]) {
    case "`":
      return readInlineCode(text, at);
    case "[":
      return readLink(text, at, depth);
    case "h":
      return isWord(text[at - 1]) ? undefined : readAddress(text, at);
    case "*":
    case "_":
    case "~":
      return readMark(text, at, depth);
    default:
      return undefined;
  }
}

function readInlineCode(text: string, at: number): ReadInline | undefined {
  let ticks = 1;
  while (text[at + ticks] === "`") ticks += 1;
  const mark = "`".repeat(ticks);
  const end = text.slice(at, at + MAX_SPAN).indexOf(mark, ticks);
  if (end < 0) {
    // A run without a partner stays as it is, whole: its last ticks must not open another.
    return { item: { kind: "text", text: mark }, next: at + ticks };
  }
  return { item: { kind: "code", text: text.slice(at + ticks, at + end).trim() }, next: at + end + ticks };
}

function readLink(text: string, at: number, depth: number): ReadInline | undefined {
  LINK.lastIndex = at;
  const match = LINK.exec(text);
  const href = address(match?.[2]);
  if (!match || !href) return undefined;
  const words = match[1] ?? "";
  const host = words.includes(href.host) ? null : href.host;
  // A link in a link would be two targets in one place.
  const children = inline(words, depth + 1).map(unlink);
  return { item: { kind: "link", href: href.href, host, children }, next: at + match[0].length };
}

const unlink = (item: Inline): Inline => (item.kind === "link" ? { kind: "text", text: item.href } : item);

/** An address on its own. Punctuation after it belongs to the sentence. */
function readAddress(text: string, at: number): ReadInline | undefined {
  ADDRESS.lastIndex = at;
  let found = ADDRESS.exec(text)?.[0];
  if (!found) return undefined;
  found = found.replace(/[.,;:!?*_~\]]+$/, "");
  while (found.endsWith(")") && !found.includes("(")) found = found.slice(0, -1);
  const href = address(found);
  if (!href) return undefined;
  const children: Inline[] = [{ kind: "text", text: found }];
  // A name before an "@" is not where the link goes.
  return {
    item: { kind: "link", href: href.href, host: href.username ? href.host : null, children },
    next: at + found.length,
  };
}

function address(value: string | undefined): URL | undefined {
  const url = value ? URL.parse(value) : null;
  return url && (url.protocol === "https:" || url.protocol === "http:") ? url : undefined;
}

function readMark(text: string, at: number, depth: number): ReadInline | undefined {
  const found = MARKS.find(({ mark }) => text.startsWith(mark, at));
  if (!found) return undefined;
  const { mark, kind } = found;
  const from = at + mark.length;
  const words = mark.startsWith("_");
  // snake_case and 2 * 3 are not emphasis.
  if (/\s/.test(text[from] ?? " ") || (words && isWord(text[at - 1]))) return undefined;
  const span = text.slice(from, from + MAX_SPAN);
  for (let end = span.indexOf(mark, 1); end > 0; end = span.indexOf(mark, end + mark.length)) {
    const after = span[end + mark.length];
    if (mark.length === 1 && after === mark) {
      // Half of a double mark, which belongs to something inside.
      end += 1;
      continue;
    }
    if (/\s/.test(span[end - 1] ?? " ") || (words && isWord(after))) continue;
    return { item: { kind, children: inline(span.slice(0, end), depth + 1) }, next: from + end + mark.length };
  }
  return undefined;
}
