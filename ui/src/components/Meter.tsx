import type { Tone } from "../lib/format.js";

export function loadTone(percent: number): Tone {
  return percent >= 90 ? "bad" : percent >= 75 ? "warn" : "neutral";
}

/** How much of a daily limit is used. */
export function LimitMeter({
  label,
  used,
  limit,
  format,
}: {
  label: string;
  used: number;
  limit: number;
  format(value: number): string;
}) {
  const percent = limit > 0 ? (used / limit) * 100 : 100;
  return (
    <div className="limit">
      <p className="limit-head">
        <span>{label}</span>
        <span className="limit-value">
          <b>{format(used)}</b> of {format(limit)}
        </span>
      </p>
      <span className={`meter meter-${loadTone(percent)}`} aria-hidden="true">
        <i style={{ width: `${Math.min(100, Math.max(0, percent))}%` }} />
      </span>
    </div>
  );
}
