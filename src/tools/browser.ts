import { mkdirSync } from "node:fs";
import path from "node:path";
import type { BrowserContext, ElementHandle, Locator, Page } from "playwright-core";
import type { Config } from "../core/config.js";
import { globMatch } from "../policy/policy.js";
import { startEgressProxy } from "./egress.js";
import { assertPublicUrl, textWindow } from "./web.js";
import { describeElement, readSnapshot, REF } from "./page-snapshot.js";
import { lockWorkspace, writeWorkspaceFile } from "./fs.js";
import { errorMessage, UntrustedError } from "../util/errors.js";
import { numberField, stringField } from "../util/json.js";

/**
 * Browser control through Playwright. One persistent Chromium profile lives in
 * DATA_DIR/browser-profile (so logins survive restarts and the agent's file
 * tools cannot read its cookies); each session or subagent gets its own tabs.
 *
 * Chromium reaches the network only through egress.ts, which holds every
 * connection to the same address rules as web_fetch. Downloads are disabled.
 * Page content is untrusted unless the page and every frame in it are on a host
 * that matches BROWSER_TRUSTED_HOSTS.
 */
export const BROWSER_TOOLS = new Set([
  "browser_navigate",
  "browser_snapshot",
  "browser_click",
  "browser_type",
  "browser_select",
  "browser_press",
  "browser_hover",
  "browser_scroll",
  "browser_wait",
  "browser_tabs",
  "browser_screenshot",
  "browser_back",
  "browser_handover",
  "browser_close",
]);

/** Tools that act on what the page shows, so an approval must name the page and the element. */
const PAGE_ACTIONS = new Set(["browser_click", "browser_type", "browser_select", "browser_press", "browser_hover"]);

/** Longer than most approvals take, so a click waiting for one still finds its page. */
const TAB_IDLE_MS = 30 * 60_000;
/** A page can open windows without end; past this many, new ones are closed. */
const MAX_TABS = 8;
const MAX_WAIT_SECONDS = 30;
const VIEWPORT = { width: 1280, height: 900 };
/** The agent gets a tab back when the operator has done nothing in it for this long. */
const HOLD_IDLE_MS = 10 * 60_000;
/** The tab the operator opens from the control UI, for example to sign in somewhere. */
export const OPERATOR_TAB = "ui:browser";

type Tabs = {
  pages: Page[];
  active: Page;
  /** Dialogs the page opened since the last snapshot. */
  notes: string[];
  /** Answer the next confirm or prompt with OK. */
  acceptDialogs: boolean;
  /** Set while the operator has taken over: when they last did something, and their screen's size. */
  held?: { at: number; viewport: Viewport };
};

export type Viewport = { width: number; height: number };

/** What a page action is aimed at, stored with an approval and checked again when it runs. */
export type BrowserTarget = { page: string; element?: string };

/** Playwright draws a box around its advice, and that advice names another command than ours when the browser is missing. */
function plainLaunchError(message: string): string {
  return message
    .replace(/[╔╗╚╝═║]+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ Looks like Playwright was just installed.*/, "")
    .trim();
}

export class BrowserManager {
  private context: Promise<BrowserContext> | undefined;
  private readonly sessions = new Map<string, Tabs>();
  private readonly lastUsed = new Map<string, number>();
  /** Sessions whose tabs were closed for being idle, so their next call can say so. */
  private readonly expired = new Set<string>();
  private closing: Promise<void> | undefined;
  private readonly sweeper: ReturnType<typeof setInterval>;

  private readonly config: Config;

  /** Tabs with work waiting in them are not idle. */
  private readonly keepOpen: (key: string) => boolean;

  constructor(config: Config, opts: { keepOpen?: (key: string) => boolean } = {}) {
    this.config = config;
    this.keepOpen = opts.keepOpen ?? (() => false);
    this.sweeper = setInterval(() => void this.closeIdle(), 60_000);
    this.sweeper.unref();
  }

  /** Close tabs nothing has used for a while, and the browser once no tab is left. */
  async closeIdle(now = Date.now(), idleMs = TAB_IDLE_MS): Promise<number> {
    const idle = [...this.sessions.keys()].filter(
      (key) => now - (this.lastUsed.get(key) ?? 0) >= idleMs && !this.keepOpen(key),
    );
    for (const key of idle) {
      await this.closePage(key);
      this.expired.add(key);
    }
    if (idle.length > 0 && this.sessions.size === 0) await this.close();
    return idle.length;
  }

