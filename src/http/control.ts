import { activeSession } from "./operator.js";
import { HttpError } from "./errors.js";
import type { Reply } from "./respond.js";
import { systemStatus } from "./system-status.js";
import { randomUUID } from "node:crypto";
import { clearTaint, setStopped } from "../operator/control.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "../core/config.js";
import { assertRunnable } from "../core/config-checks.js";
import { isSessionTainted, withTransaction, type Db } from "../core/db.js";
import { insertEvent, reopenDead } from "../inbox/store.js";
import { listTasks, stopTask } from "../inbox/tasks.js";
import type { LiveBus, LiveEvent } from "../ops/live.js";
import { ApprovalConflict, getDeferredCall, pendingHandovers, submitApproval } from "../permissions/defer.js";
import { approveSkill, rejectSkill } from "../memory/skills.js";
import { editMemoryFile, removeMemoryFile } from "../memory/store.js";
import { deleteRoutine, findRoutine, parseRoutineSchedule, setRoutinePaused, testRoutine } from "../timers/routines.js";
import { assertNotManaged, saveRequestedRoutine } from "../timers/routine-request.js";
import { recordAudit } from "../ops/audit.js";
import { verifyLogs } from "../ops/tool-log.js";
import { addStandingRule, listStandingRules, removeStandingRule, ruleTools } from "../policy/rules.js";
import {
  commandsSandboxed,
  getAuditPage,
  getGoalsView,
  getOutreachView,
  getPolicyView,
  getRoutineHistory,
  rememberedRule,
  ruleView,
  getSecretsView,
  getSessionDetail,
  getToolCallPage,
  getUsage,
  getWalletView,
  listApprovals,
  listCatalog,
  listEvents,
  routineView,
  listMemoryFiles,
  listOutbox,
  pendingSkillVersion,
  listSchedules,
  listSessions,
  readMemory,
} from "./ui/api.js";
import { readGoal, setGoalStatus } from "../memory/goals.js";
import { resolveDelivery } from "../outbox/store.js";
import { normalizeTopic, reopenTopic } from "../outbox/offers.js";
import { getDashboardSnapshot } from "./ui/snapshot.js";
import type { Operator } from "./auth.js";
import type { SecretBroker } from "../secrets/broker.js";
import { LedgerError, fundAccount, parseUsd } from "../wallet/ledger.js";
import type { TailscaleClient } from "../ops/tailscale.js";
import type { Health } from "../ops/health.js";
import type { SystemMonitor } from "../ops/system.js";
import { gatherExposure } from "../ops/exposure.js";
import type { ModelAccess, ModelKeyKind, ModelProviderId, StreamChanged } from "./ui/types.js";
import { ChangeWatcher } from "../ops/changes.js";
import type { PushAlerts } from "../ops/push.js";
import * as z from "zod/mini";
import {
  controlRoutes,
  isControlRouteName,
  issueText,
  streamRoute,
  type ControlRouteName,
  type ControlRoutes,
  type HandlerInput,
  type ResponseOf,
  type Route,
} from "./ui/contract.js";
import { log } from "../ops/log.js";
import { recordOrEmpty, stringField, tryParseJson } from "../util/json.js";
import { errorMessage, InputError } from "../util/errors.js";
import { cancelTimer } from "../timers/store.js";
import { enableManagedRoutine } from "../timers/managed.js";
import { describeCheckpoint, listCheckpoints, rollback } from "../tools/checkpoint.js";
import { listWebhooks, removeWebhook, saveWebhook } from "../webhooks/manage.js";
import { beginOauth, submitElicitation, testMcpServer } from "../mcp/bridge.js";
import { McpConfigError } from "../mcp/protocol.js";
import { safeMcpMessage } from "../mcp/sdk.js";
import type { BrowserManager } from "../tools/browser.js";
import { act, frame, listTabs, openPage, takeOver } from "../tools/browser-operator.js";
import { inUse, type ModelSignIns } from "../agent/brains/sign-ins.js";
import { openRouterSignedIn } from "../agent/brains/openrouter-auth.js";
import { sdkSandboxProblem } from "../agent/sdk/process.js";
import { resolveSandbox } from "../tools/sandbox.js";
import { defaultModel } from "../agent/brains/label.js";
import {
  chooseModel,
  dropModelChoice,
  offersWay,
  withChoice,
  withoutChoice,
  type ModelChoice,
} from "../core/model-choice.js";
import { dropKey, keyField, keySource, storeKey, withoutStoredKey, type KeyField } from "../core/stored-keys.js";
import { checkProvider, listModels } from "../ops/provider-check.js";
import { failureKind, SignInNeeded } from "../util/failures.js";
import type { PluginHost } from "../plugins/host.js";
import { deleteMcpServer, listMcpServers, saveMcpServer } from "../mcp/store.js";

