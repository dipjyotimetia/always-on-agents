/**
 * The bare address from `Name <user@example.com>` or `user@example.com`, lower-cased.
 * The last bracketed address counts: the sender chooses the name in front of it,
 * which may itself look like `<someone@else.example>`.
 */
export function emailAddress(value: string): string {
  const text = value.trim();
  // Plain string work: one regular expression for all of this goes quadratic on a long run of "@".
  const inner = text.endsWith(">") ? text.slice(text.lastIndexOf("<") + 1, -1) : "";
  const angled = text.includes("<") && !/[<>\s]/.test(inner) && inner.slice(1, -1).includes("@");
  return (angled ? inner : text).toLowerCase();
}

const MAILBOX = /^[^\s<>()[\]\\,;:"@]+@[^\s<>()[\]\\,;:"@]+$/;

/**
 * The address of a value that names exactly one mailbox. A list, such as
 * `eve@evil.example, ann@example.com`, names several senders, and nothing says which one wrote.
 */
function onlyMailbox(value: string): string | undefined {
  const address = emailAddress(value);
  if (!MAILBOX.test(address)) return undefined;
  // Commas and addresses may stand in a name when all of it is quoted; "Doe, Ann <...>" is one sender too.
  const name = value
    .trim()
    .replace(/<[^<>]*>$/, "")
    .trim();
  const quoted = /^"(?:[^"\\]|\\.)*"$/.test(name);
  return name !== value.trim() && !quoted && /[,;]/.test(name) && name.includes("@") ? undefined : address;
}

/** Whether a From value is one sender who is `entry`: a full address, or "@example.com" for everyone at that domain. */
export function fromMatches(from: string, entry: string): boolean {
  const address = onlyMailbox(from);
  if (address === undefined) return false;
  const wanted = entry.trim().toLowerCase();
  return wanted.startsWith("@") ? address.endsWith(wanted) : address === wanted;
}
