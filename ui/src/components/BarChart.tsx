export type Bar = { key: string; label: string; value: number; title: string };

/**
 * Vertical bars. Heights are set through the style prop, which React writes
 * through the CSSOM, so the page's style-src 'self' policy still holds.
 */
export function BarChart({ bars, label }: { bars: readonly Bar[]; label: string }) {
  const max = Math.max(0.000_1, ...bars.map((bar) => bar.value));
  const every = bars.length > 31 ? 14 : bars.length > 14 ? 5 : 1;
  return (
    <div className="bars" role="img" aria-label={label}>
      {bars.map((bar, index) => (
        <div className="bar" key={bar.key} title={bar.title}>
          <i style={{ height: `${Math.max(1, (bar.value / max) * 100)}%` }} />
          <small className={index % every === 0 ? undefined : "bar-label-hidden"}>{bar.label}</small>
        </div>
      ))}
    </div>
  );
}