  /** True once after this session's tabs were closed for being idle. */
  takeExpired(key: string): boolean {
    return this.expired.delete(key);
  }

  private async launch(): Promise<BrowserContext> {
    const { chromium } = await import("playwright-core");
    const profile = this.config.browserProfileDir;
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const proxy = await startEgressProxy(this.config.webFetchAllowPrivate);
    try {
      const context = await chromium.launchPersistentContext(profile, {
        headless: this.config.browserHeadless,
        acceptDownloads: false,
        serviceWorkers: "block",
        // Chromium skips a proxy for loopback addresses unless told otherwise.
        proxy: { server: proxy.server, username: proxy.username, password: proxy.password, bypass: "<-loopback>" },
        ...(this.config.browserExecutable ? { executablePath: this.config.browserExecutable } : {}),
        viewport: VIEWPORT,
        args: [
          // No --disable-features here: Chromium keeps only the last one, and Playwright's own
          // stops Chromium from refusing plain http pages (HTTPS-First mode).
          "--no-default-browser-check",
          // WebRTC would otherwise open UDP connections beside the proxy.
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        ],
      });
      context.on("close", () => {
        this.context = undefined;
        this.sessions.clear();
        void proxy.close();
      });
      return context;
    } catch (error) {
      await proxy.close();
      throw error;
    }
  }

  /** This session's open tabs, if it has any. */
  tabs(key: string): Tabs | undefined {
    const tabs = this.sessions.get(key);
    if (tabs) this.lastUsed.set(key, Date.now());
    return tabs;
  }

  /** This session's tabs, with an empty one opened when there is none. */
  async open(key: string): Promise<Tabs> {
    this.lastUsed.set(key, Date.now());
    // The profile can be open in one browser at a time.
    await this.closing;
    this.context ??= this.launch().catch((error: unknown) => {
      this.context = undefined;
      throw new Error(
        `browser unavailable: ${plainLaunchError(errorMessage(error))}. ` +
          "Install Chromium with `bunx playwright-core install chromium` or set BROWSER_EXECUTABLE.",
      );
    });
    const context = await this.context;
    const existing = this.sessions.get(key);
    if (existing) return existing;
    const page = await context.newPage();
    const tabs: Tabs = { pages: [], active: page, notes: [], acceptDialogs: false };
    this.sessions.set(key, tabs);
    this.adopt(key, tabs, page);
    return tabs;
  }

  /** Track a page as one of this session's tabs, and any window it opens after it. */
  private adopt(key: string, tabs: Tabs, page: Page): void {
    page.setDefaultTimeout(30_000);
    tabs.pages.push(page);
    tabs.active = page;
    page.on("popup", (popup) => {
      if (tabs.pages.length >= MAX_TABS) {
        tabs.notes.push("the page tried to open another tab, but too many are open");
        void popup.close().catch(() => undefined);
      } else {
        this.adopt(key, tabs, popup);
        if (tabs.held) void popup.setViewportSize(tabs.held.viewport).catch(() => undefined);
      }
    });
    page.on("dialog", (dialog) => {
      const accept = dialog.type() === "alert" || dialog.type() === "beforeunload" || tabs.acceptDialogs;
      tabs.notes.push(
        `the page showed a ${dialog.type()} dialog, ${accept ? "accepted" : "dismissed"}: ${JSON.stringify(dialog.message().slice(0, 300))}`,
      );
      void (accept ? dialog.accept() : dialog.dismiss()).catch(() => undefined);
    });
    page.on("close", () => {
      tabs.pages = tabs.pages.filter((item) => item !== page);
      const last = tabs.pages.at(-1);
      if (last === undefined) {
        if (this.sessions.get(key) === tabs) this.sessions.delete(key);
      } else if (tabs.active === page) {
        tabs.active = last;
      }
    });
  }

  /** Every session with a page open. Does not count as use. */
  openSessions(): [string, Tabs][] {
    return [...this.sessions];
  }

