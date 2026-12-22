import { mkdirSync } from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import { z } from "zod";
import type { Config } from "../core/config.js";
import { globMatch } from "../policy/policy.js";
import { assertPublicUrl } from "./web.js";
import { resolveForWrite } from "./fs.js";
import { errorMessage, UntrustedError } from "../util/errors.js";
import { stringField } from "../util/json.js";

/**
 * Browser control through Playwright. One persistent Chromium profile lives in
 * DATA_DIR/browser-profile (so logins survive restarts and the agent's file
 * tools cannot read its cookies); each session or subagent gets its own tab.
 *
 * Every request the page makes, not only top-level navigations, is checked
 * against the same SSRF rules as web_fetch, and non-web schemes are refused.
 * Downloads are disabled. Page content is untrusted unless the page's host
 * matches BROWSER_TRUSTED_HOSTS.
 */
export const BROWSER_TOOLS = new Set([
  "browser_navigate", "browser_snapshot", "browser_click", "browser_type",
  "browser_press", "browser_screenshot", "browser_back", "browser_close",
]);

/** Longer than most approvals take, so a click waiting for one still finds its page. */
const TAB_IDLE_MS = 30 * 60_000;

type Snapshot = { url: string; title: string; text: string; elements: string[] };

/** What SNAPSHOT_SCRIPT returns from the page. */
const pageSnapshotSchema = z.object({ title: z.string(), text: z.string(), items: z.array(z.string()) });

export class BrowserManager {
  private context: Promise<BrowserContext> | undefined;
  private pages = new Map<string, Page>();
  private lastUsed = new Map<string, number>();
  /** Sessions whose tab was closed for being idle, so their next call can say so. */
  private expired = new Set<string>();
  private closing: Promise<void> | undefined;
  private readonly sweeper: ReturnType<typeof setInterval>;
  private hostChecks = new Map<string, Promise<boolean>>();

  private readonly config: Config;

  constructor(config: Config) {
    this.config = config;
    this.sweeper = setInterval(() => void this.closeIdle(), 60_000);
    this.sweeper.unref();
  }

  /** Close tabs nothing has used for a while, and the browser once no tab is left. */
  async closeIdle(now = Date.now(), idleMs = TAB_IDLE_MS): Promise<number> {
    const idle = [...this.pages.keys()].filter((key) => now - (this.lastUsed.get(key) ?? 0) >= idleMs);
    for (const key of idle) {
      await this.closePage(key);
      this.expired.add(key);
    }
    if (idle.length > 0 && this.pages.size === 0) await this.close();
    return idle.length;
  }

  /** True once after this session's tab was closed for being idle. */
  takeExpired(key: string): boolean {
    return this.expired.delete(key);
  }

  private async launch(): Promise<BrowserContext> {
    const { chromium } = await import("playwright-core");
    const profile = this.config.browserProfileDir;
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const context = await chromium.launchPersistentContext(profile, {
      headless: this.config.browserHeadless,
      acceptDownloads: false,
      // Service workers can fetch without passing through context.route.
      serviceWorkers: "block",
      ...(this.config.browserExecutable ? { executablePath: this.config.browserExecutable } : {}),
      viewport: { width: 1280, height: 900 },
      args: ["--disable-features=DownloadBubble", "--no-default-browser-check"],
    });
    await context.route("**/*", async (route) => {
      const url = route.request().url();
      if (url.startsWith("data:") || url.startsWith("blob:") || url === "about:blank") return route.continue();
      if (await this.allowed(url)) return route.continue();
      return route.abort("blockedbyclient");
    });
    context.on("close", () => {
      this.context = undefined;
      this.pages.clear();
    });
    return context;
  }

