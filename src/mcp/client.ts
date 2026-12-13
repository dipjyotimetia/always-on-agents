import { randomUUID } from "node:crypto";
import {
  encodeHeaderValue,
  MCP_PROTOCOL_VERSION,
  requestMeta,
} from "./protocol.js";

export class McpProtocolError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly data?: unknown,
    readonly wwwAuthenticate = "",
  ) {
    super(message);
  }
}

type JsonRpc = {
  id?: string | number | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string; data?: unknown };
};

export type McpExchange = {
  status: number;
  wwwAuthenticate: string;
  message: JsonRpc | null;
};

const RESPONSE_LIMIT = 2_000_000;

export async function mcpExchange(opts: {
  url: string;
  method: string;
  params: Record<string, unknown>;
  capabilities: Record<string, unknown>;
  logLevel: string;
  authorization?: string;
  mcpName?: string;
  paramHeaders?: Record<string, string>;
  signal: AbortSignal;
  timeoutMs?: number;
}): Promise<McpExchange> {
  const id = randomUUID();
  const params = {
    ...opts.params,
    _meta: requestMeta(opts.capabilities, opts.logLevel),
  };
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: opts.method,
    params,
  });
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
    "Mcp-Method": opts.method,
  };
  if (opts.authorization) headers.authorization = opts.authorization;
  if (opts.mcpName) headers["Mcp-Name"] = encodeHeaderValue(opts.mcpName);
  for (const [name, value] of Object.entries(opts.paramHeaders ?? {})) {
    headers[`Mcp-Param-${name}`] = value;
  }

  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 20_000);
  const signal = AbortSignal.any([opts.signal, timeout]);
  let response: Response;
  try {
    response = await fetch(opts.url, {
      method: "POST",
      headers,
      body,
      redirect: "error",
      signal,
      cache: "no-store",
    });
  } catch (error) {
    if (opts.signal.aborted) throw error;
    if (timeout.aborted) throw new McpProtocolError("MCP request timed out", 504);
    const message = error instanceof Error ? error.message : "MCP request failed";
    if (/redirect/i.test(message)) throw new McpProtocolError("MCP server returned a redirect", 502);
    throw new McpProtocolError(message.slice(0, 300), 502);
  }

  const wwwAuthenticate = response.headers.get("www-authenticate") ?? "";
  if (response.status >= 300 && response.status < 400) {
    throw new McpProtocolError("MCP server returned a redirect", response.status, undefined, undefined, wwwAuthenticate);
  }
  const text = await readLimited(response, RESPONSE_LIMIT);
  const contentType = response.headers.get("content-type") ?? "";
  let message: JsonRpc | null = null;
  try {
    message = text.trim() ? parseRpc(text, contentType, id) : null;
  } catch (error) {
    if (response.status === 401) {
      throw new McpProtocolError("MCP server rejected the credentials", 401, undefined, undefined, wwwAuthenticate);
    }
    const detail = error instanceof Error ? error.message : "MCP response was not JSON";
    throw new McpProtocolError(detail.slice(0, 300), response.status || 502, undefined, undefined, wwwAuthenticate);
  }
  if (message?.error) {
    const code = message.error.code;
    const supported = supportedVersions(message.error.data);
    const detail = code === -32022
      ? `MCP server does not support protocol ${MCP_PROTOCOL_VERSION}${supported ? `. Supported: ${supported}` : ""}`
      : response.status === 403 && wwwAuthenticate.includes("insufficient_scope")
        ? insufficientScope(wwwAuthenticate)
        : code === -32601
          ? "MCP server does not implement this method"
          : (message.error.message || "MCP request failed").slice(0, 300);
    throw new McpProtocolError(detail, response.status, code, message.error.data, wwwAuthenticate);
  }
  if (response.status === 401) {
    throw new McpProtocolError("MCP server rejected the credentials", 401, undefined, undefined, wwwAuthenticate);
  }
  if (response.status >= 400) {
    throw new McpProtocolError(`MCP server returned HTTP ${response.status}`, response.status, undefined, undefined, wwwAuthenticate);
  }
  return { status: response.status, wwwAuthenticate, message };
}

export async function mcpCall(opts: Parameters<typeof mcpExchange>[0]): Promise<Record<string, unknown>> {
  const exchange = await mcpExchange(opts);
  const result = exchange.message?.result;
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new McpProtocolError("MCP response did not include a result", exchange.status);
  }
  if (!("resultType" in result)) result.resultType = "complete";
  return result;
}

export function safeMcpMessage(error: unknown): string {
  if (error instanceof McpProtocolError) return error.message;
  if (error instanceof Error && error.name === "AbortError") return "MCP request was cancelled";
  if (error instanceof Error) return error.message.slice(0, 300);
  return "MCP request failed";
}

function supportedVersions(data: unknown): string {
  if (!data || typeof data !== "object" || Array.isArray(data)) return "";
  const supported = (data as { supported?: unknown }).supported;
  if (!Array.isArray(supported)) return "";
  return supported.filter((item): item is string => typeof item === "string").slice(0, 8).join(", ");
}

function insufficientScope(header: string): string {
  const match = /(?:^|,\s*)scope="([^"]*)"/i.exec(header) ?? /(?:^|[\s,])scope=([^\s,]+)/i.exec(header);
  const scope = match?.[1]?.slice(0, 200);
  return scope ? `insufficient_scope: ${scope}` : "insufficient_scope";
}

async function readLimited(response: Response, max: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const step = await reader.read();
      if (step.done) break;
      size += step.value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new McpProtocolError("MCP response is too large", response.status);
      }
      chunks.push(step.value);
    }
  } finally {
    reader.releaseLock();
  }
  const buffer = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(buffer);
}

function parseRpc(text: string, contentType: string, id: string): JsonRpc | null {
  if (!text.trim()) return null;
  const messages = contentType.includes("text/event-stream")
    ? parseSse(text)
    : [JSON.parse(text) as unknown];
  let found: JsonRpc | null = null;
  for (const message of messages) {
    if (!message || typeof message !== "object" || Array.isArray(message)) continue;
    const rpc = message as JsonRpc;
    if (rpc.id !== undefined && String(rpc.id) !== id) continue;
    if (rpc.result || rpc.error) found = rpc;
  }
  return found;
}

function parseSse(text: string): unknown[] {
  const messages: unknown[] = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data || data === "[DONE]") continue;
    messages.push(JSON.parse(data) as unknown);
  }
  return messages;
}