  /** True while the operator has this session's tabs; a hold they left lapses. */
  isHeld(key: string): boolean {
    const held = this.sessions.get(key)?.held;
    if (held === undefined) return false;
    if (Date.now() - held.at < HOLD_IDLE_MS) return true;
    void this.handBack(key);
    return false;
  }

  /** Give this session's tabs to the operator, at the size of their screen. */
  async takeOver(key: string, viewport: Viewport): Promise<void> {
    const tabs = this.sessions.get(key);
    if (!tabs) return;
    this.lastUsed.set(key, Date.now());
    tabs.held = { at: Date.now(), viewport };
    await Promise.all(tabs.pages.map((page) => page.setViewportSize(viewport).catch(() => undefined)));
  }

  async handBack(key: string): Promise<void> {
    const tabs = this.sessions.get(key);
    if (!tabs?.held) return;
    delete tabs.held;
    this.lastUsed.set(key, Date.now());
    await Promise.all(tabs.pages.map((page) => page.setViewportSize(VIEWPORT).catch(() => undefined)));
  }

  /** True when the page and every frame in it are on hosts the operator trusts. */
  trusted(page: Page): boolean {
    const hosts: string[] = [];
    for (const [index, frame] of page.frames().entries()) {
      const url = frame.url();
      // Frames without an address of their own belong to the page around them.
      if (index > 0 && (url === "" || url.startsWith("about:"))) continue;
      try {
        hosts.push(new URL(url).hostname);
      } catch {
        return false;
      }
    }
    return (
      hosts.length > 0 &&
      hosts.every((host) => this.config.browserTrustedHosts.some((pattern) => globMatch(pattern, host)))
    );
  }

  async closePage(key: string): Promise<void> {
    const pages = [...(this.sessions.get(key)?.pages ?? [])];
    this.sessions.delete(key);
    this.lastUsed.delete(key);
    await Promise.all(pages.map((page) => page.close().catch(() => undefined)));
  }

  async close(): Promise<void> {
    const context = this.context;
    this.context = undefined;
    this.sessions.clear();
    this.lastUsed.clear();
    if (context === undefined) return this.closing;
    const done = (async () => {
      await (await context.catch(() => undefined))?.close().catch(() => undefined);
    })();
    this.closing = done;
    await done;
    if (this.closing === done) this.closing = undefined;
  }
}

/** The session's tabs for a tool that needs a page already open. */
function openTabs(browser: BrowserManager, key: string): Tabs {
  if (browser.takeExpired(key)) {
    throw new Error(
      "this session's tab was closed after 30 minutes without use; open the page again with browser_navigate",
    );
  }
  const tabs = browser.tabs(key);
  if (!tabs) throw new Error("no page is open; use browser_navigate first");
  return tabs;
}

function assertNotHeld(browser: BrowserManager, key: string): void {
  if (browser.isHeld(key))
    throw new Error(
      "the operator is using this tab right now; end this run or do something else until they hand it back",
    );
}

/** The operator can take the tab over while an action runs. What they do there is not the model's to read. */
function assertStillNotHeld(browser: BrowserManager, key: string): void {
  if (browser.isHeld(key)) {
    throw new Error(
      "the operator took over this tab while the action ran. It may have taken effect; look at the page once they hand it back, before you repeat it",
    );
  }
}

function refArg(value: unknown): string {
  if (typeof value !== "string" || !REF.test(value))
    throw new Error("ref must look like e12 or f1e3, from browser_snapshot");
  return value;
}

/** The element a ref names right now. Takes a fresh snapshot, which also renews the refs. */
async function describeRef(page: Page, ref: string): Promise<string> {
  const text = describeElement(await readSnapshot(page), ref);
  if (text === undefined) throw new Error(`${ref} is no longer on the page; take a new browser_snapshot`);
  if (!ref.startsWith("f")) return text;
  // The page itself gets an f prefix too once the tab has moved on, so ask which frame holds the element.
  const frame = await withElement(page, ref, (element) => element.ownerFrame());
  return frame === page.mainFrame() ? text : `${text} in a frame from ${frame?.url() ?? "an unknown page"}`;
}

/** The element a ref names. Playwright would wait for a missing one until its timeout. */
async function locate(page: Page, ref: string): Promise<Locator> {
  const found = page.getByRef(ref);
  if ((await found.count()) === 0) throw new Error(`${ref} is no longer on the page; take a new browser_snapshot`);
  return found;
}

