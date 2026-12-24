#!/usr/bin/env bun
/**
 * Checks the website that `bun run build:site` made: every link, anchor, picture and script leads to
 * something in it, every picture has alt text, and no page loads anything from another origin.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const siteDir = resolve(import.meta.dir, "..", "dist", "site");
const problems: string[] = [];

type Reference = { attr: string; value: string; loads: boolean };
type Page = { ids: Set<string>; references: Reference[] };

/** Links are followed only on a click; everything else is loaded with the page. */
function readPage(file: string): Page {
  const page: Page = { ids: new Set(), references: [] };
  const name = relative(siteDir, file);
  new HTMLRewriter()
    .on("*", {
      element(element) {
        const id = element.getAttribute("id");
        if (id !== null) {
          if (page.ids.has(id)) problems.push(`${name}: id="${id}" is there twice`);
          page.ids.add(id);
        }
        const loads = element.tagName !== "a" && element.getAttribute("rel") !== "canonical";
        for (const attr of ["href", "src", "srcset"]) {
          const value = element.getAttribute(attr);
          if (value !== null) page.references.push({ attr, value, loads });
        }
        if (element.tagName === "img" && !element.getAttribute("alt")) {
          problems.push(`${name}: <img src="${element.getAttribute("src")}"> without alt text`);
        }
      },
    })
    .transform(readFileSync(file, "utf8"));
  return page;
}

const pages = new Map<string, Page>();
for (const entry of existsSync(siteDir) ? readdirSync(siteDir, { recursive: true, encoding: "utf8" }) : []) {
  if (entry.endsWith(".html")) pages.set(join(siteDir, entry), readPage(join(siteDir, entry)));
}
if (!pages.has(join(siteDir, "index.html"))) problems.push("dist/site has no index.html: run `bun run build:site`");

/** What is wrong with a reference on the page FILE, or undefined. */
function problemWith(file: string, { value, loads }: Reference): string | undefined {
  if (/^(https?:|mailto:|data:)/.test(value)) {
    return loads && value.startsWith("http") ? "loads from another origin" : undefined;
  }
  if (value.startsWith("/")) return "is root-relative and breaks under the Pages subpath";
  const [path = "", anchor] = value.split("#");
  let target = path === "" ? file : join(dirname(file), decodeURIComponent(path));
  if (relative(siteDir, target).startsWith("..")) return "points outside the site";
  if (existsSync(target) && statSync(target).isDirectory()) target = join(target, "index.html");
  if (!existsSync(target)) return "not found";
  if (anchor && !pages.get(target)?.ids.has(decodeURIComponent(anchor))) return "has no matching id";
  return undefined;
}

// The install commands are text, not links, so the check of links does not see them.
for (const name of ["install.sh", "install.ps1", "setup.sh"]) {
  if (!existsSync(join(siteDir, name))) problems.push(`dist/site has no ${name}, which the install commands download`);
}

let checked = 0;
for (const [file, { references }] of pages) {
  for (const reference of references) {
    const problem = problemWith(file, reference);
    if (problem) problems.push(`${relative(siteDir, file)}: ${reference.attr}="${reference.value}" ${problem}`);
    checked += 1;
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error(`error: ${problem}`);
  process.exit(1);
}
console.log(`site ok: ${checked} links and files checked on ${pages.size} pages`);
