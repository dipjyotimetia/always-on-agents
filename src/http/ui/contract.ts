/**
 * The control API as data: one entry per route with its method, path, zod
 * schemas for path params, query and body, and its response type. The server
 * dispatches through this table (src/http/control.ts), so a handler that
 * returns the wrong shape fails to compile; the UI and the remote CLI build
 * their requests from it, so paths and bodies cannot drift from the server.
 *
 * Browser-safe: it imports only zod/mini (small and tree-shakable) and
 * types.ts, never node:* or bun:sqlite.
 */
import * as z from "zod/mini";
import {
  BROWSER_KEYS,
  DELIVERY_DECISIONS,
  EVAL_SUITES,
  GOAL_SLUG,
  GOAL_STATUSES,
  MAX_DENIAL_REASON,
  MAX_MEMORY_FILE,
  MAX_PRESS_MS,
  MODEL_ACCESS,
  MODEL_ENGINES,
  MODEL_KEY_KINDS,
  MODEL_PROVIDERS,
  NO_REPLY_SESSION,
  SESSION_KEY,
  SIGN_IN_PROVIDERS,
  WEBHOOK_ENCODINGS,
  WEBHOOK_TYPES,
  type AlertsView,
  type AlertTestResponse,
  type ApprovalDecisionResponse,
  type ApprovalsResponse,
  TOOL_CALL_FILTERS,
  type ToolCallsResponse,
  type AuditVerifyResponse,
  type AuditResponse,
  type AuthStatusResponse,
  type BrowserFrame,
  type BrowserTabsResponse,
  type CatalogResponse,
  type CheckpointDetail,
  type CheckpointRestoredResponse,
  type CheckpointsResponse,
  type DashboardSnapshot,
  type EvalDraft,
  type EventsResponse,
  type ExposureReport,
  type FundWalletResponse,
  type GoalStatusResponse,
  type GoalsResponse,
  type LiveSnapshot,
  type LocalMcpStartResponse,
  type McpElicitationResponse,
  type McpOauthStartResponse,
  type McpServerResponse,
  type McpTestResponse,
  type LoginResponse,
  type MemoryFileResponse,
  type MemoryResponse,
  type ModelCheckResponse,
  type ModelProvidersResponse,
  type ModelSignOutResponse,
  type OfferedModelsResponse,
  type OkResponse,
  type OutboxResponse,
  type OutreachResponse,
  type PluginsResponse,
  type PolicyView,
  type ReopenResponse,
  type RoutineHistoryResponse,
  type RoutineRunResponse,
  type RoutineToggleResponse,
  type RuleResponse,
  type RulesResponse,
  type SchedulesView,
  type SecretsView,
  type SendMessageResponse,
  type SessionDetail,
  type SessionsResponse,
  type StopResponse,
  type StreamHello,
  type SystemStatus,
  type TasksResponse,
  type UpdateStatus,
  type UsageResponse,
  type SaveModelKeyResponse,
  type UseModelResponse,
  type WalletView,
  type WebhookSavedResponse,
  type WebhooksResponse,
  type WhoamiResponse,
} from "./types.js";

/* ---------- route definitions ---------- */

/** Carries a route's response type. The value is empty; only the type matters. */
export type Returns<T> = { readonly response?: T };
const returns = <T>(): Returns<T> => ({});

type Schema = z.ZodMiniType;
type Method = "GET" | "POST";
type ApiPath = `/api/${string}`;

const memoryPath = z.string().check(z.minLength(1, "path required"), z.maxLength(1_000, "path too long"));

/** No input: parses any object to {}. */
const NONE = z.object({});
type None = typeof NONE;

type RouteSpec = {
  method: Method;
  /** `:name` segments are path params, parsed by `params`. */
  path: ApiPath;
  params?: Schema;
  query?: Schema;
  body?: Schema;
  returns: Returns<unknown>;
};

export type Route = {
  method: Method;
  path: ApiPath;
  params: Schema;
  query: Schema;
  body: Schema;
  returns: Returns<unknown>;
};

type Part<D, K extends string> = D extends Record<K, infer S extends Schema> ? S : None;

type Normalized<D extends RouteSpec> = {
  method: D["method"];
  path: D["path"];
  params: Part<D, "params">;
  query: Part<D, "query">;
  body: Part<D, "body">;
  returns: D["returns"];
};

