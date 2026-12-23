import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { closeSync, openSync, rmSync, statSync } from "node:fs";
import { z } from "zod";
import type { Config } from "../../core/config.js";
import { makeSecretsDir, readSealedFile, writeSealedFile, type SecretStore } from "../../core/sealed-file.js";
import { errorMessage } from "../../util/errors.js";
import { SignInNeeded } from "../../util/failures.js";
import { isRecord, recordOrEmpty, stringField, tryParseJson } from "../../util/json.js";

/**
 * Sign in with ChatGPT, OpenAI's flow that lets an open-source app you run yourself use your
 * ChatGPT plan: https://developers.openai.com/siwc/token-sharing-open-source
 *
 * An authorization code with PKCE, a loopback redirect and no client secret. The first sign-in
 * registers this installation and gets its own client id, which later sign-ins reuse. The access
 * token lasts an hour. The refresh token is replaced each time it is used, so only one process
 * may refresh at a time: hence the lock beside the file.
 */
const ISSUER = "https://auth.openai.com";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const DISCOVERY_URL = `${ISSUER}/.well-known/openid-configuration`;
export const CHATGPT_API = "https://api.openai.com/v1";
const PLAN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPES = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`;
/** Asks for a new registration. The callback then names the client id that was issued. */
const NEW_CLIENT = "dynamic_agent_client";
const APP_NAME = "Nightporter";
const REQUEST_MS = 30_000;
const REFRESH_EARLY_MS = 5 * 60_000;
/** Longer than any request made under the lock, so only a crashed process loses it. */
const LOCK_STALE_MS = 2 * REQUEST_MS;

export type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

const fileSchema = z.object({
  /** Names this installation to OpenAI. It proves nothing and identifies no person. */
  hostId: z.string().min(1),
  /** Kept after sign-out, so signing in again does not register another app. */
  account: z
    .object({ clientId: z.string().min(1), subject: z.string().min(1), email: z.string().optional() })
    .optional(),
  tokens: z.object({ access: z.string().min(1), refresh: z.string().min(1), expiresAt: z.number() }).optional(),
});
type AuthFile = z.infer<typeof fileSchema>;

/** `status` follows HTTP, so a failure to reach OpenAI counts as an outage and the event waits. */
export class ChatGptAuthError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ChatGptAuthError";
    this.status = status;
  }
}

const signInAgain = (why: string) =>
  new SignInNeeded(`${why}. Sign in on the Models screen or with \`nightporter chatgpt login\``);

/** The sealed file of the sign-in, and the key to it. */
export type ChatGptStore = SecretStore & Pick<Config, "chatgptAuthPath">;

function read(store: ChatGptStore): AuthFile | undefined {
  const file = store.chatgptAuthPath;
  let value: unknown;
  try {
    value = readSealedFile(store, file);
  } catch (error) {
    throw signInAgain(`${errorMessage(error)}. Put the vault key back, or remove the file`);
  }
  if (value === undefined) return undefined;
  const parsed = fileSchema.safeParse(value);
  if (!parsed.success) throw signInAgain(`${file} is damaged; remove it`);
  return parsed.data;
}

const write = (store: ChatGptStore, value: AuthFile): void => writeSealedFile(store, store.chatgptAuthPath, value);

export type ChatGptAccount = { signedIn: boolean; email?: string };

/** What is stored, without asking OpenAI. Undefined before the first sign-in. */
export function chatGptAccount(store: ChatGptStore): ChatGptAccount | undefined {
  const saved = read(store);
  if (!saved?.account) return undefined;
  const { email } = saved.account;
  return { signedIn: saved.tokens !== undefined, ...(email === undefined ? {} : { email }) };
}

