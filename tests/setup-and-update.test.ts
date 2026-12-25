/** Strict settings, the config and doctor commands, chat, daily backups, the background service and self-update. */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { printable, sendMessage, waitForReply } from "../src/cli/chat.js";
import { describeChecks, healthChecks } from "../src/cli/doctor.js";
import { databaseSummary } from "../src/cli/data.js";
import { renderAgents } from "../src/cli/service-launchd.js";
import { renderUnits, systemdQuote } from "../src/cli/service-systemd.js";
import { unsupportedSystem } from "../src/cli/platform.js";
import { serviceManager } from "../src/cli/service-state.js";
import {
  applySettings,
  configListCommand,
  configSetCommand,
  settingNames,
  unknownSettings,
} from "../src/cli/settings.js";
import { initCommand } from "../src/cli/init.js";
import { updateCommand, type UpdateDeps } from "../src/cli/update.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { openDb } from "../src/core/db.js";
import { createDeferredCall } from "../src/permissions/defer.js";
import { createRuntime } from "../src/runtime/runtime.js";
import { appVersion } from "../src/core/version.js";
import { BACKUP_EVERY_MS, backupTick, latestBackupAge, latestCopyAge, managedBackup } from "../src/ops/auto-backup.js";
import { verifyBackup } from "../src/ops/backup/read.js";
import { listArchives } from "../src/ops/backup/files.js";
import { trimServiceLog } from "../src/ops/service-log.js";
import { assessExposure } from "../src/ops/exposure.js";
import { installationDoctor } from "../src/cli/installation.js";
import { checkProvider } from "../src/ops/provider-check.js";
import {
  assetName,
  checkCandidate,
  checksumFor,
  downloadRelease,
  installedExecutable,
  isNewer,
  latestVersion,
  previousPath,
  withUpdateLock,
} from "../src/ops/update.js";

let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-setup-update-"));
  env = { ...process.env };
  process.env["DATA_DIR"] = path.join(root, "data");
  process.env["WORKSPACE_DIR"] = path.join(root, "workspace");
  process.env["NIGHTPORTER_ENV_FILE"] = path.join(root, "agent.env");
  process.env["NIGHTPORTER_HOME"] = path.join(root, "home");
  process.env["BRAIN"] = "mock";
});

afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);
  process.exitCode = 0;
  rmSync(root, { recursive: true, force: true });
});

function withSetting(name: string, value: string): () => Config {
  return () => {
    process.env[name] = value;
    try {
      return loadConfig();
    } finally {
      delete process.env[name];
    }
  };
}

function notifications(config: Config): string[] {
  const db = openDb(config.dbPath);
  try {
    return db
      .query<{ body: string }, []>("SELECT body FROM outbox WHERE channel = 'notification' ORDER BY id")
      .all()
      .map((row) => row.body);
  } finally {
    db.close();
  }
}

