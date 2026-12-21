import type { Notice } from "../lib/attention.js";
import { IconAlert } from "./icons.js";

export function NoticeList({ items, label }: { items: readonly Notice[]; label: string }) {
  if (items.length === 0) return null;
  return (
    <ul className="notices" aria-label={label}>
      {items.map((item) => (
        <li key={item.id} className={`notice notice-${item.tone}`}>
          <IconAlert />
          <p><b>{item.title}</b> <span>{item.detail}</span></p>
          {item.href ? <a className="btn btn-small" href={item.href}>{item.action ?? "Open"}</a> : null}
        </li>
      ))}
    </ul>
  );
}