/** Run WORK while no other process or call reads and replaces the tokens. */
async function locked<T>(store: ChatGptStore, work: () => Promise<T>): Promise<T> {
  makeSecretsDir(store);
  const lock = `${store.chatgptAuthPath}.lock`;
  const deadline = Date.now() + LOCK_STALE_MS + REQUEST_MS;
  for (;;) {
    try {
      closeSync(openSync(lock, "wx", 0o600));
      break;
    } catch (error) {
      if (!isRecord(error) || error["code"] !== "EEXIST") throw error;
      const since = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
      if (since !== undefined && Date.now() - since > LOCK_STALE_MS) rmSync(lock, { force: true });
      else if (Date.now() > deadline) throw new ChatGptAuthError("another process holds the ChatGPT sign-in", 503);
      else await Bun.sleep(100);
    }
  }
  try {
    return await work();
  } finally {
    rmSync(lock, { force: true });
  }
}

async function request(fetcher: Fetcher, url: string, form?: Record<string, string>): Promise<Response> {
  try {
    return await fetcher(url, {
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_MS),
      ...(form ? { method: "POST", body: new URLSearchParams(form) } : {}),
    });
  } catch (error) {
    throw new ChatGptAuthError(`could not reach ${new URL(url).host}`, 503, error);
  }
}

/** OAuth's `{"error":"code"}`, or OpenAI's `{"error":{"code":"..."}}`. */
function errorCode(body: Record<string, unknown>): string {
  return stringField(body, "error") ?? stringField(recordOrEmpty(body["error"]), "code") ?? "";
}

/** The refresh token is spent, so only a new sign-in helps. */
const ENDED = new Set([
  "invalid_grant",
  "invalid_refresh_token",
  "token_expired",
  "refresh_token_expired",
  "refresh_token_invalidated",
  "refresh_token_reused",
]);

async function tokenRequest(fetcher: Fetcher, form: Record<string, string>) {
  const response = await request(fetcher, TOKEN_URL, { ...form, resource: CHATGPT_API });
  const body = recordOrEmpty(tryParseJson(await response.text().catch(() => "")));
  return { ok: response.ok, status: response.status, body, code: errorCode(body) };
}

function lifetimeMs(body: Record<string, unknown>): number {
  const seconds = body["expires_in"];
  return (typeof seconds === "number" && seconds > 0 ? seconds : 3600) * 1000;
}

/**
 * An access token that is good for the next minutes. REJECTED is one that OpenAI just refused:
 * it is replaced even if it should still work.
 */
export async function chatGptToken(store: ChatGptStore, fetcher: Fetcher = fetch, rejected?: string): Promise<string> {
  const usable = (saved: AuthFile | undefined) => {
    if (!saved?.account || !saved.tokens) throw signInAgain("not signed in with ChatGPT");
    const { account, tokens } = saved;
    const fresh = tokens.access !== rejected && tokens.expiresAt - Date.now() > REFRESH_EARLY_MS;
    return { saved, account, tokens, fresh };
  };
  const now = usable(read(store));
  if (now.fresh) return now.tokens.access;
  return await locked(store, async () => {
    // Another process may have refreshed while this one waited.
    const { saved, account, tokens, fresh } = usable(read(store));
    if (fresh) return tokens.access;
    // It is renewed early, so a renewal that fails for now can be tried again with the next call.
    const stillGood = tokens.access !== rejected && tokens.expiresAt > Date.now();
    const result = await tokenRequest(fetcher, {
      grant_type: "refresh_token",
      client_id: account.clientId,
      refresh_token: tokens.refresh,
    }).catch((error: unknown) => {
      if (stillGood) return undefined;
      throw error;
    });
    if (!result) return tokens.access;
    if (ENDED.has(result.code)) {
      write(store, { hostId: saved.hostId, account });
      throw signInAgain("the ChatGPT sign-in has ended");
    }
    const access = stringField(result.body, "access_token");
    if (!result.ok || !access) {
      if (stillGood) return tokens.access;
      throw new ChatGptAuthError(
        `OpenAI did not renew the ChatGPT sign-in (HTTP ${result.status}${result.code ? ` ${result.code}` : ""})`,
        result.status,
      );
    }
    const next = {
      access,
      refresh: stringField(result.body, "refresh_token") ?? tokens.refresh,
      expiresAt: Date.now() + lifetimeMs(result.body),
    };
    write(store, { ...saved, tokens: next });
    return access;
  });
}