function route<const D extends RouteSpec>(spec: D): Normalized<D>;
function route(spec: RouteSpec): Route {
  return { ...spec, params: spec.params ?? NONE, query: spec.query ?? NONE, body: spec.body ?? NONE };
}

/* ---------- shared field schemas ---------- */

const MAX_MESSAGE_CHARS = 20_000;

/** A query integer, clamped into range; anything unparsable is the fallback. */
function int(min: number, max: number, fallback: number) {
  return z.pipe(
    z.optional(z.union([z.number(), z.string()])),
    z.transform((raw) => {
      const value =
        typeof raw === "number" ? Math.trunc(raw) : raw === undefined ? Number.NaN : Number.parseInt(raw, 10);
      return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
    }),
  );
}

/** A query flag: true for true, "1" or "true". */
const flag = z.pipe(
  z.optional(z.union([z.boolean(), z.string()])),
  z.transform((raw) => raw === true || raw === "1" || raw === "true"),
);

/** An optional string where "" means absent. */
const optionalText = z.pipe(
  z.optional(z.string()),
  z.transform((raw) => raw || undefined),
);

/** One page of a list: ?cursor= from the previous page's nextCursor, ?limit= rows (default 50). */
const paging = {
  cursor: z.optional(z.string().check(z.maxLength(400, "invalid cursor"))),
  limit: int(1, 200, 50),
};

/** Words to look for; the lists that take it search everything stored, not only the page. */
const q = z.pipe(
  z.optional(z.string().check(z.maxLength(200, "search text too long"))),
  z.transform((raw) => raw?.trim() || undefined),
);

const segment = (error: string) => z.string().check(z.minLength(1, error), z.maxLength(200, error));
const name = z.object({ name: segment("invalid name") });
const modelProvider = z.object({ id: z.enum(MODEL_PROVIDERS, "unknown provider") });
const signInProvider = z.object({ id: z.enum(SIGN_IN_PROVIDERS, "this provider has no sign-in") });
const rowId = (error: string) =>
  z.object({
    id: z.pipe(
      z.string().check(z.regex(/^\d{1,15}$/, error)),
      z.transform((id) => Number.parseInt(id, 10)),
    ),
  });
const checkpointId = z.object({ id: z.string().check(z.regex(/^[0-9a-f]{4,40}$/, "invalid checkpoint id")) });
const alertDevice = z.object({ id: z.string().check(z.regex(/^[0-9a-f]{16}$/, "invalid device id")) });
const tabKey = segment("key required");
/** The operator's screen, within what a page can sensibly be laid out for. */
const viewport = { width: int(320, 1_600, 1_280), height: int(400, 1_200, 900) };
const coordinate = z.number().check(z.gte(0), z.lte(4_000));
const mcpIdField = z
  .string({ error: "id required" })
  .check(z.minLength(1, "id required"), z.maxLength(200, "invalid id"));
const mcpId = z.object({ id: mcpIdField });

/* ---------- the control API ---------- */

