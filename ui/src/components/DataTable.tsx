import { useRef, useState, type ReactNode } from "react";
import { useScrollFocus } from "../lib/scroll-focus.js";
import { Button, EmptyState } from "./primitives.js";

/** Rows before "Show all": the first ones say most, and a page of them hides what comes after the table. */
const FIRST_ROWS = 10;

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
 * columns, which need more room and so turn into cards sooner. A list that the
 * server pages has its own way to more rows: set `paged`.
 *
 * With `href`, the whole row opens a page: the link in the first cell covers
 * it, and an arrow at the end says so. With `opens`, the first cell holds a
 * Disclosure, and a press anywhere on the row opens it.
 */
export function DataTable<T>({
  columns,
  rows,
  rowKey,
  empty,
  caption,
  wide,
  paged,
  href,
  opens,
}: {
  columns: readonly Column<T>[];
  rows: readonly T[];
  rowKey(row: T): string | number;
  /** What to say when there are no rows. Left out where the table is shown only with some. */
  empty?: ReactNode;
  caption?: string;
  wide?: boolean;
  paged?: boolean;
  href?(row: T): string | undefined;
  opens?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [all, setAll] = useState(false);
  const shown = all || paged ? rows : rows.slice(0, FIRST_ROWS);
  useScrollFocus(box, shown.length);
  if (rows.length === 0) return empty === undefined ? null : <EmptyState>{empty}</EmptyState>;
  const table = (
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
          {shown.map((row) => (
            <tr key={rowKey(row)} className={href?.(row) ? "row-link" : opens ? "row-opens" : undefined}>
              {columns.map((column, index) => (
                <td
                  key={column.header}
                  data-label={column.bare ? undefined : column.header}
                  className={
                    [column.num ? "num" : "", column.bare ? "cell-actions" : "", column.className ?? ""]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                >
                  <Cell href={index === 0 ? href?.(row) : undefined}>{column.render(row)}</Cell>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
  if (shown.length === rows.length) return table;
  return (
    <>
      {table}
      <div className="actions actions-center">
        <Button size="small" variant="ghost" onClick={() => setAll(true)}>
          Show all {rows.length}
        </Button>
      </div>
    </>
  );
}

function Cell({ href, children }: { href: string | undefined; children: ReactNode }) {
  return href ? <a href={href}>{children}</a> : children;
}
