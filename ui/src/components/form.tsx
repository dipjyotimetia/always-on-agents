import type { ReactNode } from "react";
import { Button } from "./primitives.js";

/** Labelled form controls, shared by the views with settings to edit. */

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    // The control is always passed as a child.
    <label className="field">
      <span>{label}</span>
      {children}
      {hint ? <span className="hint">{hint}</span> : null}
    </label>
  );
}

/** For the first field of a form that a press opened: that button is gone, and typing can start at once. */
export const focusOnce = (field: HTMLElement | null) => field?.focus();

/** Beside the Save button while something in the form is not saved. */
export function Unsaved({ form, save }: { form: { changed: boolean; discard(): void }; save: { reset(): void } }) {
  if (!form.changed) return null;
  return (
    <>
      <Button
        variant="ghost"
        onClick={() => {
          form.discard();
          // Why the last try was refused was about what is gone now.
          save.reset();
        }}
      >
        Discard changes
      </Button>
      <span className="hint">Not saved yet</span>
    </>
  );
}

export function Check({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange(checked: boolean): void;
}) {
  return (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span>
        {label}
        {hint ? <span className="hint">{hint}</span> : null}
      </span>
    </label>
  );
}

export function Select<T extends string>({
  value,
  options,
  labels,
  onChange,
}: {
  value: T;
  options: readonly T[];
  labels?: Partial<Record<T, string>>;
  onChange(value: T): void;
}) {
  return (
    <select
      value={value}
      onChange={(event) => {
        const next = options.find((option) => option === event.target.value);
        if (next !== undefined) onChange(next);
      }}
    >
      {options.map((option) => (
        <option key={option} value={option}>
          {labels?.[option] ?? option}
        </option>
      ))}
    </select>
  );
}
