/**
 * The service worker. It does one thing: say that an approval waits. A push has no content, so this asks the
 * agent what waits now. It never caches a page or answers a request.
 */

type Shown = { title: string; body: string };
type Page = { url: string; focus(): Promise<unknown>; postMessage(message: unknown): void };
type Waiting = Event & { waitUntil(work: Promise<unknown>): void };

/** The part of ServiceWorkerGlobalScope used here; its types cannot be loaded next to those of a page. */
type Worker = {
  registration: { showNotification(title: string, options: NotificationOptions): Promise<void> };
  clients: {
    matchAll(options: { type: "window"; includeUncontrolled: boolean }): Promise<readonly Page[]>;
    openWindow(url: string): Promise<unknown>;
  };
  skipWaiting(): Promise<void>;
  addEventListener(type: "install" | "push", listener: (event: Waiting) => void): void;
  addEventListener(
    type: "notificationclick",
    listener: (event: Waiting & { notification: Notification }) => void,
  ): void;
};
declare const self: Worker;

/** A browser takes the permission back when a push shows nothing in time. */
const ASK_MS = 3_000;
const UNKNOWN: Shown = { title: "Your agent needs you", body: "Open it to see what waits for your decision." };

/** Only how many: a lock screen is read by others, and the request is judged in the app with everything in view. */
async function whatWaits(): Promise<Shown> {
  try {
    const response = await fetch("/api/approvals?pending=1", {
      cache: "no-store",
      signal: AbortSignal.timeout(ASK_MS),
    });
    if (!response.ok) return UNKNOWN;
    const answer: unknown = await response.json();
    if (typeof answer !== "object" || answer === null || !("approvals" in answer) || !Array.isArray(answer.approvals))
      return UNKNOWN;
    const count = answer.approvals.length;
    if (count === 0) return { title: "Alerts work", body: "Nothing waits for your decision now." };
    return {
      title: count === 1 ? "An action waits for you" : `${count} actions wait for you`,
      body: "Open to approve or deny.",
    };
  } catch {
    return UNKNOWN;
  }
}

async function openApprovals(): Promise<void> {
  const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const page = pages.find(({ url }) => /^\/(?:ui\/?)?$/.test(new URL(url).pathname));
  if (!page) {
    await self.clients.openWindow("/ui/#/approvals");
    return;
  }
  // The page goes there itself: loading it again would drop what is being typed.
  page.postMessage({ open: "approvals" });
  await page.focus();
}

self.addEventListener("install", () => void self.skipWaiting());

self.addEventListener("push", (event) => {
  event.waitUntil(
    whatWaits().then(({ title, body }) =>
      self.registration.showNotification(title, { body, tag: "approvals", icon: "/ui/assets/icon-192.png" }),
    ),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openApprovals());
});
