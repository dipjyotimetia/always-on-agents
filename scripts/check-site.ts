// Checks the static showcase in site/: every local href and src in index.html
// must point at a file that exists, every <img> needs alt text, and the page
// must not load anything from another origin. Run with `bun scripts/check-site.ts`.
import { existsSync, statSync } from "node:fs";
import { dirname, join, normalize, relative, resolve } from "node:path";

const siteDir = resolve(import.meta.dir, "..", "site");
const pages = ["index.html"];
const problems: string[] = [];
let checked = 0;

for (const page of pages) {
  const file = join(siteDir, page);
  if (!existsSync(file)) {
    problems.push(`${page}: missing`);
    continue;
  }
  const html = await Bun.file(file).text();

  for (const match of html.matchAll(/\s(href|src)\s*=\s*"([^"]*)"/g)) {
    const attr = match[1] ?? "";
    const value = match[2] ?? "";
    if (value === "" || value.startsWith("#")) {
      if (value.length > 1 && !html.includes(`id="${value.slice(1)}"`))
        problems.push(`${page}: ${attr}="${value}" has no matching id`);
      continue;
    }
    if (/^(https?:|mailto:|data:)/.test(value)) {
      if (attr === "src" && /^https?:/.test(value)) problems.push(`${page}: src="${value}" loads from another origin`);
      continue;
    }
    if (value.startsWith("/") || value.startsWith("//")) {
      problems.push(`${page}: ${attr}="${value}" is root-relative and breaks under the Pages subpath`);
      continue;
    }
    const path = decodeURIComponent(value.split(/[?#]/)[0] ?? "");
    const target = normalize(join(dirname(file), path));
    if (relative(siteDir, target).startsWith("..")) {
      problems.push(`${page}: ${attr}="${value}" points outside site/`);
      continue;
    }
    const resolved = existsSync(target) && statSync(target).isDirectory() ? join(target, "index.html") : target;
    if (!existsSync(resolved)) problems.push(`${page}: ${attr}="${value}" not found`);
    checked += 1;
  }

  for (const img of html.matchAll(/<img\b[^>]*>/g)) {
    if (!/\salt="[^"]+"/.test(img[0])) problems.push(`${page}: <img> without alt text: ${img[0].slice(0, 80)}`);
  }
  if (/<link[^>]+href="https?:[^"]*"[^>]*rel="stylesheet"|<link[^>]+rel="stylesheet"[^>]*href="https?:/.test(html)) {
    problems.push(`${page}: external stylesheet`);
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`error: ${problem}`);
  process.exit(1);
}
console.log(`site ok: ${checked} local links checked in ${pages.join(", ")}`);
