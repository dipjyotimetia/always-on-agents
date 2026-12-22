import { useState, type Dispatch, type SetStateAction } from "react";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A form's fields after its record changed elsewhere: what was edited here stays, the rest follows the record. */
export function rebase<T extends object>(draft: T, before: T, after: T): T {
  const next = { ...draft };
  for (const key in after) {
    if (Object.hasOwn(after, key) && same(draft[key], before[key])) next[key] = after[key];
  }
  return next;
}

/**
 * State for a form that saves a whole record. Another tab, or the agent with approval,
 * can change the record while the form is open; saving must not undo that.
 */
export function useRecordDraft<T extends object>(record: T): [T, Dispatch<SetStateAction<T>>] {
  const [draft, setDraft] = useState(record);
  const [seen, setSeen] = useState(record);
  if (!same(seen, record)) {
    setSeen(record);
    setDraft((now) => rebase(now, seen, record));
  }
  return [draft, setDraft];
}
