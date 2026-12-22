import { showHidden } from "../http/ui/text.js";

/** How local and remote commands print: JSON for programs, a table for a person at a terminal. */

export function print(value: unknown, pretty = false): void {
  console.log(showHidden((pretty ? JSON.stringify(value, null, 2) : JSON.stringify(value)) ?? ""));
}

export type Column<T> = {
  header: string;
  value: (row: T) => string | number | null | undefined;
  /** Numbers line up on the right. */
  right?: boolean;
  /** Takes what width is left, and is cut to fit. One per table. */
  fill?: boolean;
};

export type OutputOptions = { json?: boolean };

/** Shortest a filling column gets on a narrow terminal. */
const MIN_FILL = 16;
const GAP = "  ";

/**
 * Rows hold text the agent read elsewhere, so a cell is one plain line: control
 * characters could move the cursor or restyle the terminal, and direction
 * marks could make a command read as another.
 */
export function cell(value: string | number | null | undefined): string {
  return String(value ?? "")
    .replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ")
    .trim();
}

function fit(text: string, width: number): string {
  if (Bun.stringWidth(text) <= width) return text;
  let out = "";
  for (const char of text) {
    if (Bun.stringWidth(out + char) > width - 1) break;
    out += char;
  }
  return `${out}…`;
}

/** Aligned columns, no wider than `width`; a filling column gives way first. */
export function table<T>(rows: readonly T[], columns: readonly Column<T>[], width: number): string {
  const cells = rows.map((row) => columns.map((column) => cell(column.value(row))));
  const widths = columns.map((column, index) =>
    Math.max(Bun.stringWidth(column.header), ...cells.map((line) => Bun.stringWidth(line[index] ?? ""))),
  );
  const filling = columns.findIndex((column) => column.fill);
  const natural = widths[filling];
  if (natural !== undefined) {
    const others = widths.reduce((sum, value) => sum + value, 0) - natural + GAP.length * (columns.length - 1);
    widths[filling] = Math.min(natural, Math.max(MIN_FILL, width - others));
  }
  const line = (values: readonly string[]) =>
    columns
      .map((column, index) => {
        const room = widths[index] ?? 0;
        const text = fit(values[index] ?? "", room);
        const padding = " ".repeat(Math.max(0, room - Bun.stringWidth(text)));
        return column.right ? padding + text : text + padding;
      })
      .join(GAP)
      .trimEnd();
  return [line(columns.map((column) => column.header)), ...cells.map(line)].join("\n");
}

/** "2026-12-20 09:14", in the terminal's time zone. */
export function when(value: string | null | undefined): string {
  if (!value) return "";
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return value;
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())}`;
}

/**
 * A list: a table on a terminal, and the same JSON as ever when the output is
 * piped or --json is given, so scripts do not change.
 */
export function printRows<T>(
  rows: readonly T[],
  columns: readonly Column<T>[],
  options: OutputOptions & { empty: string; full?: unknown },
): void {
  if (options.json || !process.stdout.isTTY) {
    print(options.full ?? rows, true);
    return;
  }
  console.log(rows.length === 0 ? options.empty : table(rows, columns, process.stdout.columns || 100));
}
