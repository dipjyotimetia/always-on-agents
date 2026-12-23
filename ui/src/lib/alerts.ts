import { api } from "../../../src/http/ui/contract.js";
import type { AlertsView } from "../../../src/http/ui/types.js";
import { alertSupport, deviceId, deviceLabel, type Browser } from "./alert-support.js";
import { call } from "./api.js";

/** Alerts on this device: the browser's side of src/ops/push.ts. The service worker shows them (ui/src/sw.ts). */

const WORKER = "/ui/assets/sw.js";

export function thisBrowser(): Browser {
  return {
    secure: window.isSecureContext,
    push: "serviceWorker" in navigator && "PushManager" in window && "Notification" in window,
    // An iPad says it is a Mac, but no Mac has a touch screen.
    ios:
      /iPhone|iPad/.test(navigator.userAgent) ||
      (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1),
    permission: "Notification" in window ? Notification.permission : undefined,
  };
}

async function currentSubscription(): Promise<PushSubscription | null> {
  if (alertSupport(thisBrowser()) !== "ready") return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** The id of this device while the browser takes alerts, or null. */
export async function thisDevice(): Promise<string | null> {
  const subscription = await currentSubscription();
  return subscription ? await deviceId(subscription.endpoint) : null;
}

/** Ask for permission and tell the agent about this device. Call it from a click: browsers ignore it otherwise. */
export async function turnOnAlerts(publicKey: string): Promise<AlertsView> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted")
    throw new Error(
      "The browser does not allow notifications for this page. Allow them in its settings, then try again.",
    );
  await navigator.serviceWorker.register(WORKER, { scope: "/", updateViaCache: "none" });
  const registration = await navigator.serviceWorker.ready;
  // One from before may belong to a key the agent no longer has.
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: publicKey,
  });
  return await call(api.addAlertDevice, {
    body: { endpoint: subscription.endpoint, label: deviceLabel(navigator.userAgent, navigator.maxTouchPoints) },
  });
}

/** Stop alerts to a device. For this one the browser forgets the address too. */
export async function turnOffAlerts(id: string, here: boolean): Promise<AlertsView> {
  const view = await call(api.removeAlertDevice, { params: { id } });
  if (here) await (await currentSubscription())?.unsubscribe();
  return view;
}

/** Take alerts off the screen once nothing waits any more, also when it was decided on another device. */
export async function clearAlerts(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration("/");
  for (const shown of (await registration?.getNotifications({ tag: "approvals" })) ?? []) shown.close();
}

/** Calls OPEN when an alert was tapped while this page was open. */
export function onAlertTapped(open: () => void): () => void {
  if (!("serviceWorker" in navigator)) return () => {};
  const listener = ({ data }: MessageEvent<unknown>) => {
    if (typeof data === "object" && data !== null && "open" in data && data.open === "approvals") open();
  };
  navigator.serviceWorker.addEventListener("message", listener);
  return () => navigator.serviceWorker.removeEventListener("message", listener);
}
