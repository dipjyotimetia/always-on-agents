import { existsSync, statSync } from "node:fs";
import { chatGptAccount } from "../agent/brains/chatgpt-auth.js";
import { openRouterSignedIn } from "../agent/brains/openrouter-auth.js";
import { resolveBrainKind, usesClaudeSubscription } from "../agent/brains/label.js";
import { claudeCodeProblem, sdkSandboxProblem } from "../agent/sdk/process.js";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { packaging } from "../core/version.js";
import { checkSealedFiles, vaultKeyPath } from "../core/sealed-file.js";
import { describeProxy, proxyHasPassword } from "../core/proxy.js";
import { isStopped } from "../core/stop.js";
import { brokenLinks, linkStates } from "../gateway/links.js";
import type { ExposureReport, LocalMcpServer } from "../http/ui/types.js";
import { verifier } from "../operator/sessions.js";
import { BACKUP_EVERY_MS, latestBackupAge, latestCopyAge } from "../ops/auto-backup.js";
import { passphraseProblem } from "../ops/backup/crypto.js";
import { liveLeases } from "../ops/backup/restore.js";
import type { installationDoctor } from "./installation.js";
import type { ExportStatus } from "../ops/otlp.js";
import { checkProvider } from "../ops/provider-check.js";
import { diskUsage } from "../ops/system.js";
import { errorMessage } from "../util/errors.js";
import type { databaseSummary } from "./data.js";
import { loadMcpConfig } from "../tools/mcp.js";
import { allowedHostsProblem } from "../tools/sandbox.js";
import { hasSealedRecords } from "../vault/store.js";
import { envFilePath } from "./env-file.js";
import { autoUpdateInstalled, serviceInstalled } from "./service-state.js";
import { plainSecrets, unknownSettings } from "./settings.js";

/** One line of `nightporter doctor`. `fail` means the agent cannot work, or is not safe, until it is fixed. */
export type Check = { status: "ok" | "warn" | "fail"; name: string; detail: string; fix?: string };

export interface DoctorFacts {
  config: Config;
  db: Db;
  installation: Awaited<ReturnType<typeof installationDoctor>>;
  database: ReturnType<typeof databaseSummary>;
  exposure: ExposureReport;
  pricing: { warnings: string[] };
  sandbox: string;
  sandboxProbe: string;
  /** Why the runtime's services could not be built. */
  setupProblem?: string;
  telemetryProbe?: Record<string, ExportStatus>;
  /** Why policy.json cannot be loaded. The agent does not start without it. */
  policyProblem?: string;
  /** Files in agents/ that are not in use, and why. */
  agentProblems?: readonly string[];
  /** Entries of secrets.json that are not in use, and why. */
  secretProblems?: readonly string[];
  /** Plugins in plugins.json that cannot run, and why. */
  pluginProblems?: readonly string[];
  skillProblems?: readonly string[];
  /** The servers of mcp.json, each started once. */
  mcpServers?: readonly LocalMcpServer[];
  /** Entries of webhooks.json that are not in use, and why. */
  webhookProblems?: readonly string[];
  /** Also ask the model provider and the telemetry destinations. */
  probe: boolean;
}

/** Longer than a server may take to show that it speaks only the older protocol (10 seconds). */
export const MCP_START_MS = 15_000;

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const duration = (ms: number) =>
  ms < 5_400_000 ? plural(Math.max(1, Math.round(ms / 60_000)), "minute") : plural(Math.round(ms / 3_600_000), "hour");
const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

function signInProblem(config: Config): string | undefined {
  try {
    return chatGptAccount(config)?.signedIn ? undefined : "not signed in with ChatGPT";
  } catch (error) {
    return errorMessage(error);
  }
}

function missingKey(config: Config): Check | undefined {
  try {
    resolveBrainKind(config);
    return undefined;
  } catch (error) {
    return {
      status: "fail",
      name: "Model",
      detail: errorMessage(error),
      fix: "nightporter config set with the name of the missing key",
    };
  }
}

