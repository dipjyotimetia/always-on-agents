import type { Page } from "playwright-core";
import type { Config } from "../core/config.js";
import type { BrowserAction, BrowserFrame, BrowserPoint, BrowserTab } from "../http/ui/types.js";
import { InputError } from "../util/errors.js";
import { OPERATOR_TAB, type BrowserManager, type Viewport } from "./browser.js";
import { assertPublicUrl } from "./web.js";

/**
 * The operator's side of the agent's browser: look at a tab from the control UI,
 * take it over, and click and type in it, for the steps an agent cannot do (a
 * CAPTCHA, a prompt on a phone). The page is shown as pictures, so none of its
 * code reaches the control UI. The agent's tools refuse a tab while the operator
 * has it. What the operator types is never logged or stored.
 */

const SHOT_TIMEOUT_MS = 10_000;
/** Time for a click or a key to show its effect before the next picture. */
const EFFECT_MS = 350;

export async function listTabs(browser: BrowserManager): Promise<Omit<BrowserTab, "handover">[]> {
  return await Promise.all(
    browser.openSessions().map(async ([key, tabs]) => ({
      key,
      url: tabs.active.url(),
      title: await title(tabs.active),
      held: browser.isHeld(key),
    })),
  );
}

/** A picture of a session's active tab. */
export async function frame(browser: BrowserManager, key: string): Promise<BrowserFrame> {
  const held = browser.isHeld(key);
  const tabs = tabsOf(browser, key);
  const page = tabs.active;
  let shot: Buffer;
  try {
    shot = await page.screenshot({ type: "jpeg", quality: 60, scale: "css", timeout: SHOT_TIMEOUT_MS });
  } catch {
    if (page.isClosed()) throw new InputError("that tab was closed", 404);
    throw new InputError("the page is busy; try again in a moment", 409);
  }
  const { width, height } = page.viewportSize() ?? { width: 0, height: 0 };
  return {
    key,
    url: page.url(),
    title: await title(page),
    held,
    width,
    height,
    image: shot.toString("base64"),
    note: tabs.notes.at(-1) ?? null,
    pages: await Promise.all(
      tabs.pages.map(async (item, index) => ({
        index,
        title: (await title(item)) || item.url(),
        active: item === page,
      })),
    ),
  };
}

/** Open an address in the operator's own tab, or in one they have taken over. */
export async function openPage(
  config: Config,
  browser: BrowserManager,
  url: string,
  viewport: Viewport,
  key = OPERATOR_TAB,
): Promise<BrowserFrame> {
  let target: URL;
  try {
    target = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    await assertPublicUrl(target, config.webFetchAllowPrivate);
  } catch (error) {
    throw new InputError(error instanceof Error ? error.message : "that address cannot be opened");
  }
  if (key !== OPERATOR_TAB) assertHeld(browser, key);
  const tabs = await browser.open(key).catch((error: unknown) => {
    throw new InputError(error instanceof Error ? error.message : "the browser could not start", 409);
  });
  await browser.takeOver(key, viewport);
  await tabs.active.goto(target.href, { waitUntil: "domcontentloaded" }).catch(() => {
    throw new InputError(`${target.host} could not be loaded: it is unreachable, or its address is not allowed`, 409);
  });
  return await frame(browser, key);
}

export async function takeOver(browser: BrowserManager, key: string, viewport: Viewport): Promise<BrowserFrame> {
  tabsOf(browser, key);
  await browser.takeOver(key, viewport);
  return await frame(browser, key);
}

/** One click, key or other step in a tab the operator has taken over. */
export async function act(browser: BrowserManager, key: string, action: BrowserAction): Promise<BrowserFrame> {
  assertHeld(browser, key);
  const tabs = tabsOf(browser, key);
  if (tabs.held) tabs.held.at = Date.now();
  browser.tabs(key);
  const page = tabs.active;
  try {
    switch (action.type) {
      case "click":
        await page.mouse.click(action.x, action.y);
        break;
      case "drag":
        await drag(page, action.points);
        break;
      case "text":
        await page.keyboard.type(action.text);
        break;
      case "key":
        await page.keyboard.press(action.key);
        break;
      case "scroll":
        await page.mouse.wheel(0, action.by);
        break;
      case "back":
        await page.goBack({ waitUntil: "commit", timeout: 10_000 });
        break;
      case "reload":
        await page.reload({ waitUntil: "commit", timeout: 10_000 });
        break;
      case "page": {
        const chosen = tabs.pages[action.index];
        if (!chosen) throw new InputError("that tab was closed", 404);
        tabs.active = chosen;
        await chosen.bringToFront();
        break;
      }
    }
  } catch (error) {
    if (error instanceof InputError) throw error;
    // A sign-in window that closes itself when it is done took the input; show what is left.
    if (page.isClosed()) return await frame(browser, key);
    // Playwright's message can repeat what was typed.
    throw new InputError("the page did not accept that", 409);
  }
  await new Promise((resolve) => setTimeout(resolve, EFFECT_MS));
  return await frame(browser, key);
}

/** Repeat a press as it was made, at its own pace: a slider can refuse one that jumps to its end. */
async function drag(page: Page, points: readonly BrowserPoint[]): Promise<void> {
  const [first] = points;
  if (!first) return;
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  try {
    const start = Date.now();
    for (const point of points) {
      const early = point.at - (Date.now() - start);
      if (early > 0) await new Promise((resolve) => setTimeout(resolve, early));
      await page.mouse.move(point.x, point.y);
    }
  } finally {
    await page.mouse.up();
  }
}

function tabsOf(browser: BrowserManager, key: string) {
  const found = browser.openSessions().find(([session]) => session === key);
  if (!found) throw new InputError("no page is open there any more", 404);
  return found[1];
}

function assertHeld(browser: BrowserManager, key: string): void {
  if (!browser.isHeld(key)) throw new InputError("take over this tab first", 409);
}

/** A page stuck in a script never answers, so do not wait for its title. */
async function title(page: Page): Promise<string> {
  return await Promise.race([
    page.title().catch(() => ""),
    new Promise<string>((resolve) => setTimeout(() => resolve(""), 1_000)),
  ]);
}
