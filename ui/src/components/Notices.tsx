import type { Notice } from "../lib/attention.js";

/** What stops all work, above every view. */
export function NoticeList({ items }: { items: readonly Notice[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="notices" aria-label="Status">
      {items.map((item) => (
        <li key={item.id} className={`notice notice-${item.tone}`}>
          <p>
            <b>{item.title}</b> {item.detail}
          </p>
          {item.href ? (
            <a className="btn btn-ghost btn-small" href={item.href}>
              {item.action}
            </a>
          ) : null}
        </li>
      ))}
    </ul>
  );
}