export type ControlDeps = {
  db: Db;
  config: Config;
  serveListener?: boolean;
  tailscale?: TailscaleClient | undefined;
  health?: Health | undefined;
  system?: SystemMonitor | undefined;
  live?: LiveBus | undefined;
  changes?: ChangeWatcher | undefined;
  onEvent?: (() => void) | undefined;
  secrets?: SecretBroker | undefined;
  plugins?: PluginHost | undefined;
  browser?: BrowserManager | undefined;
  signIns?: ModelSignIns | undefined;
  push?: PushAlerts | undefined;
};

type Ctx = {
  deps: ControlDeps;
  db: Db;
  config: Config;
  actor: string;
  /** This server's own origin as the operator's browser reaches it, for the MCP OAuth redirect. */
  origin(): string;
};
type Handler<R extends Route> = (input: HandlerInput<R>, ctx: Ctx) => ResponseOf<R> | Promise<ResponseOf<R>>;

/** One handler per contract route; a missing route or a wrong response shape fails to compile. */
const handlers: { [K in ControlRouteName]: Handler<ControlRoutes[K]> } = {
  dashboard: (_, { db, config, deps }) => getDashboardSnapshot(db, config, deps.plugins?.notWorking()),
  sessions: ({ query }, { db }) => {
    const { rows, nextCursor } = listSessions(db, query.limit, query.cursor, query.q);
    return { sessions: rows, nextCursor };
  },
  session: ({ query }, { db, config }) => {
    const detail = getSessionDetail(db, query.key, config.traceUrlTemplate);
    if (!detail) throw new HttpError(404, "unknown session");
    return detail;
  },
  approvals: ({ query }, { db, config }) => ({
    approvals: listApprovals(db, config, query.pending ? -1 : 100, query.pending),
  }),
  alerts: (_, { deps }) => alertsOf(deps).view(),
  addAlertDevice: ({ body }, { db, deps, actor }) => {
    const alerts = alertsOf(deps);
    alerts.add(body.endpoint, body.label);
    recordAudit(db, { actor, action: "alerts.on", target: body.label });
    return alerts.view();
  },
  removeAlertDevice: ({ params }, { db, deps, actor }) => {
    const alerts = alertsOf(deps);
    recordAudit(db, { actor, action: "alerts.off", target: alerts.remove(params.id) });
    return alerts.view();
  },
  testAlert: async ({ params }, { deps }) => {
    const alerts = alertsOf(deps);
    const result = await alerts.test(params.id);
    return { ...alerts.view(), ...result };
  },
  tasks: (_, { db }) => ({ tasks: listTasks(db, "default") }),
  stopTask: ({ params }, { db, deps }) => {
    stopTask(db, { inboxId: "default", taskId: params.id, by: "the operator" });
    deps.onEvent?.();
    return { ok: true };
  },
  schedules: (_, { db, config }) => ({
    ...listSchedules(db, config),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }),
  catalog: (_, { config }) => listCatalog(config),
  memory: (_, { config }) => ({ files: listMemoryFiles(config.memoryDir) }),
  memoryFile: ({ query }, { config }) => readMemory(config.memoryDir, query.path),
  editMemory: ({ body }, { config }) => {
    editMemoryFile(config.memoryDir, body.path, body.content, body.version);
    return readMemory(config.memoryDir, body.path);
  },
  removeMemory: ({ body }, { config }) => {
    removeMemoryFile(config.memoryDir, body.path, body.version);
    return { ok: true };
  },
  usage: ({ query }, { db }) => getUsage(db, query.days),
  wallet: ({ query }, { db }) => ledger(() => (query.account ? getWalletView(db, query.account) : getWalletView(db))),
  policy: (_, { config }) => getPolicyView(config),
  rules: (_, { db, config, deps }) => ({
    rules: listStandingRules(db).map(ruleView),
    commandsSandboxed: commandsSandboxed(config),
    tools: [...new Set([...ruleTools(), ...(deps.plugins?.toolDefs().map((tool) => tool.name) ?? [])])],
  }),
  addRule: ({ body }, { db, config, actor }) => ({
    ok: true,
    rule: ruleView(addStandingRule(db, body, { workspaceDir: config.workspaceDir, actor })),
  }),
  removeRule: ({ params }, { db, actor }) => {
    removeStandingRule(db, params.id, actor);
    return { ok: true };
  },
  audit: ({ query }, { db }) => {
    const { rows, nextCursor } = getAuditPage(db, query.limit, query.cursor);
    return { entries: rows, nextCursor };
  },
  verifyAudit: ({ query }, { db }) => verifyLogs(db, query.head?.trim()),
  toolCalls: ({ query }, { db }) => {
    const { rows, nextCursor } = getToolCallPage(
      db,
      query.limit,
      {
        ...(query.show === "all" ? {} : { show: query.show }),
        sessionKey: query.session || undefined,
      },
      query.cursor,
    );
    return { calls: rows, nextCursor };
  },
  secrets: (_, { config, db, deps }) => getSecretsView(config, db, deps.secrets),
  system: (_, { deps }) => systemStatus(deps),
  security: (_, { config, deps }) => gatherExposure(config, deps.tailscale),
  events: ({ query }, { db }) => {
    const { rows, nextCursor } = listEvents(db, query, query.limit, query.cursor);
    return { events: rows, nextCursor };
  },
  outbox: ({ query }, { db, deps }) => {
    const { rows, nextCursor } = listOutbox(db, query.limit, query.cursor, query.q);
    return { outbox: rows, nextCursor, receiver: deps.health?.idleReason("dispatcher") === undefined };
  },
  goals: (_, { db, config }) => getGoalsView(db, config),
  outreach: (_, { db, config }) => getOutreachView(db, config),
  live: ({ query }, { deps }) => ({ active: deps.live?.active() ?? [], events: deps.live?.recent(query.since) ?? [] }),

  plugins: (_, { config, deps }) => ({ plugins: deps.plugins?.status() ?? [], configPath: config.pluginsConfigPath }),
  checkPlugin: async ({ params }, { deps }) => {
    if (!deps.plugins) throw new HttpError(404, "no plugins are running");
    await deps.plugins.checkNow(params.name);
    return { ok: true };
  },

  modelProviders: (_, { deps }) => signInsOf(deps).view(),
  useModel: async ({ params, body }, { db, config, deps, actor }) => {
    const signIns = signInsOf(deps);
    const { access, engine, model } = body;
    if (
      signIns
        .list()
        .find((row) => row.id === params.id)
        ?.ways.some((way) => way.access === access && way.engine === engine) !== true
    )
      throw new HttpError(409, "the agent cannot use this provider that way; set its key or sign in first");
    const choice: ModelChoice = { provider: params.id, access, engine, model };
    const candidate = withChoice(config, choice);
    runnable(candidate);
    // A Claude subscription's token cannot ask for the model list.
    if (body.unchecked !== true && access !== "plan") {
      const result = await checkProvider(candidate, params.id, signIns.fetcher);
      if (!result.ok) return { ...signIns.view(), ok: false, message: result.message };
    }
    chooseModel(config, choice);
    recordAudit(db, { actor, action: "model.use", target: params.id, detail: `${model}, ${access}, ${engine}` });
    deps.onEvent?.();
    return { ...signIns.view(), ok: true, message: `New work uses ${model}` };
  },
  resetModel: (_, { config, deps }) => {
    const settings = withoutChoice(config);
    runnable(settings);
    if (inUse(settings) === undefined) throw new HttpError(409, "the provider in the settings has no key any more");
    dropModelChoice(config);
    deps.onEvent?.();
    return signInsOf(deps).view();
  },
  saveModelKey: async ({ params, body }, { db, config, deps, actor }) => {
    const signIns = signInsOf(deps);
    const field = fieldOf(params.id, body.kind);
    const problem = wrongKey(params.id, body.kind, body.key);
    if (problem) throw new HttpError(400, problem);
    if (body.kind === "api-key") {
      const candidate = { ...withAccess(config, params.id, "api-key"), [field]: body.key };
      const result = await checkProvider(candidate, params.id, signIns.fetcher);
      // A key that works without the current model is still good: the model is chosen next.
      if (!result.ok && (result.reason === "key" || (result.reason === "unreachable" && body.unchecked !== true)))
        return {
          ...signIns.view(),
          ok: false,
          message: result.message,
          canForce: result.reason === "unreachable",
        };
    }
    const main = inUse(config);
    const before = main && main !== "mock" ? currentChoice(config, main, signIns) : undefined;
    storeKey(config, field, body.key);
    // BRAIN=auto takes the first provider with a key. Entering one must not move the agent to it.
    if (before && inUse(config) !== before.provider) chooseModel(config, before);
    recordAudit(db, { actor, action: "model.key_set", target: params.id, detail: body.kind });
    deps.onEvent?.();
    return { ...signIns.view(), ok: true, message: "Key saved", canForce: false };
  },
  removeModelKey: ({ params, body }, { db, config, deps, actor }) => {
    const signIns = signInsOf(deps);
    const field = fieldOf(params.id, body.kind);
    if (keySource(config, field) !== "here") throw new HttpError(409, "this key was not entered here");
    if (inUse(config) === params.id) {
      const now = currentChoice(config, params.id, signIns);
      const without = withoutStoredKey(config, field);
      const signedIn = params.id === "openrouter" && openRouterSignedIn(config);
      if (!signedIn && now && (inUse(without) !== params.id || !offersWay(without, params.id, now)))
        throw new HttpError(409, "the agent uses this key; switch to another provider first, or enter a new key");
    }
    dropKey(config, field);
    recordAudit(db, { actor, action: "model.key_remove", target: params.id, detail: body.kind });
    deps.onEvent?.();
    return signIns.view();
  },
  offeredModels: async ({ params, query }, { config, deps }) => ({
    models: await provider(() =>
      listModels(withAccess(config, params.id, query.access), params.id, signInsOf(deps).fetcher),
    ),
  }),
  checkModel: async ({ params }, { config, deps }) => {
    const access = signInsOf(deps)
      .list()
      .find((row) => row.id === params.id)?.access;
    if (access === "plan") return { ok: false, message: "only a run can test a Claude subscription's token" };
    if (access !== "api-key" && access !== "sign-in") return { ok: false, message: "this provider is not set up" };
    const result = await checkProvider(config, params.id, signInsOf(deps).fetcher);
    return { ok: result.ok, message: result.ok ? `${result.model} is available` : result.message };
  },
  startModelSignIn: async ({ params, body }, { db, deps, actor }) => {
    const signIns = signInsOf(deps);
    await provider(() =>
      signIns.start(params.id, {
        newAccount: body.newAccount ?? false,
        // The browser can finish it without another request to this API.
        done: () => {
          recordAudit(db, { actor, action: "model.sign_in", target: params.id });
          deps.onEvent?.();
        },
      }),
    );
    return signIns.view();
  },
  finishModelSignIn: async ({ params, body }, { deps }) => {
    await provider(() => signInsOf(deps).finish(params.id, body.answer));
    return signInsOf(deps).view();
  },
  cancelModelSignIn: ({ params }, { deps }) => {
    signInsOf(deps).cancel(params.id);
    return { ok: true };
  },
  modelSignOut: async ({ params }, { deps }) => ({
    ok: true,
    note: await provider(() => signInsOf(deps).signOut(params.id)),
  }),

  webhooks: (_, ctx) => webhookList(ctx),
  saveWebhook: async ({ body }, ctx) => {
    const { secret } = saveWebhook(ctx, body);
    const webhook = (await webhookList(ctx)).webhooks.find((row) => row.name === body.name);
    if (!webhook) throw new HttpError(409, "the webhook was changed by someone else at the same time; reload the list");
    return { ok: true, webhook, secret };
  },
  removeWebhook: ({ params }, ctx) => {
    removeWebhook(ctx, params.name);
    return { ok: true };
  },

  checkpoints: async (_, { config }) => {
    const base = { enabled: config.checkpoints, workspace: config.workspaceDir };
    try {
      return { ...base, problem: null, checkpoints: await listCheckpoints(config, 100) };
    } catch (error) {
      return { ...base, problem: errorMessage(error), checkpoints: [] };
    }
  },
  checkpoint: ({ params }, { config }) => describeCheckpoint(config, params.id),
  restoreCheckpoint: async ({ params, body }, { config }) => ({
    ok: true,
    ...(await rollback(config, params.id, body.file)),
  }),

  browserTabs: async (_, { db, deps }) => {
    if (!deps.browser) return { enabled: false, tabs: [] };
    const waiting = pendingHandovers(db);
    const tabs = await listTabs(deps.browser);
    return {
      enabled: true,
      tabs: tabs.map((tab) => {
        const row = waiting.find((item) => item.session_key === tab.key);
        const reason = row && stringField(recordOrEmpty(tryParseJson(row.arguments_json)), "reason");
        return { ...tab, handover: row ? { approvalId: row.id, reason: reason ?? "" } : null };
      }),
    };
  },
  browserFrame: ({ query }, { deps }) => frame(browserOf(deps), query.key),
  browserOpen: async ({ body }, { config, deps, actor }) => {
    const shown = await openPage(
      config,
      browserOf(deps),
      body.url,
      { width: body.width, height: body.height },
      body.key,
    );
    log.info("browser.operator_opened", { sessionKey: shown.key, actor });
    return shown;
  },
  browserControl: async ({ body }, { deps, actor }) => {
    const browser = browserOf(deps);
    if (body.take) {
      const shown = await takeOver(browser, body.key, { width: body.width, height: body.height });
      log.info("browser.taken_over", { sessionKey: body.key, actor });
      return shown;
    }
    await browser.handBack(body.key);
    log.info("browser.handed_back", { sessionKey: body.key, actor });
    return await frame(browser, body.key);
  },
  browserInput: ({ body }, { deps }) => act(browserOf(deps), body.key, body.action),
  browserClose: async ({ body }, { deps }) => {
    await browserOf(deps).closePage(body.key);
    return { ok: true };
  },

  stop: ({ body }, { config, deps, actor }) => {
    setStopped(config, body.stop, actor);
    deps.onEvent?.();
    return { ok: true, stopped: body.stop };
  },
  sendMessage: ({ body }, { db, config, deps, actor }) => {
    const sessionKey = body.sessionKey ?? `ui:${randomUUID().slice(0, 8)}`;
    const result = insertEvent(db, {
      source: "operator",
      sourceId: `ui:${body.id ?? randomUUID()}`,
      sessionKey,
      payload: { type: "operator_message", text: body.text, from: actor },
      maxAttempts: config.eventMaxAttempts,
    });
    deps.onEvent?.();
    // A message sent again is in the conversation the first one started.
    return { ok: true, sessionKey: result.event?.session_key ?? sessionKey, eventId: result.event?.id ?? null };
  },
  decideApproval: ({ params, body }, { db, config, deps, actor }) => {
    let result: ReturnType<typeof submitApproval>;
    try {
      result = withTransaction(db, () => {
        if (body.remember && body.decision === "approved") rememberApproval(db, config, params.id, actor);
        return submitApproval(db, params.id, body.decision, actor, body.reason);
      });
    } catch (error) {
      if (error instanceof ApprovalConflict) {
        throw new HttpError(error.message.startsWith("unknown deferred call") ? 404 : 409, error.message);
      }
      throw error;
    }
    deps.onEvent?.();
    return { ok: true, status: result.deferred.status, eventId: result.eventId };
  },
  saveRoutine: ({ body }, { db, config }) => {
    const { name, instruction, schedule, trigger, agent, skill } = body;
    if (body.create && findRoutine(db, name)) throw new HttpError(409, `there is already a routine named ${name}`);
    if (!schedule && !trigger) throw new HttpError(400, "give a schedule or an event");
    return {
      ok: true,
      routine: routineView(
        saveRequestedRoutine(db, config, {
          name,
          instruction,
          ...(schedule ? parseRoutineSchedule(schedule) : {}),
          ...(trigger ? { trigger } : {}),
          ...(agent ? { agent } : {}),
          ...(skill ? { skill } : {}),
        }),
      ),
    };
  },
  deleteRoutine: ({ params }, { db }) => {
    assertNotManaged(params.name);
    deleteRoutine(db, params.name);
    return { ok: true };
  },
  routineHistory: ({ params }, { db }) => ({ runs: getRoutineHistory(db, params.name) }),
  pauseRoutine: ({ params }, { db }) => ({ ok: true, routine: routineView(setRoutinePaused(db, params.name, true)) }),
  resumeRoutine: ({ params }, { db }) => ({ ok: true, routine: routineView(setRoutinePaused(db, params.name, false)) }),
  runRoutine: ({ params }, { db, deps }) => {
    const event = testRoutine(db, params.name);
    deps.onEvent?.();
    return { ok: true, eventId: event.id };
  },
  enableRoutine: ({ params, body }, { db, config }) => ({
    ok: true,
    routine: routineView(enableManagedRoutine(db, config, params.name, body.cron)),
  }),
  cancelTimer: ({ params }, { db }) => {
    cancelTimer(db, params.id);
    return { ok: true };
  },
  approveSkill: ({ params, body }, { config }) => {
    if (body.version !== undefined && pendingSkillVersion(config, params.name) !== body.version) {
      throw new HttpError(409, "another version of this skill is waiting now; reload the page and read it first");
    }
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
  resolveDelivery: ({ params, body }, { db, deps }) => {
    if (!resolveDelivery(db, params.id, body.decision)) {
      throw new HttpError(409, "this message changed state, so that no longer applies; reload the list");
    }
    deps.onEvent?.();
    return { ok: true };
  },
  fundWallet: ({ body }, { db }) =>
    ledger(() => {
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

  saveMcpServer: ({ body }, { db }) => mcp(() => ({ ok: true, server: saveMcpServer(db, body) })),
  deleteMcpServer: ({ body }, { db, actor }) =>
    mcp(() => {
      // Read first: once it is gone, its id says nothing to whoever reads the audit log.
      const target = mcpName(db, body.id);
      withTransaction(db, () => {
        deleteMcpServer(db, body.id);
        recordAudit(db, { actor, action: "mcp.delete", target });
      });
      return { ok: true };
    }),
  testMcpServer: ({ body }, { db }) =>
    mcp(async () => ({
      ok: true,
      discovered: await testMcpServer(db, body.id, AbortSignal.timeout(MCP_CALL_TIMEOUT_MS)),
    })),
  startMcpOauth: ({ body }, { db, actor, origin }) =>
    mcp(async () => {
      const redirectUri = `${origin()}/mcp/oauth/callback`;
      const started = await beginOauth(db, body.id, redirectUri, AbortSignal.timeout(MCP_CALL_TIMEOUT_MS));
      recordAudit(db, { actor, action: "mcp.sign_in", target: mcpName(db, body.id) });
      return { ok: true, url: started.url, redirectUri };
    }),
  answerMcpElicitation: ({ body }, { db, deps }) =>
    mcp(() => {
      const result = submitElicitation(db, body.id, body.answers);
      deps.onEvent?.();
      return { ok: true, pending: result.pending };
    }),
};

/** Add the always-allow rule the approval offers, worked out here from the stored call. */
function rememberApproval(db: Db, config: Config, id: string, actor: string): void {
  const row = getDeferredCall(db, id);
  if (row?.status !== "pending")
    throw new ApprovalConflict(row ? "deferred call is no longer pending" : "unknown deferred call");
  const { policy } = getPolicyView(config);
  const draft =
    policy &&
    rememberedRule(db, config, policy, {
      toolName: row.tool_name,
      arguments: row.arguments_json,
      tainted: isSessionTainted(db, row.inbox_id, row.session_key),
    });
  if (!draft) throw new HttpError(409, "this call cannot be allowed ahead of time; approve it once instead");
  addStandingRule(db, { ...draft, note: "from an approval" }, { workspaceDir: config.workspaceDir, actor });
}

type AuditLine = { action: string; target?: string | undefined; detail?: string | undefined };
type Changes = {
  [K in ControlRouteName as ControlRoutes[K]["method"] extends "POST" ? K : never]:
    ((input: HandlerInput<ControlRoutes[K]>) => AuditLine) | null;
};

/**
 * What each route that changes something writes to the audit log once it worked. A new
 * POST route fails to compile until it is listed; null means the change records itself
 * or is not one worth keeping, such as a message or a click in the browser.
 */
const AUDITED: Changes = {
  decideApproval: null,
  addRule: null,
  removeRule: null,
  deleteMcpServer: null,
  addAlertDevice: null,
  removeAlertDevice: null,
  startModelSignIn: null,
  startMcpOauth: null, // These write their own entry.
  sendMessage: null,
  checkPlugin: null,
  testAlert: null,
  checkModel: null,
  useModel: null,
  saveModelKey: null,
  removeModelKey: null,
  finishModelSignIn: null,
  cancelModelSignIn: null,
  browserInput: null,
  testMcpServer: null,
  resetModel: () => ({ action: "model.reset" }),
  modelSignOut: ({ params }) => ({ action: "model.sign_out", target: params.id }),
  browserOpen: () => ({ action: "browser.open" }),
  browserControl: ({ body }) => ({ action: body.take ? "browser.take_over" : "browser.hand_back", target: body.key }),
  browserClose: ({ body }) => ({ action: "browser.close", target: body.key }),
  stop: ({ body }) => ({ action: body.stop ? "agent.stop" : "agent.resume" }),
  saveRoutine: ({ body }) => ({
    action: "routine.save",
    target: body.name,
    detail: body.trigger ? "starts on an event" : body.schedule,
  }),
  deleteRoutine: ({ params }) => ({ action: "routine.delete", target: params.name }),
  pauseRoutine: ({ params }) => ({ action: "routine.pause", target: params.name }),
  resumeRoutine: ({ params }) => ({ action: "routine.resume", target: params.name }),
  runRoutine: ({ params }) => ({ action: "routine.run", target: params.name }),
  enableRoutine: ({ params, body }) => ({
    action: "routine.save",
    target: params.name,
    detail: body.cron ?? "at its usual times",
  }),
  cancelTimer: ({ params }) => ({ action: "timer.cancel", target: `timer ${params.id}` }),
  saveWebhook: ({ body }) => ({
    action: "webhook.save",
    target: body.name,
    detail: `${body.type}${body.enabled ? "" : ", off"}`,
  }),
  removeWebhook: ({ params }) => ({ action: "webhook.remove", target: params.name }),
  restoreCheckpoint: ({ params, body }) => ({ action: "checkpoint.rollback", target: params.id, detail: body.file }),
  approveSkill: ({ params }) => ({ action: "skill.approve", target: params.name }),
  rejectSkill: ({ params }) => ({ action: "skill.reject", target: params.name }),
  editMemory: ({ body }) => ({ action: "memory.edit", target: body.path }),
  removeMemory: ({ body }) => ({ action: "memory.remove", target: body.path }),
  stopTask: ({ params }) => ({ action: "task.stop", target: params.id }),
  retryEvent: ({ params }) => ({ action: "event.retry", target: `event ${params.id}` }),
  resolveDelivery: ({ params, body }) => ({ action: `delivery.${body.decision}`, target: `message ${params.id}` }),
  fundWallet: ({ body }) => ({
    action: "wallet.fund",
    target: body.account ?? "inbox:default",
    detail: `${body.amount} USD`,
  }),
  setGoalStatus: ({ params, body }) => ({ action: "goal.status", target: params.slug, detail: body.status }),
  reopenOutreach: ({ body }) => ({ action: "outreach.reopen", target: body.topic }),
  untaintSession: ({ body }) => ({ action: "session.untaint", target: body.sessionKey }),
  saveMcpServer: ({ body }) => ({
    action: "mcp.save",
    target: stringField(body, "name") ?? stringField(body, "id"),
    // Never the credentials that may be in the same form.
    detail: [
      URL.parse(stringField(body, "url") ?? "")?.origin,
      stringField(body, "approval") && `approval ${stringField(body, "approval")}`,
    ]
      .filter(Boolean)
      .join(", "),
  }),
  answerMcpElicitation: ({ body }) => ({ action: "mcp.answer", target: body.id }),
};

function auditOf<K extends ControlRouteName>(name: K): ((input: HandlerInput<ControlRoutes[K]>) => AuditLine) | null {
  const table: { [P in ControlRouteName]?: ((input: HandlerInput<ControlRoutes[P]>) => AuditLine) | null } = AUDITED;
  return table[name] ?? null;
}

const webhookList = ({ config, db, deps }: Ctx) =>
  listWebhooks(
    { config, db },
    { tailscale: deps.tailscale, ...(deps.secrets ? { onePassword: deps.secrets.onePassword } : {}) },
  );

function alertsOf(deps: ControlDeps): PushAlerts {
  if (!deps.push) throw new HttpError(409, "alerts are not available here");
  return deps.push;
}

function signInsOf(deps: ControlDeps): ModelSignIns {
  if (!deps.signIns) throw new HttpError(409, "signing in is not available here");
  return deps.signIns;
}

/** A refusal is the operator's to act on (400); a provider that does not answer is a 502. */
async function provider<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof InputError || error instanceof HttpError) throw error;
    throw new HttpError(
      failureKind(error) === "outage" && !(error instanceof SignInNeeded) ? 502 : 400,
      errorMessage(error),
    );
  }
}