describe("settings", () => {
  it("refuses a typo instead of guessing", () => {
    expect(withSetting("MAX_RUNS_PER_DAY", "2oo")).toThrow('MAX_RUNS_PER_DAY must be a whole number, got "2oo"');
    expect(withSetting("MAX_TOKENS_PER_DAY", "-1")).toThrow("whole number");
    expect(withSetting("TELEMETRY_REDACT_PII", "ture")).toThrow("must be true or false");
    expect(withSetting("SANDBOX", "bwarp")).toThrow("Use one of auto, bwrap, docker, none");
    expect(withSetting("PORT", "70000")).toThrow("PORT must be from 0 to 65535");
  });

  it("treats a blank value as not set", () => {
    expect(withSetting("ANTHROPIC_MODEL", "")().anthropicModel).toBe(loadConfig().anthropicModel);
    expect(withSetting("MAX_RUNS_PER_DAY", " ")().maxRunsPerDay).toBe(200);
    expect(withSetting("TELEMETRY_REDACT_PII", "")().telemetryRedactPii).toBe(true);
  });

  it("reads BROWSER=firefox as a desktop setting, not as a mistake", () => {
    expect(withSetting("BROWSER", "firefox")().browser).toBe(false);
  });

  it("adds hidden paths to the defaults instead of replacing them", () => {
    const hidden = withSetting("SANDBOX_HIDE_PATHS", "/srv/private")().sandboxHidePaths;
    expect(hidden).toContain("/srv/private");
    expect(hidden).toContain(path.join(homedir(), ".ssh"));
    expect(hidden).toContain(path.join(root, "home", "config"));
  });

  it("keeps the backup copy away from the agent", () => {
    expect(withSetting("BACKUP_COPY_DIR", path.join(root, "workspace", "b"))).toThrow(
      "BACKUP_COPY_DIR must be outside",
    );
    expect(withSetting("BACKUP_COPY_DIR", "/mnt/usb")().sandboxHidePaths).toContain("/mnt/usb");
  });

  it("lists every setting, also when the current ones are broken", () => {
    process.env["MAX_BUDGET_USD_PER_RUN"] = "two";
    const names = settingNames();
    delete process.env["MAX_BUDGET_USD_PER_RUN"];
    expect(names.get("ANTHROPIC_API_KEY")).toEqual({ secret: true });
    expect(names.get("LANGFUSE_BASE_URL")).toEqual({ secret: false });
    expect(names.has("LEASE_TTL_MS")).toBe(false);
  });

  it("documents every setting in .env.example or the configuration guide, and no other", () => {
    const guide = readFileSync("docs/configuration.md", "utf8");
    const example = readFileSync(".env.example", "utf8");
    const names = settingNames();
    const undocumented = [...names.keys()].filter((name) => !name.endsWith("_FILE") && !guide.includes(`\`${name}`));
    expect(undocumented).toEqual([]);
    const listed = [...example.matchAll(/^#?\s?([A-Z][A-Z0-9_]+)=/gm)].map((match) => match[1] ?? "");
    const compose =
      /^(NIGHTPORTER_|COMPOSE_|INSTALL_BROWSER|GRAFANA_|LANGFUSE_(PORT|INIT|POSTGRES|CLICKHOUSE|REDIS|MINIO|SALT|ENCRYPTION|NEXTAUTH)|TS_|TAILSCALE_|OP_|DOCKER_)/;
    expect(listed.filter((name) => !names.has(name) && !compose.test(name))).toEqual([]);
  });
});

describe("init", () => {
  it("does not keep a value of the shell that the agent cannot start with", async () => {
    process.env["PORT"] = "80a0";
    await expect(initCommand({ interactive: false })).rejects.toThrow("PORT must be a whole number");
    expect(existsSync(path.join(root, "agent.env"))).toBe(false);
    delete process.env["PORT"];
    expect(await initCommand({ interactive: false })).toMatchObject({ created: true, provider: "mock" });
  });
});

describe("config command", () => {
  const file = () => readFileSync(path.join(root, "agent.env"), "utf8");

  it("saves a setting that works and refuses one that does not", async () => {
    await configSetCommand(["MAX_RUNS_PER_DAY=50", "BACKUP_KEEP=3"], {});
    expect(file()).toContain("MAX_RUNS_PER_DAY=50\nBACKUP_KEEP=3\n");
    expect(statSync(path.join(root, "agent.env")).mode & 0o077).toBe(0);
    await expect(configSetCommand(["MAX_RUNS_PER_DAY=lots"], {})).rejects.toThrow("not saved: MAX_RUNS_PER_DAY");
    expect(file()).toContain("MAX_RUNS_PER_DAY=50");
    await applySettings(new Map([["BACKUP_KEEP", undefined]]));
    expect(file()).not.toContain("BACKUP_KEEP");
  });

  it("suggests the right name and keeps secrets off the command line", async () => {
    await expect(configSetCommand(["MAX_RUN_PER_DAY=5"], {})).rejects.toThrow("Did you mean MAX_RUNS_PER_DAY?");
    const secret = configSetCommand(["OPENAI_API_KEY=sk-visible"], {});
    await expect(secret).rejects.toThrow("OPENAI_API_KEY is a secret");
    await secret.catch((error: unknown) => expect(String(error)).not.toContain("sk-visible"));
  });

  it("saves a path that means the same folder from everywhere", async () => {
    await configSetCommand(
      ["BACKUP_COPY_DIR=my, disk", "FS_READ_ROOTS=docs:/srv,more", "AGENT_NAME=a/b", "BROWSER_EXECUTABLE=bin/chrome"],
      {},
    );
    const here = process.cwd();
    expect(file()).toContain(`BACKUP_COPY_DIR=${here}/my, disk\n`);
    expect(file()).toContain(`FS_READ_ROOTS=${here}/docs:/srv,${here}/more\n`);
    expect(file()).toContain("AGENT_NAME=a/b\n");
    expect(file()).toContain(`BROWSER_EXECUTABLE=${here}/bin/chrome\n`);
    await expect(configSetCommand(["WORKSPACE_DIR=~/work"], {})).rejects.toThrow("~ is not expanded");
  });

  it("says what a new DATA_DIR leaves behind, and nothing when it finds data there", async () => {
    openDb(loadConfig().dbPath).close();
    const said: string[] = [];
    const print = spyOn(console, "error").mockImplementation((line: string) => void said.push(line));
    try {
      await configSetCommand([`DATA_DIR=${path.join(root, "new")}`], {});
      expect(said.join()).toContain(`other data stay in ${loadConfig().dataDir}`);
      said.length = 0;
      openDb(path.join(root, "new", "runtime.db")).close();
      await configSetCommand([`DATA_DIR=${path.join(root, "new")}`], {});
      expect(said).toEqual([]);
    } finally {
      print.mockRestore();
    }
  });

  it("lets one mistake be fixed while another remains", async () => {
    writeFileSync(path.join(root, "agent.env"), "PORT=abc\n");
    process.env["PORT"] = "abc";
    await configSetCommand(["BACKUP_KEEP=3"], {});
    expect(file()).toContain("BACKUP_KEEP=3");
    await configSetCommand(["PORT=9000"], {});
    expect(file()).toContain("PORT=9000");
  });

  it("saves nothing inside a container, whose settings come from its environment", async () => {
    const before = process.env["NIGHTPORTER_ENV_FILE"];
    process.env["NIGHTPORTER_VERSION"] = "1.2.3";
    delete process.env["NIGHTPORTER_ENV_FILE"];
    try {
      await expect(configSetCommand(["BACKUP_KEEP=3"], {})).rejects.toThrow("change .env beside compose.yaml");
      await expect(initCommand({ interactive: false })).rejects.toThrow("change .env beside compose.yaml");
      const text = describeChecks([
        { status: "warn", name: "Model", detail: "x", fix: "nightporter config set BRAIN=openai OPENAI_API_KEY" },
        { status: "warn", name: "Dashboard", detail: "x", fix: "nightporter auth setup" },
        { status: "warn", name: "Settings", detail: "x", fix: "nightporter config unset OLD_NAME" },
      ]);
      expect(text).toContain("Fix: set BRAIN=openai OPENAI_API_KEY in the container's environment (.env");
      expect(text).toContain("Fix: docker compose exec agent bun dist/cli.js auth setup");
      expect(text).toContain("Fix: remove OLD_NAME from the container's environment (.env");
      expect(() => configListCommand({})).not.toThrow();
      // A file that was mounted on purpose is still changed.
      process.env["NIGHTPORTER_ENV_FILE"] = path.join(root, "agent.env");
      await configSetCommand(["BACKUP_KEEP=3"], {});
      expect(file()).toContain("BACKUP_KEEP=3");
    } finally {
      delete process.env["NIGHTPORTER_VERSION"];
      process.env["NIGHTPORTER_ENV_FILE"] = before;
    }
  });

  it("says how to save two settings that need each other, whichever comes first", async () => {
    const [publicKey, secretKey, token, users] = [
      "LANGFUSE_PUBLIC_KEY",
      "LANGFUSE_SECRET_KEY",
      "DISCORD_BOT_TOKEN",
      "DISCORD_ALLOWED_USER_IDS",
    ];
    for (const [first, other] of [
      [publicKey, secretKey],
      [secretKey, publicKey],
      [token, users],
    ] as const)
      await expect(applySettings(new Map([[first, "x"]]))).rejects.toThrow(`nightporter config set ${first} ${other}`);
    await applySettings(new Map([publicKey, secretKey].map((name) => [name, "x"])));
    await expect(configSetCommand(["PORT=99999"], {})).rejects.toThrow(/65535$/);
  });

  it("refuses a backup passphrase that no backup could use", async () => {
    const missing = path.join(root, "nope");
    await expect(configSetCommand([`BACKUP_PASSPHRASE_FILE=${missing}`], {})).rejects.toThrow("not saved: cannot read");
    writeFileSync(missing, "a long passphrase\n");
    await configSetCommand([`BACKUP_PASSPHRASE_FILE=${missing}`], {});
    expect(file()).toContain(`BACKUP_PASSPHRASE_FILE=${missing}`);
  });

  it("points out names that nothing reads", () => {
    const config = loadConfig();
    writeFileSync(path.join(root, "agent.env"), "MAX_RUN_PER_DAY=5\nLEASE_TTL_MS=1\nHTTPS_PROXY=x\nJIRA_TOKEN=x\n");
    writeFileSync(config.mcpConfigPath, '{"mcpServers":{"jira":{"command":"x","env":{"T":"${JIRA_TOKEN}"}}}}');
    expect(unknownSettings(config).map((item) => item.name)).toEqual(["MAX_RUN_PER_DAY", "LEASE_TTL_MS"]);
    expect(unknownSettings(config)[0]?.suggestion).toBe("MAX_RUNS_PER_DAY");
  });
});

describe("provider check", () => {
  const answer =
    (status: number, body = "{}") =>
    () =>
      Promise.resolve(new Response(body, { status }));

  it("tells a bad key, a wrong model and a network problem apart, without the key in the message", async () => {
    const config = loadConfig({ anthropicApiKey: "sk-secret", anthropicModel: "some-model", geminiApiKey: "AIza" });
    expect(await checkProvider(config, "anthropic", answer(200))).toEqual({ ok: true, model: "some-model" });
    expect(await checkProvider(config, "anthropic", answer(401))).toMatchObject({ ok: false, reason: "key" });
    expect(await checkProvider(config, "anthropic", answer(404))).toMatchObject({ ok: false, reason: "model" });
    expect(await checkProvider(config, "gemini", answer(400, "API key not valid"))).toMatchObject({
      ok: false,
      reason: "key",
    });
    const down = await checkProvider(config, "anthropic", () => Promise.reject(new Error("failed with sk-secret")));
    expect(down).toMatchObject({ ok: false, reason: "unreachable" });
    expect(JSON.stringify(down)).not.toContain("sk-secret");
  });
});

describe("doctor", () => {
  async function checks(config: Config, db: ReturnType<typeof openDb>) {
    return healthChecks({
      config,
      db,
      installation: await installationDoctor(config),
      database: databaseSummary(config),
      exposure: assessExposure(config, { runningAsRoot: false }),
      pricing: { warnings: [] },
      sandbox: "none",
      sandboxProbe: "skipped",
      probe: false,
    });
  }

  it("says what is wrong and how to fix it", async () => {
    const config = loadConfig({
      brain: "anthropic",
      anthropicApiKey: "",
      backupCopyDir: path.join(root, "missing-disk"),
      browser: false,
    });
    const db = openDb(config.dbPath);
    const result = await checks(config, db);
    db.close();
    expect(result.find((check) => check.name === "Model")).toMatchObject({ status: "fail" });
    expect(result.find((check) => check.name === "Backup")).toMatchObject({ status: "fail" });
    expect(result.find((check) => check.name === "Agent")?.fix).toContain("nightporter service install");
    const text = describeChecks(result);
    expect(text).toContain("✗ Model");
    expect(text).toContain("Fix: ");
    expect(text).toMatch(/2 problems to fix/);
  });

  it("reports a backup passphrase that no backup can use", async () => {
    process.env["BACKUP_PASSPHRASE"] = "short";
    const config = loadConfig({ browser: false });
    const db = openDb(config.dbPath);
    const result = await checks(config, db);
    db.close();
    expect(result.find((check) => check.name === "Backup")).toMatchObject({
      status: "fail",
      detail: "every backup fails: the backup passphrase must be at least 12 characters",
    });
  });

  it("has no failures on a fresh, valid setup", async () => {
    const config = loadConfig({ browser: false });
    const db = openDb(config.dbPath);
    const result = await checks(config, db);
    db.close();
    expect(result.filter((check) => check.status === "fail")).toEqual([]);
  });
});

describe("serve", () => {
  it("says what to look at when its port is taken", async () => {
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("other") });
    const runtime = createRuntime({ config: { ...loadConfig(), port: other.port ?? 0 } });
    try {
      await expect(runtime.startAll(new AbortController().signal)).rejects.toThrow(
        `already listens on port ${other.port} of 127.0.0.1. If it is this agent`,
      );
    } finally {
      await runtime.close();
      await other.stop(true);
    }
  });
});

