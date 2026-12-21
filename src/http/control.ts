import { activeSession } from "./operator.js";
import { randomUUID } from "node:crypto";
import { clearTaint, setStopped } from "../operator/control.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { insertEvent, reopenDead } from "../inbox/store.js";
import type { LiveBus, LiveEvent } from "../ops/live.js";
import { ApprovalConflict, submitApproval } from "../permissions/defer.js";
import { approveSkill, rejectSkill } from "../memory/skills.js";
import { setRoutinePaused, testRoutine } from "../timers/routines.js";
import {
  getGoalsView, getOutreachView, getPolicyView, getSecretsView, getSessionDetail, getUsage, getWalletView, listApprovals,
  listCatalog, listEvents, listMemoryFiles, listOutbox, listSchedules, listSessions, readMemory,
} from "./ui/api.js";
import { readGoal, setGoalStatus } from "../memory/goals.js";
import { normalizeTopic, reopenTopic } from "../outbox/offers.js";
import { getDashboardSnapshot } from "./ui/snapshot.js";
import type { Operator } from "./auth.js";
import type { SecretBroker } from "../secrets/broker.js";
import { LedgerError, fundAccount, parseUsd } from "../wallet/ledger.js";
import type { TailscaleClient } from "./tailscale.js";
import type { Health } from "../ops/health.js";
import { databaseSize, diskUsage, loopStatus, queueStatus, SystemMonitor } from "../ops/system.js";
import { gatherExposure } from "../ops/exposure.js";
import type { ErrorCode, SystemStatus } from "./ui/types.js";
import * as z from "zod/mini";
import {
  controlRoutes, isControlRouteName, issueText, streamRoute,
  type ControlRouteName, type ControlRoutes, type HandlerInput, type ResponseOf, type Route,
} from "./ui/contract.js";
import { InputError } from "../util/errors.js";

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

export class HttpError extends Error {
  readonly status: number;
  readonly code: ErrorCode | undefined;

  constructor(status: number, message: string, code?: ErrorCode) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

type Ctx = { deps: ControlDeps; db: Db; config: Config; actor: string };
type Handler<R extends Route> = (input: HandlerInput<R>, ctx: Ctx) => ResponseOf<R> | Promise<ResponseOf<R>>;

/** One handler per contract route; a missing route or a wrong response shape fails to compile. */
const handlers: { [K in ControlRouteName]: Handler<ControlRoutes[K]> } = {
  dashboard: (_, { db, config, deps }) => getDashboardSnapshot(db, config, deps.live),
  sessions: (_, { db }) => ({ sessions: listSessions(db) }),
  session: ({ query }, { db, config }) => {
    const detail = getSessionDetail(db, query.key, config.traceUrlTemplate);
    if (!detail) throw new HttpError(404, "unknown session");
    return detail;
  },
  approvals: ({ query }, { db }) => ({ approvals: listApprovals(db, 100, query.pending) }),
  schedules: (_, { db }) => listSchedules(db),
  catalog: (_, { config }) => listCatalog(config),
  memory: (_, { config }) => ({ files: listMemoryFiles(config.memoryDir) }),
  memoryFile: ({ query }, { config }) => readMemory(config.memoryDir, query.path),
  usage: ({ query }, { db }) => getUsage(db, query.days),
  wallet: ({ query }, { db }) => ledger(() => query.account ? getWalletView(db, query.account) : getWalletView(db)),
  policy: (_, { config }) => getPolicyView(config),
  secrets: (_, { config, db, deps }) => getSecretsView(config, db, deps.secrets),
  system: (_, { deps }) => systemStatus(deps),
  security: (_, { config, deps }) => gatherExposure(config, deps.tailscale),
  events: ({ query }, { db }) => ({ events: listEvents(db, query.status) }),
  outbox: (_, { db }) => ({ outbox: listOutbox(db) }),
  goals: (_, { db, config }) => getGoalsView(db, config),
  outreach: (_, { db, config }) => getOutreachView(db, config),
  live: ({ query }, { deps }) => ({ active: deps.live?.active() ?? [], events: deps.live?.recent(query.since) ?? [] }),

  stop: ({ body }, { config, deps, actor }) => {
    setStopped(config, body.stop, actor);
    deps.onEvent?.();
    return { ok: true, stopped: body.stop };
  },
  sendMessage: ({ body }, { db, config, deps, actor }) => {
    const sessionKey = body.sessionKey ?? `ui:${randomUUID().slice(0, 8)}`;
    const result = insertEvent(db, {
      source: "operator",
      sourceId: `ui:${randomUUID()}`,
      sessionKey,
      payload: { type: "operator_message", text: body.text, from: actor },
      maxAttempts: config.eventMaxAttempts,
    });
    deps.onEvent?.();
    return { ok: true, sessionKey, eventId: result.event?.id ?? null };
  },
  decideApproval: ({ params, body }, { db, deps }) => {
    let result: ReturnType<typeof submitApproval>;
    try {
      result = submitApproval(db, params.id, body.decision);
    } catch (error) {
      if (error instanceof ApprovalConflict) {
        throw new HttpError(/^unknown deferred call/.test(error.message) ? 404 : 409, error.message);
      }
      throw error;
    }
    deps.onEvent?.();
    return { ok: true, status: result.deferred.status, eventId: result.eventId };
  },
  pauseRoutine: ({ params }, { db }) => ({ ok: true, routine: setRoutinePaused(db, params.name, true) }),
  resumeRoutine: ({ params }, { db }) => ({ ok: true, routine: setRoutinePaused(db, params.name, false) }),
  runRoutine: ({ params }, { db, deps }) => {
    const event = testRoutine(db, params.name);
    deps.onEvent?.();
    return { ok: true, eventId: event.id };
  },
  approveSkill: ({ params }, { config }) => {
    approveSkill(config.skillsDir, config.skillsPendingDir, params.name);
    return { ok: true };
  },
  rejectSkill: ({ params }, { config }) => {
    rejectSkill(config.skillsPendingDir, params.name);
    return { ok: true };
  },
  retryEvent: ({ params }, { db, deps }) => {
    if (!reopenDead(db, params.id)) throw new HttpError(409, "only dead events can be retried");
    deps.onEvent?.();
    return { ok: true };
  },
  fundWallet: ({ body }, { db }) => ledger(() => {
    const accountId = body.account ?? "inbox:default";
    fundAccount(db, {
      accountId,
      amount: parseUsd(body.amount),
      idempotencyKey: body.idempotencyKey ?? randomUUID(),
      reason: body.note ?? "",
      actor: "operator",
    });
    return { ok: true, wallet: getWalletView(db, accountId) };
  }),
  setGoalStatus: ({ params, body }, { config }) => {
    if (!readGoal(config.memoryDir, params.slug)) throw new HttpError(404, "unknown goal");
    return { ok: true, goal: setGoalStatus(config.memoryDir, params.slug, body.status) };
  },
  reopenOutreach: ({ body }, { db }) => ({ ok: true, reopened: reopenTopic(db, normalizeTopic(body.topic)) }),
  untaintSession: ({ body }, { db }) => {
    if (!clearTaint(db, body.sessionKey)) throw new HttpError(404, "unknown session");
    return { ok: true };
  },
};

function ledger<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof LedgerError) throw new HttpError(error.status, error.message);
    throw error;
  }
}