async function modelCheck(config: Config, probe: boolean): Promise<Check> {
  const name = "Model";
  const missing = missingKey(config);
  if (missing) return missing;
  const unavailable = claudeCodeProblem(config);
  if (unavailable) return { status: "fail", name, detail: `every run fails: ${unavailable}` };
  const kind = resolveBrainKind(config);
  if (kind === "mock") {
    return {
      status: "warn",
      name,
      detail: "offline demo model: it only repeats what you send",
      fix: "nightporter config set BRAIN=anthropic ANTHROPIC_API_KEY",
    };
  }
  if (kind === "anthropic" && usesClaudeSubscription(config)) {
    return {
      status: "ok",
      name,
      detail: "anthropic, on your Claude subscription (the first run tests the token; doctor cannot)",
    };
  }
  const plan = kind === "openai" && config.openaiAuth === "chatgpt";
  if (plan) {
    const problem = signInProblem(config);
    if (problem) return { status: "fail", name, detail: problem, fix: "nightporter chatgpt login" };
  }
  const signIn = kind === "openrouter" && !config.openrouterApiKey;
  if (signIn && !openRouterSignedIn(config))
    return { status: "fail", name, detail: "not signed in to OpenRouter", fix: "nightporter openrouter login" };
  if (!probe) {
    return {
      status: "ok",
      name,
      detail: plan
        ? "openai, on your ChatGPT plan (run doctor --probe to test the sign-in)"
        : `${kind} (run doctor --probe to test the key)`,
    };
  }
  const result = await checkProvider(config, kind);
  if (result.ok) return { status: "ok", name, detail: `${kind} answers, model ${result.model}` };
  return {
    status: "fail",
    name,
    detail: result.message,
    fix:
      result.reason === "key"
        ? plan
          ? "nightporter chatgpt login"
          : signIn
            ? "nightporter openrouter login"
            : `nightporter config set ${kind.toUpperCase()}_API_KEY`
        : result.reason === "model"
          ? `nightporter config set ${kind.toUpperCase()}_MODEL=...`
          : "check this machine's network, then try again",
  };
}

function settingsChecks(config: Config): Check[] {
  const file = envFilePath();
  if (!file || !existsSync(file)) return [{ status: "ok", name: "Settings", detail: "from the environment" }];
  const checks: Check[] = [];
  if ((statSync(file).mode & 0o077) !== 0) {
    checks.push({
      status: "fail",
      name: "Settings",
      detail: `other users can read ${file}, which holds your settings`,
      fix: `chmod 600 ${file}`,
    });
  }
  for (const { name, suggestion } of unknownSettings(config)) {
    checks.push({
      status: "warn",
      name: "Settings",
      detail: `${name} is not a setting and does nothing${suggestion ? `; did you mean ${suggestion}?` : ""}`,
      fix: `nightporter config unset ${name}`,
    });
  }
  return checks.length ? checks : [{ status: "ok", name: "Settings", detail: file }];
}

/** Are the keys and sign-ins encrypted, and can they be opened? */
function secretChecks(config: Config): Check[] {
  const name = "Secrets";
  const { count, problems } = checkSealedFiles(config);
  const checks: Check[] = problems.map((detail) => ({
    status: "fail",
    name,
    detail,
    fix: "put back the vault key it was saved with, or delete that file and enter its secrets again",
  }));
  const plain = [...plainSecrets().keys()];
  if (plain.length > 0) {
    checks.push({
      status: "warn",
      name,
      detail: `not encrypted in the settings file: ${plain.join(", ")}`,
      fix: "nightporter config seal",
    });
  }
  if (checks.length > 0 || count === 0) return checks;
  return [{ status: "ok", name, detail: `encrypted in ${config.secretsDir}` }];
}

