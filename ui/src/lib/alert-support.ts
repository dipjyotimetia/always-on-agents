/** Whether this browser can get alerts, and how a device is named. Pure. */

/** What stands in the way of alerts here, if anything. */
export type AlertSupport = "ready" | "insecure" | "install" | "blocked" | "unsupported";

export type Browser = {
  secure: boolean;
  push: boolean;
  /** An iPhone or iPad, where only an app on the Home Screen can get a push. */
  ios: boolean;
  /** What the operator told the browser: "default" until they were asked. */
  permission: "default" | "denied" | "granted" | undefined;
};

export function alertSupport({ secure, push, ios, permission }: Browser): AlertSupport {
  if (!secure) return "insecure";
  if (!push) return ios ? "install" : "unsupported";
  return permission === "denied" ? "blocked" : "ready";
}

/** Something to tell devices apart by, such as "iPhone" or "Chrome on Windows". */
export function deviceLabel(userAgent: string, touchPoints: number): string {
  if (userAgent.includes("iPhone")) return "iPhone";
  if (userAgent.includes("iPad") || (userAgent.includes("Macintosh") && touchPoints > 1)) return "iPad";
  const browser = userAgent.includes("Edg/")
    ? "Edge"
    : userAgent.includes("Firefox/")
      ? "Firefox"
      : userAgent.includes("Chrome/")
        ? "Chrome"
        : userAgent.includes("Safari/")
          ? "Safari"
          : "Browser";
  const system = [
    ["Android", "Android"],
    ["Windows", "Windows"],
    ["Macintosh", "Mac"],
    ["CrOS", "ChromeOS"],
    ["Linux", "Linux"],
  ].find(([mark = ""]) => userAgent.includes(mark))?.[1];
  return system ? `${browser} on ${system}` : browser;
}

/** The name the agent has for a push address (`idOf` in src/ops/push.ts). */
export async function deviceId(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)]
    .slice(0, 8)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