/** Every route of the authenticated control API, dispatched by src/http/control.ts. */
export const controlRoutes = {
  dashboard: route({ method: "GET", path: "/api/dashboard", returns: returns<DashboardSnapshot>() }),
  sessions: route({
    method: "GET",
    path: "/api/sessions",
    query: z.object({ q, ...paging }),
    returns: returns<SessionsResponse>(),
  }),
  session: route({
    method: "GET",
    path: "/api/session",
    query: z.object({ key: segment("key required") }),
    returns: returns<SessionDetail>(),
  }),
  approvals: route({
    method: "GET",
    path: "/api/approvals",
    query: z.object({ pending: flag }),
    returns: returns<ApprovalsResponse>(),
  }),
  /** The devices that are told when an approval waits (src/ops/push.ts). */
  alerts: route({ method: "GET", path: "/api/alerts", returns: returns<AlertsView>() }),
  addAlertDevice: route({
    method: "POST",
    path: "/api/alerts/devices",
    body: z.object({
      endpoint: z.string().check(z.minLength(1, "endpoint required"), z.maxLength(2_000, "endpoint too long")),
      label: z.string().check(z.trim(), z.minLength(1, "label required"), z.maxLength(80, "label too long")),
    }),
    returns: returns<AlertsView>(),
  }),
  removeAlertDevice: route({
    method: "POST",
    path: "/api/alerts/devices/:id/remove",
    params: alertDevice,
    returns: returns<AlertsView>(),
  }),
  testAlert: route({
    method: "POST",
    path: "/api/alerts/devices/:id/test",
    params: alertDevice,
    returns: returns<AlertTestResponse>(),
  }),
  tasks: route({ method: "GET", path: "/api/tasks", returns: returns<TasksResponse>() }),
  stopTask: route({
    method: "POST",
    path: "/api/tasks/:id/stop",
    params: z.object({ id: segment("invalid task id") }),
    returns: returns<OkResponse>(),
  }),
  schedules: route({ method: "GET", path: "/api/schedules", returns: returns<SchedulesView>() }),
  catalog: route({ method: "GET", path: "/api/catalog", returns: returns<CatalogResponse>() }),
  memory: route({ method: "GET", path: "/api/memory", returns: returns<MemoryResponse>() }),
  memoryFile: route({
    method: "GET",
    path: "/api/memory/file",
    query: z.object({ path: memoryPath }),
    returns: returns<MemoryFileResponse>(),
  }),
  editMemory: route({
    method: "POST",
    path: "/api/memory/file",
    body: z.object({
      path: memoryPath,
      version: z.string(),
      content: z.string().check(z.maxLength(MAX_MEMORY_FILE, "content too long")),
    }),
    returns: returns<MemoryFileResponse>(),
  }),
  removeMemory: route({
    method: "POST",
    path: "/api/memory/file/remove",
    body: z.object({ path: memoryPath, version: z.string() }),
    returns: returns<OkResponse>(),
  }),
  usage: route({
    method: "GET",
    path: "/api/usage",
    query: z.object({ days: int(1, 90, 14) }),
    returns: returns<UsageResponse>(),
  }),
  wallet: route({
    method: "GET",
    path: "/api/wallet",
    query: z.object({ account: optionalText }),
    returns: returns<WalletView>(),
  }),
  policy: route({ method: "GET", path: "/api/policy", returns: returns<PolicyView>() }),
  /** Rules the operator adds on top of the policy (src/policy/rules.ts checks them). */
  rules: route({ method: "GET", path: "/api/rules", returns: returns<RulesResponse>() }),
  addRule: route({
    method: "POST",
    path: "/api/rules",
    body: z.object({
      tool: z
        .string({ error: "tool required" })
        .check(z.trim(), z.minLength(1, "tool required"), z.maxLength(200, "tool too long")),
      decision: z.enum(["allow", "ask", "deny"], { error: "decision must be allow, ask or deny" }),
      command: optionalText,
      cwd: optionalText,
      path: optionalText,
      host: optionalText,
      note: optionalText,
      days: z.optional(z.number({ error: "days must be a number" })),
    }),
    returns: returns<RuleResponse>(),
  }),
  removeRule: route({
    method: "POST",
    path: "/api/rules/:id/remove",
    params: rowId("invalid rule id"),
    returns: returns<OkResponse>(),
  }),
  audit: route({ method: "GET", path: "/api/audit", query: z.object(paging), returns: returns<AuditResponse>() }),
  verifyAudit: route({
    method: "GET",
    path: "/api/audit/verify",
    query: z.object({ head: optionalText }),
    returns: returns<AuditVerifyResponse>(),
  }),
  toolCalls: route({
    method: "GET",
    path: "/api/tool-calls",
    query: z.object({
      show: z._default(z.enum(TOOL_CALL_FILTERS, "show must be all, flagged or denied"), "all"),
      session: optionalText,
      ...paging,
    }),
    returns: returns<ToolCallsResponse>(),
  }),
  secrets: route({ method: "GET", path: "/api/secrets", returns: returns<SecretsView>() }),
  system: route({ method: "GET", path: "/api/system", returns: returns<SystemStatus>() }),
  updates: route({ method: "GET", path: "/api/updates", returns: returns<UpdateStatus>() }),
  checkUpdates: route({ method: "POST", path: "/api/updates/check", returns: returns<UpdateStatus>() }),
  security: route({ method: "GET", path: "/api/security", returns: returns<ExposureReport>() }),
  events: route({
    method: "GET",
    path: "/api/events",
    query: z.object({ status: optionalText, q, ...paging }),
    returns: returns<EventsResponse>(),
  }),
  outbox: route({
    method: "GET",
    path: "/api/outbox",
    query: z.object({ q, ...paging }),
    returns: returns<OutboxResponse>(),
  }),
  goals: route({ method: "GET", path: "/api/goals", returns: returns<GoalsResponse>() }),
  outreach: route({ method: "GET", path: "/api/outreach", returns: returns<OutreachResponse>() }),
  live: route({
    method: "GET",
    path: "/api/live",
    query: z.object({ since: int(0, Number.MAX_SAFE_INTEGER, 0) }),
    returns: returns<LiveSnapshot>(),
  }),

  plugins: route({ method: "GET", path: "/api/plugins", returns: returns<PluginsResponse>() }),
  checkPlugin: route({
    method: "POST",
    path: "/api/plugins/:name/check",
    params: name,
    returns: returns<OkResponse>(),
  }),

  modelProviders: route({ method: "GET", path: "/api/models", returns: returns<ModelProvidersResponse>() }),
  useModel: route({
    method: "POST",
    path: "/api/models/:id/use",
    params: modelProvider,
    body: z.object({
      access: z.enum(MODEL_ACCESS, "unknown way to pay"),
      engine: z.enum(MODEL_ENGINES, "unknown engine"),
      model: z.string().check(z.trim(), z.minLength(1, "name a model"), z.maxLength(200, "that name is too long")),
      /** Switch even if the provider does not confirm the model, as for a server without a model list. */
      unchecked: z.optional(z.boolean()),
    }),
    returns: returns<UseModelResponse>(),
  }),
  resetModel: route({ method: "POST", path: "/api/models/reset", returns: returns<ModelProvidersResponse>() }),
  /** Stored on the agent's machine, and never sent back. */
  saveModelKey: route({
    method: "POST",
    path: "/api/models/:id/key",
    params: modelProvider,
    body: z.object({
      kind: z.enum(MODEL_KEY_KINDS, "unknown kind of key"),
      key: z
        .string()
        .check(
          z.trim(),
          z.minLength(8, "that is too short for a key"),
          z.maxLength(1_000, "that is too long for a key"),
          z.regex(/^[\x21-\x7e]+$/, "a key has no spaces or line breaks"),
        ),
      /** Keep it although the provider could not be asked about it. */
      unchecked: z.optional(z.boolean()),
    }),
    returns: returns<SaveModelKeyResponse>(),
  }),
  removeModelKey: route({
    method: "POST",
    path: "/api/models/:id/key/remove",
    params: modelProvider,
    body: z.object({ kind: z.enum(MODEL_KEY_KINDS, "unknown kind of key") }),
    returns: returns<ModelProvidersResponse>(),
  }),
  /** Asks the provider, so it is read only when the operator chooses a model. */
  offeredModels: route({
    method: "GET",
    path: "/api/models/:id/offered",
    params: modelProvider,
    query: z.object({ access: z.enum(MODEL_ACCESS, "unknown way to pay") }),
    returns: returns<OfferedModelsResponse>(),
  }),
  checkModel: route({
    method: "POST",
    path: "/api/models/:id/check",
    params: modelProvider,
    returns: returns<ModelCheckResponse>(),
  }),
  startModelSignIn: route({
    method: "POST",
    path: "/api/models/:id/sign-in",
    params: signInProvider,
    body: z.object({ newAccount: z.optional(z.boolean()) }),
    returns: returns<ModelProvidersResponse>(),
  }),
  finishModelSignIn: route({
    method: "POST",
    path: "/api/models/:id/finish",
    params: signInProvider,
    /** The code, or the address of the page the sign-in ended on. */
    body: z.object({ answer: z.string().check(z.trim(), z.minLength(1, "paste the answer"), z.maxLength(8_000)) }),
    returns: returns<ModelProvidersResponse>(),
  }),
  cancelModelSignIn: route({
    method: "POST",
    path: "/api/models/:id/cancel",
    params: signInProvider,
    returns: returns<OkResponse>(),
  }),
  modelSignOut: route({
    method: "POST",
    path: "/api/models/:id/sign-out",
    params: signInProvider,
    returns: returns<ModelSignOutResponse>(),
  }),

  webhooks: route({ method: "GET", path: "/api/webhooks", returns: returns<WebhooksResponse>() }),
  /** src/webhooks/config.ts checks the rest: names, header rules and secret references. */
  saveWebhook: route({
    method: "POST",
    path: "/api/webhooks",
    body: z.object({
      name: segment("invalid name"),
      type: z.enum(WEBHOOK_TYPES, { error: "unknown webhook type" }),
      events: z._default(z.array(z.string()), []),
      header: optionalText,
      prefix: optionalText,
      encoding: z.optional(z.enum(WEBHOOK_ENCODINGS, { error: "encoding must be hex or base64" })),
      enabled: z._default(z.boolean(), true),
      /** One of these at most: the secret itself, where to read it, or true for a new one. None keeps the stored one. */
      secret: z.optional(z.string().check(z.maxLength(8_000, "secret too long"))),
      secretRef: optionalText,
      newSecret: z._default(z.boolean(), false),
      /** Refuse to change a webhook that exists. */
      create: z._default(z.boolean(), false),
    }),
    returns: returns<WebhookSavedResponse>(),
  }),
  removeWebhook: route({
    method: "POST",
    path: "/api/webhooks/:name/remove",
    params: name,
    returns: returns<OkResponse>(),
  }),

  checkpoints: route({ method: "GET", path: "/api/checkpoints", returns: returns<CheckpointsResponse>() }),
  checkpoint: route({
    method: "GET",
    path: "/api/checkpoints/:id",
    params: checkpointId,
    returns: returns<CheckpointDetail>(),
  }),
  restoreCheckpoint: route({
    method: "POST",
    path: "/api/checkpoints/:id/restore",
    params: checkpointId,
    /** Without a file, the whole workspace. */
    body: z.object({
      file: z.optional(z.string().check(z.minLength(1, "invalid file"), z.maxLength(4_000, "invalid file"))),
    }),
    returns: returns<CheckpointRestoredResponse>(),
  }),

  browserTabs: route({ method: "GET", path: "/api/browser", returns: returns<BrowserTabsResponse>() }),
  browserFrame: route({
    method: "GET",
    path: "/api/browser/frame",
    query: z.object({ key: tabKey }),
    returns: returns<BrowserFrame>(),
  }),
  browserOpen: route({
    method: "POST",
    path: "/api/browser/open",
    body: z.object({
      url: z
        .string({ error: "url required" })
        .check(z.trim(), z.minLength(1, "url required"), z.maxLength(4_000, "url too long")),
      /** A tab already taken over; without it, the operator's own. */
      key: optionalText,
      ...viewport,
    }),
    returns: returns<BrowserFrame>(),
  }),
  /** Take a tab over, or hand it back to the agent. */
  browserControl: route({
    method: "POST",
    path: "/api/browser/control",
    body: z.object({ key: tabKey, take: z.boolean({ error: "take must be true or false" }), ...viewport }),
    returns: returns<BrowserFrame>(),
  }),
  browserInput: route({
    method: "POST",
    path: "/api/browser/input",
    body: z.object({
      key: tabKey,
      action: z.discriminatedUnion(
        "type",
        [
          z.object({ type: z.literal("click"), x: coordinate, y: coordinate }),
          z.object({
            type: z.literal("drag"),
            points: z
              .array(z.object({ x: coordinate, y: coordinate, at: z.number().check(z.gte(0), z.lte(MAX_PRESS_MS)) }))
              .check(z.minLength(1), z.maxLength(1_000)),
          }),
          z.object({
            type: z.literal("text"),
            text: z.string().check(z.minLength(1), z.maxLength(2_000, "text too long")),
          }),
          z.object({ type: z.literal("key"), key: z.enum(BROWSER_KEYS) }),
          z.object({ type: z.literal("scroll"), by: z.number().check(z.gte(-5_000), z.lte(5_000)) }),
          z.object({ type: z.literal("back") }),
          z.object({ type: z.literal("reload") }),
          z.object({ type: z.literal("page"), index: z.number().check(z.gte(0), z.lte(50)) }),
        ],
        { error: "unknown browser action" },
      ),
    }),
    returns: returns<BrowserFrame>(),
  }),
  browserClose: route({
    method: "POST",
    path: "/api/browser/close",
    body: z.object({ key: tabKey }),
    returns: returns<OkResponse>(),
  }),

  stop: route({
    method: "POST",
    path: "/api/control/stop",
    // Without a body this stops: the kill switch should not depend on getting one right.
    body: z.object({ stop: z._default(z.boolean(), true) }),
    returns: returns<StopResponse>(),
  }),
  sendMessage: route({
    method: "POST",
    path: "/api/messages",
    body: z.object({
      text: z
        .string({ error: "text required" })
        .check(
          z.trim(),
          z.minLength(1, "text required"),
          z.maxLength(MAX_MESSAGE_CHARS, `text too long: at most ${MAX_MESSAGE_CHARS} characters`),
        ),
      sessionKey: z.pipe(
        z.optional(
          z.string({ error: "invalid session key" }).check(
            z.refine(
              (key) => !NO_REPLY_SESSION.test(key),
              "a background task and a single event take no messages; write in another conversation",
            ),
            z.refine((key) => key === "" || SESSION_KEY.test(key), "invalid session key"),
          ),
        ),
        z.transform((key) => key || undefined),
      ),
      /** Made by the client, one per message: sending it again after a lost answer does not queue a second one. */
      id: z.optional(z.uuid({ error: "id must be a UUID" })),
      /** Stop what runs in this conversation, so the message is read now and not after it. */
      stopRun: z.optional(z.boolean()),
    }),
    returns: returns<SendMessageResponse>(),
  }),
  draftEval: route({
    method: "POST",
    path: "/api/sessions/eval-draft",
    body: z.object({
      sessionKey: z.string({ error: "sessionKey required" }).check(z.minLength(1, "sessionKey required")),
      suite: z.enum(EVAL_SUITES, { error: "unknown suite" }),
      problem: z
        .string({ error: "say what went wrong" })
        .check(z.trim(), z.minLength(1, "say what went wrong"), z.maxLength(500, "problem too long")),
    }),
    returns: returns<EvalDraft>(),
  }),
  stopRun: route({
    method: "POST",
    path: "/api/runs/stop",
    body: z.object({
      sessionKey: z.string({ error: "sessionKey required" }).check(
        z.minLength(1, "sessionKey required"),
        z.refine((key) => !key.startsWith("task:"), "stop a background task under Live runs"),
      ),
    }),
    returns: returns<OkResponse>(),
  }),
  decideApproval: route({
    method: "POST",
    path: "/api/approvals/:id",
    params: z.object({ id: segment("invalid approval id") }),
    body: z.object({
      decision: z.enum(["approved", "denied"], { error: "decision must be approved or denied" }),
      /** With an approval: also add the rule the approval offers as `remember`. */
      remember: z._default(z.boolean({ error: "remember must be true or false" }), false),
      /** With a denial: why, or what to do instead. The agent reads it as the operator's words. */
      reason: z.optional(z.string().check(z.trim(), z.maxLength(MAX_DENIAL_REASON, "reason too long"))),
    }),
    returns: returns<ApprovalDecisionResponse>(),
  }),
  saveRoutine: route({
    method: "POST",
    path: "/api/routines",
    body: z.object({
      name: segment("invalid name"),
      instruction: z._default(z.string().check(z.maxLength(8_000, "instruction too long")), ""),
      /** Seconds, "cron:EXPR" or "@daily". Either this or trigger. */
      schedule: optionalText,
      /** Checked in src/timers/triggers.ts. */
      trigger: z.optional(z.record(z.string(), z.unknown())),
      agent: optionalText,
      skill: optionalText,
      /** Refuse to change a routine that exists. */
      create: z._default(z.boolean(), false),
    }),
    returns: returns<RoutineToggleResponse>(),
  }),
  deleteRoutine: route({
    method: "POST",
    path: "/api/routines/:name/delete",
    params: name,
    returns: returns<OkResponse>(),
  }),
  routineHistory: route({
    method: "GET",
    path: "/api/routines/:name/history",
    params: name,
    returns: returns<RoutineHistoryResponse>(),
  }),
  pauseRoutine: route({
    method: "POST",
    path: "/api/routines/:name/pause",
    params: name,
    returns: returns<RoutineToggleResponse>(),
  }),
  resumeRoutine: route({
    method: "POST",
    path: "/api/routines/:name/resume",
    params: name,
    returns: returns<RoutineToggleResponse>(),
  }),
  runRoutine: route({
    method: "POST",
    path: "/api/routines/:name/run",
    params: name,
    returns: returns<RoutineRunResponse>(),
  }),
  /** Turn on a routine the runtime brings (heartbeat, dream), or change its times. */
  enableRoutine: route({
    method: "POST",
    path: "/api/routines/:name/enable",
    params: name,
    body: z.object({ cron: optionalText }),
    returns: returns<RoutineToggleResponse>(),
  }),
  cancelTimer: route({
    method: "POST",
    path: "/api/timers/:id/cancel",
    params: rowId("invalid timer id"),
    returns: returns<OkResponse>(),
  }),
  approveSkill: route({
    method: "POST",
    path: "/api/skills/:name/approve",
    params: name,
    /** The `version` that was read. Another proposal waiting under this name by now is refused, not installed. */
    body: z.object({ version: z.optional(z.string()) }),
    returns: returns<OkResponse>(),
  }),
  rejectSkill: route({
    method: "POST",
    path: "/api/skills/:name/reject",
    params: name,
    returns: returns<OkResponse>(),
  }),
  retryEvent: route({
    method: "POST",
    path: "/api/events/:id/retry",
    params: rowId("invalid event id"),
    returns: returns<OkResponse>(),
  }),
  resolveDelivery: route({
    method: "POST",
    path: "/api/outbox/:id/resolve",
    params: rowId("invalid message id"),
    body: z.object({ decision: z.enum(DELIVERY_DECISIONS, { error: "decision must be retry, sent or missing" }) }),
    returns: returns<OkResponse>(),
  }),
  fundWallet: route({
    method: "POST",
    path: "/api/wallet/fund",
    body: z.object({
      amount: z.pipe(z.union([z.string(), z.number()], { error: "amount required" }), z.transform(String)),
      note: z.optional(z.string().check(z.maxLength(500, "note too long"))),
      idempotencyKey: optionalText,
      account: optionalText,
    }),
    returns: returns<FundWalletResponse>(),
  }),
  setGoalStatus: route({
    method: "POST",
    path: "/api/goals/:slug/status",
    params: z.object({ slug: z.string().check(z.regex(GOAL_SLUG, "invalid goal slug")) }),
    body: z.object({
      status: z.enum(GOAL_STATUSES, { error: "status must be active, paused, completed or abandoned" }),
    }),
    returns: returns<GoalStatusResponse>(),
  }),
  reopenOutreach: route({
    method: "POST",
    path: "/api/outreach/reopen",
    body: z.object({
      topic: z.string({ error: "topic must contain letters or digits" }).check(z.maxLength(200, "topic too long")),
    }),
    returns: returns<ReopenResponse>(),
  }),
  untaintSession: route({
    method: "POST",
    path: "/api/sessions/untaint",
    body: z.object({
      sessionKey: z.string({ error: "invalid session key" }).check(z.regex(SESSION_KEY, "invalid session key")),
    }),
    returns: returns<OkResponse>(),
  }),

  /* MCP server settings. Store and bridge errors become 400 (bad settings) or 502 (the server failed). */
  saveMcpServer: route({
    method: "POST",
    path: "/api/mcp/servers",
    // The store validates the settings themselves: it owns defaults, secret handling and URL checks.
    body: z.record(z.string(), z.unknown()),
    returns: returns<McpServerResponse>(),
  }),
  deleteMcpServer: route({
    method: "POST",
    path: "/api/mcp/servers/delete",
    body: mcpId,
    returns: returns<OkResponse>(),
  }),
  testMcpServer: route({
    method: "POST",
    path: "/api/mcp/servers/test",
    body: mcpId,
    returns: returns<McpTestResponse>(),
  }),
  /** Try a server of mcp.json again. It answers how that went, also when it failed. */
  startLocalMcpServer: route({
    method: "POST",
    path: "/api/mcp/local/:name/start",
    params: name,
    returns: returns<LocalMcpStartResponse>(),
  }),
  startMcpOauth: route({
    method: "POST",
    path: "/api/mcp/oauth/start",
    body: mcpId,
    returns: returns<McpOauthStartResponse>(),
  }),
  answerMcpElicitation: route({
    method: "POST",
    path: "/api/mcp/elicitations",
    body: z.object({ id: mcpIdField, answers: z.optional(z.unknown()) }),
    returns: returns<McpElicitationResponse>(),
  }),
} as const;