/** Which proxy the agent goes out through, and whether commands can use it. */
function proxyChecks(config: Config): Check[] {
  const proxy = describeProxy();
  if (proxy === undefined) return [];
  const name = "Proxy";
  if (config.sandboxNetwork && proxyHasPassword())
    return [
      {
        status: "warn",
        name,
        detail: `${proxy}. Commands are not given its password, so they cannot use it`,
        fix: "list the hosts they need in SANDBOX_ALLOWED_HOSTS instead of SANDBOX_NETWORK=true",
      },
    ];
  return [{ status: "ok", name, detail: proxy }];
}

/** Startup closes DATA_DIR to other accounts; this reports a mount or owner where it could not. */
function dataDirChecks(config: Config): Check[] {
  if ((statSync(config.dataDir).mode & 0o007) === 0) return [];
  return [
    {
      status: "fail",
      name: "Data",
      detail: `other users can read ${config.dataDir}, which holds your conversations`,
      fix: `chmod 700 ${config.dataDir}`,
    },
  ];
}

function runningCheck(config: Config): Check {
  const name = "Agent";
  if (isStopped(config))
    return {
      status: "warn",
      name,
      detail: "stopped by the kill switch: it takes messages but runs nothing",
      fix: "nightporter resume",
    };
  const running = liveLeases(config.dbPath).length > 0;
  const service = serviceInstalled();
  if (running) {
    return {
      status: "ok",
      name,
      detail: `running${service ? ` in the background${autoUpdateInstalled() ? ", updates itself every night" : ""}` : ""}`,
    };
  }
  return {
    status: "warn",
    name,
    detail: "not running",
    fix: service ? "nightporter service start" : "nightporter service install, or nightporter serve",
  };
}

/** Chat and email connections, which only the running agent knows. */
function connectionChecks({ config, db }: DoctorFacts): Check[] {
  if (liveLeases(config.dbPath).length === 0) return [];
  const broken = new Set(brokenLinks(db).map((link) => link.id));
  return linkStates(db).map(({ id, name, connected, since, reason, refused }) => {
    const lasted = duration(Date.now() - Date.parse(since));
    if (connected) return { status: "ok", name, detail: `connected for ${lasted}` };
    if (!broken.has(id)) return { status: "ok", name, detail: "connecting" };
    return refused
      ? { status: "fail", name, detail: reason ?? "refused" }
      : {
          status: "warn",
          name,
          detail: `not connected for ${lasted}${reason === null ? "" : `: ${reason}`}`,
          fix: "check this machine's network; the agent keeps trying",
        };
  });
}

function copyPlace(dir: string, age: number | null): string {
  if (age === null) return `not yet copied to ${dir}; the running agent does that within the hour`;
  return age < BACKUP_EVERY_MS ? `copied to ${dir}` : `last copied to ${dir} ${duration(age)} ago`;
}

function backupCheck({ config, db }: DoctorFacts): Check {
  const name = "Backup";
  if (config.backupKeep === 0)
    return {
      status: "warn",
      name,
      detail: "daily backups are off (BACKUP_KEEP=0)",
      fix: "nightporter config unset BACKUP_KEEP",
    };
  if (config.backupCopyDir && !existsSync(config.backupCopyDir)) {
    return {
      status: "fail",
      name,
      detail: `BACKUP_COPY_DIR ${config.backupCopyDir} does not exist, so backups fail`,
      fix: "mount the disk, or change BACKUP_COPY_DIR",
    };
  }
  const unusable = passphraseProblem();
  if (unusable)
    return {
      status: "fail",
      name,
      detail: `every backup fails: ${unusable}`,
      fix: "nightporter config set BACKUP_PASSPHRASE_FILE=<a file with a passphrase you also keep elsewhere>",
    };
  const place = config.backupCopyDir
    ? copyPlace(config.backupCopyDir, latestCopyAge(config, db))
    : "on this disk only; set BACKUP_COPY_DIR to also keep them elsewhere";
  const age = latestBackupAge(config);
  if (age === null) return { status: "ok", name, detail: `none yet; the running agent makes one every day (${place})` };
  if (age > 2 * BACKUP_EVERY_MS)
    return {
      status: "warn",
      name,
      detail: `the last one is ${duration(age)} old`,
      fix: "nightporter backup shows why",
    };
  if (
    existsSync(vaultKeyPath(config)) &&
    hasSealedRecords(db) &&
    !process.env["BACKUP_PASSPHRASE_FILE"] &&
    !process.env["BACKUP_PASSPHRASE"]
  ) {
    return {
      status: "warn",
      name,
      detail: `${duration(age)} ago, but it leaves out the vault key because it is not encrypted`,
      fix: "nightporter config set BACKUP_PASSPHRASE_FILE=<a file with a passphrase you also keep elsewhere>",
    };
  }
  return { status: "ok", name, detail: `${duration(age)} ago, ${place}` };
}