describe("chat", () => {
  it("returns the agent's answer and pending approvals from the inbox", async () => {
    const runtime = createRuntime({ config: { ...loadConfig(), minFollowupSeconds: 0 } });
    try {
      const say = async (text: string) => {
        const reply = sendMessage(runtime.db, "cli", text, { pollMs: 10 });
        await runtime.runOnce();
        return reply;
      };
      expect((await say("good morning")).replies).toEqual(["Acknowledged: good morning"]);
      const asked = await say("send external mail");
      expect(asked.approvals.map((item) => item.tool_name)).toEqual(["send_external"]);
      expect(asked.replies).toEqual(["This needs approval."]);
    } finally {
      await runtime.close();
    }
  });

  it("prints the answer while an older approval still waits", async () => {
    const runtime = createRuntime({
      config: loadConfig(),
      brain: { complete: async () => ({ type: "message", content: "It is 42." }) },
    });
    try {
      createDeferredCall(runtime.db, { sessionKey: "cli", toolName: "send_external", args: {} });
      const reply = sendMessage(runtime.db, "cli", "what is it?", { pollMs: 10 });
      await runtime.runOnce();
      const { replies, approvals } = await reply;
      expect(replies).toEqual(["It is 42."]);
      expect(approvals.map((item) => item.tool_name)).toEqual(["send_external"]);
    } finally {
      await runtime.close();
    }
  });

  it("reports a message that was given up on", async () => {
    const config = loadConfig();
    const db = openDb(config.dbPath);
    db.run(
      "INSERT INTO events (source, source_id, session_key, payload, status, last_error) VALUES ('operator', 'x', 'cli', '{}', 'dead', 'no credit')",
    );
    expect(await waitForReply(db, "cli", { outboxId: 0, eventId: 1 })).toEqual({
      replies: [],
      approvals: [],
      error: "no credit",
    });
    db.close();
  });

  it("strips terminal control sequences", () => {
    expect(printable("safe\u001b[2J\u202e text\n\tok 👩‍💻")).toBe("safe[2J text\n\tok 👩‍💻");
  });
});

