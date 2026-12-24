import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../../core/config.js";
import { compressAsset, MIN_COMPRESS_BYTES, pickEncoding, type Encoding } from "../compress.js";
import { embeddedUi, type UiBundle } from "./embedded.js";

/**
 * Serves the built control UI (ui/ compiled by Vite into dist/ui). The page has
 * no inline code, so its policy allows scripts and styles from this origin only.
 */
export const UI_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "font-src 'self'",
  "base-uri 'none'",
  "manifest-src 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

/** Sent on every response: no framing (clickjacking), no sniffing, no referrer leaks. */
export const BASE_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
} as const;

const CONTENT_TYPES: ReadonlyMap<string, string> = new Map([
  [".js", "text/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".svg", "image/svg+xml"],
  [".png", "image/png"],
  [".webmanifest", "application/manifest+json"],
  [".woff2", "font/woff2"],
  [".map", "application/json; charset=utf-8"],
]);

const MISSING_BUILD = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nightporter control UI</title></head>
<body><h1>The Nightporter control UI is not built</h1>
<p>Run <code>bun run build</code> (or <code>bun run build:ui</code>) and restart the service. The control API under <code>/api/</code> works without it.</p>
</body></html>
`;

/** Vite puts a hash of the content in every other name, so those files never change. These are asked for again. */
const FIXED_NAME = /^(?:sw\.js|app\.webmanifest|icon-\d+\.png)$/;

type Asset = {
  name: string;
  body: Uint8Array;
  type: string;
  /** Compressed on the first request that asks for it, then kept. */
  packed: Map<Encoding, Promise<Uint8Array>>;
};

export type UiHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

/** Where the served UI came from; reported by doctor. */
export type UiSourceKind = "directory" | "embedded" | "missing";

/** Content type for an asset name, or undefined when it may not be served. */
function assetContentType(name: string): string | undefined {
  return CONTENT_TYPES.get(path.extname(name));
}

/**
 * The UI directory: config.uiDir, else dist/ui found from this module, both when
 * running from src (bun run dev) and from the compiled dist/http/ui/static.js.
 */
function resolveUiDir(config: Pick<Config, "uiDir">): string | undefined {
  if (config.uiDir) return config.uiDir;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const relative of ["../../../dist/ui", "../../ui"]) {
    const dir = path.resolve(here, relative);
    if (existsSync(path.join(dir, "index.html"))) return dir;
  }
  return undefined;
}

/** Read index.html and the servable files of DIR/assets, or undefined without index.html. */
export function readUiDir(dir: string): UiBundle | undefined {
  const indexPath = path.join(dir, "index.html");
  if (!existsSync(indexPath)) return undefined;
  const assets = new Map<string, Uint8Array>();
  const assetsDir = path.join(dir, "assets");
  if (existsSync(assetsDir)) {
    for (const name of readdirSync(assetsDir)) {
      const full = path.join(assetsDir, name);
      if (assetContentType(name) && statSync(full).isFile()) assets.set(name, readFileSync(full));
    }
  }
  return { index: readFileSync(indexPath), assets };
}

/**
 * The UI to serve. An explicit UI_DIR wins (development, Docker and overrides),
 * then files compiled into a standalone executable, then dist/ui on disk.
 */
export function loadUi(config: Pick<Config, "uiDir">): { kind: UiSourceKind; bundle: UiBundle | undefined } {
  if (config.uiDir) {
    const bundle = readUiDir(config.uiDir);
    return { kind: bundle ? "directory" : "missing", bundle };
  }
  const builtIn = embeddedUi();
  if (builtIn) return { kind: "embedded", bundle: builtIn };
  const dir = resolveUiDir(config);
  const bundle = dir ? readUiDir(dir) : undefined;
  return { kind: bundle ? "directory" : "missing", bundle };
}

/**
 * Build the handler for one server. Files are read once, here: an asset is
 * found by looking its name up in a map built from the directory listing (or
 * the embedded bundle), never by joining a request path, so nothing outside
 * the UI assets can be served. Both sources use the same names, types and headers.
 */
export function createUiHandler(
  config: Pick<Config, "uiDir">,
  source: UiBundle | undefined = loadUi(config).bundle,
): UiHandler {
  const index = source?.index;
  const assets = new Map<string, Asset>();
  for (const [name, body] of source?.assets ?? []) {
    const type = assetContentType(name);
    if (type) assets.set(name, { name, body, type, packed: new Map() });
  }

  return (req, res, url) => {
    if (req.method !== "GET") return false;
    const { pathname } = url;
    if (pathname === "/" || pathname === "/ui" || pathname === "/ui/") {
      send(res, 200, index ?? Buffer.from(MISSING_BUILD), "text/html; charset=utf-8", {
        "content-security-policy": UI_CSP,
        "cache-control": "no-store",
      });
      return true;
    }
    if (!pathname.startsWith("/ui/assets/")) return false;
    const asset = assets.get(pathname.slice("/ui/assets/".length));
    if (!asset) {
      send(res, 404, Buffer.from(JSON.stringify({ error: "not found", code: "not_found" })), "application/json", {
        "cache-control": "no-store",
      });
      return true;
    }
    sendAsset(req, res, asset);
    return true;
  };
}

function sendAsset(req: IncomingMessage, res: ServerResponse, asset: Asset): void {
  const headers = {
    "cache-control": FIXED_NAME.test(asset.name) ? "no-cache" : "public, max-age=31536000, immutable",
    vary: "accept-encoding",
    // The worker looks after the whole page, not only the folder it is served from.
    ...(asset.name === "sw.js" ? { "service-worker-allowed": "/" } : {}),
  };
  // Fonts and pictures are compressed already.
  const compressible = !/^font\/|^image\/png$/.test(asset.type) && asset.body.byteLength >= MIN_COMPRESS_BYTES;
  const encoding = compressible ? pickEncoding(req.headers["accept-encoding"], ["br", "gzip"]) : undefined;
  if (!encoding) {
    send(res, 200, asset.body, asset.type, headers);
    return;
  }
  let packed = asset.packed.get(encoding);
  if (!packed) {
    packed = compressAsset(asset.body, encoding);
    asset.packed.set(encoding, packed);
  }
  packed.then(
    (body) => {
      if (!res.destroyed) send(res, 200, body, asset.type, { ...headers, "content-encoding": encoding });
    },
    () => send(res, 200, asset.body, asset.type, headers),
  );
}

function send(
  res: ServerResponse,
  status: number,
  body: Uint8Array,
  type: string,
  extra: Record<string, string>,
): void {
  res.writeHead(status, {
    ...BASE_HEADERS,
    ...extra,
    "content-type": type,
    "content-length": body.byteLength,
  });
  res.end(body);
}
