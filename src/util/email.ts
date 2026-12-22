/**
 * The bare address from `Name <user@example.com>` or `user@example.com`, lower-cased.
 * The last bracketed address counts: the sender chooses the name in front of it,
 * which may itself look like `<someone@else.example>`.
 */
export function emailAddress(value: string): string {
  const angled = value.match(/<([^<>\s]+@[^<>\s]+)>\s*$/);
  return (angled?.[1] ?? value).trim().toLowerCase();
}

/** Whether a From value is `entry`: a full address, or "@example.com" for everyone at that domain. */
export function fromMatches(from: string, entry: string): boolean {
  const address = emailAddress(from);
  const wanted = entry.trim().toLowerCase();
  return wanted.startsWith("@") ? address.endsWith(wanted) : address === wanted;
}
