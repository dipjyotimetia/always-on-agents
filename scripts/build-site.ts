#!/usr/bin/env bun
/**
 * Builds the project website into dist/site: the page in site/, and every document in docs/ as a page.
 * Install Mermaid first with `(cd site && bun install --frozen-lockfile)`, and check the result with
 * `bun scripts/check-site.ts`. The Pages workflow does all three.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";

const ROOT = resolve(import.meta.dir, "..");
const OUT = join(ROOT, "dist", "site");
const REPOSITORY = "https://github.com/dipjyotimetia/nightporter";
const WEBSITE = "https://dipjyotimetia.github.io/nightporter";
/** What site/ gives to the website as it is. The rest of it is for the build. */
const COPIED = ["index.html", "styles.css", "docs.css", "script.js", "assets"];
/** Scripts from scripts/ at the root of the website, which gives the install commands a short address. */
const INSTALLERS = ["install.sh", "install.ps1", "setup.sh"];

type Heading = { level: number; id: string; html: string };
type Doc = { source: string; page: string; label: string };
type Group = { title: string; docs: Doc[] };

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const plain = (html: string) => html.replace(/<[^>]+>/g, "");
const attribute = (html: string) => plain(html).replaceAll('"', "&quot;");

/** `docs/setup/x.md` -> `docs/setup/x.html`; the README of the folder is its first page. */
const pageOf = (source: string) => source.replace(/README\.md$/, "index.md").replace(/\.md$/, ".html");

const linkTo = (from: string, to: string) => posix.relative(posix.dirname(from), to);

/** The anchor GitHub gives a heading, so that links work in both places. */
function slug(text: string): string {
  const words = Bun.markdown.render(`# ${text}`, { heading: (value) => value }).trim();
  return words
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/** The groups and order of the sidebar: the lists in docs/README.md. */
function readGroups(): Group[] {
  const groups: Group[] = [];
  for (const line of read("docs/README.md").split("\n")) {
    const title = /^## (.+)$/.exec(line)?.[1];
    if (title) groups.push({ title, docs: [] });
    const item = /^- \[([^\]]+)\]\(([\w/-]+\.md)\)/.exec(line);
    if (!item?.[1] || !item[2]) continue;
    const source = `docs/${item[2]}`;
    groups.at(-1)?.docs.push({ source, page: pageOf(source), label: item[1] });
  }
  return groups;
}

/** Where a link in SOURCE leads on the website: another page, a copied picture, or GitHub. */
function rewrite(source: string, link: string): string {
  if (link === "" || link.startsWith("#") || /^[a-z]+:/i.test(link)) return link;
  const [path = "", anchor] = link.split("#");
  const target = posix.join(posix.dirname(source), path);
  const hash = anchor ? `#${anchor}` : "";
  if (!existsSync(join(ROOT, target))) throw new Error(`${source} links to ${link}, which does not exist`);
  if (target.startsWith("docs/") && target.endsWith(".md")) return linkTo(source, pageOf(target)) + hash;
  if (target.startsWith("docs/assets/")) return link;
  const kind = statSync(join(ROOT, target)).isDirectory() ? "tree" : "blob";
  return `${REPOSITORY}/${kind}/main/${target.replace(/\/$/, "")}${hash}`;
}

