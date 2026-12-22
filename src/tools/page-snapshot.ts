import type { Page } from "playwright-core";

/**
 * Pure helpers over the accessibility snapshot Playwright makes for models: an
 * indented list of roles, names and element refs that covers iframes and shadow
 * DOM. Everything in it except roles and refs is written by the page.
 */

/** Element refs as Playwright writes them; f1e2 is e2 inside the first frame. */
export const REF = /^(?:f\d+)?e\d+$/;

/** A line's own ref. A page can put "[ref=e1]" in a name or in text, so only the attributes after the name count. */
function lineRef(line: string): string | undefined {
  const own = /^\s*- '?[a-zA-Z]+(?: "(?:[^"\\]|\\.)*")?((?: \[[^\]]*\])*)/.exec(line);
  return own?.[1] === undefined ? undefined : /\[ref=((?:f\d+)?e\d+)\]/.exec(own[1])?.[1];
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/** Refs of text fields that show a value, on their own line or on a child line. */
export function filledFields(snapshot: string): string[] {
  const lines = snapshot.split("\n");
  return lines.flatMap((line, at) => {
    if (!/^\s*- '?textbox\b/.test(line)) return [];
    const ref = lineRef(line);
    return ref !== undefined && (valueAt(line) >= 0 || valueLine(lines, at) !== undefined) ? [ref] : [];
  });
}

/** Where a field's inline value starts, or -1. */
function valueAt(line: string): number {
  const key = /^\s*- '?[a-zA-Z]+(?: "(?:[^"\\]|\\.)*")?(?: \[[^\]]*\])*'?: ?/.exec(line);
  return key && key[0].length < line.length ? key[0].length : -1;
}

/** The child line that holds a field's value when the field also has a placeholder. */
function valueLine(lines: readonly string[], at: number): number | undefined {
  const depth = indentOf(lines[at] ?? "");
  for (let next = at + 1; next < lines.length && indentOf(lines[next] ?? "") > depth; next++) {
    if (/^\s*- text: /.test(lines[next] ?? "")) return next;
  }
  return undefined;
}

/** Replace the values of these fields. */
export function maskFields(snapshot: string, refs: ReadonlySet<string>): string {
  if (refs.size === 0) return snapshot;
  const lines = snapshot.split("\n");
  for (const [at, line] of lines.entries()) {
    const ref = lineRef(line);
    if (ref === undefined || !refs.has(ref)) continue;
    const start = valueAt(line);
    if (start >= 0) lines[at] = `${line.slice(0, start)}[hidden]`;
    const child = valueLine(lines, at);
    if (child !== undefined) lines[child] = (lines[child] ?? "").replace(/- text: .*$/, "- text: [hidden]");
  }
  return lines.join("\n");
}

/** Write link addresses in full, so browser_navigate and web_fetch can open them as they stand. */
export function absoluteLinks(snapshot: string, pageBase: string): string {
  const bases: { depth: number; url: string }[] = [{ depth: -1, url: pageBase }];
  return snapshot
    .split("\n")
    .map((line) => {
      const entry = /^(\s*)- \/(url|baseURI): (.*)$/.exec(line);
      const depth = indentOf(line);
      while (bases.length > 1 && depth < (bases.at(-1)?.depth ?? 0)) bases.pop();
      if (!entry) return line;
      const [, space = "", kind = "", raw = ""] = entry;
      let value = raw;
      if (raw.startsWith('"')) {
        try {
          value = String(JSON.parse(raw));
        } catch {
          return line;
        }
      }
      let url: string;
      try {
        url = new URL(value, bases.at(-1)?.url).href;
      } catch {
        return line;
      }
      if (kind === "baseURI") bases.push({ depth, url });
      return `${space}- /${kind}: ${url}`;
    })
    .join("\n");
}

const MAX_LABEL = 120;

/** One element in words an operator can judge, such as `button "Pay now"`; undefined when the ref is gone. */
export function describeElement(snapshot: string, ref: string): string | undefined {
  const lines = snapshot.split("\n");
  const at = lines.findIndex((line) => lineRef(line) === ref);
  const line = lines[at];
  if (line === undefined) return undefined;
  const [, role = "element", name] = /^\s*- '?([a-zA-Z]+)(?: ("(?:[^"\\]|\\.)*"))?/.exec(line) ?? [];
  const depth = indentOf(line);
  const inside: string[] = [];
  let link: string | undefined;
  for (let next = at + 1; next < lines.length && indentOf(lines[next] ?? "") > depth; next++) {
    const child = (lines[next] ?? "").trim();
    if (child.startsWith("- /url: ")) link ??= child.slice(8);
    else if (!child.startsWith("- /")) inside.push(child);
  }
  const start = valueAt(line);
  // A field's value is what someone typed, not what the field is.
  const own = start >= 0 && !["textbox", "searchbox", "spinbutton"].includes(role) ? line.slice(start) : "";
  const label = name ?? (own || inside.map((child) => child.replace(/^- /, "").replace(/ \[[^\]]*\]/g, "")).join(" "));
  return [role, cut(label), role === "link" && link ? `to ${cut(link)}` : ""].filter(Boolean).join(" ");
}

function cut(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_LABEL ? `${flat.slice(0, MAX_LABEL)}…` : flat;
}

/** The page as the model reads it: password values hidden and links written in full. */
export async function readSnapshot(page: Page): Promise<string> {
  const raw = await page.ariaSnapshot({ mode: "ai" });
  const secret = new Set<string>();
  for (const ref of filledFields(raw)) {
    const isPassword = await page
      .getByRef(ref)
      .evaluate((field) => "type" in field && field.type === "password", undefined, { timeout: 2_000 })
      // A field that went away meanwhile cannot be checked, so its value stays hidden.
      .catch(() => true);
    if (isPassword) secret.add(ref);
  }
  const base: unknown = await page.evaluate("document.baseURI");
  return absoluteLinks(maskFields(raw, secret), typeof base === "string" ? base : page.url());
}
