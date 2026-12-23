import { lazy, type ComponentType } from "react";
import type { ViewId, ViewProps } from "./route.js";

type ViewModule = { default: ComponentType<ViewProps> };

/** Each view is its own file, so opening the page loads only the one it shows. */
const LOADERS: Record<ViewId, () => Promise<ViewModule>> = {
  overview: () => import("../views/Overview.js").then((module) => ({ default: module.Overview })),
  live: () => import("../views/Live.js").then((module) => ({ default: module.Live })),
  sessions: () => import("../views/Conversations.js").then((module) => ({ default: module.Conversations })),
  approvals: () => import("../views/Approvals.js").then((module) => ({ default: module.Approvals })),
  browser: () => import("../views/Browser.js").then((module) => ({ default: module.Browser })),
  goals: () => import("../views/Goals.js").then((module) => ({ default: module.Goals })),
  schedules: () => import("../views/Schedules.js").then((module) => ({ default: module.Schedules })),
  agents: () => import("../views/Agents.js").then((module) => ({ default: module.Agents })),
  memory: () => import("../views/Memory.js").then((module) => ({ default: module.Memory })),
  mcp: () => import("../views/McpServers.js").then((module) => ({ default: module.McpServers })),
  models: () => import("../views/Models.js").then((module) => ({ default: module.Models })),
  plugins: () => import("../views/Plugins.js").then((module) => ({ default: module.Plugins })),
  webhooks: () => import("../views/Webhooks.js").then((module) => ({ default: module.Webhooks })),
  usage: () => import("../views/Usage.js").then((module) => ({ default: module.Usage })),
  policy: () => import("../views/Policy.js").then((module) => ({ default: module.Policy })),
  secrets: () => import("../views/Secrets.js").then((module) => ({ default: module.Secrets })),
  audit: () => import("../views/Audit.js").then((module) => ({ default: module.Audit })),
  logs: () => import("../views/Logs.js").then((module) => ({ default: module.Logs })),
  checkpoints: () => import("../views/Checkpoints.js").then((module) => ({ default: module.Checkpoints })),
  system: () => import("../views/System.js").then((module) => ({ default: module.System })),
};

const RELOADED_KEY = "aoa-reloaded-at";
const RELOAD_AGAIN_MS = 60_000;

/**
 * After an update the server no longer has the files this page was built from.
 * Loading the page again gets the new ones; once a minute at most, so a file
 * that is really missing ends in the error screen and not a loop.
 */
async function load(id: ViewId): Promise<ViewModule> {
  try {
    return await LOADERS[id]();
  } catch (error) {
    if (!navigator.onLine) {
      // React keeps a failure for good, so Retry could never show this view: wait for the network instead.
      await new Promise((resolve) => {
        window.addEventListener("online", resolve, { once: true });
      });
      return load(id);
    }
    const last = Number(sessionStorage.getItem(RELOADED_KEY) ?? 0);
    if (Date.now() - last < RELOAD_AGAIN_MS) throw error;
    sessionStorage.setItem(RELOADED_KEY, String(Date.now()));
    window.location.reload();
    return new Promise(() => {});
  }
}

const view = (id: ViewId) => lazy(() => load(id));

export const VIEW_COMPONENTS: Record<ViewId, ComponentType<ViewProps>> = {
  overview: view("overview"),
  live: view("live"),
  sessions: view("sessions"),
  approvals: view("approvals"),
  browser: view("browser"),
  goals: view("goals"),
  schedules: view("schedules"),
  agents: view("agents"),
  memory: view("memory"),
  mcp: view("mcp"),
  models: view("models"),
  plugins: view("plugins"),
  webhooks: view("webhooks"),
  usage: view("usage"),
  policy: view("policy"),
  secrets: view("secrets"),
  audit: view("audit"),
  logs: view("logs"),
  checkpoints: view("checkpoints"),
  system: view("system"),
};

/** Start loading a view before it is shown. Failures wait for the real visit. */
export function preloadView(id: ViewId): void {
  void LOADERS[id]().catch(() => {});
}

/** Fetch the other views once the first one is up, so that moving between them does not wait for the network. */
export function preloadViews(ids: readonly ViewId[]): () => void {
  const timer = setTimeout(() => {
    for (const id of ids) preloadView(id);
  }, 1_500);
  return () => clearTimeout(timer);
}
