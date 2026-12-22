import { ago, dateTime } from "../lib/format.js";
import { useTick } from "../lib/clock.js";

/** "5m ago" that stays true while the page is open, with the exact time on hover. */
export function Ago({ at, title }: { at: string | null | undefined; title?: string }) {
  useTick();
  if (!at) return null;
  return (
    <time dateTime={at} title={title ?? dateTime(at)}>
      {ago(at)}
    </time>
  );
}