/** One document as HTML, with its headings. */
function render(source: string): { html: string; headings: Heading[] } {
  const markdown = read(source);
  const headings: Heading[] = [];
  const used = new Map<string, number>();
  const anchors: string[] = [];
  for (const match of markdown.replace(/^( *)```[\s\S]*?^\1```/gm, "").matchAll(/^#{1,6} +(.+)$/gm)) {
    const base = slug(match[1] ?? "");
    const count = used.get(base) ?? 0;
    used.set(base, count + 1);
    anchors.push(count ? `${base}-${count}` : base);
  }

  const html = Bun.markdown
    .html(markdown, { autolinks: true })
    .replace(/<h([1-6])>([\s\S]*?)<\/h\1>/g, (_, digit: string, inner: string) => {
      const id = anchors[headings.length];
      if (!id) throw new Error(`${source}: no anchor for the heading "${plain(inner)}"`);
      const level = Number(digit);
      headings.push({ level, id, html: inner });
      const anchor = level > 1 ? `<a class="anchor" href="#${id}" aria-label="Link to this section">#</a>` : "";
      return `<h${level} id="${id}">${inner}${anchor}</h${level}>`;
    })
    .replace(/<pre><code class="language-mermaid">([\s\S]*?)<\/code><\/pre>/g, '<pre class="mermaid">$1</pre>')
    .replaceAll("<pre><code", '<pre class="code" tabindex="0"><code')
    .replaceAll("<table>", '<div class="table"><table>')
    .replaceAll("</table>", "</table></div>");
  if (anchors.length !== headings.length) throw new Error(`${source}: a heading was not turned into one`);

  const rewriter = new HTMLRewriter().on("a[href], img[src], source[srcset]", {
    element(element) {
      for (const name of ["href", "src", "srcset"]) {
        const value = element.getAttribute(name);
        if (value !== null) element.setAttribute(name, rewrite(source, value));
      }
    },
  });
  return { html: rewriter.transform(html), headings };
}

function sidebar(groups: readonly Group[], page: string): string {
  return groups
    .map(({ title, docs }) => {
      const items = docs.map(
        (doc) =>
          `<li><a href="${linkTo(page, doc.page)}"${doc.page === page ? ' aria-current="page"' : ""}>${doc.label}</a></li>`,
      );
      return `<h2>${title}</h2>\n<ul>\n${items.join("\n")}\n</ul>`;
    })
    .join("\n");
}

function contents(headings: readonly Heading[]): string {
  const shown = headings.filter(({ level }) => level === 2 || level === 3);
  if (shown.length < 2) return "";
  // A link in a heading would be a link in a link.
  const items = shown.map(({ level, id, html }) => {
    const link = `<a href="#${id}">${html.replace(/<\/?(?:a|code)\b[^>]*>/g, "")}</a>`;
    return level === 2 ? `<li>${link}</li>` : `<li><ul><li>${link}</li></ul></li>`;
  });
  return `<nav class="docs-toc" aria-label="On this page">\n<h2>On this page</h2>\n<ul>\n${items.join("\n")}\n</ul>\n</nav>`;
}

/** The first paragraph, for search engines and link previews. */
function description(html: string): string {
  const text = attribute(/<p>([\s\S]*?)<\/p>/.exec(html)?.[1] ?? "").replace(/\s+/g, " ");
  return text.length > 200 ? `${text.slice(0, 200).replace(/\s\S*$/, "")}…` : text;
}

function buildDocs(): number {
  const groups = readGroups();
  const listed = [
    { source: "docs/README.md", page: "docs/index.html", label: "Documentation" },
    ...groups.flatMap(({ docs }) => docs),
  ];
  const missing = readdirSync(join(ROOT, "docs"), { recursive: true, encoding: "utf8" })
    .map((file) => `docs/${file.replaceAll("\\", "/")}`)
    .filter((file) => file.endsWith(".md") && !listed.some((doc) => doc.source === file));
  if (missing.length > 0) throw new Error(`not listed in docs/README.md: ${missing.join(", ")}`);

  const template = read("site/page.html");
  for (const [index, { source, page }] of listed.entries()) {
    const { html, headings } = render(source);
    const root = `${linkTo(page, ".")}/`;
    const before = listed[index - 1];
    const after = listed[index + 1];
    const parts: Record<string, string> = {
      title: attribute(headings[0]?.html ?? source),
      description: description(html),
      canonical: `${WEBSITE}/${page.replace(/index\.html$/, "")}`,
      root,
      nav: sidebar(groups, page),
      content: html,
      turn: [
        before ? `<a href="${linkTo(page, before.page)}"><span>Previous</span>${before.label}</a>` : "",
        after ? `<a href="${linkTo(page, after.page)}"><span>Next</span>${after.label}</a>` : "",
      ].join("\n"),
      source,
      toc: contents(headings),
      diagrams: html.includes('<pre class="mermaid">')
        ? `<script type="module" src="${root}diagrams/diagrams.js"></script>`
        : "",
    };
    const file = join(OUT, page);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(
      file,
      template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => {
        const part = parts[name];
        if (part === undefined) throw new Error(`site/page.html asks for {{${name}}}`);
        return part;
      }),
    );
  }
  return listed.length;
}

/** Mermaid in small files that a page loads as its diagrams need them. */
async function buildDiagrams(): Promise<void> {
  if (!existsSync(join(ROOT, "site", "node_modules"))) {
    throw new Error("Mermaid is not installed: run `(cd site && bun install --frozen-lockfile)` first");
  }
  await Bun.build({
    entrypoints: [join(ROOT, "site", "diagrams.js")],
    outdir: join(OUT, "diagrams"),
    target: "browser",
    splitting: true,
    minify: true,
  });
}

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
for (const name of COPIED) cpSync(join(ROOT, "site", name), join(OUT, name), { recursive: true });
for (const name of INSTALLERS) cpSync(join(ROOT, "scripts", name), join(OUT, name));
cpSync(join(ROOT, "docs", "assets"), join(OUT, "docs", "assets"), { recursive: true });
const pages = buildDocs();
await buildDiagrams();
console.log(`site built: dist/site, with ${pages} pages of documentation`);
