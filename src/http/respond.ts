import type { IncomingMessage, ServerResponse } from "node:http";
import { isRecord, parseJson, stringField } from "../util/json.js";
import { endCompressed } from "./compress.js";
import { HttpError } from "./errors.js";
import { BASE_HEADERS } from "./ui/static.js";
import type { ErrorCode } from "./ui/types.js";

export async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    if (!Buffer.isBuffer(chunk)) throw new HttpError(400, "unreadable body");
    const buf: Buffer = chunk;
    size += buf.length;
    if (size > maxBytes) throw new HttpError(413, "body too large");
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export function parseBody(raw: Buffer): Record<string, unknown> {
  const parsed = raw.length ? parseJson(raw.toString("utf8")) : {};
  if (!isRecord(parsed)) {
    throw new SyntaxError("expected a JSON object");
  }
  return parsed;
}

const ERROR_CODES: Record<number, ErrorCode> = {
  400: "invalid_request",
  401: "unauthorized",
  403: "forbidden",
  404: "not_found",
  409: "conflict",
  413: "payload_too_large",
  415: "unsupported_media_type",
  429: "rate_limited",
  500: "internal",
  502: "bad_gateway",
};

/** Every error body is { error, code }: the message for people, the code for clients. */
function withErrorCode(status: number, body: unknown): unknown {
  if (!isRecord(body) || stringField(body, "error") === undefined || "code" in body) return body;
  return { ...body, code: ERROR_CODES[status] ?? "error" };
}

export function json(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = JSON.stringify(status >= 400 ? withErrorCode(status, body) : body);
  endCompressed(
    res,
    status,
    {
      ...BASE_HEADERS,
      "content-type": "application/json",
      "cache-control": "no-store",
    },
    Buffer.from(payload),
  );
}

/** How a handler answers. */
export type Reply = (status: number, body: unknown) => void;