  private allowed(raw: string): Promise<boolean> {
    let key: string;
    try {
      const url = new URL(raw);
      key = `${url.protocol}//${url.host}`;
    } catch {
      return Promise.resolve(false);
    }
    let check = this.hostChecks.get(key);
    if (!check) {
      check = assertPublicUrl(new URL(raw), this.config.webFetchAllowPrivate).then(() => true, () => false);
      this.hostChecks.set(key, check);
      // Re-check after a minute so DNS changes are noticed.
      setTimeout(() => this.hostChecks.delete(key), 60_000).unref?.();
    }
    return check;
  }

  async page(key: string): Promise<Page> {
    this.lastUsed.set(key, Date.now());
    // The profile can be open in one browser at a time.
    await this.closing;
    this.context ??= this.launch().catch((error: unknown) => {
      this.context = undefined;
      throw new Error(`browser unavailable: ${errorMessage(error)}. ` +
        "Install Chromium with `bunx playwright-core install chromium` or set BROWSER_EXECUTABLE.");
    });
    const context = await this.context;
    let page = this.pages.get(key);
    if (!page || page.isClosed()) {
      page = await context.newPage();
      page.setDefaultTimeout(30_000);
      this.pages.set(key, page);
    }
    return page;
  }

  /** True when the page's current host is one the operator trusts. */
  trusted(page: Page): boolean {
    try {
      const host = new URL(page.url()).hostname;
      return this.config.browserTrustedHosts.some((pattern) => globMatch(pattern, host));
    } catch {
      return false;
    }
  }

  async closePage(key: string): Promise<void> {
    const page = this.pages.get(key);
    this.pages.delete(key);
    this.lastUsed.delete(key);
    await page?.close().catch(() => undefined);
  }

  async close(): Promise<void> {
    const context = this.context;
    this.context = undefined;
    this.pages.clear();
    this.lastUsed.clear();
    if (context === undefined) return this.closing;
    const done = (async () => {
      await (await context.catch(() => undefined))?.close().catch(() => undefined);
    })();
    this.closing = done;
    await done;
    if (this.closing === done) this.closing = undefined;
  }

  /** Visible text plus numbered interactive elements the agent can click or type into. */
  async snapshot(page: Page, maxChars: number): Promise<Snapshot> {
    const parsed = pageSnapshotSchema.safeParse(await page.evaluate(SNAPSHOT_SCRIPT));
    if (!parsed.success) throw new Error("the page returned an unexpected snapshot");
    const data = parsed.data;
    return {
      url: page.url(),
      title: data.title,
      text: data.text.replace(/\n{3,}/g, "\n\n").slice(0, maxChars),
      elements: data.items,
    };
  }
}

/**
 * Runs in the page (kept as source so the Node build needs no DOM types). Tags
 * visible interactive elements with data-aoa-ref and lists them.
 */
const SNAPSHOT_SCRIPT = `(() => {
  const selector = "a[href], button, input, textarea, select, [role=button], [role=link], [role=textbox], [role=checkbox], [role=tab], [role=menuitem], [contenteditable=true], summary";
  for (const old of document.querySelectorAll("[data-aoa-ref]")) old.removeAttribute("data-aoa-ref");
  const items = [];
  let n = 0;
  for (const el of document.querySelectorAll(selector)) {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    if (rect.width === 0 || rect.height === 0 || style.visibility === "hidden" || style.display === "none") continue;
    n += 1;
    const ref = "e" + n;
    el.setAttribute("data-aoa-ref", ref);
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") || (tag === "a" ? "link" : tag === "input" ? "input[" + el.type + "]" : tag);
    const label = (el.getAttribute("aria-label") || el.innerText || el.value || el.getAttribute("placeholder") ||
      el.getAttribute("name") || "").replace(/\\s+/g, " ").trim().slice(0, 80);
    const href = tag === "a" ? " -> " + el.href : "";
    items.push("[" + ref + "] " + role + " " + JSON.stringify(label) + href);
    if (items.length >= 300) break;
  }
  return { title: document.title, text: document.body ? document.body.innerText : "", items };
})()`;

