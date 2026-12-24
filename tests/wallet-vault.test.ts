import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { withTransaction } from "../src/core/db.js";
import type { Config } from "../src/core/config.js";
import { insertEvent } from "../src/inbox/store.js";
import { executeTool } from "../src/agent/tool-registry.js";
import { SecretBroker } from "../src/secrets/broker.js";
import { isVaultRef, loadSecretCatalog } from "../src/secrets/catalog.js";
import { getSecretsView } from "../src/http/ui/api.js";
import { createIngressServer } from "../src/http/server.js";
import {
  fundAccount,
  inboxAccount,
  LedgerError,
  parseUsd,
  placeHold,
  releaseExpiredHolds,
  settleHold,
  transfer,
  walletTotals,
  walletView,
} from "../src/wallet/ledger.js";
import { listVault, putVault, retireVault, revealVault, VaultError } from "../src/vault/store.js";
import { isRecord } from "../src/util/json.js";

const KEY_A = "ab".repeat(32);
const KEY_B = "cd".repeat(32);
const SECRET = "vault-secret-value-not-for-the-model";

let root: string;
let dataDir: string;
let workspace: string;
let runtime: Runtime;

function config(extra: Partial<Config> = {}): Partial<Config> {
  return {
    dataDir,
    workspaceDir: workspace,
    brain: "mock",
    minFollowupSeconds: 0,
    maxRunsPerDay: 1000,
    maxTokensPerDay: 10_000_000,
    sandbox: "none",
    compactWithModel: false,
    browser: false,
    vaultKey: KEY_A,
    approvalSecret: "test-operator-secret-0123456789",
    ...extra,
  };
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-wallet-"));
  dataDir = path.join(root, "data");
  workspace = path.join(root, "workspace");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  runtime = createRuntime({ config: config() });
});

