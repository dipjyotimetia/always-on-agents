/** How secrets are kept: sealed files in DATA_DIR/secrets, the settings that go there, and one key for all of it. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { isSecretName, loadEnvFile, readSettings, saveSettings, settingsProblem } from "../src/cli/env-file.js";
import { applySettings, configSealCommand, plainSecrets, settingNames } from "../src/cli/settings.js";
import { homeDir, loadConfig, type Config } from "../src/core/config.js";
import { openDb } from "../src/core/db.js";
import {
  checkSealedFiles,
  loadVaultKey,
  readSealedFile,
  vaultKeyPath,
  writeSealedFile,
} from "../src/core/sealed-file.js";
import { storeKey } from "../src/core/stored-keys.js";
import { createBackup } from "../src/ops/backup/create.js";
import { assertSafeEntryPath } from "../src/ops/backup/format.js";
import { restoreBackup } from "../src/ops/backup/restore.js";
import { putVault, revealVault } from "../src/vault/store.js";

let root: string;
let env: NodeJS.ProcessEnv;
const envFile = () => path.join(root, "agent.env");

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-secrets-"));
  env = { ...process.env };
  process.env["DATA_DIR"] = path.join(root, "data");
  process.env["WORKSPACE_DIR"] = path.join(root, "workspace");
  process.env["NIGHTPORTER_ENV_FILE"] = envFile();
  process.env["BRAIN"] = "mock";
});

afterEach(() => {
  for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name];
  Object.assign(process.env, env);
  rmSync(root, { recursive: true, force: true });
});

const configFor = (name: string): Config =>
  loadConfig({ dataDir: path.join(root, name, "data"), workspaceDir: path.join(root, name, "workspace") });

/** Every byte under a folder, to look for a value that should not be readable. */
function everything(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile())
    .map((item) => readFileSync(path.join(item.parentPath, item.name), "latin1"))
    .join("\n");
}

describe("sealed files", () => {
  it("are private, unreadable without the key, and tied to their name", () => {
    const config = configFor("a");
    const file = path.join(config.secretsDir, "one.sealed");
    expect(readSealedFile(config, file)).toBeUndefined();
    writeSealedFile(config, file, { token: "very-secret" });
    expect(readSealedFile(config, file)).toEqual({ token: "very-secret" });
    expect(readFileSync(file, "utf8")).toMatch(/^sealed:v1:[0-9a-f]{12}:/);
    expect(everything(config.dataDir)).not.toContain("very-secret");
    expect(statSync(config.secretsDir).mode & 0o777).toBe(0o700);
    for (const name of readdirSync(config.secretsDir))
      expect(statSync(path.join(config.secretsDir, name)).mode & 0o777).toBe(0o600);

    const other = path.join(config.secretsDir, "two.sealed");
    copyFileSync(file, other);
    expect(() => readSealedFile(config, other)).toThrow("damaged");
    expect(() => readSealedFile({ ...config, vaultKey: "a".repeat(64) }, file)).toThrow("a different key");
    expect(checkSealedFiles(config)).toMatchObject({ count: 2, problems: [expect.stringContaining("two.sealed")] });
    rmSync(vaultKeyPath(config));
    expect(() => readSealedFile(config, file)).toThrow("vault key is missing");
  });

  it("agree on one key when several processes make the first", async () => {
    const config = configFor("race");
    const script = `const { loadVaultKey } = await import(${JSON.stringify(path.resolve("src/core/sealed-file.ts"))});
      console.log(loadVaultKey({ secretsDir: ${JSON.stringify(config.secretsDir)}, vaultKey: undefined }, true).keyId);`;
    const ids = await Promise.all(
      Array.from({ length: 6 }, () => new Response(Bun.spawn([process.execPath, "-e", script]).stdout).text()),
    );
    expect(new Set(ids.map((id) => id.trim()))).toEqual(new Set([loadVaultKey(config, false).keyId]));
    expect(readdirSync(config.secretsDir)).toEqual(["vault.key"]);
  });

  it("are never written over by a change that could not read them", () => {
    const config = configFor("a");
    storeKey(config, "openaiApiKey", "first-key");
    const before = readFileSync(config.modelKeysPath, "utf8");
    writeFileSync(vaultKeyPath(config), `${"b".repeat(64)}\n`);
    expect(() => storeKey(config, "geminiApiKey", "second-key")).toThrow("a different key");
    expect(readFileSync(config.modelKeysPath, "utf8")).toBe(before);
  });
});

