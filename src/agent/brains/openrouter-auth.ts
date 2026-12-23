import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { z } from "zod";
import type { Config } from "../../core/config.js";
import { readSealedFile, writeSealedFile, type SecretStore } from "../../core/sealed-file.js";
import { log } from "../../ops/log.js";
import { errorMessage } from "../../util/errors.js";
import { SignInNeeded } from "../../util/failures.js";
import { recordOrEmpty, stringField, tryParseJson } from "../../util/json.js";

/**
 * Sign in with OpenRouter, its flow for any app: https://openrouter.ai/docs/guides/overview/auth/oauth
 *
 * PKCE, with no app to register. Without a callback address the last page shows a code to paste,
 * which works from a phone and from a machine without a browser. The result is an ordinary API key,
 * made for this installation and paid from the account's credits.
 */
const AUTHORIZE_URL = "https://openrouter.ai/auth";
export const OPENROUTER_API = "https://openrouter.ai/api/v1";
export const OPENROUTER_KEYS_PAGE = "https://openrouter.ai/settings/keys";
const REQUEST_MS = 30_000;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
/** The sealed file of the sign-in, and the key to it. */
export type OpenRouterStore = SecretStore & Pick<Config, "openrouterAuthPath">;
type KeySource = OpenRouterStore & Pick<Config, "openrouterApiKey">;

const fileSchema = z.object({ key: z.string().min(1) });

/** `status` follows HTTP, so a failure to reach OpenRouter counts as an outage. */
export class OpenRouterError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "OpenRouterError";
    this.status = status;
  }
}

function storedKey(store: OpenRouterStore): string | undefined {
  try {
    const parsed = fileSchema.safeParse(readSealedFile(store, store.openrouterAuthPath));
    return parsed.success ? parsed.data.key : undefined;
  } catch (error) {
    log.warn("model.sign_in_unreadable", { provider: "openrouter", error: errorMessage(error) });
    return undefined;
  }
}

export const openRouterSignedIn = (config: KeySource): boolean => storedKey(config) !== undefined;

/** OPENROUTER_API_KEY, else the key of the sign-in. Read for each call, so a new sign-in needs no restart. */
export function openRouterKey(config: KeySource): string {
  const key = config.openrouterApiKey || storedKey(config);
  if (!key) {
    throw new SignInNeeded(
      "not signed in to OpenRouter. Sign in on the Models screen or with `nightporter openrouter login`, or set OPENROUTER_API_KEY",
    );
  }
  return key;
}

async function request(fetcher: Fetcher, url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(REQUEST_MS) });
  } catch (error) {
    throw new OpenRouterError("could not reach openrouter.ai", 503, error);
  }
}

export type OpenRouterAttempt = {
  /** For the operator's browser. */
  url: string;
  /** Trades the code from OpenRouter's last page for a key, and stores it. */
  finish: (code: string) => Promise<void>;
};

export function startOpenRouterSignIn(store: OpenRouterStore, fetcher: Fetcher = fetch): OpenRouterAttempt {
  const verifier = randomBytes(48).toString("base64url");
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    key_label: "Nightporter",
  }).toString();
  return {
    url: url.toString(),
    async finish(code) {
      const response = await request(fetcher, `${OPENROUTER_API}/auth/keys`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: "S256" }),
      });
      const key = stringField(recordOrEmpty(tryParseJson(await response.text().catch(() => ""))), "key");
      if (!response.ok || !key) {
        const refused = response.status === 400 || response.status === 403;
        throw new OpenRouterError(
          refused
            ? "OpenRouter did not accept that code. It works once, for 10 minutes; start the sign-in again"
            : `OpenRouter did not complete the sign-in (HTTP ${response.status})`,
          response.status,
        );
      }
      writeSealedFile(store, store.openrouterAuthPath, { key });
    },
  };
}

/** Forgets the key. OpenRouter has no call that lets a key delete itself, so the operator does that there. */
export function openRouterSignOut(store: Pick<Config, "openrouterAuthPath">): void {
  rmSync(store.openrouterAuthPath, { force: true });
}

async function read(config: KeySource, route: string, fetcher: Fetcher): Promise<Record<string, unknown>> {
  const response = await request(fetcher, `${OPENROUTER_API}/${route}`, {
    headers: { authorization: `Bearer ${openRouterKey(config)}` },
  });
  const body = recordOrEmpty(tryParseJson(await response.text().catch(() => "")));
  if (response.ok) return body;
  const rejected = response.status === 401 || response.status === 403;
  throw new OpenRouterError(
    rejected ? `OpenRouter rejected the key (HTTP ${response.status})` : `OpenRouter answered HTTP ${response.status}`,
    response.status,
  );
}

/** Proves the key, which the model list does not. */
export async function checkOpenRouterKey(config: KeySource, fetcher: Fetcher = fetch): Promise<void> {
  await read(config, "key", fetcher);
}

/** The models that can call tools, which the agent needs. */
export async function openRouterModels(
  config: KeySource,
  fetcher: Fetcher = fetch,
): Promise<{ id: string; name: string }[]> {
  const { data } = await read(config, "models?supported_parameters=tools", fetcher);
  const items: unknown[] = Array.isArray(data) ? data : [];
  return items.flatMap((item) => {
    const model = recordOrEmpty(item);
    const id = stringField(model, "id");
    return id ? [{ id, name: stringField(model, "name") ?? id }] : [];
  });
}