export function formatSnapshot(snapshot: Snapshot): string {
  return [
    `URL: ${snapshot.url}`,
    `Title: ${snapshot.title}`,
    "",
    snapshot.text,
    "",
    "Interactive elements (use the ref with browser_click or browser_type):",
    ...snapshot.elements,
  ].join("\n");
}

/**
 * Run one browser action. Returns the tool output and whether the content came
 * from an untrusted page.
 */
export async function runBrowserTool(
  config: Config,
  browser: BrowserManager,
  key: string,
  name: string,
  args: Record<string, unknown>,
): Promise<{ content: string; untrusted: boolean }> {
  if (name === "browser_close") {
    await browser.closePage(key);
    return { content: "closed the tab", untrusted: false };
  }
  // Check the target before starting Chromium, so a refused URL costs nothing.
  const target = name === "browser_navigate" ? new URL(stringField(args, "url") ?? "") : undefined;
  if (target) {
    if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("only http and https URLs");
    await assertPublicUrl(target, config.webFetchAllowPrivate);
  }
  if (browser.takeExpired(key) && !target) {
    throw new Error("this session's tab was closed after 30 minutes without use; open the page again with browser_navigate");
  }
  const page = await browser.page(key);
  try {
    return await actOnPage(config, browser, page, name, args, target);
  } catch (error) {
    // Playwright quotes the page's own markup in its errors.
    if (page.isClosed() || page.url() === "about:blank" || browser.trusted(page)) throw error;
    throw new UntrustedError(errorMessage(error));
  }
}

async function actOnPage(
  config: Config, browser: BrowserManager, page: Page, name: string, args: Record<string, unknown>, target: URL | undefined,
): Promise<{ content: string; untrusted: boolean }> {
  const str = (field: string) => stringField(args, field) ?? "";
  const { submit, full_page: fullPage } = args;
  const ref = (value: string) => {
    if (!/^e\d{1,4}$/.test(value)) throw new Error("ref must look like e12, from browser_snapshot");
    return page.locator(`[data-aoa-ref="${value}"]`).first();
  };
  const maxChars = Math.min(config.maxToolOutputBytes, 30_000);
  switch (name) {
    case "browser_navigate":
      if (!target) throw new Error("browser_navigate needs a url");
      await page.goto(target.href, { waitUntil: "domcontentloaded" });
      break;
    case "browser_click":
      await ref(str("ref")).click();
      await page.waitForLoadState("domcontentloaded").catch(() => undefined);
      break;
    case "browser_type": {
      const target = ref(str("ref"));
      await target.fill(str("text"));
      if (submit === true) await target.press("Enter");
      await page.waitForLoadState("domcontentloaded").catch(() => undefined);
      break;
    }
    case "browser_press":
      if (!/^[A-Za-z0-9+]{1,30}$/.test(str("key"))) throw new Error("key must be a key name such as Enter or Control+L");
      await page.keyboard.press(str("key"));
      break;
    case "browser_back":
      await page.goBack({ waitUntil: "domcontentloaded" });
      break;
    case "browser_screenshot": {
      mkdirSync(path.join(config.workspaceDir, "screenshots"), { recursive: true });
      // Resolved like write_file, so a planted symlink cannot send the PNG outside the workspace.
      const file = resolveForWrite(config, path.join("screenshots", `${new Date().toISOString().replace(/[:.]/g, "-")}.png`));
      await page.screenshot({ path: file, fullPage: fullPage === true });
      return { content: `saved screenshot to ${file} (${page.url()})`, untrusted: false };
    }
    case "browser_snapshot":
      break;
    default:
      throw new Error(`not a browser tool: ${name}`);
  }
  // Redirects and script navigations can land somewhere the request filter did not see.
  const landed = page.url();
  if (landed !== "about:blank") {
    try {
      await assertPublicUrl(new URL(landed), config.webFetchAllowPrivate);
    } catch (error) {
      await page.goto("about:blank").catch(() => undefined);
      throw error;
    }
  }
  const untrusted = !browser.trusted(page);
  return { content: formatSnapshot(await browser.snapshot(page, maxChars)), untrusted };
}