describe("daily backup", () => {
  function seeded(overrides: Partial<Config> = {}): Config {
    const config = loadConfig({ backupKeep: 2, ...overrides });
    openDb(config.dbPath).close();
    writeFileSync(config.pricingPath, "{}");
    return config;
  }

  it("verifies, copies to another disk and keeps the newest", async () => {
    const copies = path.join(root, "disk");
    mkdirSync(copies);
    const config = seeded({ backupCopyDir: copies });
    for (const day of ["01", "02"]) {
      const old = path.join(config.backupsDir, `backup-2026-01-${day}T00-00-00-000Z.npbak`);
      mkdirSync(config.backupsDir, { recursive: true });
      writeFileSync(old, "old");
    }
    const result = await managedBackup(config, undefined);
    expect(listArchives(config)).toHaveLength(2);
    expect(listArchives(config)[0]).toBe(result.out);
    expect(result.pruned).toHaveLength(1);
    expect(result.copy).toStartWith(path.join(copies, "nightporter-"));
    expect(readFileSync(result.copy ?? "")).toEqual(readFileSync(result.out));
    const verified = await verifyBackup({ input: result.copy ?? "", tmpDir: config.backupsDir });
    expect(verified.manifest.files.map((file) => file.path)).toContain("data/pricing.json");
  });

  it("keeps the local backup and fails loudly when the other disk is not mounted", async () => {
    const config = seeded({ backupCopyDir: path.join(root, "unmounted") });
    await expect(managedBackup(config, undefined)).rejects.toThrow("is the disk mounted?");
    expect(listArchives(config)).toHaveLength(1);
    expect(existsSync(path.join(root, "unmounted"))).toBe(false);
  });

  it("does not let archives pile up while the other disk is away, and copies the last one when it is back", async () => {
    const copies = path.join(root, "disk");
    const config = seeded({ backupCopyDir: copies, backupKeep: 2 });
    for (let day = 0; day < 3; day++)
      await expect(managedBackup(config, undefined)).rejects.toThrow("is saved, but not copied");
    expect(listArchives(config)).toHaveLength(2);

    const db = openDb(config.dbPath);
    const { signal } = new AbortController();
    const run = () => Promise.reject(new Error("no new backup is needed"));
    expect(await backupTick({ db, config, signal, run })).toBe("failed");
    expect(notifications(config)[0]).toContain("is the disk mounted?");
    mkdirSync(copies);
    expect(await backupTick({ db, config, signal, run })).toBe("done");
    expect(await backupTick({ db, config, signal, run })).toBe("fresh");
    db.close();
    const [instance = ""] = readdirSync(copies);
    expect(readdirSync(path.join(copies, instance))).toEqual([path.basename(listArchives(config)[0] ?? "")]);
  });

  it("copies within the hour also when a backup made by hand is newer", async () => {
    const copies = path.join(root, "disk");
    mkdirSync(copies);
    const config = seeded();
    await managedBackup(config, undefined);
    // Set only now, as doctor suggests.
    const copying = { ...config, backupCopyDir: copies };
    const db = openDb(config.dbPath);
    const { signal } = new AbortController();
    const run = async () => {
      await managedBackup(copying, undefined);
    };
    expect(await backupTick({ db, config, signal, run })).toBe("fresh");
    expect(latestCopyAge(copying, db)).toBeNull();
    expect(await backupTick({ db, config: copying, signal, run })).toBe("done");
    const [folder = ""] = readdirSync(copies);
    const [copy = ""] = readdirSync(path.join(copies, folder));
    // A network disk whose clock is wrong must not make a new backup every hour.
    for (const days of [-3, 3])
      utimesSync(path.join(copies, folder, copy), new Date(), new Date(Date.now() + days * BACKUP_EVERY_MS));
    expect(latestCopyAge(copying, db)).toBeLessThan(60_000);
    expect(await backupTick({ db, config: copying, signal, run })).toBe("fresh");
    // Another program moves the copies on, or the disk is unplugged: a new backup each hour would push out the older ones.
    rmSync(copies, { recursive: true });
    expect(await backupTick({ db, config: copying, signal, run })).toBe("fresh");
    db.close();
  });

  it("deletes no archive made by hand when daily backups are off", async () => {
    const config = seeded({ backupKeep: 0 });
    for (let i = 0; i < 3; i++) await managedBackup(config, undefined);
    expect(listArchives(config)).toHaveLength(3);
  });

  it("runs once a day and tells the operator once when it fails", async () => {
    const config = seeded();
    const db = openDb(config.dbPath);
    const signal = new AbortController().signal;
    const fails = () => Promise.reject(new Error("disk full"));
    expect(await backupTick({ db, config, signal, run: fails })).toBe("failed");
    expect(await backupTick({ db, config, signal, run: fails })).toBe("failed");
    expect(notifications(config)).toHaveLength(1);
    expect(notifications(config)[0]).toContain("disk full");
    expect(
      await backupTick({
        db,
        config,
        signal,
        run: async () => {
          await managedBackup(config, undefined);
        },
      }),
    ).toBe("done");
    expect(await backupTick({ db, config, signal, run: fails })).toBe("fresh");
    const [latest = ""] = listArchives(config);
    const yesterday = new Date(Date.now() - BACKUP_EVERY_MS - 60_000);
    utimesSync(latest, yesterday, yesterday);
    expect(latestBackupAge(config)).toBeGreaterThan(BACKUP_EVERY_MS);
    expect(await backupTick({ db, config, signal, run: () => Promise.resolve() })).toBe("done");
    expect(await backupTick({ db, config: { ...config, backupKeep: 0 }, signal, run: fails })).toBe("off");
    db.close();
  });

  it("removes only its own old leftovers", async () => {
    const config = seeded();
    mkdirSync(config.backupsDir, { recursive: true });
    const old = new Date(Date.now() - 86_400_000);
    for (const name of [".snapshot-dead", "backup-x.npbak.partial-1", "my-notes.txt"]) {
      const file = path.join(config.backupsDir, name);
      writeFileSync(file, "x");
      utimesSync(file, old, old);
    }
    await managedBackup(config, undefined);
    expect(readdirSync(config.backupsDir).filter((name) => !name.endsWith(".npbak"))).toEqual(["my-notes.txt"]);
  });
});