export type ControlRoutes = typeof controlRoutes;
export type ControlRouteName = keyof ControlRoutes;

export function isControlRouteName(value: string): value is ControlRouteName {
  return Object.hasOwn(controlRoutes, value);
}

/** Server-sent progress events, read with fetch (src/http/control.ts streams it). The first frame is StreamHello. */
export const streamRoute = route({
  method: "GET",
  path: "/api/stream",
  /** `epoch` is the one `since` was counted in: after a restart the numbers begin again, so everything is new. */
  query: z.object({ since: int(0, Number.MAX_SAFE_INTEGER, 0), epoch: optionalText }),
  returns: returns<StreamHello>(),
});

/* ---------- sign-in (src/http/server.ts and src/http/operator.ts) ---------- */

export const authRoutes = {
  whoami: route({ method: "GET", path: "/api/whoami", returns: returns<WhoamiResponse>() }),
  status: route({ method: "GET", path: "/api/auth/status", returns: returns<AuthStatusResponse>() }),
  login: route({
    method: "POST",
    path: "/api/auth/login",
    body: z.object({
      password: z.string().check(
        z.minLength(1),
        z.refine((value) => new TextEncoder().encode(value).length <= 1024),
      ),
      /** "cli" returns the bearer token instead of setting a cookie. */
      client: z.optional(z.string()),
    }),
    returns: returns<LoginResponse>(),
  }),
  logout: route({ method: "POST", path: "/api/auth/logout", returns: returns<OkResponse>() }),
} as const;