export type SignInAttempt = {
  /** For the operator's browser. */
  url: string;
  /** The account signed in, from the address the browser was sent back to. */
  finish: (callback: URL) => Promise<ChatGptAccount>;
  /** Whether an address answers this attempt: another page on this machine can call the listener too. */
  matches: (callback: URL) => boolean;
};

const base64url = (bytes: number) => randomBytes(bytes).toString("base64url");

/** Start a sign-in. REDIRECTURI must be a listener on 127.0.0.1 that is already up. */
export function startSignIn(
  store: ChatGptStore,
  redirectUri: string,
  opts: { newAccount?: boolean; fetcher?: Fetcher } = {},
): SignInAttempt {
  const fetcher = opts.fetcher ?? fetch;
  let saved = read(store);
  if (!saved) {
    saved = { hostId: `urn:uuid:${randomUUID()}` };
    write(store, saved);
  }
  const { hostId } = saved;
  const known = opts.newAccount ? undefined : saved.account;
  const state = base64url(32);
  const nonce = base64url(32);
  const verifier = base64url(48);
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: known?.clientId ?? NEW_CLIENT,
    ...(known ? {} : { agent_name_hint: APP_NAME }),
    ...(known?.email === undefined ? {} : { login_hint: known.email }),
    ext_agent_host_id: hostId,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    resource: CHATGPT_API,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();

  return {
    url: url.toString(),
    matches: (callback) => callback.searchParams.get("state") === state,
    async finish(callback) {
      const query = callback.searchParams;
      if (query.get("state") !== state) throw new ChatGptAuthError("that address belongs to another sign-in");
      const refused = query.get("error");
      if (refused) {
        throw new ChatGptAuthError(
          refused === "access_denied" ? "the sign-in was declined" : `OpenAI refused the sign-in (${refused})`,
        );
      }
      const code = query.get("code");
      const issued = query.get("client_id") ?? known?.clientId;
      if (!code || !issued || issued === NEW_CLIENT) throw new ChatGptAuthError("OpenAI's answer is incomplete");
      if (known && issued !== known.clientId) throw new ChatGptAuthError("OpenAI answered for another registration");
      const result = await tokenRequest(fetcher, {
        grant_type: "authorization_code",
        client_id: issued,
        code,
        code_verifier: verifier,
        redirect_uri: redirectUri,
      });
      const access = stringField(result.body, "access_token");
      const refresh = stringField(result.body, "refresh_token");
      const idToken = stringField(result.body, "id_token");
      if (!result.ok || !access || !refresh || !idToken) {
        throw new ChatGptAuthError(
          `OpenAI did not complete the sign-in (HTTP ${result.status}${result.code ? ` ${result.code}` : ""})`,
          result.status,
        );
      }
      const { subject, email } = await verifyIdToken(fetcher, idToken, { clientId: issued, nonce });
      if (known && subject !== known.subject) {
        throw new ChatGptAuthError(
          "that is another ChatGPT account; to switch to it, sign out and choose another account (--new-account)",
        );
      }
      const scopes = (stringField(result.body, "scope") ?? query.get("scope") ?? "").split(" ");
      if (!scopes.includes(PLAN_SCOPE)) {
        throw new ChatGptAuthError("you signed in, but did not allow the app to use your ChatGPT plan");
      }
      const account = { clientId: issued, subject, ...(email === undefined ? {} : { email }) };
      const tokens = { access, refresh, expiresAt: Date.now() + lifetimeMs(result.body) };
      await locked(store, () => Promise.resolve(write(store, { hostId, account, tokens })));
      return { signedIn: true, ...(email === undefined ? {} : { email }) };
    },
  };
}

/** Where OpenAI publishes something, read from its discovery document and held to its own host. */
async function discover(fetcher: Fetcher, name: "jwks_uri" | "revocation_endpoint"): Promise<string> {
  const response = await request(fetcher, DISCOVERY_URL);
  const address = stringField(recordOrEmpty(tryParseJson(await response.text())), name);
  if (!response.ok || !address) throw new ChatGptAuthError(`OpenAI's sign-in settings lack ${name}`, response.status);
  if (new URL(address).origin !== ISSUER) throw new ChatGptAuthError(`OpenAI's ${name} is on another host`);
  return address;
}