/** CONFIG as if the agent paid that way, whatever it uses now. */
const withAccess = (config: Config, id: ModelProviderId, access: ModelAccess): Config =>
  withChoice(config, { provider: id, access, engine: "native", model: defaultModel(config, id) });

/** The main provider as it is used now, in the form of a choice. */
function currentChoice(config: Config, id: ModelProviderId, signIns: ModelSignIns): ModelChoice | undefined {
  const access = signIns.list().find((row) => row.id === id)?.access;
  if (!access || access === "none") return undefined;
  return { provider: id, access, engine: config.engine, model: defaultModel(config, id) };
}

/** Refuse settings the agent could not run with, as it would at its start. */
function runnable(config: Config): void {
  try {
    assertRunnable(config);
    const problem = sdkSandboxProblem(config, resolveSandbox(config));
    if (problem) throw new Error(problem);
  } catch (error) {
    throw new HttpError(409, errorMessage(error));
  }
}

function fieldOf(id: ModelProviderId, kind: ModelKeyKind): KeyField {
  const field = keyField(id, kind);
  if (!field) throw new HttpError(400, "only Claude has a subscription token to enter");
  return field;
}

/** Claude's two kinds of key look alike and are not interchangeable. */
function wrongKey(id: ModelProviderId, kind: ModelKeyKind, key: string): string | undefined {
  if (id !== "anthropic") return undefined;
  if (kind === "api-key" && key.startsWith("sk-ant-oat")) return "this is a subscription token, not an API key";
  if (kind === "plan" && key.startsWith("sk-ant-api"))
    return "this is an API key, not a subscription token; run `claude setup-token` to get one";
  return undefined;
}

