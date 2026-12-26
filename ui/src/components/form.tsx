import type { ReactNode } from "react";
import { HelpTip } from "./HelpTip.js";
import { Button } from "./primitives.js";

/** Labelled form controls, shared by the views with settings to edit. */

/** `help` is for what the label cannot say and only some people need; it stays behind a "?". */
export function Field({ label, help, children }: { label: string; help?: ReactNode; children: ReactNode }) {
  const field = (
    // The control is always passed as a child.
    <label className="field">
      <span>{label}</span>
      {children}
    </label>
  );
  if (!help) return field;
  return (
    // Beside the label and not in it: there its words would be part of the control's name.
    <div className="field-help">
      {field}
      <HelpTip about={label}>{help}</HelpTip>
    </div>
  );
}

/** For the first field of a form that a press opened: that button is gone, and typing can start at once. */
export const focusOnce = (field: HTMLElement | null) => field?.focus();

/** Beside the Save button while something in the form is not saved. */
export function Unsaved({ form, save }: { form: { changed: boolean; discard(): void }; save: { reset(): void } }) {
  if (!form.changed) return null;
  return (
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
  );
}

export function Check({
  label,
  help,
  checked,
  onChange,
}: {
  label: string;
  help?: ReactNode;
  checked: boolean;
  onChange(checked: boolean): void;
}) {
  const check = (
    <label className="check">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span>{label}</span>
    </label>
  );
  if (!help) return check;
  return (
    <div className="check-help">
      {check}
      <HelpTip about={label}>{help}</HelpTip>
    </div>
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
