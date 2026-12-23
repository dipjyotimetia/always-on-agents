import { isIP } from "node:net";
import { assertPublicUrl, fetchChecked, isPrivateAddress } from "../tools/web.js";
import type { RuntimeMcpServer } from "./store.js";

/** Far more than a run ever reads of one answer; without a limit a server could fill the memory. */
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

/**
 * Fetch for one server. Its metadata may name any address as its sign-in service, so an
 * origin the operator did not enter must be public, unless the server itself is on this
 * machine or a private address.
 */
export function mcpFetch(
  server: Pick<RuntimeMcpServer, "url" | "issuer"> & { idpIssuer?: string },
): (url: string | URL, init?: RequestInit) => Promise<Response> {
  const own = new URL(server.url);
  const entered = new Set(
    [server.url, server.issuer, server.idpIssuer].flatMap((address) => (address ? [new URL(address).origin] : [])),
  );
  const host = own.hostname.replace(/^\[|\]$/g, "");
  const allowPrivate = host === "localhost" || (isIP(host) !== 0 && isPrivateAddress(host));
  return async (url, init) => {
    const target = new URL(url);
    return await refreshOnce(target, init, async () =>
      capped(
        entered.has(target.origin)
          ? await fetch(target, init)
          : await fetchChecked(target, await assertPublicUrl(target, allowPrivate), init ?? {}),
      ),
    );
  };
}

type Answer = { ok: boolean; status: number; headers: Headers; text: string };
const refreshes = new Map<string, Promise<Answer>>();
/** For a run that read the old token just before the new one was saved. */
const REFRESH_KEPT_MS = 5_000;

/**
 * Runs that find the same token expired share one refresh. A refresh token often works
 * once, so the second run would lose the server, and some services then end the sign-in.
 */
async function refreshOnce(
  target: URL,
  init: RequestInit | undefined,
  send: () => Promise<Response>,
): Promise<Response> {
  const body = init?.body;
  if (!(body instanceof URLSearchParams) || body.get("grant_type") !== "refresh_token") return await send();
  const key = `${target.href} ${body.toString()}`;
  let shared = refreshes.get(key);
  if (!shared) {
    shared = send().then(async (response) => ({
      ok: response.ok,
      status: response.status,
      headers: response.headers,
      text: await response.text(),
    }));
    refreshes.set(key, shared);
    const forget = () => {
      refreshes.delete(key);
    };
    shared.then((answer) => {
      if (answer.ok) setTimeout(forget, REFRESH_KEPT_MS).unref();
      else forget();
    }, forget);
  }
  const { status, headers, text } = await shared;
  return new Response(text, { status, headers });
}

function capped(response: Response): Response {
  if (!response.body) return response;
  let size = 0;
  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > MAX_RESPONSE_BYTES) controller.error(new Error("the MCP server sent more than 16 MB"));
        else controller.enqueue(chunk);
      },
    }),
  );
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
