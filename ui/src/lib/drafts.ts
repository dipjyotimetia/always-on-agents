/**
 * Unsent messages by conversation ("" is a new one), kept while the page is
 * open so that looking something up elsewhere does not lose what was typed.
 * Memory only: a draft may be private, and signing out drops them all.
 */
const drafts = new Map<string, string>();
/** Raised when the drafts are dropped. */
let generation = 0;

export function readDraft(sessionKey: string | null): string {
  return drafts.get(sessionKey ?? "") ?? "";
}

export function writeDraft(sessionKey: string | null, text: string): void {
  if (text) drafts.set(sessionKey ?? "", text);
  else drafts.delete(sessionKey ?? "");
}

/**
 * Takes a message out of its draft to send it, so what is typed meanwhile is a
 * draft of its own. The answer puts it back, above that, and returns the whole
 * draft; it does nothing once signing out has dropped the drafts.
 */
export function takeDraft(sessionKey: string | null, text: string): () => string {
  const taken = generation;
  writeDraft(sessionKey, "");
  return () => {
    if (taken === generation) writeDraft(sessionKey, [text, readDraft(sessionKey)].filter(Boolean).join("\n\n"));
    return readDraft(sessionKey);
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
}