function browserOf(deps: ControlDeps): BrowserManager {
  if (!deps.browser) throw new HttpError(409, "browser control is turned off (BROWSER=false)");
  return deps.browser;
}

const mcpName = (db: Db, id: string): string => listMcpServers(db).find((server) => server.id === id)?.name ?? id;

const MCP_CALL_TIMEOUT_MS = 20_000;

/** MCP settings errors are the operator's (400); anything else came from the server (502, message made safe). */
async function mcp<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof McpConfigError) throw new HttpError(400, error.message);
    if (error instanceof HttpError || error instanceof InputError) throw error;
    throw new HttpError(502, safeMcpMessage(error));
  }
}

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
  run(
    raw: {
      params: Record<string, string>;
      query: Record<string, string>;
      body: () => Promise<Record<string, unknown>>;
    },
    ctx: Ctx,
  ): Promise<unknown>;
};

function bind<R extends Route>(
  def: R,
  handler: Handler<R>,
  audited: ((input: HandlerInput<R>) => AuditLine) | null,
): Bound {
  return {
    method: def.method,
    segments: def.path.split("/").slice(2),
    async run(raw, ctx) {
      const input: HandlerInput<R> = {
        params: parse<R["params"]>(def.params, raw.params),
        query: parse<R["query"]>(def.query, raw.query),
        body: parse<R["body"]>(def.body, def.method === "POST" ? await raw.body() : {}),
      };
      const result = await handler(input, ctx);
      if (audited) recordAudit(ctx.db, { actor: ctx.actor, ...audited(input) });
      return result;
    },
  };
}

