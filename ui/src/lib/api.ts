import { isRecord, str } from "./guards.js";

/**
 * Fetch wrapper for the control API. Every request carries the CSRF header and,
 * when signed in with it, the operator secret. A 401 anywhere returns to the gate.
 */

const SECRET_KEY = "aoa_secret";

let secret = readSecret();
let unauthorized: () => void = () => {};

function readSecret(): string {
  try {
    return sessionStorage.getItem(SECRET_KEY) ?? "";
  } catch {
    return "";
  }
}

export function getSecret(): string {
  return secret;
}

export function setSecret(value: string): void {
  secret = value;
  try {
    if (value) sessionStorage.setItem(SECRET_KEY, value);
    else sessionStorage.removeItem(SECRET_KEY);
  } catch {
    // Storage may be unavailable; the secret then lasts for this page only.
  }
}

export function onUnauthorized(handler: () => void): void {
  unauthorized = handler;
}

export function authHeaders(json = false): Record<string, string> {
  return {
    "x-aoa-csrf": "1",
    ...(secret ? { "x-approval-secret": secret } : {}),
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