async function withElement<T>(page: Page, ref: string, use: (element: ElementHandle) => Promise<T>): Promise<T> {
  const element = await (await locate(page, ref)).elementHandle();
  if (!element) throw new Error(`${ref} is no longer on the page; take a new browser_snapshot`);
  try {
    return await use(element);
  } finally {
    await element.dispose().catch(() => undefined);
  }
}

/**
 * What a call that waits for approval would act on: the page and, in words, the
 * element. The operator cannot judge a bare ref, and the page can change while
 * the request waits. Undefined for tools that do not act on page content.
 */
export async function browserTarget(
  browser: BrowserManager,
  key: string,
  name: string,
  args: Record<string, unknown>,
): Promise<BrowserTarget | undefined> {
  if (!PAGE_ACTIONS.has(name) && name !== "browser_handover") return undefined;
  const { active } = openTabs(browser, key);
  const page = active.url();
  if (name === "browser_handover") return { page };
  assertNotHeld(browser, key);
  return name === "browser_press" ? { page } : { page, element: await describeRef(active, refArg(args["ref"])) };
}

/** The target stored with an approved call. */
export function storedTarget(name: string, args: Record<string, unknown>): BrowserTarget | undefined {
  const page = stringField(args, "page");
  if ((!PAGE_ACTIONS.has(name) && name !== "browser_handover") || page === undefined) return undefined;
  const element = stringField(args, "element");
  return { page, ...(element !== undefined ? { element } : {}) };
}

async function assertSameTarget(page: Page, ref: string | undefined, expected: BrowserTarget): Promise<void> {
  if (page.url() !== expected.page) {
    throw new Error("the tab is on another page than the one that was approved; look at it again and ask again");
  }
  if (ref !== undefined && expected.element !== undefined && (await describeRef(page, ref)) !== expected.element) {
    throw new Error("the element changed after it was approved; look at the page again and ask again");
  }
}

/**
 * Run one browser action. Returns the tool output and whether the content came
 * from an untrusted page. `expected` is the target an operator approved.
 */
export async function runBrowserTool(
  config: Config,
  browser: BrowserManager,
  key: string,
  name: string,
  args: Record<string, unknown>,
  expected?: BrowserTarget,
): Promise<{ content: string; untrusted: boolean }> {
  if (name === "browser_handover") {
    // Runs once the operator has answered: whatever they did, the page they left is the result.
    const tabs = openTabs(browser, key);
    await browser.handBack(key);
    return await guarded(browser, tabs, async () => await showPage(config, browser, key, tabs, 0));
  }
  assertNotHeld(browser, key);
  if (name === "browser_close") {
    await browser.closePage(key);
    return { content: "closed the browser tabs", untrusted: false };
  }
  // Check the target before starting Chromium, so a refused URL costs nothing.
  const target = name === "browser_navigate" ? new URL(stringField(args, "url") ?? "") : undefined;
  if (target) {
    if (target.protocol !== "http:" && target.protocol !== "https:") throw new Error("only http and https URLs");
    await assertPublicUrl(target, config.webFetchAllowPrivate);
    browser.takeExpired(key);
  }
  const tabs = target ? await browser.open(key) : openTabs(browser, key);
  return await guarded(browser, tabs, async () => {
    if (expected)
      await assertSameTarget(tabs.active, name === "browser_press" ? undefined : refArg(args["ref"]), expected);
    assertNotHeld(browser, key);
    const done = await actOnPage(config, tabs, name, args, target);
    assertStillNotHeld(browser, key);
    if (done !== undefined) return { content: done, untrusted: !tabs.pages.every((page) => browser.trusted(page)) };
    return await showPage(config, browser, key, tabs, numberField(args, "offset") ?? 0);
  });
}

/** Playwright quotes the page's own markup in its errors, so those are the page's words. */
async function guarded<T>(browser: BrowserManager, tabs: Tabs, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    const page = tabs.active;
    if (page.isClosed() || page.url() === "about:blank" || browser.trusted(page)) throw error;
    throw new UntrustedError(errorMessage(error));
  }
}