const bindRoute = <K extends ControlRouteName>(name: K): Bound =>
  bind<ControlRoutes[K]>(controlRoutes[name], handlers[name], auditOf(name));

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

/** One authenticated request to the control API. */
export type ControlRequest = {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  operator: Operator;
  body: () => Promise<Record<string, unknown>>;
  reply: Reply;
  /** This server's address as the caller sees it, for links that lead back here. */
  origin: () => string;
};

/**
 * The authenticated control API behind the UI, dispatched through the route
 * table in ./ui/contract.ts. Returns false when the path is not one of its
 * routes. Callers have already checked Host, Origin and the JSON content type,
 * and authenticated the operator.
 */
export async function handleControl(
  deps: ControlDeps,
  { req, res, url, operator, body, reply, origin }: ControlRequest,
): Promise<boolean> {
  const { db, config } = deps;
  const method = req.method ?? "GET";
  let parts: string[];
  try {
    parts = url.pathname
      .split("/")
      .slice(2)
      .map((part) => decodeURIComponent(part));
  } catch {
    throw new HttpError(400, "malformed path", "invalid_request");
  }
  const actor =
    operator.via === "tailscale"
      ? `tailscale:${operator.login}`
      : operator.via === "password"
        ? "operator-password"
        : "operator-secret";

  if (method === "GET" && url.pathname === streamRoute.path) {
    const { since } = parse(streamRoute.query, Object.fromEntries(url.searchParams));
    stream(
      deps.live,
      changeWatcher(deps),
      req,
      res,
      operator.via !== "tailscale" && operator.expiresAt !== undefined
        ? () => Boolean(activeSession(deps, req))
        : undefined,
      since,
    );
    return true;
  }

  for (const route of ROUTES) {
    if (route.method !== method) continue;
    const params = match(route.segments, parts);
    if (!params) continue;
    try {
      reply(
        200,
        await route.run(
          { params, query: Object.fromEntries(url.searchParams), body },
          { deps, db, config, actor, origin },
        ),
      );
    } catch (error) {
      if (error instanceof InputError) throw new HttpError(error.status, error.message);
      throw error;
    }
    return true;
  }
  return false;
}