async function verifyIdToken(
  fetcher: Fetcher,
  token: string,
  expected: { clientId: string; nonce: string },
): Promise<{ subject: string; email: string | undefined }> {
  const [head = "", payload = "", signature = ""] = token.split(".");
  const decode = (part: string) => recordOrEmpty(tryParseJson(Buffer.from(part, "base64url").toString("utf8")));
  const header = decode(head);
  const algorithm = stringField(header, "alg");
  const response = await request(fetcher, await discover(fetcher, "jwks_uri"));
  const { keys } = recordOrEmpty(tryParseJson(await response.text()));
  const known: unknown[] = Array.isArray(keys) ? keys : [];
  const jwk = known.find((item) => isRecord(item) && item["kid"] === header["kid"]);
  const signed = () => {
    if (!isRecord(jwk) || (algorithm !== "RS256" && algorithm !== "ES256")) return false;
    const key = createPublicKey({ key: jwk, format: "jwk" });
    // The key's own type must fit the algorithm that the token names.
    if (key.asymmetricKeyType !== (algorithm === "RS256" ? "rsa" : "ec")) return false;
    return verify(
      "sha256",
      Buffer.from(`${head}.${payload}`),
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(signature, "base64url"),
    );
  };
  if (!signed()) throw new ChatGptAuthError("the signature on OpenAI's identity token is not valid");
  const claims = decode(payload);
  const { aud, exp } = claims;
  const subject = stringField(claims, "sub");
  const forUs = aud === expected.clientId || (Array.isArray(aud) && aud.length === 1 && aud[0] === expected.clientId);
  const current = typeof exp === "number" && exp * 1000 > Date.now() - 60_000;
  if (claims["iss"] !== ISSUER || !forUs || !current || claims["nonce"] !== expected.nonce || !subject) {
    throw new ChatGptAuthError("OpenAI's identity token is not for this sign-in");
  }
  return { subject, email: stringField(claims, "email") };
}

/**
 * Forget the tokens and tell OpenAI to end them. Returns why OpenAI could not be told:
 * the operator then has to disconnect the app in ChatGPT's settings.
 */
export async function chatGptSignOut(store: ChatGptStore, fetcher: Fetcher = fetch): Promise<string | undefined> {
  return await locked(store, async () => {
    const saved = read(store);
    if (!saved?.account || !saved.tokens) return undefined;
    let problem: string | undefined;
    try {
      const response = await request(fetcher, await discover(fetcher, "revocation_endpoint"), {
        token: saved.tokens.refresh,
        token_type_hint: "refresh_token",
        client_id: saved.account.clientId,
      });
      if (!response.ok) problem = `OpenAI answered HTTP ${response.status}`;
    } catch (error) {
      problem = errorMessage(error);
    }
    write(store, { hostId: saved.hostId, account: saved.account });
    return problem;
  });
}

export type ChatGptModel = { id: string; name: string };

/** The models this account's plan offers, in OpenAI's order. */
export async function chatGptModels(store: ChatGptStore, fetcher: Fetcher = fetch): Promise<ChatGptModel[]> {
  const ask = async (token: string) => {
    try {
      return await fetcher(`${CHATGPT_API}/models`, {
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_MS),
      });
    } catch (error) {
      throw new ChatGptAuthError(`could not reach ${new URL(CHATGPT_API).host}`, 503, error);
    }
  };
  const token = await chatGptToken(store, fetcher);
  let response = await ask(token);
  if (response.status === 401) response = await ask(await chatGptToken(store, fetcher, token));
  const { models } = recordOrEmpty(tryParseJson(await response.text().catch(() => "")));
  if (!response.ok || !Array.isArray(models)) {
    throw new ChatGptAuthError(`OpenAI did not list your plan's models (HTTP ${response.status})`, response.status);
  }
  return models.flatMap((item: unknown) => {
    const model = recordOrEmpty(item);
    const id = stringField(model, "slug");
    return id && model["visibility"] === "list" ? [{ id, name: stringField(model, "display_name") ?? id }] : [];
  });
}
