import type { StoredOAuthTokens } from "@modelcontextprotocol/client";
import type { Db } from "../core/db.js";
import { isRecord } from "../util/json.js";
import {
  loadMcpRuntime,
  readPersistedAuth,
  sameSignIn,
  saveMcpToken,
  writePersistedAuth,
  type PersistedAuth,
  type RuntimeMcpServer,
} from "./store.js";

/** What a sign-in leaves behind, read and written for the settings it was made with. */

/** The service was down or unreachable: the sign-in itself still holds. */
export const RENEW_LATER =
  "The sign-in service did not renew the access just now. It is asked again with the next run. If this goes on, sign in again in the control UI";

/** False once the operator has removed the server, or changed what it signs in to. */
export function current(db: Db, server: RuntimeMcpServer): boolean {
  const now = loadMcpRuntime(db, server.id);
  return now !== null && sameSignIn(now, server);
}

/** Keeps sign-in state for the settings it was made with: a call still under way must not leave the old address's tokens to the new one. */
export function persist(db: Db, server: RuntimeMcpServer, patch: PersistedAuth): boolean {
  if (!current(db, server)) return false;
  writePersistedAuth(db, server.id, patch);
  return true;
}

export function readTokens(db: Db, serverId: string): StoredOAuthTokens | undefined {
  const { tokens } = readPersistedAuth(db, serverId);
  return isStoredTokens(tokens) ? tokens : undefined;
}

/** Stored token JSON is usable only with the two fields every token response has. */
function isStoredTokens(value: unknown): value is StoredOAuthTokens {
  if (!isRecord(value)) return false;
  const { access_token: accessToken, token_type: tokenType } = value;
  return typeof accessToken === "string" && accessToken !== "" && typeof tokenType === "string";
}

export function rememberTokens(db: Db, server: RuntimeMcpServer, tokens: StoredOAuthTokens): void {
  if (!persist(db, server, { tokens })) return;
  const access = tokens.access_token;
  if (typeof access !== "string" || !access) return;
  // Not a date when the server gives none, or a number past any date for "never".
  const expires = new Date(Date.now() + Number(tokens.expires_in) * 1000);
  saveMcpToken(db, server.id, {
    accessToken: access,
    ...(typeof tokens.refresh_token === "string" ? { refreshToken: tokens.refresh_token } : {}),
    ...(Number.isNaN(expires.getTime()) ? {} : { expiresAt: expires.toISOString() }),
    scope: typeof tokens.scope === "string" ? tokens.scope : "",
    issuer: typeof tokens.issuer === "string" ? tokens.issuer : "",
  });
}
