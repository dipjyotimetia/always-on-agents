import { memo, useMemo, type ReactNode } from "react";
import { parseMarkdown, type Block, type Inline } from "../lib/markdown.js";
import { CopyButton } from "./Copy.js";

/** What the agent wrote, with its headings, lists, tables, code and links. Only React elements, never markup. */
export const Markdown = memo(function Formatted({ text }: { text: string }) {
  const tree = useMemo(() => parseMarkdown(text), [text]);
  return <div className="md">{drawBlocks(tree)}</div>;
});

/** The text is parsed anew when it changes, so a node's place is its identity. */
const keyed = <T,>(items: readonly T[], draw: (item: T, key: string) => ReactNode): ReactNode =>
  items.map((item, index) => draw(item, `n${index}`));

const drawBlocks = (items: readonly Block[]): ReactNode =>
  keyed(items, (item, key) => <BlockView key={key} block={item} />);
const drawInline = (items: readonly Inline[]): ReactNode =>
  keyed(items, (item, key) => <InlineView key={key} item={item} />);

function BlockView({ block }: { block: Block }) {
  switch (block.kind) {
    case "paragraph":
      return <p>{drawInline(block.children)}</p>;
    case "heading":
      // Under the title of the conversation, which is an h2.
      return block.level <= 2 ? <h3>{drawInline(block.children)}</h3> : <h4>{drawInline(block.children)}</h4>;
    case "code":
      return (
        <div className="md-code">
          <pre className="code">{block.text}</pre>
          <CopyButton label="this code" value={block.text} />
        </div>
      );
    case "quote":
      return <blockquote>{drawBlocks(block.children)}</blockquote>;
    case "rule":
      return <hr />;
    case "list": {
      const items = keyed(block.items, (item, key) => (
        <li key={key} className={item.done === null ? undefined : "md-task"}>
          {item.done === null ? null : <span className="md-check">{item.done ? "☑" : "☐"}</span>}
          <div>{drawBlocks(item.children)}</div>
        </li>
      ));
      return block.ordered ? <ol start={block.start}>{items}</ol> : <ul>{items}</ul>;
    }
    case "table":
      return (
        <div className="md-table">
          <table>
            <thead>
              <tr>
                {keyed(block.head, (cell, key) => (
                  <th key={key} scope="col">
                    {drawInline(cell)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {keyed(block.rows, (row, key) => (
                <tr key={key}>
                  {keyed(row, (cell, column) => (
                    <td key={column}>{drawInline(cell)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function InlineView({ item }: { item: Inline }) {
  switch (item.kind) {
    case "text":
      return item.text;
    case "code":
      return <code>{item.text}</code>;
    case "strong":
      return <strong>{drawInline(item.children)}</strong>;
    case "em":
      return <em>{drawInline(item.children)}</em>;
    case "del":
      return <del>{drawInline(item.children)}</del>;
    case "link":
      return (
        <>
          <a href={item.href} target="_blank" rel="noreferrer">
            {drawInline(item.children)}
          </a>
          {item.host ? <span className="muted"> ({item.host})</span> : null}
        </>
      );
  }
}
