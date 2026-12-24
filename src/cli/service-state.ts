import { launchd } from "./service-launchd.js";
import type { ServiceManager } from "./service-manager.js";
import { systemd } from "./service-systemd.js";

/** What the system says about the background service. Changing it is in service.ts. */
export function serviceManager(platform: string = process.platform): ServiceManager | undefined {
  return platform === "linux" ? systemd : platform === "darwin" ? launchd : undefined;
}

export const serviceInstalled = (): boolean => serviceManager()?.installed() ?? false;

export const autoUpdateInstalled = (): boolean => serviceManager()?.autoUpdateInstalled() ?? false;

export const serviceActive = (): boolean => serviceInstalled() && (serviceManager()?.active() ?? false);
