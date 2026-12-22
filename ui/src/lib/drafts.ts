/**
 * Unsent messages by conversation ("" is a new one), kept while the page is
 * open so that looking something up elsewhere does not lose what was typed.
 * Memory only: a draft may be private, and signing out drops them all.
 */
const drafts = new Map<string, string>();

export function readDraft(sessionKey: string | null): string {
  return drafts.get(sessionKey ?? "") ?? "";
}

export function writeDraft(sessionKey: string | null, text: string): void {
  if (text) drafts.set(sessionKey ?? "", text);
  else drafts.delete(sessionKey ?? "");
}

export function clearDrafts(): void {
  drafts.clear();
}
