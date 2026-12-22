import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Config } from "../core/config.js";
import { neverConnected } from "../util/failures.js";

/** True for loopback, private, link-local, CGNAT, multicast, metadata and other non-public addresses. */
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) {
    const [a = 0, b = 0] = address.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      address.startsWith("192.0.0.") ||
      (a === 198 && (b === 18 || b === 19));
  }
  if (version === 6) {
    const lower = address.toLowerCase();
    if (lower.startsWith("::ffff:")) return isPrivateAddress(mappedIpv4(lower.slice(7)));
    // IPv4-compatible (::/96), NAT64 (64:ff9b::/96) and 6to4 (2002::/16) can all reach IPv4 space.
    if (/^::[0-9a-f]{0,4}(:|\.|$)/.test(lower) && lower !== "::") return true;
    if (lower.startsWith("64:ff9b:") || lower.startsWith("2002:")) return true;
    return lower === "::" || lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd") ||
      lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") ||
      lower.startsWith("feb") || lower.startsWith("fec") || lower.startsWith("fed") ||
      lower.startsWith("fee") || lower.startsWith("fef") || lower.startsWith("ff");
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
  const embedded = /^64:ff9b::([0-9a-f:.]+)$/.exec(lower)?.[1] ?? /^2002:([0-9a-f]{1,4}:[0-9a-f]{1,4})/.exec(lower)?.[1];
  if (embedded !== undefined && isIP(mappedIpv4(embedded)) === 4) return isMetadataAddress(mappedIpv4(embedded));
  return /^fe[89ab]/.test(lower) || lower.startsWith("fd00:ec2:");
}

/**
 * Refuse URLs the agent must not fetch. Private and local addresses are refused
 * unless the operator allowed them; cloud metadata endpoints are refused always,
 * by name and by the address the name resolves to. Returns the checked addresses.
 */
export async function assertPublicUrl(url: URL, allowPrivate: boolean): Promise<string[]> {
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("only http and https URLs");
  if (url.username || url.password) throw new Error("credentials in URLs are not allowed");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "metadata.google.internal" || host === "metadata") {
    throw new Error("cloud metadata endpoints are blocked");
  }
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (addresses.some((item) => isMetadataAddress(item.address))) {
    throw new Error("cloud metadata endpoints are blocked");
  }
  if (!allowPrivate && (addresses.length === 0 || addresses.some((item) => isPrivateAddress(item.address)))) {
    throw new Error(`refusing to fetch a private or local address (${host})`);
  }
  return addresses.map((item) => item.address);
}

/** Whether an HTTP proxy from the environment carries this URL; then the proxy resolves the name. */
function usesProxy(url: URL): boolean {
  const { HTTPS_PROXY, https_proxy, HTTP_PROXY, http_proxy } = process.env;
  return Boolean(url.protocol === "https:" ? HTTPS_PROXY || https_proxy : HTTP_PROXY || http_proxy);
}

/**
 * Fetch from an address that was just checked. Fetching by name would look the
 * name up again, and a hostile DNS server could answer that second lookup with a
 * private address. The Host header and the TLS name stay the original ones.
 */
export async function fetchChecked(url: URL, addresses: readonly string[], init: RequestInit): Promise<Response> {
  const name = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(name) || usesProxy(url)) return fetch(url, init);
  let failure: unknown;
  for (const address of addresses) {
    const pinned = new URL(url);
    pinned.hostname = isIP(address) === 6 ? `[${address}]` : address;
    const headers = new Headers(init.headers);
    headers.set("host", url.host);
    try {
      return await fetch(pinned, { ...init, headers, ...(url.protocol === "https:" ? { tls: { serverName: name } } : {}) });
    } catch (error) {
      // Try the next address only when this one never answered.
      if (!neverConnected(error)) throw error;
      failure = error;
    }
  }
  throw failure instanceof Error ? failure : new Error(`could not reach ${name}`);
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr|section|article)>/gi, "\n")
    .replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "$2 ($1)")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

/** GET a public URL, following up to 5 redirects with each hop re-checked. */
export async function webFetch(
  config: Config, rawUrl: string, signal?: AbortSignal,
): Promise<{ url: string; status: number; contentType: string; text: string }> {
  let url = new URL(rawUrl);
  for (let hop = 0; hop < 6; hop++) {
    const addresses = await assertPublicUrl(url, config.webFetchAllowPrivate);
    const response = await fetchChecked(url, addresses, {
      redirect: "manual",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
      headers: { "user-agent": "always-on-agents/0.2 (+web_fetch)", accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.5" },
    });
    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel();
      url = new URL(location, url);
      continue;
    }
    const contentType = response.headers.get("content-type") ?? "";
    const reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (reader) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      chunks.push(value);
      if (size >= config.webFetchMaxBytes) {
        await reader.cancel();
        break;
      }
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    const text = /html/i.test(contentType) ? htmlToText(raw) : raw;
    return { url: url.href, status: response.status, contentType, text: text.slice(0, config.maxToolOutputBytes) };
  }
  throw new Error("too many redirects");
}