/** Act, and return text only when the result is not the page itself. */
async function actOnPage(
  config: Config,
  tabs: Tabs,
  name: string,
  args: Record<string, unknown>,
  target: URL | undefined,
): Promise<string | undefined> {
  const page = tabs.active;
  const str = (field: string) => stringField(args, field) ?? "";
  const element = () => locate(page, refArg(args["ref"]));
  switch (name) {
    case "browser_navigate":
      if (!target) throw new Error("browser_navigate needs a url");
      await page.goto(target.href, { waitUntil: "domcontentloaded" });
      break;
    case "browser_click":
      tabs.acceptDialogs = args["accept_dialog"] === true;
      try {
        await (await element()).click();
        await settle(tabs);
      } finally {
        tabs.acceptDialogs = false;
      }
      return undefined;
    case "browser_type":
      await (await element()).fill(str("text"));
      if (args["submit"] === true) await (await element()).press("Enter");
      break;
    case "browser_select": {
      const { values } = args;
      const wanted = Array.isArray(values) ? values.filter((item) => typeof item === "string") : [];
      if (wanted.length === 0) throw new Error("values needs at least one option label");
      await (await element()).selectOption(wanted.map((label) => ({ label })));
      break;
    }
    case "browser_hover":
      await (await element()).hover();
      break;
    case "browser_press":
      if (!/^[A-Za-z0-9+]{1,30}$/.test(str("key")))
        throw new Error("key must be a key name such as Enter or Control+L");
      await page.keyboard.press(str("key"));
      break;
    case "browser_scroll":
      if (args["ref"] !== undefined) await (await element()).scrollIntoViewIfNeeded();
      else await page.mouse.wheel(0, args["direction"] === "up" ? -800 : 800);
      break;
    case "browser_wait": {
      const seconds = Math.min(MAX_WAIT_SECONDS, Math.max(0, numberField(args, "seconds") ?? 10));
      if (str("text"))
        await page
          .getByText(str("text"))
          .first()
          .waitFor({ timeout: Math.max(1, seconds * 1000) });
      else await page.waitForTimeout(seconds * 1000);
      return undefined;
    }
    case "browser_tabs":
      return await tabsTool(tabs, args);
    case "browser_back":
      await page.goBack({ waitUntil: "domcontentloaded" });
      break;
    case "browser_screenshot": {
      const png = await page.screenshot({ fullPage: args["full_page"] === true });
      // Written like write_file, so a planted symlink cannot send the PNG outside the workspace.
      const file = await lockWorkspace(config, () =>
        writeWorkspaceFile(
          config,
          path.join("screenshots", `${new Date().toISOString().replace(/[:.]/g, "-")}.png`),
          png,
        ),
      );
      return `saved screenshot to ${file} (${page.url()})`;
    }
    case "browser_snapshot":
      return undefined;
    default:
      throw new Error(`not a browser tool: ${name}`);
  }
  await settle(tabs);
  return undefined;
}

/** List the tabs, or make one active; a number is a tab's place in the list. */
async function tabsTool(tabs: Tabs, args: Record<string, unknown>): Promise<string | undefined> {
  const index = numberField(args, "index");
  const action = stringField(args, "action") ?? "list";
  if (action === "list") {
    const rows = await Promise.all(
      tabs.pages.map(
        async (page, at) =>
          `${at + 1}. ${await page.title().catch(() => "")} (${page.url()})${page === tabs.active ? " [active]" : ""}`,
      ),
    );
    return rows.join("\n");
  }
  const chosen = index === undefined ? undefined : tabs.pages[index - 1];
  if (!chosen) throw new Error("index must be a tab number from browser_tabs");
  if (action === "switch") {
    tabs.active = chosen;
    await chosen.bringToFront();
    return undefined;
  }
  if (action !== "close") throw new Error("action must be list, switch or close");
  if (tabs.pages.length === 1) throw new Error("this is the last tab; use browser_close");
  await chosen.close();
  return undefined;
}

/** Let the effect of an action show: a navigation, a new tab, or a script updating the page. */
async function settle(tabs: Tabs): Promise<void> {
  await Bun.sleep(400);
  if (!tabs.active.isClosed())
    await tabs.active.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => undefined);
}