/** What keeps the runtime from being built, so that nothing else can be asked of it. Empty when it can be. */
export function startProblems(config: Config): Check[] {
  const key = missingKey(config);
  const checks = key ? [key] : [];
  try {
    loadMcpConfig(config.mcpConfigPath);
  } catch (error) {
    checks.push({ status: "fail", name: "MCP", detail: errorMessage(error), fix: `edit ${config.mcpConfigPath}` });
  }
  return checks;
}

export async function healthChecks(facts: DoctorFacts): Promise<Check[]> {
  const { config } = facts;
  const model = await modelCheck(config, facts.probe);
  return [
    runningCheck(config),
    model,
    ...settingsChecks(config),
    ...secretChecks(config),
    ...proxyChecks(config),
    ...dataDirChecks(config),
    ...(facts.setupProblem && model.status !== "fail"
      ? [{ status: "fail", name: "Setup", detail: facts.setupProblem } as const]
      : []),
    databaseCheck(facts.database),
    ...connectionChecks(facts),
    backupCheck(facts),
    ...diskChecks(config),
    ...sandboxChecks(facts),
    ...toolChecks(facts.installation),
    ...fileChecks(facts),
    ...mcpChecks(facts),
    ...accessChecks(facts),
    ...reportingChecks(facts),
  ];
}

export function databaseCheck({ integrity, latestBackup, unopened }: ReturnType<typeof databaseSummary>): Check {
  if (unopened)
    return {
      status: "fail",
      name: "Database",
      detail: `cannot be opened: ${integrity}`,
      fix: `make sure that your user owns ${unopened} and the files beside it, and that the disk is not full`,
    };
  const healthy = integrity === "ok" || integrity === "not checked";
  return healthy
    ? { status: "ok", name: "Database", detail: "intact" }
    : {
        status: "fail",
        name: "Database",
        detail: integrity,
        fix: latestBackup
          ? `stop the agent, then nightporter restore ${latestBackup} --force`
          : "stop the agent, then nightporter restore <a backup you keep elsewhere> --force; there is none here",
      };
}

export function diskChecks(config: Config): Check[] {
  const checks: Check[] = [];
  for (const disk of diskUsage(config)) {
    const status = disk.freeBytes < 200e6 ? "fail" : disk.freeBytes < 2e9 ? "warn" : "ok";
    checks.push({
      status,
      name: "Disk",
      detail: `${gigabytes(disk.freeBytes)} free for ${disk.label}`,
      ...(status === "ok" ? {} : { fix: `free some space at ${disk.path}` }),
    });
  }
  return checks;
}

/** How to install NAME with what this system has. Its name is the same everywhere. */
function installWith(name: string): string {
  if (process.platform === "darwin") return name === "git" ? "xcode-select --install" : `brew install ${name}`;
  if (Bun.which("dnf")) return `sudo dnf install ${name}`;
  if (Bun.which("pacman")) return `sudo pacman -S ${name}`;
  if (Bun.which("zypper")) return `sudo zypper install ${name}`;
  if (Bun.which("apk")) return `sudo apk add ${name}`;
  return `sudo apt install ${name}`;
}

