import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { label, prettyJson, tone, type Tone } from "../lib/format.js";

/** Small building blocks: Badge, Button, Panel, Stat, Tabs, EmptyState, Skeleton, KeyValue, JsonBlock, Disclosure. */

export function Badge({ children, tone: given }: { children: ReactNode; tone?: Tone }) {
  return <span className={`badge badge-${given ?? "neutral"}`}>{children}</span>;
}

/** How many wait, beside a title. */
export function Count({ children }: { children: number }) {
  return <span className="count">{children}</span>;
}

/** A status word with the tone its meaning implies. */
export function StatusBadge({ status, tone: given }: { status: string | null | undefined; tone?: Tone }) {
  return <Badge tone={given ?? tone(status)}>{label(status)}</Badge>;
}

export type ButtonVariant = "default" | "primary" | "danger" | "warn" | "ok" | "ghost";

export function Button({
  variant = "default",
  size,
  icon,
  children,
  className,
  type = "button",
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: "small" | "large"; icon?: ReactNode }) {
  const classes = ["btn", variant === "default" ? "" : `btn-${variant}`, size ? `btn-${size}` : "", className ?? ""]
    .filter(Boolean)
    .join(" ");
  return (
    // eslint-disable-next-line react/button-has-type -- the caller picks it; the default is "button"
    <button type={type} className={classes} {...rest}>
      {icon}
      {children === undefined ? null : <span>{children}</span>}
    </button>
  );
}

export function Panel({
  title,
  actions,
  children,
  flush,
  plain,
  id,
}: {
  title: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  flush?: boolean;
  /** No box of its own: the cards inside are the panes. */
  plain?: boolean;
  id?: string;
}) {
  return (
    <section id={id} className={plain ? "panel panel-plain" : "panel"} aria-labelledby={id ? `${id}-title` : undefined}>
      <header className="panel-head">
        <h2 id={id ? `${id}-title` : undefined}>{title}</h2>
        {actions ? <div className="panel-actions">{actions}</div> : null}
      </header>
      <div className={flush ? "panel-body flush" : "panel-body"}>{children}</div>
    </section>
  );
}

export function Stat({
  label: name,
  value,
  note,
  attention,
  href,
}: {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  attention?: boolean;
  href?: string;
}) {
  const body = (
    <>
      <span className="stat-label">{name}</span>
      <span className="stat-value">{value}</span>
      {note === undefined ? null : <span className="stat-note">{note}</span>}
    </>
  );
  const className = attention ? "stat stat-attn" : "stat";
  return href ? (
    <a className={`${className} stat-link`} href={href}>
      {body}
    </a>
  ) : (
    <div className={className}>{body}</div>
  );
}

export function Stats({ children }: { children: ReactNode }) {
  return <div className="stats">{children}</div>;
}

export function Tabs<T extends string | number>({
  options,
  value,
  onChange,
  label: name,
}: {
  options: readonly { value: T; label: string }[];
  value: T;
  onChange(value: T): void;
  label: string;
}) {
  return (
    <fieldset className="tabs">
      <legend className="sr-only">{name}</legend>
      {options.map((option) => (
        <button
          key={String(option.value)}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </fieldset>
  );
}

export function EmptyState({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty">
      <p>{children}</p>
      {action ?? null}
    </div>
  );
}

export function Skeleton({ lines = 3, block }: { lines?: number; block?: boolean }) {
  return (
    <div className={block ? "skeleton skeleton-block" : "skeleton"} aria-busy="true">
      <span className="sr-only">Loading</span>
      {Array.from({ length: lines }, (_, index) => `line-${index}`).map((key) => (
        <span key={key} className="skeleton-line" />
      ))}
    </div>
  );
}

export function KeyValue({ items }: { items: readonly { term: string; value: ReactNode; mono?: boolean }[] }) {
  return (
    <dl className="kv">
      {items.map((item) => (
        <div key={item.term} className="kv-row">
          <dt>{item.term}</dt>
          <dd className={item.mono ? "mono" : undefined}>{item.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** JSON (or text) as monospace, pretty-printed. Rendered as text, never as markup. */
export function JsonBlock({ value, tall }: { value: unknown; tall?: boolean }) {
  return <pre className={tall ? "code code-tall" : "code"}>{prettyJson(value)}</pre>;
}

/** Its content is rendered on the first opening and kept from then on: most are never opened. */
export function Disclosure({
  summary,
  children,
  open,
  className,
}: {
  summary: ReactNode;
  children: ReactNode;
  open?: boolean;
  className?: string;
}) {
  const [opened, setOpened] = useState(open === true);
  return (
    <details
      className={`disclosure ${className ?? ""}`}
      open={open}
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary>{summary}</summary>
      {opened ? <div className="disclosure-body">{children}</div> : null}
    </details>
  );
}

export function Hint({ children }: { children: ReactNode }) {
  return <span className="hint">{children}</span>;
}