afterEach(async () => {
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

describe("spend wallet", () => {
  const account = inboxAccount("default");

  it("funds once per idempotency key and refuses a different amount", () => {
    const first = fundAccount(runtime.db, {
      accountId: account,
      amount: parseUsd("1.50"),
      idempotencyKey: "grant-1",
      reason: "monthly",
      actor: "operator",
    });
    const again = fundAccount(runtime.db, {
      accountId: account,
      amount: parseUsd("1.50"),
      idempotencyKey: "grant-1",
      reason: "monthly",
      actor: "operator",
    });
    expect(again.id).toBe(first.id);
    expect(walletTotals(runtime.db, account).availableMicros).toBe(1_500_000);
    expect(() =>
      fundAccount(runtime.db, {
        accountId: account,
        amount: parseUsd("2"),
        idempotencyKey: "grant-1",
        reason: "monthly",
        actor: "operator",
      }),
    ).toThrow(LedgerError);
    expect(walletTotals(runtime.db, account).availableMicros).toBe(1_500_000);
  });

  it("rejects a hold that the balance cannot cover, and rolls back a failed fund", () => {
    expect(() =>
      placeHold(runtime.db, {
        accountId: account,
        ttlMs: 60_000,
        amount: 1,
        idempotencyKey: "hold-1",
        reason: "no funds",
        actor: "runtime",
      }),
    ).toThrow(LedgerError);
    expect(() =>
      withTransaction(runtime.db, () => {
        fundAccount(runtime.db, {
          accountId: account,
          amount: parseUsd("1"),
          idempotencyKey: "rolled-back",
          reason: "nope",
          actor: "operator",
        });
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(walletTotals(runtime.db, account).open).toBe(false);
  });

  it("holds, commits part of the hold, and releases the rest", () => {
    fundAccount(runtime.db, {
      accountId: account,
      amount: 100,
      idempotencyKey: "seed",
      reason: "seed",
      actor: "operator",
    });
    const hold = placeHold(runtime.db, {
      accountId: account,
      amount: 40,
      idempotencyKey: "hold-1",
      reason: "run",
      actor: "runtime",
      ttlMs: 60_000,
    });
    expect(walletTotals(runtime.db, account).availableMicros).toBe(60);
    expect(walletTotals(runtime.db, account).heldMicros).toBe(40);
    settleHold(runtime.db, hold.id, 15);
    settleHold(runtime.db, hold.id, 15);
    const totals = walletTotals(runtime.db, account);
    expect(totals.spentMicros).toBe(15);
    expect(totals.heldMicros).toBe(0);
    expect(totals.availableMicros).toBe(85);
  });

  it("returns an expired hold to the available balance and records the release once", async () => {
    fundAccount(runtime.db, {
      accountId: account,
      amount: 50,
      idempotencyKey: "seed",
      reason: "seed",
      actor: "operator",
    });
    placeHold(runtime.db, {
      accountId: account,
      amount: 20,
      idempotencyKey: "soon",
      reason: "run",
      actor: "runtime",
      ttlMs: 1,
    });
    await Bun.sleep(5);
    expect(walletTotals(runtime.db, account).availableMicros).toBe(50);
    expect(releaseExpiredHolds(runtime.db)).toBe(1);
    expect(releaseExpiredHolds(runtime.db)).toBe(0);
    const kinds = walletView(runtime.db, account).entries.map((entry) => entry.kind);
    expect(kinds).toContain("release");
  });

  it("moves credits without leaving either account short on failure", () => {
    fundAccount(runtime.db, {
      accountId: account,
      amount: parseUsd("2"),
      idempotencyKey: "seed",
      reason: "seed",
      actor: "operator",
    });
    const session = "session:default:thread-1";
    transfer(runtime.db, {
      from: account,
      to: session,
      amount: parseUsd("0.25"),
      idempotencyKey: "move-1",
      reason: "purse",
      actor: "operator",
    });
    expect(walletTotals(runtime.db, account).availableMicros).toBe(1_750_000);
    expect(walletTotals(runtime.db, session).availableMicros).toBe(250_000);
    expect(() =>
      transfer(runtime.db, {
        from: account,
        to: session,
        amount: parseUsd("9"),
        idempotencyKey: "move-2",
        reason: "too much",
        actor: "operator",
      }),
    ).toThrow(LedgerError);
    expect(walletTotals(runtime.db, account).availableMicros).toBe(1_750_000);
    expect(walletTotals(runtime.db, session).availableMicros).toBe(250_000);
  });

  it("leaves an unfunded wallet out of the way and blocks a run the purse cannot reserve", async () => {
    insertEvent(runtime.db, { source: "user", sourceId: "free", payload: { text: "Hello" } });
    await runtime.runOnce();
    const done = runtime.db.prepare<{ status: string }, []>("SELECT status FROM events").get();
    expect(done?.status).toBe("done");
    expect(walletTotals(runtime.db, account).open).toBe(false);

    await runtime.close();
    runtime = createRuntime({ config: config({ maxBudgetUsdPerRun: 2 }) });
    fundAccount(runtime.db, {
      accountId: account,
      amount: parseUsd("0.50"),
      idempotencyKey: "small",
      reason: "small",
      actor: "operator",
    });
    insertEvent(runtime.db, { source: "user", sourceId: "blocked", payload: { text: "Hello" } });
    await runtime.runOnce();
    const blocked = runtime.db
      .prepare<{ status: string }, [string]>("SELECT status FROM events WHERE source_id = ?")
      .get("blocked");
    expect(blocked?.status).toBe("pending");
    expect(walletTotals(runtime.db, account).availableMicros).toBe(500_000);
  });

  it("charges what a completed run cost, also beyond the reserved amount", async () => {
    await runtime.close();
    runtime = createRuntime({ config: config({ maxBudgetUsdPerRun: 0.01 }) });
    // The mock brain is free unless pricing.json gives it a price.
    writeFileSync(
      path.join(dataDir, "pricing.json"),
      JSON.stringify({ models: { mock: { input: 1_000, output: 1_000 } } }),
    );
    fundAccount(runtime.db, {
      accountId: account,
      amount: parseUsd("1"),
      idempotencyKey: "seed",
      reason: "seed",
      actor: "operator",
    });
    insertEvent(runtime.db, { source: "user", sourceId: "paid", sessionKey: "paid", payload: { text: "Hello" } });
    await runtime.runOnce();
    const row = runtime.db.prepare<{ status: string }, []>("SELECT status FROM events").get();
    expect(row?.status).toBe("done");
    const totals = walletTotals(runtime.db, account);
    expect(totals.spentMicros).toBeGreaterThan(10_000);
    expect(totals.heldMicros).toBe(0);
    expect(totals.availableMicros).toBe(1_000_000 - totals.spentMicros);
  });

  it("lets the agent read the balance and not the means to mint credits", () => {
    fundAccount(runtime.db, {
      accountId: account,
      amount: parseUsd("3"),
      idempotencyKey: "seed",
      reason: "seed",
      actor: "operator",
    });
    const result = executeTool(
      {
        db: runtime.db,
        config: runtime.config,
        inboxId: "default",
        sessionKey: "s",
      },
      { id: "bal", name: "wallet_balance", arguments: {} },
    );
    expect(result.ok).toBe(true);
    expect(result.content).toContain('"availableUsd":3');
    expect(result.content).not.toContain("fund");
  });
});

describe("local vault", () => {
  it("seals a value the list and the secrets view never return", () => {
    const info = putVault(runtime.db, runtime.config, {
      name: "github",
      kind: "secret",
      label: "GitHub token",
      secret: SECRET,
    });
    expect(info.version).toBe(1);
    expect(info.keyId).toHaveLength(12);
    const listed = JSON.stringify(listVault(runtime.db));
    expect(listed).not.toContain(SECRET);
    expect(listed).not.toContain("ciphertext");
    const view = JSON.stringify(getSecretsView(runtime.config, runtime.db));
    expect(view).not.toContain(SECRET);
    expect(revealVault(runtime.db, runtime.config, "github", { kind: "secret" })).toBe(SECRET);
    const replaced = putVault(runtime.db, runtime.config, {
      name: "github",
      kind: "secret",
      label: "GitHub token",
      secret: `${SECRET}-2`,
    });
    expect(replaced.version).toBe(2);
    expect(revealVault(runtime.db, runtime.config, "github")).toBe(`${SECRET}-2`);
  });

  it("refuses a tampered ciphertext, a retired entry, a note used as a credential, and the wrong key", () => {
    putVault(runtime.db, runtime.config, {
      name: "note",
      kind: "note",
      label: "private note",
      secret: SECRET,
    });
    expect(() => revealVault(runtime.db, runtime.config, "note", { kind: "secret" })).toThrow(VaultError);
    retireVault(runtime.db, "note");
    expect(() => revealVault(runtime.db, runtime.config, "note")).toThrow(VaultError);

    putVault(runtime.db, runtime.config, {
      name: "api",
      kind: "secret",
      label: "api",
      secret: SECRET,
    });
    runtime.db
      .prepare(`UPDATE vault_entries SET ciphertext = ciphertext || 'aa' WHERE name = 'api' AND status = 'active'`)
      .run();
    expect(() => revealVault(runtime.db, runtime.config, "api")).toThrow(VaultError);

    const other = { ...runtime.config, vaultKey: KEY_B };
    expect(() => revealVault(runtime.db, other, "api")).toThrow(/different key/);
  });

  it("accepts a vault: catalog ref and redacts the opened value", async () => {
    expect(isVaultRef("vault:github")).toBe(true);
    expect(isVaultRef("vault:GitHub")).toBe(false);
    putVault(runtime.db, runtime.config, {
      name: "github",
      kind: "secret",
      label: "GitHub token",
      secret: SECRET,
    });
    const file = path.join(dataDir, "secrets.json");
    writeFileSync(
      file,
      JSON.stringify({
        secrets: {
          github: {
            ref: "vault:github",
            description: "GitHub",
            http: { urls: ["https://api.github.com/user"], methods: ["GET"] },
          },
        },
      }),
    );
    const { catalog } = loadSecretCatalog(file);
    expect(catalog.get("github")?.ref).toBe("vault:github");
    const broker = new SecretBroker({
      resolveVault: (name) => revealVault(runtime.db, runtime.config, name, { kind: "secret" }),
    });
    broker.setCatalog(catalog);
    expect(await broker.value("github")).toBe(SECRET);
    expect(broker.redact(`token ${SECRET} leaked`)).toContain("[secret:github]");
    expect(broker.redact(`token ${SECRET} leaked`)).not.toContain(SECRET);
    expect(broker.describe().some((item) => JSON.stringify(item).includes(SECRET))).toBe(false);

    // A new value counts from the next use on, the old one stays hidden, and a retired entry is gone.
    putVault(runtime.db, runtime.config, {
      name: "github",
      kind: "secret",
      label: "GitHub",
      secret: "ghp_rotated_9876",
    });
    expect(await broker.value("github")).toBe("ghp_rotated_9876");
    expect(broker.redact(`${SECRET} ghp_rotated_9876`)).toBe("[secret:github] [secret:github]");
    retireVault(runtime.db, "github");
    await expect(broker.value("github")).rejects.toThrow();
  });

  it("funds the wallet from the control API without returning a vault value", async () => {
    putVault(runtime.db, runtime.config, {
      name: "github",
      kind: "secret",
      label: "GitHub token",
      secret: SECRET,
    });
    const server = createIngressServer({ db: runtime.db, config: runtime.config });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no addr");
    const base = `http://127.0.0.1:${addr.port}`;
    const headers = {
      "content-type": "application/json",
      "x-approval-secret": runtime.config.approvalSecret,
    };
    const funded = await fetch(`${base}/api/wallet/fund`, {
      method: "POST",
      headers,
      body: JSON.stringify({ amount: "2.5", idempotencyKey: "ui-1", note: "from the ui" }),
    });
    expect(funded.status).toBe(200);
    const body: unknown = await funded.json();
    const wallet = isRecord(body) ? body["wallet"] : undefined;
    const available = isRecord(wallet) ? wallet["availableUsd"] : undefined;
    expect(available).toBe(2.5);
    const again = await fetch(`${base}/api/wallet/fund`, {
      method: "POST",
      headers,
      body: JSON.stringify({ amount: "2.5", idempotencyKey: "ui-1", note: "from the ui" }),
    });
    expect(again.status).toBe(200);
    const listed = await fetch(`${base}/api/wallet`, { headers });
    const view: unknown = await listed.json();
    expect(isRecord(view) ? view["availableUsd"] : undefined).toBe(2.5);
    // It was added once, so the audit log says so once.
    const added = "SELECT actor, detail FROM audit_log WHERE action = 'wallet.fund'";
    expect(runtime.db.query(added).all()).toEqual([{ actor: "operator-secret", detail: "2.5 USD" }]);
    const huge = await fetch(`${base}/api/wallet/fund`, {
      method: "POST",
      headers,
      body: JSON.stringify({ amount: "99999999999" }),
    });
    expect([huge.status, await huge.json()]).toEqual([400, { error: "amount is too large", code: "invalid_request" }]);
    const secrets = await fetch(`${base}/api/secrets`, { headers });
    expect(await secrets.text()).not.toContain(SECRET);
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
});