function sandboxChecks({ config, installation, sandbox, sandboxProbe }: DoctorFacts): Check[] {
  const checks: Check[] = [];
  if (sandbox === "none") {
    // Installed but refused is the usual case inside a container, where installing it again changes nothing.
    const refused = installation.bubblewrap !== null && config.sandbox !== "none";
    checks.push({
      status: "warn",
      name: "Sandbox",
      detail: refused
        ? "bubblewrap cannot start here, so every shell command waits for your approval"
        : "none, so every shell command waits for your approval",
      fix: refused
        ? "allow it user namespaces, or keep approving commands: docs/setup/sandboxes.md"
        : config.sandbox === "none"
          ? "set SANDBOX=auto"
          : installation.platform === "linux"
            ? `install bubblewrap (${installWith("bubblewrap")})`
            : "keep approving commands, or run the agent in Docker with SANDBOX=bwrap: docs/setup/macos.md",
    });
  } else {
    const works = /hidden|succeeded/.test(sandboxProbe);
    checks.push({
      status: works ? "ok" : "fail",
      name: "Sandbox",
      detail: works ? `${sandbox}, and it hides your data` : `${sandbox}: ${sandboxProbe}`,
    });
  }
  const sdkProblem = sdkSandboxProblem(config, sandbox);
  const socatProblem = sdkProblem ?? allowedHostsProblem(config, sandbox);
  if (socatProblem)
    checks.push({
      status: "fail",
      name: "Sandbox",
      detail: `${socatProblem}, so ${sdkProblem ? "every run fails" : "the agent does not start"}`,
      fix: installWith("socat"),
    });
  return checks;
}

/** The programs the agent's tools need. */
function toolChecks(installation: DoctorFacts["installation"]): Check[] {
  const checks: Check[] = [];
  if (!installation.git.ok)
    checks.push({
      status: "warn",
      name: "Git",
      detail: "not found, so file changes cannot be undone",
      fix: installWith("git"),
    });
  if (installation.ripgrep === null)
    checks.push({
      status: "warn",
      name: "Search",
      detail: "ripgrep not found, so the agent cannot search files",
      fix: installWith("ripgrep"),
    });
  if (installation.browser.enabled) {
    checks.push(
      installation.browser.ok
        ? { status: "ok", name: "Browser", detail: "Chromium found" }
        : { status: "warn", name: "Browser", detail: installation.browser.problem ?? "not available" },
    );
  }
  return checks;
}

/** What is wrong in the files the operator writes. */
function fileChecks(facts: DoctorFacts): Check[] {
  const { config } = facts;
  const checks: Check[] = [];
  if (facts.policyProblem)
    checks.push({
      status: "fail",
      name: "Policy",
      detail: `the agent does not start until policy.json loads: ${facts.policyProblem}`,
      fix: `edit ${config.policyPath}`,
    });
  for (const problem of facts.agentProblems ?? [])
    checks.push({ status: "fail", name: "Agents", detail: problem, fix: `edit it in ${config.agentsDir}` });
  for (const problem of facts.secretProblems ?? [])
    checks.push({
      status: "fail",
      name: "Secrets",
      detail: problem,
      fix: `edit ${config.secretsPath}, then nightporter secrets check`,
    });
  for (const problem of facts.pluginProblems ?? [])
    checks.push({
      status: "fail",
      name: "Plugins",
      detail: problem,
      fix: `edit ${config.pluginsConfigPath}, then restart the agent`,
    });
  for (const problem of facts.skillProblems ?? [])
    checks.push({ status: "fail", name: "Skills", detail: problem, fix: `edit it in ${config.skillsDir}` });
  for (const problem of facts.webhookProblems ?? [])
    checks.push({ status: "fail", name: "Webhooks", detail: problem, fix: `edit ${config.webhooksConfigPath}` });
  return checks;
}