/** The active tab as the model sees it, once its address has been checked again. */
async function showPage(
  config: Config,
  browser: BrowserManager,
  key: string,
  tabs: Tabs,
  offset: number,
): Promise<{ content: string; untrusted: boolean }> {
  const page = tabs.active;
  const landed = page.url();
  if (landed.startsWith("chrome-error:")) {
    await page.goto("about:blank").catch(() => undefined);
    throw new Error("the page could not be loaded: it is unreachable, or its address is not allowed");
  }
  if (landed !== "about:blank") {
    try {
      await assertPublicUrl(new URL(landed), config.webFetchAllowPrivate);
    } catch (error) {
      await page.goto("about:blank").catch(() => undefined);
      throw error;
    }
  }
  const snapshot = await readSnapshot(page).catch(async () => {
    // The page moved on while it was being read; once more after it has loaded.
    await settle(tabs);
    return await readSnapshot(page);
  });
  const title = await page.title();
  assertStillNotHeld(browser, key);
  const notes = tabs.notes.splice(0);
  const content = [
    `URL: ${page.url()}`,
    `Title: ${title}`,
    ...(tabs.pages.length > 1
      ? [`Tabs: ${tabs.pages.length} open, showing ${tabs.pages.indexOf(page) + 1} (see browser_tabs)`]
      : []),
    ...notes.map((note) => `Note: ${note}`),
    "",
    textWindow(snapshot, offset, Math.min(config.maxToolOutputBytes, 30_000)),
  ].join("\n");
  return { content, untrusted: !browser.trusted(page) };
}

/** One field to fill with a secret, and the origins the secret may be typed into. */
export type SecretField = { ref: string; origins: readonly string[]; value: () => Promise<string> };

/**
 * Type secrets into fields of the active page. A value goes in only when both the
 * page and the frame that holds the field are on one of its origins, checked on
 * the very element that is filled; a navigation in between makes the fill fail.
 */
export async function fillSecrets(
  config: Config,
  browser: BrowserManager,
  key: string,
  fields: readonly SecretField[],
  submit: boolean,
  expected?: { page: string; elements: readonly string[] },
): Promise<{ content: string; untrusted: boolean }> {
  const tabs = openTabs(browser, key);
  assertNotHeld(browser, key);
  return await guarded(browser, tabs, async () => {
    const page = tabs.active;
    if (expected) {
      if (expected.elements.length !== fields.length) throw new Error("the approved fields do not match the request");
      for (const [index, field] of fields.entries()) {
        await assertSameTarget(page, field.ref, { page: expected.page, element: expected.elements[index] ?? "" });
      }
    }
    const typed: string[] = [];
    for (const [index, field] of fields.entries()) {
      assertOrigin(page.url(), field.origins);
      const value = await field.value();
      assertNotHeld(browser, key);
      typed.push(value);
      try {
        await withElement(page, field.ref, async (element) => {
          const frame = await element.ownerFrame();
          for (const url of [page.url(), frame?.url() ?? ""]) assertOrigin(url, field.origins);
          await element.fill(value);
          if (submit && index === fields.length - 1) await element.press("Enter");
        });
      } catch (error) {
        throw new Error(hide(errorMessage(error), typed));
      }
    }
    await settle(tabs);
    assertStillNotHeld(browser, key);
    const shown = await showPage(config, browser, key, tabs, 0);
    return { ...shown, content: hide(shown.content, typed) };
  });
}

/** Take the values just typed out of text, short ones included, which the broker leaves alone. */
function hide(text: string, values: readonly string[]): string {
  let out = text;
  for (const value of values) {
    for (const form of [value, encodeURIComponent(value)]) {
      if (form.length >= 3) out = out.replaceAll(form, "[hidden]");
    }
  }
  return out;
}

export function assertOrigin(url: string, origins: readonly string[]): void {
  let origin = "";
  try {
    origin = new URL(url).origin;
  } catch {
    // Reported below like any other wrong page.
  }
  if (!origins.includes(origin)) throw new Error(`this secret may not be typed into ${origin || "this page"}`);
}

/** The page and the fields of a secret fill, for the approval card. */
export async function secretFillTarget(
  browser: BrowserManager,
  key: string,
  refs: readonly string[],
): Promise<{ page: string; elements: string[] }> {
  const { active } = openTabs(browser, key);
  const elements: string[] = [];
  for (const ref of refs) elements.push(await describeRef(active, refArg(ref)));
  return { page: active.url(), elements };
}
