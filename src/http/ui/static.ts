import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "../../core/config.js";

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
  [".woff2", "font/woff2"],
  [".map", "application/json; charset=utf-8"],
]);

const MISSING_BUILD = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>always-on control UI</title></head>
<body><h1>The always-on control UI is not built</h1>
<p>Run <code>bun run build</code> (or <code>bun run build:ui</code>) and restart the service. The control API under <code>/api/</code> works without it.</p>
</body></html>
`;

type Asset = { body: Buffer; type: string };

export type UiHandler = (req: IncomingMessage, res: ServerResponse, url: URL) => boolean;

/**
 * The UI directory: config.uiDir, else dist/ui found from this module, both when
 * running from src (bun run dev) and from the compiled dist/http/ui/static.js.
 */
export function resolveUiDir(config: Pick<Config, "uiDir">): string | undefined {
  if (config.uiDir) return config.uiDir;
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const relative of ["../../../dist/ui", "../../ui"]) {
    const dir = path.resolve(here, relative);
    if (existsSync(path.join(dir, "index.html"))) return dir;
  }
  return undefined;
}

/**
 * Build the handler for one server. Files are read once, here: an asset is
 * found by looking its name up in a map built from the directory listing, never
 * by joining a request path, so nothing outside dist/ui/assets can be served.
 */
export function createUiHandler(config: Pick<Config, "uiDir">): UiHandler {
  const dir = resolveUiDir(config);
  const indexPath = dir ? path.join(dir, "index.html") : undefined;
  const index = indexPath && existsSync(indexPath) ? readFileSync(indexPath) : undefined;
  const assets = new Map<string, Asset>();
  const assetsDir = dir ? path.join(dir, "assets") : undefined;
  if (index && assetsDir && existsSync(assetsDir)) {
    for (const name of readdirSync(assetsDir)) {
      const type = CONTENT_TYPES.get(path.extname(name));
      const full = path.join(assetsDir, name);
      if (type && statSync(full).isFile()) assets.set(name, { body: readFileSync(full), type });
    }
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
      send(res, 404, Buffer.from(JSON.stringify({ error: "not found" })), "application/json", { "cache-control": "no-store" });
      return true;
    }
    send(res, 200, asset.body, asset.type, { "cache-control": "public, max-age=31536000, immutable" });
    return true;
  };
}

function send(res: ServerResponse, status: number, body: Buffer, type: string, extra: Record<string, string>): void {
  res.writeHead(status, {
    ...BASE_HEADERS,
    ...extra,
    "content-type": type,
    "content-length": body.length,
  });
  res.end(body);
}
