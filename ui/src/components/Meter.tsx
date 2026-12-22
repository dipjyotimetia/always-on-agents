import type { ReactNode } from "react";
import type { Tone } from "../lib/format.js";

/** A thin bar. Decorative: always print the figures next to it. */
export function Meter({ percent, tone, wide }: { percent: number; tone: Tone; wide?: boolean }) {
  const width = Math.min(100, Math.max(0, percent));
  return (
    <span className={`meter meter-${tone}${wide ? " meter-wide" : ""}`} aria-hidden="true">
      <i style={{ width: `${width}%` }} />
    </span>
  );
}

export function loadTone(percent: number): Tone {
  return percent >= 90 ? "bad" : percent >= 75 ? "warn" : "ok";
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
      <Meter wide percent={percent} tone={loadTone(percent)} />
    </div>
  );
}

export function Limits({ children }: { children: ReactNode }) {
  return <div className="limits">{children}</div>;
}