/** Whether each server in mcp.json starts. A run goes on without one that does not. */
function mcpChecks({ config, mcpServers = [] }: DoctorFacts): Check[] {
  return mcpServers.map(({ name, state, toolCount, problem }): Check =>
    state === "running"
      ? { status: "ok", name: "MCP", detail: `${name} starts and offers ${plural(toolCount ?? 0, "tool")}` }
      : {
          status: "fail",
          name: "MCP",
          detail: `${name} does not start: ${problem ?? "no reason given"}`,
          fix: `correct ${name} in ${config.mcpConfigPath}, then restart the agent`,
        },
  );
}

function accessChecks({ config, exposure }: DoctorFacts): Check[] {
  const checks: Check[] = [];
  if (config.enableUi && !passwordSet(config) && config.tailscaleUsers.length === 0) {
    checks.push({
      status: "warn",
      name: "Dashboard",
      detail: "no operator password yet",
      fix: "nightporter auth setup",
    });
  }
  // sandbox.none is already reported above, in terms of what it means day to day.
  const findings = exposure.findings.filter((item) => item.severity !== "info" && item.id !== "sandbox.none");
  for (const finding of findings) {
    checks.push({
      status: finding.severity === "high" ? "fail" : "warn",
      name: "Access",
      detail: finding.message,
      ...(finding.fix ? { fix: finding.fix } : {}),
    });
  }
  if (findings.length === 0)
    checks.push({ status: "ok", name: "Access", detail: "nothing exposed beyond what you allowed" });
  return checks;
}

function reportingChecks({ pricing, telemetryProbe }: DoctorFacts): Check[] {
  const checks: Check[] = [];
  for (const warning of pricing.warnings) checks.push({ status: "warn", name: "Pricing", detail: warning });
  for (const [destination, result] of Object.entries(telemetryProbe ?? {})) {
    checks.push({
      status: result.ok ? "ok" : "fail",
      name: "Telemetry",
      detail: `${destination}: ${result.ok ? "accepted" : (result.error ?? "refused")}`,
    });
  }
  return checks;
}

function passwordSet(config: Config): boolean {
  try {
    return Boolean(verifier(config));
  } catch {
    return false;
  }
}

const MARK = { ok: "✓", warn: "!", fail: "✗" } as const;

/** FIX as it is done from outside the container, where the operator is. */
function fixForContainer(fix: string): string {
  const [, names] = /^nightporter config set (.*)$/.exec(fix) ?? [];
  if (names)
    return `set ${names.replace(/^with the name of /, "")} in the container's environment (.env with Docker Compose, then docker compose up -d)`;
  const [, dropped] = /^nightporter config unset (.*)$/.exec(fix) ?? [];
  if (dropped)
    return `remove ${dropped} from the container's environment (.env with Docker Compose, then docker compose up -d)`;
  if (/^nightporter service (install|start)/.test(fix)) return "docker compose up -d";
  return fix.replace(/^nightporter /, "docker compose exec agent bun dist/cli.js ");
}

export function describeChecks(checks: readonly Check[]): string {
  const shown = (fix: string) => (packaging() === "container" ? fixForContainer(fix) : fix);
  const width = Math.max(...checks.map((check) => check.name.length));
  const lines = checks.flatMap(({ status, name, detail, fix }) => [
    `${MARK[status]} ${name.padEnd(width)}  ${detail}`,
    ...(fix ? [`  ${" ".repeat(width)}  Fix: ${shown(fix)}`] : []),
  ]);
  const count = (status: Check["status"]) => checks.filter((check) => check.status === status).length;
  const [failed, warned] = [count("fail"), count("warn")];
  lines.push(
    "",
    failed
      ? `${plural(failed, "problem")} to fix${warned ? ` and ${plural(warned, "warning")}` : ""}.`
      : warned
        ? `Works, with ${plural(warned, "warning")}.`
        : "Everything looks good.",
  );
  return lines.join("\n");
}
