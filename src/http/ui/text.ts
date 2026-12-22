/** Text from outside, made safe to judge by eye. Browser-safe: imports nothing. */

/** Direction marks, invisible characters and control codes other than tab and line breaks. Joiners stay: emoji and some scripts need them. */
const HIDDEN =
  /[\p{Bidi_Control}\p{Zl}\p{Zp}\u00ad\u115f\u1160\u180e\u200b\u2060-\u2064\u3164\ufeff\uffa0\u{e0000}-\u{e007f}]|(?![\t\n\r])\p{Cc}/gu;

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
