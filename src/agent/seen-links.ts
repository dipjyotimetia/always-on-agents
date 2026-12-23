/**
 * The web addresses a run was given, as opposed to ones the model made up. An
 * untrusted session may open an address that already appeared in what the operator
 * sent or in a page it read: whoever wrote that page chose the address, so opening
 * it tells them almost nothing. An address the model composed could carry private
 * text to a stranger's server, so that one waits for approval.
 *
 * Only add text the model did not write.
 */
export class SeenLinks {
  private readonly texts: string[] = [];
  private readonly parent: SeenLinks | undefined;

  constructor(parent?: SeenLinks) {
    this.parent = parent;
  }

  add(text: string): void {
    if (text.includes("http")) this.texts.push(text);
  }

  has(raw: string): boolean {
    let href: string;
    try {
      const url = new URL(raw);
      if (url.protocol !== "http:" && url.protocol !== "https:") return false;
      // A fragment never leaves the browser, but a page's script can read it.
      href = url.href;
    } catch {
      return false;
    }
    // https://example.com and https://example.com/ are the same address.
    const forms = new Set([raw.trim(), href, ...(href.endsWith("/") ? [href.slice(0, -1)] : [])]);
    return (
      this.texts.some((text) => [...forms].some((form) => containsWhole(text, form))) ||
      (this.parent?.has(raw) ?? false)
    );
  }
}

/** Whether text holds this address on its own, not as the start of a longer one. */
function containsWhole(text: string, address: string): boolean {
  for (let at = text.indexOf(address); at >= 0; at = text.indexOf(address, at + 1)) {
    // A question mark at the end of a sentence is not the start of a query.
    if (
      !/^(?:[\w%/=&#+~@$*-]|[.,:;!]\w|\?[\w%/=&?#+~@$*.[-])/.test(
        text.slice(at + address.length, at + address.length + 2),
      )
    )
      return true;
  }
  return false;
}
