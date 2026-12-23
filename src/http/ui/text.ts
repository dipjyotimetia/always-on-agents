/** Text from outside, made safe to judge by eye. Browser-safe: imports nothing. */

/** Direction marks, invisible characters and control codes other than tab and line breaks. Joiners stay: emoji and some scripts need them. */
const HIDDEN =
  /[\p{Bidi_Control}\p{Zl}\p{Zp}\u00ad\u115f\u1160\u180e\u200b\u2060-\u2064\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]|(?![\t\n\r])\p{Cc}/gu;

/** Variation selectors that no text needs: the supplement, and more than one after a character. They can spell a hidden message. */
const SPARE_SELECTORS = /[\u{e0100}-\u{e01ef}]+|(?<=[\ufe00-\ufe0f])[\ufe00-\ufe0f]+/gu;

/** The text as a person sees it: without characters that a model reads and a screen does not show. */
export function withoutHidden(text: string): string {
  return text.replace(HIDDEN, (char) => (/[\p{Zl}\p{Zp}]/u.test(char) ? " " : "")).replace(SPARE_SELECTORS, "");
}

/**
 * Writes characters that would reorder or hide part of a text as \uXXXX, so a command
 * an operator approves reads as it runs. JSON text stays the same JSON.
 */
export function showHidden(text: string): string {
  return text.replace(HIDDEN, (char) =>
    char
      .split("")
      .map((unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`)
      .join(""),
  );
}
