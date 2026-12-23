/** The `key: value` lines above the body. An unclosed or misplaced header is body text; the caller decides whether to refuse one. */
export function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  const [, header, rest] = match ?? [];
  if (header === undefined || rest === undefined) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  /** The key whose value may follow as a YAML list, one `- item` to a line. */
  let listKey: string | undefined;
  for (const line of header.split(/\r?\n/)) {
    const [, item] = line.match(/^\s*-\s+(.*)$/) ?? [];
    if (listKey !== undefined && item !== undefined) {
      const value = item
        .replace(/\s#.*$/, "")
        .trim()
        .replace(/^["']|["']$/g, "");
      meta[listKey] = [meta[listKey], value].filter(Boolean).join(", ");
      continue;
    }
    const [, key, value] = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/) ?? [];
    if (key === undefined || value === undefined) continue;
    meta[key.toLowerCase()] = value.trim().replace(/^["']|["']$/g, "");
    listKey = value.trim() ? undefined : key.toLowerCase();
  }
  return { meta, body: rest.trim() };
}
