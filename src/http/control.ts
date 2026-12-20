import { activeSession } from "./operator.js";
import { randomUUID } from "node:crypto";
import { clearTaint, setStopped } from "../operator/control.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { insertEvent, reopenDead } from "../inbox/store.js";
import type { LiveBus, LiveEvent } from "../ops/live.js";
import { submitApproval } from "../permissions/defer.js";
import { approveSkill, rejectSkill } from "../memory/skills.js";
import { setRoutinePaused, testRoutine } from "../timers/routines.js";
import {
  getGoalsView, getOutreachView, getPolicyView, getSecretsView, getSessionDetail, getUsage, getWalletView, listApprovals,
  listCatalog, listEvents, listMemoryFiles, listOutbox, listSchedules, listSessions, readMemory,
} from "./ui/api.js";
import { GOAL_SLUG, isGoalStatus, readGoal, setGoalStatus } from "../memory/goals.js";
import { normalizeTopic, reopenTopic } from "../outbox/offers.js";
import { getDashboardSnapshot } from "./ui/snapshot.js";
import type { Operator } from "./auth.js";
import type { SecretBroker } from "../secrets/broker.js";
import { LedgerError, fundAccount, parseUsd } from "../wallet/ledger.js";
import type { TailscaleClient } from "./tailscale.js";
import type { Health } from "../ops/health.js";
import { databaseSize, diskUsage, loopStatus, queueStatus, SystemMonitor } from "../ops/system.js";
import { gatherExposure } from "../ops/exposure.js";
import type { SystemStatus } from "./ui/types.js";

export type ControlDeps = {
  db: Db;
  config: Config;
  serveListener?: boolean;
  tailscale?: TailscaleClient | undefined;
  health?: Health | undefined;
  system?: SystemMonitor | undefined;
  live?: LiveBus | undefined;
  onEvent?: (() => void) | undefined;
  secrets?: SecretBroker | undefined;
};

type Reply = (status: number, body: unknown) => void;

