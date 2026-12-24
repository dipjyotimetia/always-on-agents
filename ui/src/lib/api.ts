import * as z from "zod/mini";
import { issueText, routeUrl, type CallArgs, type ResponseOf, type Route } from "../../../src/http/ui/contract.js";
import type { ErrorCode } from "../../../src/http/ui/types.js";
import { authHeaders } from "./auth-headers.js";
import { isRecord, str } from "./guards.js";
import { noteServerTime } from "./server-time.js";

let unauthorized: () => void = () => {};

export function onUnauthorized(handler: () => void): void {
  unauthorized = handler;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }

  is(code: ErrorCode): boolean {
    return this.code === code;
  }
}

async function request(path: string, init: RequestInit): Promise<Response> {
  const res = await fetch(path, { cache: "no-store", ...init }).catch((error: unknown) => {
    if (init.signal?.aborted) throw error;
    throw new Error("Cannot reach the server.");
  });
  noteServerTime(res.headers.get("date"));
  if (res.ok) return res;
  let message = `HTTP ${res.status}`;
  let code: string | undefined;
  try {
    const body: unknown = await res.json();
    if (isRecord(body)) {
      message = str(body, "error") ?? message;
      code = str(body, "code");
    }
  } catch {
    // Not JSON.
  }
  if (res.status === 401 && path !== "/api/auth/login") {
    unauthorized();
    throw new ApiError(401, "Sign in required", code);
  }
  throw new ApiError(res.status, message, code);
}

/**
 * Calls a route of the API contract (src/http/ui/contract.ts). The path,
 * params, query and body are checked against the route's schemas before
 * sending, and the result has the route's response type.
 */
export async function call<R extends Route>(route: R, args: CallArgs<R>, signal?: AbortSignal): Promise<ResponseOf<R>> {
  const parts: { params?: unknown; query?: unknown; body?: unknown } = isRecord(args) ? args : {};
  for (const [schema, value] of [
    [route.params, parts.params ?? {}],
    [route.query, parts.query ?? {}],
    [route.body, parts.body ?? {}],
  ] as const) {
    const checked = z.safeParse(schema, value);
    if (!checked.success) throw new ApiError(400, issueText(checked.error), "invalid_request");
  }
  const init: RequestInit =
    route.method === "POST"
      ? { method: "POST", headers: authHeaders(true), body: JSON.stringify(parts.body ?? {}) }
      : { headers: authHeaders() };
  const res = await request(routeUrl(route, parts), { ...init, ...(signal ? { signal } : {}) });
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the server's handlers are typed by the same contract
  return (await res.json()) as ResponseOf<R>;
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