/** Parses with a contract schema; a failure is a 400 naming the first problem. */
function parse<S extends z.ZodMiniType>(schema: S, value: unknown): z.output<S> {
  const result = z.safeParse(schema, value);
  if (!result.success) throw new HttpError(400, issueText(result.error), "invalid_request");
  return result.data;
}

type Bound = {
  method: string;
  segments: string[];
  run(raw: { params: Record<string, string>; query: Record<string, string>; body: () => Promise<Record<string, unknown>> }, ctx: Ctx): Promise<unknown>;
};

function bind<R extends Route>(def: R, handler: Handler<R>): Bound {
  return {
    method: def.method,
    segments: def.path.split("/").slice(2),
    async run(raw, ctx) {
      const input: HandlerInput<R> = {
        params: parse<R["params"]>(def.params, raw.params),
        query: parse<R["query"]>(def.query, raw.query),
        body: parse<R["body"]>(def.body, def.method === "POST" ? await raw.body() : {}),
      };
      return await handler(input, ctx);
    },
  };
}

const bindRoute = <K extends ControlRouteName>(name: K): Bound => bind<ControlRoutes[K]>(controlRoutes[name], handlers[name]);

const ROUTES: readonly Bound[] = Object.keys(controlRoutes).filter(isControlRouteName).map(bindRoute);

/** Path params when `parts` matches a route's segments, else undefined. */
function match(segments: readonly string[], parts: readonly string[]): Record<string, string> | undefined {
  if (segments.length !== parts.length) return undefined;
  const params: Record<string, string> = {};
  for (const [index, segment] of segments.entries()) {
    const part = parts[index] ?? "";
    if (segment.startsWith(":")) params[segment.slice(1)] = part;
    else if (segment !== part) return undefined;
  }
  return params;
}

/**
 * The authenticated control API behind the UI, dispatched through the route
 * table in ./ui/contract.ts. Returns false when the path is not one of its
 * routes. Callers have already checked Host, Origin and the JSON content type,
 * and authenticated the operator.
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
  let parts: string[];
  try {
    parts = url.pathname.split("/").slice(2).map((part) => decodeURIComponent(part));
  } catch {
    throw new HttpError(400, "malformed path", "invalid_request");
  }
  const actor = operator.via === "tailscale" ? `tailscale:${operator.login}` : operator.via === "password" ? "operator-password" : "operator-secret";

  if (method === "GET" && url.pathname === streamRoute.path) {
    const { since } = parse(streamRoute.query, Object.fromEntries(url.searchParams));
    stream(deps.live, req, res, operator.via !== "tailscale" && operator.expiresAt !== undefined
      ? () => Boolean(activeSession(deps, req)) : undefined, since);
    return true;
  }

  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const params = match(route.segments, parts);
    if (!params) continue;
    try {
      reply(200, await route.run({ params, query: Object.fromEntries(url.searchParams), body }, { deps, db, config, actor }));
    } catch (error) {
      if (error instanceof InputError) throw new HttpError(error.status, error.message);
      throw error;
    }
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
