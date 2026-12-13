import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { errorMessage } from "../util/errors.js";

/** Turns one secret reference into its value. */
export type SecretResolver = (ref: string) => Promise<string>;

/** File name for the token under systemd's LoadCredential= (see deploy/always-on-agents.service). */
export const OP_CREDENTIAL_NAME = "op_service_account_token";

/**
 * Read the 1Password service account token once, at startup, and drop it from the
 * process environment so child processes (MCP servers, the browser, sandboxed
 * commands) and ${VAR} expansion in mcp.json can never receive it.
 * A systemd credential (LoadCredential=) is preferred, then a Docker secret file,
 * then the environment variable.
 */
export function takeServiceAccountToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const {
    CREDENTIALS_DIRECTORY: dir,
    OP_SERVICE_ACCOUNT_TOKEN_FILE: secretFile,
    OP_SERVICE_ACCOUNT_TOKEN: envToken,
  } = env;
  let token: string | undefined;
  const file = dir ? path.join(dir, OP_CREDENTIAL_NAME) : undefined;
  if (file && existsSync(file)) token = readFileSync(file, "utf8").trim();
  // Docker and Compose secrets: OP_SERVICE_ACCOUNT_TOKEN_FILE=/run/secrets/op_service_account_token
  if (!token && secretFile && existsSync(secretFile)) token = readFileSync(secretFile, "utf8").trim();
  token ||= envToken?.trim();
  for (const key of ["OP_SERVICE_ACCOUNT_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN_FILE"]) delete env[key];
  return token || undefined;
}

/**
 * Resolve op:// references with the official 1Password SDK and a service account.
 * The SDK talks to 1Password directly; no op CLI, Connect server or desktop app is needed.
 * Give the service account read-only access to one vault that holds only what the
 * agent may use.
 */
export function createOnePasswordResolver(token: string, version = "0.1.0"): SecretResolver {
  type Client = { secrets: { resolve(ref: string): Promise<string> } };
  let client: Promise<Client> | undefined;
  const connect = async (): Promise<Client> => {
    const sdk = await import("@1password/sdk");
    return await sdk.createClient({
      auth: token,
      integrationName: "always-on-agents",
      integrationVersion: version,
    });
  };
  return async (ref) => {
    client ??= connect().catch((error: unknown) => {
      client = undefined;
      throw error;
    });
    try {
      return await (await client).secrets.resolve(ref);
    } catch (error) {
      // SDK errors can quote the reference; never the value. Keep the message short.
      const message = errorMessage(error);
      throw new Error(`1Password could not resolve the secret: ${message.slice(0, 200)}`);
    }
  };
}
