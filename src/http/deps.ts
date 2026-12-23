import type { ModelSignIns } from "../agent/brains/sign-ins.js";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import type { ChangeWatcher } from "../ops/changes.js";
import type { Health } from "../ops/health.js";
import type { LiveBus } from "../ops/live.js";
import type { PushAlerts } from "../ops/push.js";
import type { SystemMonitor } from "../ops/system.js";
import type { TailscaleClient } from "../ops/tailscale.js";
import type { PluginHost } from "../plugins/host.js";
import type { SecretBroker } from "../secrets/broker.js";
import type { BrowserManager } from "../tools/browser.js";

/** What the HTTP server needs from the runtime. */
export type HandlerDeps = {
  db: Db;
  config: Config;
  /** Optional wake hook after ingest */
  onEvent?: () => void;
  /** Live run progress for the control UI. */
  live?: LiveBus;
  changes?: ChangeWatcher;
  /** tailscaled LocalAPI, for Tailscale identity auth. */
  tailscale?: TailscaleClient;
  /** True for the private socket `tailscale serve` proxies to; only there are identity headers read. */
  serveListener?: boolean;
  /** Secret broker, for the Secrets view. */
  secrets?: SecretBroker;
  /** Plugins from plugins.json, for the Plugins view. */
  plugins?: PluginHost;
  /** The agent's browser, for the Browser view. */
  browser?: BrowserManager;
  /** Sign-ins to model providers, for the Models view. */
  signIns?: ModelSignIns;
  /** Alerts on the operator's devices. */
  push?: PushAlerts;
  /** Loop heartbeats for GET /ready; without it /ready checks only the database. */
  health?: Health;
  /** Host and process sampler for GET /api/system; without it each request samples afresh. */
  system?: SystemMonitor;
};
