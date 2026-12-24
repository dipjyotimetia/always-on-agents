import { newId } from "./new-id.js";
import type { Queued } from "./transcript.js";

/**
 * What the operator has under way, kept while the page is open so that looking
 * something up elsewhere does not lose it: unsent messages by conversation (""
 * is a new one), sent ones that are not in a transcript yet, edited forms, and a deposit.
 * Memory only: a draft may be private, and signing out drops it all.
 */
const drafts = new Map<string, string>();
/** The id a draft was sent with, while it is unchanged: its answer was lost, so it may have arrived. */
const sentIds = new Map<string, string>();
let queued: readonly Queued[] = [];
type Deposit = { amount: string; note: string };
const NO_DEPOSIT: Deposit = { amount: "", note: "" };
let deposit = NO_DEPOSIT;
let tried: { amount: number; key: string } | undefined;

/** An edited form and the record it was opened on. `unknown`: each form reads back only what it kept under its own name. */
type KeptForm = { draft: unknown; record: unknown };
const forms = new Map<string, KeptForm>();
/** What the answer to an MCP question, and the reason of a denial, are kept under: these, then the id. */
export const QUESTION_FORM = "question:";
export const DENIAL_FORM = "denial:";

export function readForm<T extends object>(name: string): { draft: T; record: T } | undefined {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- useRecordDraft kept it under this name, with this type
  return forms.get(name) as { draft: T; record: T } | undefined;
}

export function keepForm(name: string, form: KeptForm): void {
  forms.set(name, form);
}

/** Saved, put back as it was, or its record is gone. */
export function forgetForm(name: string): void {
  forms.delete(name);
}

/** Of the forms under PREFIX, only those of IDS still have something to answer. */
export function forgetFormsBut(prefix: string, ids: readonly string[]): void {
  for (const name of forms.keys())
    if (name.startsWith(prefix) && !ids.includes(name.slice(prefix.length))) forms.delete(name);
}

/** Whether closing the page would lose something. */
export const hasUnsaved = (): boolean => drafts.size > 0 || forms.size > 0 || deposit.amount !== "";

const listeners = new Set<() => void>();
function changed(): void {
  for (const listener of listeners) listener();
}

/** For useSyncExternalStore, with one of the read functions. */
export function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Raised when the drafts are dropped. */
let generation = 0;

export function readDraft(sessionKey: string | null): string {
  return drafts.get(sessionKey ?? "") ?? "";
}

export function writeDraft(sessionKey: string | null, text: string): void {
  if (text) drafts.set(sessionKey ?? "", text);
  else drafts.delete(sessionKey ?? "");
  sentIds.delete(sessionKey ?? "");
  changed();
}

export const readQueued = (): readonly Queued[] => queued;

export function updateQueued(update: (current: readonly Queued[]) => readonly Queued[]): void {
  queued = update(queued);
  changed();
}

export const readDeposit = (): Deposit => deposit;

export function writeDeposit(patch: Partial<Deposit>): void {
  deposit = { ...deposit, ...patch };
  changed();
}

/** One key per intended deposit: the same amount again, after a lost answer, is a retry and not a second one. */
export function depositKey(): string {
  const amount = Number(deposit.amount);
  if (tried?.amount !== amount) tried = { amount, key: newId() };
  return tried.key;
}

export function clearDeposit(): void {
  deposit = NO_DEPOSIT;
  tried = undefined;
  changed();
}

/**
 * Takes a message out of its draft to send it, so what is typed meanwhile is a
 * draft of its own. `putBack` puts it back, above that; it does nothing once
 * signing out has dropped the drafts. Put back unchanged, it keeps its `id`, by
 * which the server knows a message it already has.
 */
export function takeDraft(sessionKey: string | null, text: string): { id: string; putBack(): void } {
  const taken = generation;
  const id = sentIds.get(sessionKey ?? "") ?? newId();
  writeDraft(sessionKey, "");
  return {
    id,
    putBack() {
      if (taken !== generation) return;
      const typed = readDraft(sessionKey);
      writeDraft(sessionKey, [text, typed].filter(Boolean).join("\n\n"));
      if (!typed) sentIds.set(sessionKey ?? "", id);
    },
  };
}

/** What was typed for a new conversation while its first message was being sent belongs to the one that made. */
export function moveNewDraft(sessionKey: string): void {
  const text = readDraft(null);
  if (!text) return;
  writeDraft(sessionKey, text);
  writeDraft(null, "");
}

export function clearDrafts(): void {
  generation += 1;
  drafts.clear();
  sentIds.clear();
  forms.clear();
  queued = [];
  clearDeposit();
}
