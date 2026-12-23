import { useRef, type ReactNode } from "react";
import { useScrollFocus } from "../lib/scroll-focus.js";
import { EmptyState } from "./primitives.js";

export type Column<T> = {
  header: string;
  render(row: T): ReactNode;
  /** Right-aligned, tabular numerals. */
  num?: boolean;
  className?: string;
  /** Hidden label (action columns); the cell still renders. */
  bare?: boolean;
};

/**
 * A table that becomes stacked cards when its panel is too narrow for columns:
 * each cell carries its column name in data-label and the stylesheet shows it
 * when the header row is hidden. Set `wide` on tables with long text or many
 * columns, which need more room and so turn into cards sooner.
 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  empty,
  caption,
  wide,
}: {
  columns: readonly Column<T>[];
  rows: readonly T[];
  rowKey(row: T): string | number;
  empty: ReactNode;
  caption?: string;
  wide?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  useScrollFocus(box, rows.length);
  if (rows.length === 0) return <EmptyState>{empty}</EmptyState>;
  return (
    <div ref={box} className={wide ? "table-wrap table-wide" : "table-wrap"}>
      <table className="table">
        {caption ? <caption className="sr-only">{caption}</caption> : null}
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.header} scope="col" className={column.num ? "num" : undefined}>
                {column.bare ? <span className="sr-only">{column.header}</span> : column.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={rowKey(row)}>
              {columns.map((column) => (
                <td
                  key={column.header}
                  data-label={column.bare ? undefined : column.header}
                  className={
                    [column.num ? "num" : "", column.bare ? "cell-actions" : "", column.className ?? ""]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                >
                  {column.render(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