describe("background service", () => {
  it("quotes paths for systemd and passes on where the settings are", () => {
    expect(systemdQuote("/a b/$x%y", true)).toBe('"/a b/$$x%%y"');
    expect(() => systemdQuote("a\nExecStart=evil")).toThrow("line break");
    const units = renderUnits(["/home/me/.local/bin/nightporter"], {
      PATH: "/usr/bin",
      NIGHTPORTER_ENV_FILE: "/x/agent.env",
      OPENAI_API_KEY: "sk-secret",
    });
    const text = units["nightporter.service"];
    expect(text).toContain('ExecStart="/home/me/.local/bin/nightporter" "serve"');
    expect(text).toContain('Environment="NIGHTPORTER_ENV_FILE=/x/agent.env"');
    expect(text).toContain("Restart=always");
    expect(text).not.toContain("sk-secret");
    expect(units["nightporter-update.service"]).toContain('"update" "--scheduled"');
  });

  it("describes itself to launchd, with everything escaped", () => {
    const env = { PATH: "/opt/a&b:/usr/bin", NIGHTPORTER_ENV_FILE: "/x/<agent>.env", OPENAI_API_KEY: "sk-secret" };
    const { service, update } = renderAgents(["/Users/me/.local/bin/nightporter"], env, 17);
    expect(service).toContain("<string>/Users/me/.local/bin/nightporter</string>\n<string>serve</string>");
    expect(service).toContain("<key>PATH</key>\n<string>/opt/a&amp;b:/usr/bin</string>");
    expect(service).toContain("<string>/x/&lt;agent&gt;.env</string>");
    expect(service).toContain("<key>KeepAlive</key>\n<true/>");
    expect(service).not.toContain("sk-secret");
    expect(update).toContain("<string>--scheduled</string>");
    expect(update).toContain("<key>Hour</key>\n<integer>4</integer>\n<key>Minute</key>\n<integer>17</integer>");
    expect(update).not.toContain("KeepAlive");
    expect(() => renderAgents(["/a\nb"], env)).toThrow("line break");
  });

  it("knows the service manager of each system", () => {
    expect(serviceManager("linux")?.file).toEndWith(".service");
    expect(serviceManager("darwin")?.file).toEndWith(".plist");
    expect(serviceManager("win32")).toBeUndefined();
  });

  it("shortens launchd's log in place and keeps one older part", () => {
    const file = path.join(root, "service.log");
    expect(trimServiceLog(file, 4)).toBe(false);
    writeFileSync(file, "12345");
    expect(trimServiceLog(file, 5)).toBe(false);
    expect(trimServiceLog(file, 4)).toBe(true);
    expect(readFileSync(`${file}.1`, "utf8")).toBe("12345");
    expect(statSync(file).size).toBe(0);
  });
});

