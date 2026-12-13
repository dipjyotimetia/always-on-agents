import type { Config } from "../core/config.js";
import { formatCommandResult, resolveSandbox, runCommand } from "../tools/sandbox.js";
import type { SecretBroker, SecretUse } from "./broker.js";

export type SecretUseResult = { content: string; untrusted: boolean; status?: number };

/**
 * Carry out a use the catalog allows and, where needed, the operator approved.
 * The value goes into a request header or one command's environment, and every
 * byte that comes back is redacted before the caller sees it.
 */
export async function performSecretUse(opts: {
  config: Config;
  broker: SecretBroker;
  use: SecretUse;
  signal: AbortSignal;
  idempotencyKey?: string;
}): Promise<SecretUseResult> {
  const { broker, use, config } = opts;
  const problem = broker.check(use);
  if (problem) throw new Error(problem);
  const spec = broker.spec(use.secret);
  if (!spec) throw new Error(`unknown secret: ${use.secret}`);
  if (use.kind === "command" && resolveSandbox(config) !== "bwrap") {
    throw new Error("run_with_secret needs the bubblewrap sandbox");
  }
  const value = await broker.value(use.secret);
  if (use.kind === "http") {
    const http = spec.http;
    if (!http) throw new Error(`secret ${spec.name} cannot be used for HTTP requests`);
    const headers: Record<string, string> = {
      [http.header]: http.scheme ? `${http.scheme} ${value}` : value,
    };
    if (use.body !== undefined) headers["content-type"] = "application/json";
    if (opts.idempotencyKey) headers["idempotency-key"] = opts.idempotencyKey;
    const res = await fetch(use.url, {
      method: use.method,
      redirect: "error",
      signal: AbortSignal.any([opts.signal, AbortSignal.timeout(60_000)]),
      headers,
      ...(use.body !== undefined ? { body: use.body } : {}),
    });
    if (!http.returnBody) {
      await res.body?.cancel();
      if (!res.ok) throw new Error(`the service returned HTTP ${res.status}`);
      return { content: `HTTP ${res.status}`, untrusted: false, status: res.status };
    }
    const body = await readLimited(res, config.webFetchMaxBytes);
    return {
      content: broker.redact(`HTTP ${res.status}\n${body}`),
      untrusted: !spec.trustOutput,
      status: res.status,
    };
  }
  const command = spec.command;
  if (!command) throw new Error(`secret ${spec.name} cannot be used in commands`);
  const result = await runCommand(config, {
    command: use.command,
    ...(use.cwd ? { cwd: use.cwd } : {}),
    env: { [command.env]: value },
    network: command.network,
    requireSandbox: true,
    signal: opts.signal,
  });
  return {
    content: broker.redact(formatCommandResult(result)),
    untrusted: command.network && !spec.trustOutput,
  };
}

async function readLimited(res: Response, limit: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (size >= limit) {
      await reader.cancel();
      break;
    }
  }
  const text = new TextDecoder().decode(Buffer.concat(chunks).subarray(0, limit));
  return size >= limit ? `${text}\n[truncated]` : text;
}
