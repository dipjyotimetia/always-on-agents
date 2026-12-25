import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Config } from "../core/config.js";
import { UntrustedError } from "../util/errors.js";
import { neverConnected } from "../util/failures.js";
import { decodeText } from "../util/text.js";
import { proxyFor } from "../core/proxy.js";

/** True for loopback, private, link-local, CGNAT, multicast, metadata and other non-public addresses. */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      address.startsWith("192.0.0.") ||
      (a === 198 && (b === 18 || b === 19))
    );
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    if (lower.startsWith("::ffff:")) return isPrivateAddress(mappedIpv4(lower.slice(7)));
    // IPv4-compatible (::/96), NAT64 (64:ff9b::/96) and 6to4 (2002::/16) can all reach IPv4 space.
    if (/^::[0-9a-f]{0,4}(:|\.|$)/.test(lower) && lower !== "::") return true;
    if (lower.startsWith("64:ff9b:") || lower.startsWith("2002:")) return true;
    // Unspecified, loopback, unique local (fc, fd), link- and site-local (fe8 to fef) and multicast (ff).
    return lower === "::" || lower === "::1" || /^(f[cdf]|fe[89a-f])/.test(lower);
  }
  return true;
}

/** The IPv4 address in the tail of an IPv4-mapped IPv6 address, written dotted or as two hex groups. */
function mappedIpv4(tail: string): string {
  const groups = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
  if (!groups) return tail;
  const high = Number.parseInt(groups[1] ?? "", 16);
  const low = Number.parseInt(groups[2] ?? "", 16);
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join(".");
}

/** Where cloud metadata services live: link-local ranges, fd00:ec2::254, and the Alibaba and Oracle addresses. */
function isMetadataAddress(address: string): boolean {
  const lower = address.toLowerCase();
  if (lower.startsWith("::ffff:")) return isMetadataAddress(mappedIpv4(lower.slice(7)));
  if (isIP(lower) === 4) return lower.startsWith("169.254.") || lower === "100.100.100.200" || lower === "192.0.0.192";
  // The same IPv4 addresses, written for NAT64 (64:ff9b::a9fe:a9fe) or 6to4 (2002:a9fe:a9fe::).
  const embedded =
    /^64:ff9b::([0-9a-f:.]+)$/.exec(lower)?.[1] ?? /^2002:([0-9a-f]{1,4}:[0-9a-f]{1,4})/.exec(lower)?.[1];
  if (embedded !== undefined && isIP(mappedIpv4(embedded)) === 4) return isMetadataAddress(mappedIpv4(embedded));
  return /^fe[89ab]/.test(lower) || lower.startsWith("fd00:ec2:");
}

/** Names that only mean something on a private network, which a proxy could still resolve. */
const LOCAL_NAME = /^[^.]+$|\.(localhost|local|internal|intranet|private|corp|home|lan|home\.arpa)$/i;

/**
 * The addresses behind a name. A sandbox whose only way out is an HTTP proxy often
 * has no public DNS, so a name nothing here can resolve is left to that proxy, which
 * looks it up anyway. Names of private networks must resolve here.
 */
async function resolveName(url: URL, host: string): Promise<string[] | undefined> {
  try {
    return (await lookup(host, { all: true })).map((item) => item.address);
  } catch (error) {
    if (!proxyFor(url) || !neverConnected(error) || LOCAL_NAME.test(host.replace(/\.$/, ""))) throw error;
    return undefined;
  }
}

/**
 * Refuse URLs the agent must not fetch. Private and local addresses are refused
 * unless the operator allowed them; cloud metadata endpoints are refused always,
 * by name and by the address the name resolves to. Returns the checked addresses,
 * or none when only the HTTP proxy can resolve the name.
 */
export async function assertPublicUrl(url: URL, allowPrivate: boolean): Promise<string[]> {
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("only http and https URLs");
  if (url.username || url.password) throw new Error("credentials in URLs are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "metadata.google.internal" || host === "metadata") {
    throw new Error("cloud metadata endpoints are blocked");
  }
  const addresses = isIP(host) ? [host] : await resolveName(url, host);
  if (addresses === undefined) return [];
  if (addresses.some(isMetadataAddress)) {
    throw new Error("cloud metadata endpoints are blocked");
  }
  if (!allowPrivate && (addresses.length === 0 || addresses.some(isPrivateAddress))) {
    throw new Error(`refusing to fetch a private or local address (${host})`);
  }
  return addresses;
}

/**
 * Fetch from an address that was just checked. Fetching by name would look the
 * name up again, and a hostile DNS server could answer that second lookup with a
 * private address. The Host header and the TLS name stay the original ones.
 * A name that NO_PROXY sends around the proxy is fetched by name: Bun would send
 * its bare address to the proxy. The operator listed that name.
 */
