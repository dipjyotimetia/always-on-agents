import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { forgetForm, keepForm, readForm } from "./drafts.js";

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A form's fields after its record changed elsewhere: what was edited here stays, the rest follows the record. */
export function rebase<T extends object>(draft: T, before: T, after: T): T {
  const next = { ...draft };
  for (const key in after) {
    if (Object.hasOwn(after, key) && same(draft[key], before[key])) next[key] = after[key];
  }
  return next;
}

/** The draft without what was typed into its secret fields. */
export function withoutSecrets<T extends object>(draft: T, record: T, secrets: readonly (keyof T)[]): T {
  const next = { ...draft };
  for (const key of secrets) next[key] = record[key];
  return next;
}

export type RecordDraft<T> = {
  draft: T;
  setDraft: Dispatch<SetStateAction<T>>;
  /** Something was edited and not saved. */
  changed: boolean;
  /** Back to the record. */
  discard(): void;
  /** It was saved, as `saved`; without it the form is empty again. */
  settle(saved?: T): void;
};

/**
 * State for a form that saves a whole record. Another tab, or the agent with approval,
 * can change the record while the form is open; saving must not undo that.
 * Edits are kept under `name` while the page is open, so looking something up elsewhere
 * does not lose them. What was typed into `secrets` is not kept.
 */
export function useRecordDraft<T extends object>(
  name: string,
  record: T,
  secrets: readonly (keyof T)[] = [],
): RecordDraft<T> {
  const [draft, setDraft] = useState(() => {
    const kept = readForm<T>(name);
    return kept ? rebase(kept.draft, kept.record, record) : record;
  });
  const [seen, setSeen] = useState(record);
  if (!same(seen, record)) {
    setSeen(record);
    setDraft((now) => rebase(now, seen, record));
  }
  const safe = withoutSecrets(draft, seen, secrets);
  const keep = same(safe, seen) ? null : JSON.stringify(safe);
  useEffect(() => {
    if (keep === null) forgetForm(name);
    else keepForm(name, { draft: safe, record: seen });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `keep` stands for `safe`, which is a new object each time
  }, [name, keep, seen]);
  const settle = (saved: T = record) => {
    forgetForm(name);
    setDraft(saved);
  };
  return { draft, setDraft, changed: !same(draft, seen), discard: () => settle(), settle };
}
