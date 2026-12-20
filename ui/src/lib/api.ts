import { isRecord, str } from "./guards.js";

// Remove credentials left by dashboard versions before cookie sessions.
try {
  sessionStorage.removeItem("aoa_secret");
} catch {
  // Browsers can disable storage.
}

let unauthorized: () => void = () => {};

export function onUnauthorized(handler: () => void): void {
  unauthorized = handler;
}

export function authHeaders(json = false): Record<string, string> {
  return {
    "x-aoa-csrf": "1",
    ...(json ? { "content-type": "application/json" } : {}),
  };
}

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function request(path: string, init: RequestInit): Promise<Response> {
  const res = await fetch(path, { cache: "no-store", ...init });
  if (res.ok) return res;
  let message = `HTTP ${res.status}`;
  try {
    const body: unknown = await res.json();
    if (isRecord(body)) message = str(body, "error") ?? message;
  } catch {
    // Not JSON.
  }
  if (res.status === 401) {
    unauthorized();
    throw new ApiError(401, "Sign in required");
  }
  throw new ApiError(res.status, message);
}

/** GET a JSON route. The response type is the server's read model from src/http/ui/types.ts. */
export async function apiGet<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await request(path, { headers: authHeaders(), ...(signal ? { signal } : {}) });
  return res.json();
}

export async function apiPost<T>(path: string, body: Record<string, unknown> = {}): Promise<T> {
  const res = await request(path, { method: "POST", headers: authHeaders(true), body: JSON.stringify(body) });
  return res.json();
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