describe("native Windows", () => {
  it("runs only what talks to a server elsewhere", () => {
    expect(unsupportedSystem(["serve"], "win32")).toContain("docs/setup/windows.md");
    expect(unsupportedSystem([], "win32")).toContain("WSL 2");
    expect(unsupportedSystem(["remote", "status"], "win32")).toBeUndefined();
    expect(unsupportedSystem(["serve"], "darwin")).toBeUndefined();
  });
});

describe("release checks", () => {
  it("compares versions", () => {
    expect(isNewer("0.2.0", "0.1.9")).toBe(true);
    expect(isNewer("0.10.0", "0.9.0")).toBe(true);
    expect(isNewer("0.1.0", "0.1.0")).toBe(false);
    expect(isNewer("0.1.0", "0.2.0")).toBe(false);
    expect(isNewer("0.2.0", "0.2.0-rc.1")).toBe(true);
    expect(isNewer("0.2.0-rc.2", "0.1.0")).toBe(false);
    // Built from main after 0.2.0.
    expect(isNewer("0.2.0", "0.2.0-dev.abc1234")).toBe(false);
    expect(isNewer("0.3.0", "0.2.0-dev.abc1234")).toBe(true);
    expect(isNewer("0.2.0", "0.2.0-rc.1-dev.abc1234")).toBe(true);
  });

  it("reads the latest release from where the release page leads, and nothing when there is none", async () => {
    const asked: string[] = [];
    const page = (end: string) => (url: string) => {
      asked.push(url);
      const response = new Response(null);
      Object.defineProperty(response, "url", { value: url.replace(/releases\/latest$/, end) });
      return Promise.resolve(response);
    };
    expect(await latestVersion(page("releases/tag/v1.4.0"))).toBe("1.4.0");
    expect(await latestVersion(page("releases"))).toBeUndefined();
    expect(await latestVersion(() => Promise.resolve(new Response("", { status: 404 })))).toBeUndefined();
    await expect(latestVersion(page("releases/tag/nightly"))).rejects.toThrow("unexpected tag");
    // The API refuses an address, often one that many share, after 60 requests in an hour.
    expect(asked.filter((url) => url.includes("api.github.com"))).toEqual([]);
  });

  it("downloads only what matches the checksum", async () => {
    const good = createHash("sha256").update("program").digest("hex");
    const asset = assetName("1.4.0");
    expect(checksumFor(`${good} *${asset}\n`, asset)).toBe(good);
    const serve = (sum: string) => (url: string) =>
      Promise.resolve(new Response(url.endsWith("SHA256SUMS") ? `${sum}  ${asset}\n` : "program"));
    const target = path.join(root, "next");
    await downloadRelease("1.4.0", target, serve(good));
    expect(statSync(target).mode & 0o111).not.toBe(0);
    await expect(downloadRelease("1.4.0", path.join(root, "bad"), serve("0".repeat(64)))).rejects.toThrow(
      "does not match its checksum",
    );
  });

  it("refuses a build that cannot open this database", () => {
    const build = path.join(root, "candidate");
    const script = (state: string, code: number) => {
      writeFileSync(
        build,
        `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.0; else echo '{"state":"${state}"}'; exit ${code}; fi\n`,
      );
      chmodSync(build, 0o755);
    };
    script("current", 0);
    expect(() => checkCandidate(build, "1.4.0")).not.toThrow();
    expect(() => checkCandidate(build, "1.5.0")).toThrow("reports version 1.4.0");
    writeFileSync(
      build,
      `#!/bin/sh\nif [ "$1" = --version ]; then echo 1.4.0; else echo '{"state":"will be moved","exists":true,"supported":9999}'; fi\n`,
    );
    expect(checkCandidate(build, "1.4.0")).toBe(true);
    script("does not match this build", 1);
    expect(() => checkCandidate(build, "1.4.0")).toThrow("another database format");
  });

  it("acts on the installed program also when the previous one runs it", () => {
    const file = path.join(root, "nightporter");
    writeFileSync(previousPath(file), "");
    expect(installedExecutable(previousPath(file))).toBe(path.join(realpathSync(root), "nightporter"));
  });

  it("runs one update at a time and takes over a dead one's lock", async () => {
    const file = path.join(root, "program");
    await withUpdateLock(file, () =>
      expect(withUpdateLock(file, () => Promise.resolve())).rejects.toThrow("another update is running"),
    );
    writeFileSync(`${file}.update-lock`, "999999999");
    expect(await withUpdateLock(file, () => Promise.resolve("ran"))).toBe("ran");
    // The pid of a program that happens to be running now, in a lock from long ago.
    writeFileSync(`${file}.update-lock`, String(process.pid));
    utimesSync(`${file}.update-lock`, new Date(0), new Date(0));
    expect(await withUpdateLock(file, () => Promise.resolve("ran"))).toBe("ran");
  });
});