/** Unsent bytes a stream client may have waiting before it counts as gone. */
const STREAM_BUFFER_LIMIT = 8 * 1024 * 1024;

/** Server-sent progress events. The UI reads it with fetch, so the auth header still applies. */
function stream(
  live: LiveBus | undefined,
  changes: ChangeWatcher,
  req: IncomingMessage,
  res: ServerResponse,
  authorized: (() => boolean) | undefined,
  since: number,
): void {
  res.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    "x-accel-buffering": "no",
    connection: "keep-alive",
  });
  // A slow client is buffered up to STREAM_BUFFER_LIMIT and then dropped; it reconnects
  // with ?since=. The first replay is bounded by the live bus, so it never counts as slow:
  // dropping a client over it would only make it ask for the same replay again.
  let replaying = true;
  const write = (chunk: string) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      if (authorized && !authorized()) {
        res.end();
        return;
      }
    } catch {
      res.destroy();
      return;
    }
    res.write(chunk);
    if (!replaying && res.writableLength > STREAM_BUFFER_LIMIT) res.destroy();
  };
  const send = (event: LiveEvent) => write(`id: ${event.seq}\nevent: live\ndata: ${JSON.stringify(event)}\n\n`);
  // The epoch changes on restart, so clients know to reset their sequence numbers.
  write(
    `event: hello\ndata: ${JSON.stringify({ epoch: live?.epoch ?? "", seq: live?.seq ?? 0, active: live?.active() ?? [] })}\n\n`,
  );
  for (const event of live?.recent(since) ?? []) send(event);
  replaying = false;
  const unsubscribe = live?.subscribe(send);
  // No id: a "changed" frame is not replayed. A reconnecting client refetches everything after hello.
  const unwatch = changes.subscribe((topics) => {
    const changed: StreamChanged = { topics };
    write(`event: changed\ndata: ${JSON.stringify(changed)}\n\n`);
  });
  const heartbeat = setInterval(() => write(": ping\n\n"), 15_000);
  heartbeat.unref?.();
  const close = () => {
    clearInterval(heartbeat);
    unsubscribe?.();
    unwatch();
  };
  req.on("close", close);
  res.on("close", close);
}

/** Used when the runtime did not pass a watcher (tests): one per database. */
const fallbackWatchers = new WeakMap<Db, ChangeWatcher>();

function changeWatcher(deps: ControlDeps): ChangeWatcher {
  if (deps.changes) return deps.changes;
  let watcher = fallbackWatchers.get(deps.db);
  if (!watcher) {
    watcher = new ChangeWatcher(deps.db, deps.config);
    fallbackWatchers.set(deps.db, watcher);
  }
  return watcher;
}