export async function fetchChecked(url: URL, addresses: readonly string[], init: RequestInit): Promise<Response> {
  const name = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(name) || proxyFor(url)) return fetch(url, init);
  let failure: unknown;
  for (const address of addresses) {
    const pinned = new URL(url);
    pinned.hostname = isIP(address) === 6 ? `[${address}]` : address;
    if (proxyFor(pinned)) return fetch(url, init);
    const headers = new Headers(init.headers);
    headers.set("host", url.host);
    try {
      return await fetch(pinned, {
        ...init,
        headers,
        ...(url.protocol === "https:" ? { tls: { serverName: name } } : {}),
      });
    } catch (error) {
      // Try the next address only when this one never answered.
      if (!neverConnected(error)) throw error;
      failure = error;
    }
  }
  throw failure instanceof Error ? failure : new Error(`could not reach ${name}`);
}

export function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(x[\da-f]{1,6}|\d{1,7});/gi, (whole, code: string) => {
      const point = Number(/^x/i.test(code) ? `0${code}` : code);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : whole;
    })
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** A link as an absolute web address, so the agent can open it as written; other schemes are left out. */
function linkTarget(raw: string, base?: string): string | undefined {
  try {
    const url = new URL(decodeEntities(raw).trim(), base);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Where the part of a page that is not text and starts at `at` ends; undefined for an ordinary tag. */
function hiddenEnd(html: string, at: number, ends: Map<string, number>): number | undefined {
  const name = html.startsWith("<!--", at)
    ? "!--"
    : /^<(script|style|noscript|svg)\b/i.exec(html.slice(at, at + 12))?.[1]?.toLowerCase();
  if (name === undefined) return undefined;
  let end = ends.get(name) ?? 0;
  if (end <= at) {
    const close = name === "!--" ? /-->/g : new RegExp(`</${name}\\s*>`, "gi");
    close.lastIndex = at;
    end = close.exec(html) ? close.lastIndex : Number.POSITIVE_INFINITY;
    ends.set(name, end);
  }
  // Never closed: only the tag itself is left out.
  return Number.isFinite(end) ? end : undefined;
}

const UNSEEN_NOTE = "[text the page does not show was left out]";

/** Styles that keep an element's text from a person's eyes. */
const UNSEEN_STYLE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden|opacity\s*:\s*(?:0+(?:\.0*)?|\.0+)\s*(?:!|;|$)|font-size\s*:\s*(?:0+(?:\.0*)?|\.0+)(?:px|pt|r?em|%)?\s*(?:!|;|$))/i;
/** Elements without text of their own, and those that a script often shows once the page has loaded. */
const NOT_JUDGED = /^(html|body|area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/;
/** Elements that a page may leave open: the next one of the same kind ends them. */
const ENDS_ITSELF = /^(p|li|dt|dd|td|th|tr|option)$/;

/** The name of an element that a browser would not show, when this tag opens one. HTML gives `<div/>` no end either. */
function unseenElement(tag: string): string | undefined {
  const name = /^<([a-z][\w-]*)/i.exec(tag)?.[1]?.toLowerCase();
  if (name === undefined || NOT_JUDGED.test(name)) return undefined;
  // Read one attribute after another, so that a value which only mentions "hidden" does not count.
  for (const [, key = "", double, single, bare] of tag
    .slice(name.length + 1)
    .matchAll(/([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    if (/^hidden$/i.test(key)) return name;
    if (/^style$/i.test(key) && UNSEEN_STYLE.test(decodeEntities(double ?? single ?? bare ?? ""))) return name;
  }
  return undefined;
}

/** Follows the tags inside an element that is not shown, to find where it ends. */
class Unseen {
  #name: string | undefined;
  #depth = 0;

  /** Whether this tag is part of something that is not shown; `starts` when it is the first of it. */
  covers(tag: string): "no" | "starts" | "yes" {
    if (this.#name === undefined) {
      this.#name = unseenElement(tag);
      this.#depth = 1;
      return this.#name === undefined ? "no" : "starts";
    }
    const [, slash, name] = /^<(\/?)([a-z][\w-]*)/i.exec(tag) ?? [];
    if (name?.toLowerCase() !== this.#name) return "yes";
    if (slash) this.#depth--;
    else if (ENDS_ITSELF.test(this.#name)) {
      this.#name = undefined;
      return this.covers(tag) === "no" ? "no" : "yes";
    } else this.#depth++;
    if (this.#depth === 0) this.#name = undefined;
    return "yes";
  }

  get open(): boolean {
    return this.#name !== undefined;
  }
}

/**
 * Readable text of an HTML page or email, with each link's address after its text.
 * Text that the page hides from people is left out, with a note: it is a common place for orders to a model.
 * One pass from tag to tag: a stranger wrote the page, and patterns that look for a
 * tag's other end can take minutes on one with thousands of unclosed tags.
 */
export function htmlToText(html: string, base?: string): string {
  let out = "";
  let at = 0;
  let link: string | undefined;
  const endLink = () => {
    // Escaped, because the entities of the whole text are decoded at the end.
    if (link !== undefined) out += ` (${link.replaceAll("&", "&amp;")})`;
    link = undefined;
  };
  /** Where each kind of hidden part next ends, so that it is looked up once. */
  const ends = new Map<string, number>();
  const unseen = new Unseen();
  for (let open = html.indexOf("<"); open >= 0; open = html.indexOf("<", at)) {
    if (!unseen.open) out += html.slice(at, open);
    at = open;
    if (!/[a-z/!?]/i.test(html.charAt(open + 1))) {
      if (!unseen.open) out += "<";
      at++;
      continue;
    }
    const hidden = hiddenEnd(html, open, ends);
    const close = hidden ?? html.indexOf(">", open) + 1;
    if (close === 0) break;
    at = close;
    const tag = hidden === undefined ? html.slice(open, close) : "";
    const covered = tag ? unseen.covers(tag) : unseen.open ? "yes" : "no";
    if (covered !== "no") {
      if (covered === "starts") out += ` ${UNSEEN_NOTE} `;
    } else if (/^<(br\b[^>]*|\/(p|div|li|h[1-6]|tr|section|article)\s*)>$/i.test(tag)) {
      out += "\n";
    } else if (link !== undefined && /^<\/a\s*>$/i.test(tag)) {
      endLink();
    } else if (/^<a\s/i.test(tag)) {
      endLink();
      const href = /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(tag);
      link = href ? linkTarget(href[1] ?? href[2] ?? href[3] ?? "", base) : undefined;
    } else {
      out += " ";
    }
  }
  return decodeEntities(out + (unseen.open ? "" : html.slice(at)))
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

/** A window of a long text, with a note on how to read on. */
export function textWindow(text: string, offset: number, limit: number): string {
  const start = Math.min(Math.max(0, Math.floor(offset)), text.length);
  const part = text.slice(start, start + limit);
  const end = start + part.length;
  return end < text.length
    ? `${part}\n[cut at character ${end} of ${text.length}; call again with offset ${end} to read on]`
    : part;
}

/** Types whose bytes are never text to read. Others are told by their bytes. */
const NOT_TEXT = /^\s*((image|audio|video|font)\/(?!svg)|application\/(pdf|zip|gzip)\b)/i;

/** The character set of a page: what the server says, or the page itself near its start. */
function charsetOf(contentType: string, bytes: Uint8Array): string | undefined {
  const named = /charset\s*=\s*["']?([\w:.-]+)/i;
  const start = /html|xml/i.test(contentType) ? Buffer.from(bytes.subarray(0, 1024)).toString("latin1") : "";
  const tag = /<(?:meta|\?xml)\b[^>]*?(?:charset|encoding)\s*=\s*["']?([\w:.-]+)/i;
  const header = named.exec(contentType)?.[1];
  if (header) return header;
  const own = tag.exec(start)?.[1];
  // Bytes in which this could be read are not UTF-16, whatever the page says of itself.
  return own && /^utf-?16/i.test(own) ? undefined : own;
}

/** What a page says, as text. */
function pageText(bytes: Buffer, contentType: string, url: string, cut: boolean): string {
  const raw = NOT_TEXT.test(contentType) ? undefined : decodeText(bytes, charsetOf(contentType, bytes));
  if (raw === undefined)
    return `[this is not text (${contentType || "no content type"}, ${cut ? "over " : ""}${bytes.length} bytes), so it cannot be read here]`;
  const text = /html/i.test(contentType) ? htmlToText(raw, url) : raw;
  return cut ? `${text}\n[only the first ${bytes.length} bytes of the page were read; the rest is missing]` : text;
}

/** GET a public URL, following up to 5 redirects with each hop re-checked. `refused` says why the policy keeps a hop from the agent. */
export async function webFetch(
  config: Config,
  rawUrl: string,
  signal?: AbortSignal,
  offset = 0,
  refused: (url: string) => string | undefined = () => undefined,
): Promise<{ url: string; status: number; contentType: string; text: string }> {
  let url = new URL(rawUrl);
  for (let hop = 0; hop < 6; hop++) {
    const addresses = await assertPublicUrl(url, config.webFetchAllowPrivate);
    const response = await fetchChecked(url, addresses, {
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      headers: {
        "user-agent": "nightporter/0.2 (+web_fetch)",
        accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5",
      },
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      const next = URL.parse(location, url.href);
      if (!next) throw new Error("the page redirects to an address that is not valid");
      url = next;
      const why = refused(url.href);
      if (why !== undefined)
        throw new UntrustedError(`the page redirects to ${url.hostname}, which is refused by policy: ${why}`);
      continue;
    }
    const contentType = response.headers.get("content-type") ?? "";
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const next: { done: boolean; value?: Uint8Array } = await reader.read();
      if (next.done || !next.value) break;
      size += next.value.byteLength;
      chunks.push(next.value);
      if (size > config.webFetchMaxBytes) {
        await reader.cancel();
        break;
      }
    }
    const text = pageText(Buffer.concat(chunks), contentType, url.href, size > config.webFetchMaxBytes);
    return {
      url: url.href,
      status: response.status,
      contentType,
      text: textWindow(text, offset, config.maxToolOutputBytes),
    };
  }
  throw new Error("too many redirects");
}