describe("update command", () => {
  const next = "99.0.0";
  let executable: string;
  let steps: string[];

  beforeEach(() => {
    executable = path.join(root, "nightporter");
    steps = [];
    writeFileSync(executable, "old", { mode: 0o755 });
    spyOn(console, "log").mockImplementation((line: unknown) => {
      steps.push(String(line));
    });
    openDb(loadConfig().dbPath).close();
  });
  afterEach(() => {
    spyOn(console, "log").mockRestore();
  });

  const deps = (overrides: Partial<UpdateDeps> = {}): Partial<UpdateDeps> => ({
    executable: () => executable,
    latest: () => Promise.resolve(next),
    download: (_version, target) => {
      writeFileSync(target, "new");
      return Promise.resolve();
    },
    checkCandidate: () => {
      steps.push("checked");
      return false;
    },
    backup: () => {
      steps.push("backup");
      return Promise.resolve({ out: "b.npbak" });
    },
    serviceActive: () => true,
    restart: () => {
      steps.push(`restart ${readFileSync(executable, "utf8")}`);
      return Promise.resolve(true);
    },
    ...overrides,
  });

  it("checks, backs up, replaces and restarts, in that order", async () => {
    // What an earlier update left when the power or the disk space went.
    for (const name of [".new-0123abcd", ".previous.tmp", ".rollback"]) writeFileSync(`${executable}${name}`, "half");
    // Fails before anything is replaced, and cleans up all the same.
    const late = deps({ backup: () => Promise.reject(new Error("no space")) });
    await expect(updateCommand({}, late)).rejects.toThrow("no space");
    expect(readdirSync(root).filter((name) => /new-|lock|tmp|rollback/.test(name))).toEqual([]);
    steps.length = 0;

    await updateCommand({}, deps());
    expect(steps.filter((step) => /^(checked|backup|restart)/.test(step))).toEqual([
      "checked",
      "backup",
      "restart new",
    ]);
    expect(readFileSync(previousPath(executable), "utf8")).toBe("old");
    expect(readdirSync(root).filter((name) => /new-|lock|tmp/.test(name))).toEqual([]);
  });

  it("changes nothing when the check or the backup fails", async () => {
    await expect(updateCommand({}, deps({ backup: () => Promise.reject(new Error("no space")) }))).rejects.toThrow(
      "no space",
    );
    await expect(
      updateCommand(
        {},
        deps({
          checkCandidate: () => {
            throw new Error("other database");
          },
        }),
      ),
    ).rejects.toThrow("other database");
    expect(readFileSync(executable, "utf8")).toBe("old");
    expect(steps.some((step) => step.startsWith("restart"))).toBe(false);
  });

  it("puts the old version back when the new one does not start, and does not retry it at night", async () => {
    const restart = () => {
      const which = readFileSync(executable, "utf8");
      steps.push(`restart ${which}`);
      return Promise.resolve(which === "old");
    };
    await expect(updateCommand({ scheduled: true }, deps({ restart }))).rejects.toThrow("was put back and is running");
    expect(readFileSync(executable, "utf8")).toBe("old");
    expect(notifications(loadConfig())[0]).toContain(`The update to ${next} did not go through`);
    steps.length = 0;
    await updateCommand({ scheduled: true }, deps({ restart }));
    expect(steps.join()).toContain(`Skipping ${next}`);
    // Asking for it by hand still tries again.
    await updateCommand({}, deps());
    expect(readFileSync(previousPath(executable), "utf8")).toBe("old");
    expect(readFileSync(executable, "utf8")).toBe("new");
  });

  it("keeps the version to go back to when an update is undone", async () => {
    writeFileSync(previousPath(executable), "older");
    const restart = () => Promise.resolve(readFileSync(executable, "utf8") === "old");
    await expect(updateCommand({}, deps({ restart }))).rejects.toThrow("was put back and is running");
    expect(readFileSync(previousPath(executable), "utf8")).toBe("older");
    await updateCommand({}, deps());
    expect(readFileSync(previousPath(executable), "utf8")).toBe("old");
    expect(readdirSync(root).filter((name) => name.includes("older"))).toEqual([]);
  });

  it("puts the data back too when the new version had already moved it", async () => {
    const { dbPath } = loadConfig();
    const restart = () => {
      if (readFileSync(executable, "utf8") === "old") return Promise.resolve(true);
      const db = openDb(dbPath);
      db.run("DROP TABLE timers");
      db.run("PRAGMA user_version = 9999");
      db.close();
      return Promise.resolve(false);
    };
    await expect(updateCommand({}, deps({ restart, checkCandidate: () => true }))).rejects.toThrow(
      "was put back with the data from just before the update and is running",
    );
    const db = openDb(dbPath);
    expect(db.query("SELECT count(*) AS n FROM timers").get()).toEqual({ n: 0 });
    db.close();
    expect(readdirSync(path.dirname(dbPath)).filter((name) => name.includes("before-update"))).toEqual([]);
  });

  it("tells the operator about a nightly update", async () => {
    await updateCommand({ scheduled: true }, deps());
    expect(notifications(loadConfig())).toEqual([`I updated from ${appVersion()} to ${next}.`]);
  });

  it("lets the new version tell about it when this one cannot open the moved data", async () => {
    const { dbPath } = loadConfig();
    const download = (_version: string, target: string) => {
      writeFileSync(target, `#!/bin/sh\necho "$@" > "${root}/said"\n`, { mode: 0o755 });
      return Promise.resolve();
    };
    const restart = () => {
      const db = openDb(dbPath);
      db.run("PRAGMA user_version = 9999");
      db.close();
      return Promise.resolve(true);
    };
    await updateCommand({ scheduled: true }, deps({ download, restart, checkCandidate: () => true }));
    expect(readFileSync(path.join(root, "said"), "utf8").trim()).toBe(`update --updated-from ${appVersion()}`);
  });

  it("reports an update for the version before", async () => {
    await updateCommand({ updatedFrom: "0.0.1" }, deps());
    expect(notifications(loadConfig())).toEqual([`I updated from 0.0.1 to ${appVersion()}.`]);
  });

  it("only looks with --check, and does nothing without a newer release", async () => {
    await updateCommand({ check: true }, deps());
    await updateCommand({}, deps({ latest: () => Promise.resolve(undefined) }));
    await updateCommand({}, deps({ latest: () => Promise.resolve(appVersion()) }));
    expect(readFileSync(executable, "utf8")).toBe("old");
    expect(steps.join("\n")).toContain("No release has been published yet");
  });

  it("goes back to the previous version, and forward again", async () => {
    await expect(updateCommand({ rollback: true }, deps())).rejects.toThrow("no previous version");
    writeFileSync(previousPath(executable), "#!/bin/sh\necho 0.0.9\n", { mode: 0o755 });
    await updateCommand({ rollback: true }, deps());
    expect(readFileSync(executable, "utf8")).toContain("0.0.9");
    expect(readFileSync(previousPath(executable), "utf8")).toBe("old");
  });
});