/** Every route a client can call. */
export const api = { ...controlRoutes, ...authRoutes } as const;

/* ---------- types derived from a route ---------- */

export type ResponseOf<R extends Route> = R["returns"] extends Returns<infer T> ? T : never;

/** What a handler receives: the parsed and transformed input. */
export type HandlerInput<R extends Route> = {
  params: z.output<R["params"]>;
  query: z.output<R["query"]>;
  body: z.output<R["body"]>;
};

type ArgPart<K extends string, S extends Schema> = [keyof z.input<S>] extends [never]
  ? unknown
  : Record<string, never> extends z.input<S>
    ? { [P in K]?: z.input<S> }
    : { [P in K]: z.input<S> };

type Merged<R extends Route> = ArgPart<"params", R["params"]> &
  ArgPart<"query", R["query"]> &
  ArgPart<"body", R["body"]>;

/** What a client sends: the schemas' input types, with only the parts the route takes. */
export type CallArgs<R extends Route> = unknown extends Merged<R> ? Record<string, never> : Merged<R>;

/* ---------- request building, shared by the UI and the CLI ---------- */

function entries(value: unknown): [string, unknown][] {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? Object.entries(value) : [];
}

/** The path with params filled in and the query appended. Throws on a missing param. */
export function routeUrl(target: Route, args: { params?: unknown; query?: unknown } = {}): string {
  const params = new Map(entries(args.params));
  const path = target.path.replace(/:([A-Za-z]+)/g, (_match, key: string) => {
    const value = params.get(key);
    if (typeof value !== "string" && typeof value !== "number") throw new Error(`missing path param ${key}`);
    return encodeURIComponent(String(value));
  });
  const search = new URLSearchParams();
  for (const [key, value] of entries(args.query)) {
    if (value === undefined || value === null || value === "") continue;
    search.set(
      key,
      typeof value === "boolean" ? (value ? "1" : "0") : typeof value === "string" ? value : JSON.stringify(value),
    );
  }
  const query = search.toString();
  return query ? `${path}?${query}` : path;
}

/** The first problem a schema found, as one line for an error body or a toast. */
export function issueText(error: z.core.$ZodError): string {
  const [issue] = error.issues;
  if (!issue) return "invalid request";
  const where = issue.path.map(String).join(".");
  // Custom messages already say which field; zod's defaults need the path.
  return where && /^Invalid|^Too (big|small)/.test(issue.message) ? `${where}: ${issue.message}` : issue.message;
}
