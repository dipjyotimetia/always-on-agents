import type { ServerResponse } from "node:http";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

/** Below this a compressed body saves nothing worth the work. */
export const MIN_COMPRESS_BYTES = 1024;

export type Encoding = "br" | "gzip";

/** The best encoding of `offered` that the request accepts, in the order given. */
export function pickEncoding(
  accept: string | string[] | undefined,
  offered: readonly Encoding[],
): Encoding | undefined {
  const accepted = new Set<string>();
  for (const part of String(accept ?? "")
    .toLowerCase()
    .split(",")) {
    const [name = "", ...params] = part.split(";").map((piece) => piece.trim());
    if (!params.some((param) => /^q=0(\.0*)?$/.test(param))) accepted.add(name);
  }
  return offered.find((encoding) => accepted.has(encoding));
}

/** For files that are sent many times: worth a slow, tight pass. */
export function compressAsset(body: Uint8Array, encoding: Encoding): Promise<Uint8Array> {
  return encoding === "br"
    ? brotliAsync(body, {
        params: { [constants.BROTLI_PARAM_QUALITY]: 9, [constants.BROTLI_PARAM_SIZE_HINT]: body.byteLength },
      })
    : gzipAsync(body, { level: 9 });
}

/**
 * End a response, gzipped when the client accepts it and the body is large enough.
 * Compression runs off the main thread, so a long transcript does not hold up the worker.
 */
export function endCompressed(
  res: ServerResponse,
  status: number,
  headers: Record<string, string>,
  body: Uint8Array,
): void {
  const base = { ...headers, vary: "accept-encoding" };
  const plain = () => {
    res.writeHead(status, { ...base, "content-length": body.byteLength });
    res.end(body);
  };
  if (body.byteLength < MIN_COMPRESS_BYTES || !pickEncoding(res.req.headers["accept-encoding"], ["gzip"])) {
    plain();
    return;
  }
  gzipAsync(body, { level: 5 }).then((packed) => {
    if (res.destroyed || res.headersSent) return;
    res.writeHead(status, { ...base, "content-encoding": "gzip", "content-length": packed.byteLength });
    res.end(packed);
  }, plain);
}