describe("settings", () => {
  it("knows by its name which setting is a secret", () => {
    for (const [name, { secret }] of settingNames())
      expect([name, isSecretName(name)]).toEqual([name, secret && name !== "VAULT_KEY"]);
  });

  it("keeps secrets out of the settings file, and gives them back on load", () => {
    saveSettings(
      envFile(),
      new Map([
        ["PORT", "9000"],
        ["OPENAI_API_KEY", "sk-very-secret"],
      ]),
    );
    expect(readFileSync(envFile(), "utf8")).toContain("PORT=9000");
    expect(everything(root)).not.toContain("sk-very-secret");
    const loaded: NodeJS.ProcessEnv = { NIGHTPORTER_ENV_FILE: envFile(), DATA_DIR: path.join(root, "data") };
    loadEnvFile(loaded);
    expect(loaded).toMatchObject({ PORT: "9000", OPENAI_API_KEY: "sk-very-secret" });
    const given = { ...loaded, OPENAI_API_KEY: "from-the-shell" };
    loadEnvFile(given);
    expect(given.OPENAI_API_KEY).toBe("from-the-shell");

    saveSettings(envFile(), new Map([["OPENAI_API_KEY", undefined]]));
    expect(readSettings(envFile()).all.has("OPENAI_API_KEY")).toBe(false);
  });

  it("encrypts secrets that were written by hand", () => {
    writeFileSync(
      envFile(),
      "# mine\nOPENAI_API_KEY=sk-by-hand\nJIRA_TOKEN=jira\nHTTP_PROXY=http://p:1\nPORT=9000\nGEMINI_API_KEY=\n",
    );
    expect([...plainSecrets().keys()]).toEqual(["OPENAI_API_KEY", "JIRA_TOKEN"]);
    configSealCommand();
    expect(readFileSync(envFile(), "utf8")).toBe("# mine\nHTTP_PROXY=http://p:1\nPORT=9000\nGEMINI_API_KEY=\n");
    expect(readSettings(envFile()).secrets.get("JIRA_TOKEN")).toBe("jira");
    expect(plainSecrets().size).toBe(0);
  });

  it("moves secrets along with DATA_DIR", async () => {
    delete process.env["DATA_DIR"];
    const [first, second] = [path.join(root, "one"), path.join(root, "two")];
    writeFileSync(envFile(), `DATA_DIR=${first}\n`);
    saveSettings(envFile(), new Map([["OPENAI_API_KEY", "sk-moving"]]));
    process.env["DATA_DIR"] = first;
    await applySettings(new Map([["DATA_DIR", second]]));
    expect(existsSync(path.join(second, "secrets", "settings.sealed"))).toBe(true);
    expect(readSettings(envFile(), {}).secrets.get("OPENAI_API_KEY")).toBe("sk-moving");
  });

  it("says so when they cannot be opened, and changes nothing", () => {
    saveSettings(envFile(), new Map([["OPENAI_API_KEY", "sk-1"]]));
    const config = loadConfig();
    const sealed = path.join(config.secretsDir, "settings.sealed");
    const before = readFileSync(sealed, "utf8");
    renameSync(vaultKeyPath(config), path.join(root, "vault.key"));
    expect(settingsProblem()).toContain("vault key is missing");
    expect(() => saveSettings(envFile(), new Map([["GEMINI_API_KEY", "g"]]))).toThrow("vault key is missing");
    expect(readFileSync(sealed, "utf8")).toBe(before);
    const serve = Bun.spawnSync([process.execPath, path.resolve("src/cli.ts"), "serve"], { env: process.env });
    expect(serve.exitCode).toBe(1);
    expect(serve.stderr.toString()).toContain("vault key is missing");
  });

  it("lets the key live elsewhere, but not be replaced by another", async () => {
    saveSettings(envFile(), new Map([["OPENAI_API_KEY", "sk-1"]]));
    const config = loadConfig();
    const elsewhere = path.join(root, "usb", "vault.key");
    mkdirSync(path.dirname(elsewhere));
    writeFileSync(elsewhere, `${"c".repeat(64)}\n`);
    await expect(applySettings(new Map([["VAULT_KEY_FILE", elsewhere]]))).rejects.toThrow("another vault key");
    copyFileSync(vaultKeyPath(config), elsewhere);
    await applySettings(new Map([["VAULT_KEY_FILE", elsewhere]]));
    rmSync(vaultKeyPath(config));
    expect(readSettings(envFile()).secrets.get("OPENAI_API_KEY")).toBe("sk-1");
    expect(existsSync(vaultKeyPath(config))).toBe(false);
  });
});

describe("backups", () => {
  it("leave the secrets of an installation out, and restoring another key keeps them open", async () => {
    const source = configFor("source");
    const db = openDb(source.dbPath);
    putVault(db, source, { name: "api", kind: "secret", label: "API", secret: "vault-value" });
    db.close();
    storeKey(source, "openaiApiKey", "source-key");
    const out = path.join(root, "backup.npbak");
    const { manifest } = await createBackup({ config: source, out, passphrase: "a long passphrase", scryptN: 2 ** 14 });
    const inSecrets = manifest.files.map((file) => file.path).filter((name) => name.includes("secrets/"));
    expect(inSecrets).toEqual(["data/secrets/vault.key"]);

    // A new machine: set up first, so it has a key and secrets of its own.
    const target = configFor("target");
    storeKey(target, "openaiApiKey", "target-key");
    const before = loadVaultKey(target, false).keyId;
    const result = await restoreBackup({ config: target, input: out, passphrase: "a long passphrase" });
    expect(loadVaultKey(target, false).keyId).not.toBe(before);
    expect(result.vault).toMatchObject({ active: 1, openable: 1 });
    const restored = openDb(target.dbPath);
    expect(revealVault(restored, target, "api")).toBe("vault-value");
    restored.close();
    expect(JSON.stringify(readSealedFile(target, target.modelKeysPath))).toContain("target-key");
    expect(readdirSync(path.join(result.previousData ?? "", "secrets"))).toContain("vault.key");
  });

  it("refuse an archive that would plant any other secret", () => {
    expect(() => assertSafeEntryPath("data/secrets/vault.key")).not.toThrow();
    for (const name of ["data/secrets/settings.sealed", "data/secrets", "data/Secrets/vault.key", "data/secrets/x/y"])
      expect(() => assertSafeEntryPath(name)).toThrow("reserved");
  });
});

it("keeps everything of an installation in one folder", () => {
  delete process.env["NIGHTPORTER_HOME"];
  expect(homeDir()).toBe(path.join(homedir(), ".nightporter"));
  process.env["NIGHTPORTER_HOME"] = path.join(root, "elsewhere");
  expect(homeDir()).toBe(path.join(root, "elsewhere"));
  const hidden = loadConfig().sandboxHidePaths;
  expect(hidden).toContain(path.join(root, "elsewhere", "config"));
  expect(hidden).toContain(path.join(root, "elsewhere", "data"));
});
