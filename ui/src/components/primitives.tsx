import { useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { eventStatus, label, outcomeWord, prettyJson, tone, type Tone } from "../lib/format.js";
import { HelpTip } from "./HelpTip.js";

/** Small building blocks: Badge, Button, Panel, Tabs, EmptyState, Skeleton, KeyValue, JsonBlock, Disclosure. */

/** For an exception that has to be noticed. A normal state is plain text. */
export function Badge({ children, tone: given }: { children: ReactNode; tone: Exclude<Tone, "neutral"> }) {
  return <span className={`badge badge-${given}`}>{children}</span>;
}

/** A state in words: a badge when it needs a look, and plain text otherwise. */
export function State({ tone: given, children }: { tone: Tone; children: ReactNode }) {
  return given === "neutral" ? children : <Badge tone={given}>{children}</Badge>;
}

/** The word of a status, with the tone its meaning implies. */
export function Status({ status }: { status: string }) {
  return <State tone={tone(status)}>{label(status)}</State>;
}

/** How a run ended. */
export function Outcome({ outcome }: { outcome: string }) {
  return <State tone={tone(outcome)}>{outcomeWord(outcome)}</State>;
}

/** What became of an inbox event. Only one that gave up, or is between two tries, is a badge. */
export function EventStatus({ status }: { status: string }) {
  return <State tone={status === "failed" ? "warn" : tone(status)}>{eventStatus(status)}</State>;
}

type ButtonVariant = "default" | "primary" | "danger" | "ghost";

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

/**
 * `title` can be left out where the screen's own title already says it; `label` then names the region.
 * `help` is what only some people need to know, behind a "?" beside the title.
 */
export function Panel({
  title,
  label: name,
  help,
  actions,
  children,
  flush,
  plain,
  id,
}: {
  title?: string;
  label?: string;
  help?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  flush?: boolean;
  /** No box of its own: the cards inside are the panes. */
  plain?: boolean;
  id?: string;
}) {
  return (
    <section
      id={id}
      className={plain ? "panel panel-plain" : "panel"}
      aria-labelledby={id && title ? `${id}-title` : undefined}
      aria-label={name}
    >
      {title || actions ? (
        <header className="panel-head">
          {title ? (
            <div className="panel-title">
              <h2 id={id ? `${id}-title` : undefined}>{title}</h2>
              {help ? <HelpTip about={title}>{help}</HelpTip> : null}
            </div>
          ) : null}
          {actions ? <div className="panel-actions">{actions}</div> : null}
        </header>
      ) : null}
      <div className={flush ? "panel-body flush" : "panel-body"}>{children}</div>
    </section>
  );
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

/** Rows in the place of a list, a table or facts that are being read, inside a panel that is already there. */
export function Skeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="skeleton" aria-busy="true">
      <span className="sr-only">Loading</span>
      {Array.from({ length: lines }, (_, index) => `line-${index}`).map((key) => (
        <span key={key} className="skeleton-line" />
      ))}
    </div>
  );
}

/** A whole screen that is being read: one panel, or a list beside its detail. The same one shows until the data is there. */
export function ScreenSkeleton({ split }: { split?: boolean }) {
  if (!split)
    return (
      <div className="panel">
        <Skeleton lines={8} />
      </div>
    );
  return (
    <div className="split" data-detail="false">
      <div className="panel split-list">
        <Skeleton lines={8} />
      </div>
      <div className="panel split-detail">
        <Skeleton lines={8} />
      </div>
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