/** Session keys the operator may write to. Task and ephemeral sessions belong to the runtime. */
const SESSION_KEY = /^[A-Za-z0-9][A-Za-z0-9_:.#@/-]{0,199}$/;

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

/**
 * The authenticated control API behind the UI. Returns false when the path is
 * not one of its routes. Callers have already checked Host, Origin and the
 * JSON content type, and authenticated the operator.
 */
export async function handleControl(
  deps: ControlDeps,
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  operator: Operator,
  body: () => Promise<Record<string, unknown>>,
  reply: Reply,
): Promise<boolean> {
  const { db, config } = deps;
  const method = req.method ?? "GET";
  const route = url.pathname.replace(/^\/api\//, "");
  let parts: string[];
  try {
    parts = route.split("/").map((part) => decodeURIComponent(part));
  } catch {
    throw new HttpError(400, "malformed path");
  }
  const [section, target, action] = parts;
  const actor = operator.via === "tailscale" ? `tailscale:${operator.login}` : operator.via === "password" ? "operator-password" : "operator-secret";

  if (method === "GET") {
    switch (route) {
      case "dashboard":
        reply(200, getDashboardSnapshot(db, config, deps.live));
        return true;
      case "sessions":
        reply(200, { sessions: listSessions(db) });
        return true;
      case "session": {
        const detail = getSessionDetail(db, url.searchParams.get("key") ?? "", config.traceUrlTemplate);
        if (!detail) throw new HttpError(404, "unknown session");
        reply(200, detail);
        return true;
      }
      case "approvals":
        reply(200, { approvals: listApprovals(db, 100, url.searchParams.get("pending") === "1") });
        return true;
      case "schedules":
        reply(200, listSchedules(db));
        return true;
      case "catalog":
        reply(200, listCatalog(config));
        return true;
      case "memory":
        reply(200, { files: listMemoryFiles(config.memoryDir) });
        return true;
      case "memory/file":
        reply(200, readMemory(config.memoryDir, url.searchParams.get("path") ?? ""));
        return true;
      case "usage":
        reply(200, getUsage(db, clampInt(url.searchParams.get("days"), 1, 90, 14)));
        return true;
      case "wallet": {
        const account = url.searchParams.get("account");
        try {
          reply(200, account ? getWalletView(db, account) : getWalletView(db));
        } catch (error) {
          if (error instanceof LedgerError) throw new HttpError(error.status, error.message);
          throw error;
        }
        return true;
      }
      case "policy":
        reply(200, getPolicyView(config));
        return true;
      case "secrets":
        reply(200, getSecretsView(config, db, deps.secrets));
        return true;
      case "system":
        reply(200, await systemStatus(deps));
        return true;
      case "security":
        reply(200, await gatherExposure(config, deps.tailscale));
        return true;
      case "events":
        reply(200, { events: listEvents(db, url.searchParams.get("status") ?? undefined) });
        return true;
      case "outbox":
        reply(200, { outbox: listOutbox(db) });
        return true;
      case "goals":
        reply(200, getGoalsView(db, config));
        return true;
      case "outreach":
        reply(200, getOutreachView(db, config));
        return true;
      case "live":
        reply(200, {
          active: deps.live?.active() ?? [],
          events: deps.live?.recent(clampInt(url.searchParams.get("since"), 0, Number.MAX_SAFE_INTEGER, 0)) ?? [],
        });
        return true;
      case "stream":
        stream(deps.live, req, res, operator.via !== "tailscale" && operator.expiresAt !== undefined
          ? () => Boolean(activeSession(deps, req)) : undefined, clampInt(url.searchParams.get("since"), 0, Number.MAX_SAFE_INTEGER, 0));
        return true;
      default:
        return false;
    }
  }

  if (method !== "POST") return false;

  if (route === "control/stop") {
    const { stop: requested } = await body();
    const stop = requested !== false && requested !== "false";
    setStopped(config, stop, actor);
    deps.onEvent?.();
    reply(200, { ok: true, stopped: stop });
    return true;
  }

  if (route === "messages") {
    const { text: rawText, sessionKey: requestedKey } = await body();
    const text = typeof rawText === "string" ? rawText.trim() : "";
    if (!text) throw new HttpError(400, "text required");
    if (text.length > 20_000) throw new HttpError(400, "text too long");
    const sessionKey = typeof requestedKey === "string" && requestedKey ? requestedKey : `ui:${randomUUID().slice(0, 8)}`;
    if (!SESSION_KEY.test(sessionKey) || /^(task|ephemeral):/.test(sessionKey)) {
      throw new HttpError(400, "invalid session key");
    }
    const result = insertEvent(db, {
      source: "operator",
      sourceId: `ui:${randomUUID()}`,
      sessionKey,
      payload: { type: "operator_message", text, from: actor },
      maxAttempts: config.eventMaxAttempts,
    });
    deps.onEvent?.();
    reply(200, { ok: true, sessionKey, eventId: result.event?.id ?? null });
    return true;
  }

  if (section === "approvals" && parts.length === 2 && target !== undefined) {
    const { decision } = await body();
    if (decision !== "approved" && decision !== "denied") {
      throw new HttpError(400, "decision must be approved or denied");
    }
    const result = submitApproval(db, target, decision);
    deps.onEvent?.();
    reply(200, { ok: true, status: result.deferred.status, eventId: result.eventId });
    return true;
  }

  if (section === "routines" && parts.length === 3 && target !== undefined) {
    const name = target;
    switch (action) {
      case "pause":
      case "resume":
        reply(200, { ok: true, routine: setRoutinePaused(db, name, action === "pause") });
        return true;
      case "run": {
        const event = testRoutine(db, name);
        deps.onEvent?.();
        reply(200, { ok: true, eventId: event.id });
        return true;
      }
    }
  }

  if (section === "skills" && parts.length === 3 && target !== undefined && (action === "approve" || action === "reject")) {
    if (action === "approve") approveSkill(config.skillsDir, config.skillsPendingDir, target);
    else rejectSkill(config.skillsPendingDir, target);
    reply(200, { ok: true });
    return true;
  }

  if (section === "events" && parts.length === 3 && target !== undefined && action === "retry") {
    const id = Number.parseInt(target, 10);
    if (!Number.isSafeInteger(id)) throw new HttpError(400, "invalid event id");
    if (!reopenDead(db, id)) throw new HttpError(409, "only dead events can be retried");
    deps.onEvent?.();
    reply(200, { ok: true });
    return true;
  }

  if (route === "wallet/fund") {
    const { amount, note, idempotencyKey, account } = await body();
    const usd = typeof amount === "string" || typeof amount === "number" ? String(amount) : "";
    const key = typeof idempotencyKey === "string" && idempotencyKey ? idempotencyKey : randomUUID();
    const accountId = typeof account === "string" && account ? account : "inbox:default";
    try {
      fundAccount(db, {
        accountId,
        amount: parseUsd(usd),
        idempotencyKey: key,
        reason: typeof note === "string" ? note : "",
        actor: "operator",
      });
      reply(200, { ok: true, wallet: getWalletView(db, accountId) });
    } catch (error) {
      if (error instanceof LedgerError) throw new HttpError(error.status, error.message);
      throw error;
    }
    return true;
  }

  if (section === "goals" && parts.length === 3 && target !== undefined && action === "status") {
    if (!GOAL_SLUG.test(target)) throw new HttpError(400, "invalid goal slug");
    const { status } = await body();
    if (!isGoalStatus(status)) throw new HttpError(400, "status must be active, paused, completed or abandoned");
    if (!readGoal(config.memoryDir, target)) throw new HttpError(404, "unknown goal");
    try {
      reply(200, { ok: true, goal: setGoalStatus(config.memoryDir, target, status) });
    } catch (error) {
      // The only failure left is the active-goal cap on resume.
      if (error instanceof Error && /active goals/.test(error.message)) throw new HttpError(409, error.message);
      throw error;
    }
    return true;
  }

  if (route === "outreach/reopen") {
    const { topic: rawTopic } = await body();
    let topic: string;
    try {
      topic = normalizeTopic(typeof rawTopic === "string" ? rawTopic : "");
    } catch {
      throw new HttpError(400, "topic must contain letters or digits");
    }
    reply(200, { ok: true, reopened: reopenTopic(db, topic) });
    return true;
  }

  if (route === "sessions/untaint") {
    const { sessionKey: requestedKey } = await body();
    const sessionKey = typeof requestedKey === "string" ? requestedKey : "";
    const changed = clearTaint(db, sessionKey);
    if (!changed) throw new HttpError(404, "unknown session");
    reply(200, { ok: true });
    return true;
  }

  return false;
}

/** Server-sent progress events. The UI reads it with fetch, so the auth header still applies. */
function stream(live: LiveBus | undefined, req: IncomingMessage, res: ServerResponse, authorized: (() => boolean) | undefined, since: number): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
    connection: "keep-alive",
  });
  // A client that stops reading is dropped rather than buffered; it reconnects with ?since=.
  const write = (chunk: string) => {
    if (res.writableEnded) return;
    try {
      if (authorized && !authorized()) {
        res.end();
        return;
      }
    } catch {
      res.destroy();
      return;
    }
    if (!res.write(chunk)) res.destroy();
  };
  const send = (event: LiveEvent) => write(`id: ${event.seq}\nevent: live\ndata: ${JSON.stringify(event)}\n\n`);
  // The epoch changes on restart, so clients know to reset their sequence numbers.
  write(`event: hello\ndata: ${JSON.stringify({ epoch: live?.epoch ?? "", seq: live?.seq ?? 0, active: live?.active() ?? [] })}\n\n`);
  for (const event of live?.recent(since) ?? []) send(event);
  const unsubscribe = live?.subscribe(send);
  const heartbeat = setInterval(() => write(": ping\n\n"), 15_000);
  heartbeat.unref?.();
  const close = () => {
    clearInterval(heartbeat);
    unsubscribe?.();
  };
  req.on("close", close);
  res.on("close", close);
}

function clampInt(raw: string | null, min: number, max: number, fallback: number): number {
  const value = raw === null ? Number.NaN : Number.parseInt(raw, 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** Shared by requests when the runtime did not pass a monitor (tests, `once`). */
let fallbackMonitor: SystemMonitor | undefined;

/** GET /api/system: host, process, storage, loops, queue and remote-access posture. Operator only. */
export async function systemStatus(deps: ControlDeps): Promise<SystemStatus> {
  const { db, config } = deps;
  let monitor = deps.system;
  if (!monitor) {
    fallbackMonitor ??= new SystemMonitor();
    monitor = fallbackMonitor;
  }
  return {
    at: new Date().toISOString(),
    host: monitor.host(),
    process: monitor.process(),
    storage: diskUsage(config),
    database: databaseSize(config),
    loops: loopStatus(deps.health, db, config),
    queue: queueStatus(db, config, deps.live?.active().length ?? 0),
    exposure: await gatherExposure(config, deps.tailscale),
  };
}
