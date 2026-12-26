// Records the README's GIFs and screenshots from the real control UI: a runtime on a
// temporary data directory with made-up data and a scripted model, driven in Chromium.
// Everything on screen is the product; only the model's words are written in advance.
//
//   bun run build && bun scripts/readme-media.ts [scene ...]
//
// Writes docs/assets, and site/assets for the site scene. Needs Chromium (CHROMIUM_PATH) and ffmpeg. Not part of CI.
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, type Browser, type BrowserContext, type Locator, type Page } from "playwright-core";
import type { Brain, BrainOutput } from "../src/agent/types.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { insertEvent } from "../src/inbox/store.js";
import { recordMcpStatus, saveMcpServer } from "../src/mcp/store.js";
import { saveGoal } from "../src/memory/goals.js";
import { writeMemoryFile } from "../src/memory/store.js";
import { setPassword } from "../src/operator/sessions.js";
import { createXPlugin } from "../src/plugins/builtin/x/plugin.js";
import { recordToolCall } from "../src/ops/tool-log.js";
import { recordOffer } from "../src/outbox/offers.js";
import { createDeferredCall } from "../src/permissions/defer.js";
import { addStandingRule } from "../src/policy/rules.js";
import { OPERATOR_TAB, runBrowserTool } from "../src/tools/browser.js";
import { checkpoint } from "../src/tools/checkpoint.js";
import { saveRoutine } from "../src/timers/routines.js";
import { createFollowup } from "../src/timers/store.js";
import { putVault } from "../src/vault/store.js";
import { fundAccount, inboxAccount } from "../src/wallet/ledger.js";
import { removeWebhook, saveWebhook } from "../src/webhooks/manage.js";
import { freePort } from "./lib/free-port.js";

const repo = path.resolve(import.meta.dir, "..");
const outDir = path.join(repo, "docs", "assets");
const PASSWORD = "readme media password";
const SECRET = "readme-media-operator-secret-0123456789";
const wanted = process.argv.slice(2);
const pause = (ms: number) => Bun.sleep(ms);

// --- The scripted model -------------------------------------------------------------

const INVOICE_ASK = "Chase Acme about invoice 2291. It is two weeks late.";
const COMPARE_ASK = "Compare restic, Borg and Kopia for my backups. Send one agent to each.";
const NOTES: Record<string, string> = {
  restic: "restic: one static binary, any cloud storage, simple restores. Prune is slow on large repositories.",
  Borg: "Borg: smallest repositories and fast local runs. Remote storage needs SSH and Borg on the far side.",
  Kopia: "Kopia: fast, has a desktop app and policies per folder. The youngest of the three.",
};

function call(name: string, args: Record<string, unknown>) {
  return { id: randomUUID(), name, arguments: args };
}

const demoBrain: Brain = {
  label: { provider: "demo", model: "scripted demo" },
  async complete(input): Promise<BrainOutput> {
    const system = input.messages.map((message) => (message.role === "system" ? message.content : "")).join("\n");
    const lastUser = input.messages.findLastIndex((message) => message.role === "user");
    const user = input.messages[lastUser];
    const ask = user && "content" in user ? user.content : "";
    const step = input.messages.slice(lastUser + 1).filter((message) => message.role === "tool").length;
    const usage = { inputTokens: 5_200 + step * 900, outputTokens: 180 };
    await pause(system.includes("You are a subagent") ? 1_100 + Math.random() * 1_300 : 1_000);
    if (system.includes("You are a subagent")) {
      const topic = Object.keys(NOTES).find((name) => ask.includes(name)) ?? "restic";
      if (step === 0)
        return {
          type: "tool_calls",
          usage,
          content: `Reading my notes on ${topic}.`,
          toolCalls: [call("read_memory", { path: `notes/${topic.toLowerCase()}.md` })],
        };
      return { type: "message", usage, content: NOTES[topic] ?? "" };
    }
    if (system.includes("An operator decision and action result are present.")) {
      return { type: "message", usage, content: "" };
    }
    if (ask.includes("invoice 2291")) {
      if (step === 0)
        return {
          type: "tool_calls",
          usage,
          content: "Looking up who handles billing at Acme.",
          toolCalls: [call("read_memory", { path: "notes/vendors.md" })],
        };
      return {
        type: "tool_calls",
        usage,
        content: "I have a draft. It leaves this machine, so it needs your approval.",
        toolCalls: [
          call("request_approval", {
            action: "send_external",
            args: {
              to: "billing@acme.example",
              subject: "Invoice 2291 is 14 days overdue",
              body: "Hello,\n\nInvoice 2291 was due on 8 December and is still open. Could you confirm the payment date?\n\nThank you,\nAtlas, for Sam",
            },
            reason: "Sends an email to someone outside.",
          }),
        ],
      };
    }
    if (ask.includes("Compare restic")) {
      if (step === 0) {
        return {
          type: "tool_calls",
          usage,
          content: "Three questions that do not depend on each other, so three agents at once.",
          toolCalls: [
            call("delegate", {
              tasks: Object.keys(NOTES).map((name) => ({
                agent: "researcher",
                goal: `Assess ${name} for nightly home-server backups`,
              })),
            }),
          ],
        };
      }
      return {
        type: "tool_calls",
        usage,
        toolCalls: [
          call("notify_user", {
            text: "restic fits you best: one binary, and it writes straight to the storage you already pay for. Borg is smaller on disk but needs a server at the other end. Kopia is worth another look in a year.",
          }),
        ],
      };
    }
    const replies: Array<[string, string]> = [
      [
        "overnight",
        "Quiet night. The backup finished at 02:14, two newsletters went to the archive, and Acme still has not paid invoice 2291.",
      ],
      ["disk", "The backup volume has 412 GB free. At the current pace that lasts about five months."],
    ];
    const text = replies.find(([word]) => ask.includes(word))?.[1];
    return {
      type: "tool_calls",
      usage,
      toolCalls: [text ? call("notify_user", { text }) : call("record_silence", { reason: "nothing new to report" })],
    };
  },
};

// --- Made-up data ---------------------------------------------------------------------

async function seed(runtime: Runtime): Promise<string> {
  const { db, config } = runtime;
  writeMemoryFile(
    config.memoryDir,
    "notes/vendors.md",
    "# Vendors\n\n- **Acme**: billing@acme.example, net 30. Slow to pay in December.\n- **Northwind**: invoices on the 1st, by card.\n",
  );
  writeMemoryFile(
    config.memoryDir,
    "notes/home-server.md",
    "# Home server\n\n- Backups run at 02:00 to the cold volume.\n- Keep eight weekly copies.\n",
  );
  for (const [name, note] of Object.entries(NOTES))
    writeMemoryFile(config.memoryDir, `notes/${name.toLowerCase()}.md`, `# ${name}\n\n${note}\n`);
  mkdirSync(config.agentsDir, { recursive: true });
  for (const [name, text] of [
    ["researcher", "Reads sources and reports what they say."],
    ["coder", "Changes code and runs the tests."],
    ["reviewer", "Checks a change before you see it."],
  ]) {
    writeFileSync(
      path.join(config.agentsDir, `${name}.md`),
      `---\nname: ${name}\ndescription: ${text}\ntools: read_memory, read_file, list_dir\nmax_turns: 8\n---\n${text}\n`,
    );
  }

  // Two weeks of runs, so the charts have something to say.
  const run = db.prepare(
    "INSERT INTO run_log (inbox_id, session_key, event_ids, outcome, tokens_in, tokens_out, cost_usd, agent, created_at) VALUES ('default', ?, '[]', ?, ?, ?, ?, ?, ?)",
  );
  const perDay = [9, 12, 7, 14, 18, 11, 6, 13, 21, 16, 12, 19, 15, 8];
  for (const [index, count] of perDay.entries()) {
    for (let n = 0; n < count; n++) {
      const at = new Date(Date.now() - (perDay.length - 1 - index) * 86_400_000 - n * 1_500_000 - 600_000);
      const tokens = 9_000 + ((index * 37 + n * 53) % 29) * 900;
      const agent = n % 5 === 3 ? "researcher" : "main";
      run.run(
        n % 3 ? "routine:heartbeat" : "routine:morning-brief",
        n % 3 ? "silence" : "notified",
        tokens,
        Math.round(tokens / 14),
        tokens * 0.0000042,
        agent,
        at.toISOString(),
      );
    }
  }

  const goal = (slug: string, outcome: string, state: string, nextStep: string) =>
    saveGoal(
      config.memoryDir,
      {
        slug,
        status: "active",
        outcome,
        nextStep,
        state,
        doneWhen: "Checked against the source, with evidence in the current state.",
      },
      { provenance: "agent" },
    );
  goal(
    "vendor-invoices",
    "Every vendor invoice older than 30 days is paid or disputed.",
    "Two of five settled. Waiting on Acme for the third.",
    "Chase Acme about invoice 2291.",
  );
  goal(
    "backup-rotation",
    "Nightly backups rotate to the cold volume, and one restore a month is tested.",
    "Seven clean nights in a row.",
    "Restore last night's copy into a scratch folder.",
  );

  saveRoutine(db, {
    name: "morning-brief",
    instruction: "Summarise what came in overnight and today's calendar.",
    cron: "0 8 * * *",
  });
  saveRoutine(db, {
    name: "invoice-triage",
    instruction: "Check the invoice against the vendor list and tell me only when something is off.",
    trigger: { source: "email", where: [{ field: "subject", op: "contains", value: "invoice" }], maxPerHour: 4 },
  });
  recordOffer(db, {
    sessionKey: "routine:heartbeat",
    topic: "restore-test",
    message: "It has been a month since a restore was tested. Want me to try one tonight?",
  });
  fundAccount(db, {
    accountId: inboxAccount("default"),
    amount: 25_000_000,
    idempotencyKey: "media-fund",
    reason: "monthly allowance",
    actor: "operator",
  });
  addStandingRule(
    db,
    { tool: "run_command", decision: "deny", command: "git push --force", note: "use a branch" },
    { workspaceDir: config.workspaceDir, actor: "cli" },
  );

  // Background tasks: two that wait for their next check, and one that is over.
  const task = (id: string, taskGoal: string, hours?: number) => {
    insertEvent(db, {
      source: "task",
      sourceId: id,
      sessionKey: `task:${id}`,
      payload: {
        type: "task",
        taskId: id,
        goal: taskGoal,
        context: "",
        parentSessionKey: "ui:mornings",
        tainted: false,
        agent: "researcher",
      },
    });
    db.prepare("UPDATE events SET status = 'done' WHERE source = 'task' AND source_id = ?").run(id);
    if (hours !== undefined) {
      createFollowup(db, {
        dueAt: new Date(Date.now() + hours * 3_600_000),
        sessionKey: `task:${id}`,
        note: "Check again",
        minFollowupSeconds: 60,
        maxActiveFollowups: 20,
      });
    }
  };
  task("statement-check", "Match last month's statement against the invoices");
  task("release-watch", "Tell me when restic 0.20 is out, with what changed", 6);
  task("train-prices", "Watch the train to Pune and report a fare below 900", 2);
  createDeferredCall(db, {
    sessionKey: "ui:home-server",
    toolName: "run_command",
    args: { command: "restic forget --keep-weekly 8 --prune" },
  });
  const logged = { inboxId: "default", agent: "main", durationMs: 40 };
  recordToolCall(db, config, {
    ...logged,
    sessionKey: "ui:mornings",
    tainted: false,
    tool: "read_memory",
    args: { path: "notes/vendors.md" },
    outcome: "ok",
  });
  recordToolCall(db, config, {
    ...logged,
    sessionKey: "email:newsletter",
    tainted: true,
    tool: "web_fetch",
    args: { url: "https://news.example/issue/214" },
    outcome: "ok",
  });
  recordToolCall(db, config, {
    ...logged,
    sessionKey: "email:newsletter",
    tainted: true,
    tool: "run_command",
    args: { command: "cat ~/.ssh/id_ed25519" },
    outcome: "denied",
    reason: "this run read untrusted content",
  });

  // Services that send events, and a routine that starts on one.
  saveWebhook(runtime, { name: "github", type: "github", events: ["issues.opened", "pull_request.opened"] });
  saveWebhook(runtime, { name: "stripe", type: "stripe", events: ["invoice.payment_failed"], secret: "demo" });
  saveRoutine(db, {
    name: "issue-triage",
    instruction: "Suggest a severity and an owner for this issue.",
    trigger: { source: "github", where: [{ field: "event", op: "equals", value: "issues.opened" }] },
  });
  insertEvent(db, {
    source: "github",
    sourceId: "media:issue",
    payload: {
      type: "webhook",
      webhook: "github",
      event: "issues.opened",
      data: {
        action: "opened",
        issue: { number: 41, title: "Login loops on Safari" },
        repository: { full_name: "sam/site" },
      },
    },
  });

  // Skills, one of them waiting for review, and secrets.
  mkdirSync(config.skillsDir, { recursive: true });
  cpSync(path.join(repo, "examples", "skills"), config.skillsDir, { recursive: true });
  const draft = path.join(config.skillsPendingDir, "invoice-triage");
  mkdirSync(draft, { recursive: true });
  writeFileSync(
    path.join(draft, "SKILL.md"),
    "---\nname: invoice-triage\ndescription: Sort vendor invoices by age and flag disputes.\n---\n# Invoice triage\n\n1. List the open invoices.\n2. Flag those over 30 days.\n",
  );
  putVault(db, config, {
    name: "github-token",
    kind: "secret",
    label: "Fine-grained GitHub token",
    secret: "demo",
    expiresAt: new Date(Date.now() + 40 * 86_400_000).toISOString(),
  });
  putVault(db, config, { name: "porch-light", kind: "secret", label: "Home Assistant token", secret: "demo" });
  writeFileSync(
    config.secretsPath,
    JSON.stringify({
      secrets: {
        github: {
          ref: "vault:github-token",
          description: "Issues and pull requests in my own repositories",
          approval: "ask",
          http: {
            urls: ["https://api.github.com/repos/sam/"],
            methods: ["GET", "POST"],
            scheme: "Bearer",
            returnBody: true,
          },
        },
        home_assistant: {
          ref: "vault:porch-light",
          description: "Turns the porch light on and off",
          approval: "allow",
          http: { urls: ["https://ha.example/api/services/light/"], methods: ["POST"] },
        },
      },
    }),
    { mode: 0o600 },
  );

  // Files the agent changed after it saved them.
  const put = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(config.workspaceDir, file)), { recursive: true });
    writeFileSync(path.join(config.workspaceDir, file), text);
  };
  put("reports/week-51.md", "# Week 51\n\n- Backups: seven clean nights\n- Invoices: 2 late\n- Disk: 58% used\n");
  put("notes/vendors.csv", "name,terms\nAcme,net 30\nNorthwind,card\n");
  await checkpoint(config, "before write_file notes/vendors.csv");
  put("notes/vendors.csv", "name,terms,contact\nAcme,net 30,billing@acme.example\nNorthwind,card,\n");
  put("drafts/acme-letter.md", "Dear Acme,\n\nInvoice 2291 is two weeks late.\n");
  const saved = await checkpoint(config, "before run_command python3 scripts/tidy.py --drafts");
  if (!saved) throw new Error("no checkpoint: is git installed?");
  put(
    "reports/week-51.md",
    "# Week 51\n\n- Backups: seven clean nights\n- Invoices: 1 late, 2291 with Acme\n- Disk: 58% used\n",
  );
  rmSync(path.join(config.workspaceDir, "drafts/acme-letter.md"));
  return saved;
}

/** The scenes before may have decided everything, and a screenshot should have something to decide. */
function seedApprovals({ db }: Runtime): void {
  if (!db.prepare("SELECT 1 FROM deferred_calls WHERE status = 'pending' AND tool_name = 'run_command'").get()) {
    createDeferredCall(db, {
      sessionKey: "ui:home-server",
      toolName: "run_command",
      args: { command: "restic forget --keep-weekly 8 --prune" },
    });
  }
  createDeferredCall(db, {
    sessionKey: "ui:mornings",
    toolName: "send_external",
    args: {
      to: "accounts@northwind.example",
      subject: "Receipt for December",
      body: "Hello,\n\nCould you send me the receipt for December?\n\nThank you,\nAtlas, for Sam",
    },
  });
}

/** Only for the stills: a run would try to reach these made-up servers. */
function seedMcp({ db }: Runtime): void {
  const status = (name: string, version: string, toolCount: number) => ({
    protocolVersion: "2025-11-25",
    supportedVersions: ["2025-11-25"],
    server: { name, version },
    capabilities: ["tools"],
    toolCount,
  });
  const tracker = saveMcpServer(db, {
    name: "tracker",
    url: "https://mcp.tracker.example/mcp",
    authType: "bearer",
    token: "demo",
  });
  recordMcpStatus(db, tracker.id, null, status("Tracker", "2.4.0", 12));
  const calendar = saveMcpServer(db, {
    name: "calendar",
    url: "https://calendar.example/mcp",
    authType: "bearer",
    token: "demo",
  });
  recordMcpStatus(db, calendar.id, null, status("Calendar", "1.9.2", 7));
}

function say(runtime: Runtime, sessionKey: string, text: string): void {
  insertEvent(runtime.db, {
    source: "operator",
    sourceId: `media:${randomUUID()}`,
    sessionKey,
    payload: { type: "operator_message", text, from: "operator-secret" },
  });
  runtime.wake.signal();
}

const SHOP_PAGE = `<!doctype html><meta name="viewport" content="width=device-width"><title>Corner Shop</title>
<style>body{font:17px system-ui,sans-serif;margin:0;background:#f4f1ea;color:#23201a}main{max-width:380px;margin:56px auto;background:#fff;border-radius:16px;padding:28px 32px;box-shadow:0 8px 30px #0001}
h1{font-size:25px;margin:0 0 6px}p{color:#6b6558;margin:0 0 18px}input,button{display:block;width:100%;height:50px;font-size:20px;border-radius:10px;box-sizing:border-box}
input{border:1px solid #cfc8ba;padding:0 14px;letter-spacing:6px}button{margin-top:14px;border:0;background:#23201a;color:#fff;font-size:17px}</style>
<main><h1>Check your phone</h1><p>We sent a 6-digit code to the number ending in 42.</p><input id="code" aria-label="Code" inputmode="numeric">
<button onclick="document.querySelector('main').innerHTML='<h1>Welcome back, Sam</h1><p>Your order is ready to place.</p>'">Continue</button></main>`;

// --- Recording ------------------------------------------------------------------------

/** Frames as Chromium paints them, each with its time, turned into one GIF. */
class Recorder {
  private readonly dir = mkdtempSync(path.join(tmpdir(), "nightporter-frames-"));
  private readonly frames: Array<{ file: string; at: number }> = [];
  private stopAt = 0;
  private readonly page: Page;
  private cdp: Awaited<ReturnType<BrowserContext["newCDPSession"]>> | undefined;

  constructor(page: Page) {
    this.page = page;
  }

  async start(): Promise<void> {
    const cdp = await this.page.context().newCDPSession(this.page);
    this.cdp = cdp;
    cdp.on("Page.screencastFrame", (frame) => {
      const file = path.join(this.dir, `${String(this.frames.length).padStart(5, "0")}.jpg`);
      writeFileSync(file, Buffer.from(frame.data, "base64"));
      this.frames.push({ file, at: Date.now() });
      void cdp.send("Page.screencastFrameAck", { sessionId: frame.sessionId }).catch(() => undefined);
    });
    await cdp.send("Page.startScreencast", { format: "jpeg", quality: 92 });
  }

  async stop(): Promise<void> {
    await this.cdp?.send("Page.stopScreencast");
    this.stopAt = Date.now();
  }

  async gif(name: string, width: number): Promise<void> {
    const list = this.frames.map((frame, index) => {
      const next = this.frames[index + 1]?.at ?? this.stopAt;
      return `file '${frame.file}'\nduration ${Math.max(0.01, (next - frame.at) / 1000).toFixed(3)}`;
    });
    const last = this.frames.at(-1);
    if (!last) throw new Error(`${name}: nothing was recorded`);
    writeFileSync(path.join(this.dir, "list.txt"), `${list.join("\n")}\nfile '${last.file}'\n`);
    const out = path.join(outDir, `${name}.gif`);
    const ffmpeg = Bun.spawn(
      [
        "ffmpeg",
        "-y",
        "-loglevel",
        "error",
        "-f",
        "concat",
        "-safe",
        "0",
        "-i",
        path.join(this.dir, "list.txt"),
        "-vf",
        `fps=12,scale=${width}:-2:flags=lanczos,split[a][b];[a]palettegen=max_colors=160:stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
        "-loop",
        "0",
        out,
      ],
      { stderr: "inherit" },
    );
    if ((await ffmpeg.exited) !== 0) throw new Error("ffmpeg failed");
    rmSync(this.dir, { recursive: true, force: true });
    console.log(
      `${name}.gif ${(statSync(out).size / 1e6).toFixed(1)} MB, ${((this.stopAt - (this.frames[0]?.at ?? 0)) / 1000).toFixed(1)} s`,
    );
  }
}

/** A pointer drawn into the page, since a headless browser has none to show. */
async function addPointer(page: Page, touch: boolean): Promise<void> {
  await page.evaluate(`(() => {
    const dot = document.createElement("div");
    dot.id = "demo-pointer";
    Object.assign(dot.style, { position: "fixed", left: "0", top: "0", zIndex: "99999", pointerEvents: "none", transition: "transform .55s cubic-bezier(.3,.7,.2,1), opacity .2s", transform: "translate(${touch ? "195px,700px" : "760px,460px"})" });
    ${
      touch
        ? `Object.assign(dot.style, { width: "38px", height: "38px", margin: "-19px", borderRadius: "50%", background: "rgba(255,255,255,.22)", border: "2px solid rgba(255,255,255,.85)", boxSizing: "border-box" });`
        : `dot.innerHTML = '<svg width="22" height="26" viewBox="0 0 22 26"><path d="M2 1l17 14.5-8 .9 4.4 8-3.4 1.6L7.800 18 2 23z" fill="#fff" stroke="#111" stroke-width="1.6" stroke-linejoin="round"/></svg>';`
    }
    document.body.append(dot);
  })()`);
}

async function moveTo(page: Page, target: Locator): Promise<void> {
  await target.scrollIntoViewIfNeeded();
  const box = await target.boundingBox();
  if (!box) throw new Error("the target is not on screen");
  await page.evaluate(
    `document.getElementById("demo-pointer").style.transform = "translate(${Math.round(box.x + Math.min(box.width / 2, 160))}px,${Math.round(box.y + box.height / 2)}px)"`,
  );
  await pause(650);
}

async function press(page: Page, target: Locator, touch = false): Promise<void> {
  await moveTo(page, target);
  if (touch) await target.tap();
  else await target.click();
  await pause(350);
}

async function settle(page: Page): Promise<void> {
  await page
    .locator('.view [aria-busy="true"]')
    .first()
    .waitFor({ state: "detached", timeout: 8_000 })
    .catch(() => undefined);
  await pause(400);
}

type Stage = { browser: Browser; runtime: Runtime; base: string; shop: string; checkpointId: string };

async function open(
  stage: Stage,
  options: {
    theme: "dark" | "light";
    phone?: boolean;
    route?: string;
    scale?: number;
    size?: { width: number; height: number };
  },
): Promise<Page> {
  const scale = options.scale ?? 2;
  const context = await stage.browser.newContext(
    options.phone
      ? {
          viewport: options.size ?? { width: 390, height: 780 },
          deviceScaleFactor: scale,
          isMobile: true,
          hasTouch: true,
          colorScheme: options.theme,
        }
      : {
          viewport: options.size ?? { width: 1280, height: 800 },
          deviceScaleFactor: scale,
          colorScheme: options.theme,
        },
  );
  const page = await context.newPage();
  await page.goto(`${stage.base}/ui#/overview`);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.locator(".shell").waitFor({ timeout: 10_000 });
  await page.goto(`${stage.base}/ui#/${options.route ?? "overview"}`);
  await settle(page);
  return page;
}

// --- Scenes ---------------------------------------------------------------------------

const scenes: Record<string, (stage: Stage) => Promise<void>> = {
  /** Ask, watch it work, read the exact email, approve it. */
  async approve(stage) {
    const page = await open(stage, { theme: "dark", route: "sessions" });
    await addPointer(page, false);
    const recorder = new Recorder(page);
    await recorder.start();
    await pause(500);
    await press(page, page.getByRole("button", { name: "New conversation" }));
    await press(page, page.locator("#composer"));
    await page.locator("#composer").pressSequentially(INVOICE_ASK, { delay: 26 });
    await pause(300);
    await page.locator("#composer").press("Control+Enter");
    // The newest call that waits opens by itself.
    const card = page.locator(".rows > li", { hasText: "billing@acme.example" }).first();
    await page.waitForURL(/#\/sessions\/ui%3A/, { timeout: 8_000 });
    await pause(3_800);
    await press(page, page.getByRole("link", { name: /Approvals/ }).first());
    await card.waitFor({ timeout: 8_000 });
    await pause(2_200);
    await press(page, card.getByRole("button", { name: "Approve" }));
    await page.locator(".toast", { hasText: "Approved" }).first().waitFor({ timeout: 8_000 });
    await pause(2_200);
    await recorder.stop();
    await recorder.gif("approve", 960);
    await page.context().close();
  },

  /** Three subagents at once in the live feed. */
  async live(stage) {
    const page = await open(stage, { theme: "dark", route: "live" });
    await page.getByRole("button", { name: "Clear activity" }).click();
    await addPointer(page, false);
    const recorder = new Recorder(page);
    await recorder.start();
    await pause(700);
    say(stage.runtime, "ui:backups", COMPARE_ASK);
    await page.getByText("notify_user").first().waitFor({ timeout: 20_000 });
    await pause(1_800);
    await press(page, page.getByRole("button", { name: /Stop task: Watch the train/ }));
    await pause(1_200);
    await press(page, page.getByRole("dialog").getByRole("button", { name: "Stop task" }));
    await page.locator(".toast", { hasText: "Task stopped" }).waitFor({ timeout: 8_000 });
    await pause(1_800);
    await recorder.stop();
    await recorder.gif("live", 960);
    await page.context().close();
  },

  /** Decide from a phone. */
  async phone(stage) {
    const page = await open(stage, { theme: "dark", phone: true });
    await addPointer(page, true);
    const recorder = new Recorder(page);
    await recorder.start();
    await pause(1_200);
    await press(page, page.locator(".mobile-nav").getByRole("link", { name: /Approvals/ }), true);
    await pause(1_300);
    const row = page.locator(".rows > li", { hasText: "restic forget" });
    if ((await row.locator(".row-cover").getAttribute("aria-expanded")) !== "true") {
      await press(page, row.locator(".row-cover"), true);
      await pause(1_300);
    }
    await press(page, row.getByRole("button", { name: "Approve" }), true);
    await page.locator(".toast", { hasText: "Approved" }).first().waitFor({ timeout: 8_000 });
    await pause(1_500);
    await press(page, page.locator(".mobile-nav").getByRole("link", { name: /Live/ }), true);
    await pause(1_800);
    await recorder.stop();
    await recorder.gif("phone", 390);
    await page.context().close();
  },

  /** The agent is stuck on a sign-in code; the operator takes the tab, types it, hands back. */
  async browser(stage) {
    const { config, db, services } = stage.runtime;
    const manager = services().browser;
    if (!manager) throw new Error("the runtime has no browser");
    await runBrowserTool(config, manager, "ui:shop", "browser_navigate", { url: stage.shop });
    await manager.open(OPERATOR_TAB);
    createDeferredCall(db, {
      sessionKey: "ui:shop",
      toolName: "browser_handover",
      args: { reason: "The shop wants the code it sent to your phone.", page: stage.shop },
    });
    const page = await open(stage, { theme: "dark", route: "approvals" });
    await addPointer(page, false);
    const recorder = new Recorder(page);
    await recorder.start();
    await pause(1_300);
    await press(page, page.getByRole("link", { name: "Open the browser" }));
    await settle(page);
    await press(page, page.getByRole("button", { name: "Take over" }));
    const screen = page.locator(".screen-held");
    await screen.waitFor({ timeout: 8_000 });
    await screen.scrollIntoViewIfNeeded();
    await pause(900);
    const inShop = manager.openSessions().find(([key]) => key === "ui:shop")?.[1].active;
    const click = async (selector: string) => {
      const at = await inShop?.locator(selector).boundingBox();
      if (!at) throw new Error(`the page has no ${selector}`);
      const box = await screen.boundingBox();
      const view = inShop?.viewportSize();
      if (!box || !view) throw new Error("no picture of the page");
      const position = {
        x: ((at.x + at.width / 2) * box.width) / view.width,
        y: ((at.y + at.height / 2) * box.height) / view.height,
      };
      await page.evaluate(
        `document.getElementById("demo-pointer").style.transform = "translate(${Math.round(box.x + position.x)}px,${Math.round(box.y + position.y)}px)"`,
      );
      await pause(650);
      await screen.click({ position });
      await pause(500);
    };
    await click("#code");
    await page.getByLabel("Text to type into the page").pressSequentially("731904", { delay: 90 });
    await press(page, page.getByRole("button", { name: "Type", exact: true }));
    await pause(900);
    await click("button");
    await pause(1_600);
    await press(page, page.getByRole("button", { name: "I did it" }));
    await page.locator(".toast", { hasText: "Handed back" }).waitFor({ timeout: 8_000 });
    await pause(1_600);
    await recorder.stop();
    await recorder.gif("browser", 960);
    await page.context().close();
  },

  /** See what a command did to the files, and take it back. */
  async undo(stage) {
    const page = await open(stage, { theme: "dark", route: `checkpoints/${stage.checkpointId}` });
    await addPointer(page, false);
    const recorder = new Recorder(page);
    await recorder.start();
    await pause(2_200);
    await press(page, page.getByRole("button", { name: "Restore drafts/acme-letter.md" }));
    await pause(1_300);
    await press(page, page.getByRole("dialog").getByRole("button", { name: "Restore file" }));
    await page.locator(".toast", { hasText: "Restored" }).first().waitFor({ timeout: 8_000 });
    await pause(2_200);
    await recorder.stop();
    await recorder.gif("undo", 960);
    await page.context().close();
    // As it was, for the stills.
    rmSync(path.join(stage.runtime.config.workspaceDir, "drafts/acme-letter.md"));
  },

  /** Connect a service: name its events, copy the address and the secret. */
  async webhook(stage) {
    const page = await open(stage, { theme: "dark", route: "webhooks" });
    await addPointer(page, false);
    const recorder = new Recorder(page);
    await recorder.start();
    await pause(900);
    await press(page, page.getByRole("button", { name: "Add webhook" }));
    await page.getByRole("combobox", { name: /^Service/ }).selectOption("gitlab");
    await pause(500);
    await press(page, page.getByRole("textbox", { name: /^Events/ }));
    await page.getByRole("textbox", { name: /^Events/ }).pressSequentially("pipeline, issue.open", { delay: 45 });
    await press(page, page.getByRole("region", { name: "New webhook" }).getByRole("button", { name: "Add webhook" }));
    await page.locator(".secret-once").waitFor({ timeout: 8_000 });
    await pause(2_600);
    await press(page, page.getByRole("link", { name: /New routine for these events/ }));
    await pause(2_000);
    await recorder.stop();
    await recorder.gif("webhook", 960);
    await page.context().close();
    removeWebhook(stage.runtime, "gitlab");
  },

  /** Every screen in the dark theme, and the ones the README shows in both. */
  async stills(stage) {
    const { config, services } = stage.runtime;
    seedMcp(stage.runtime);
    seedApprovals(stage.runtime);
    const manager = services().browser;
    if (manager && !manager.openSessions().some(([key]) => key === "ui:shop")) {
      await runBrowserTool(config, manager, "ui:shop", "browser_navigate", { url: stage.shop });
    }
    const both = [
      "overview",
      "live",
      "usage",
      "goals/vendor-invoices",
      "policy",
      "audit/calls",
      "webhooks/github",
      `checkpoints/${stage.checkpointId}`,
    ];
    const more = [
      "sessions/ui%3Ahome-server",
      "approvals",
      "browser",
      "schedules",
      "agents",
      "memory/notes/vendors.md",
      "mcp",
      "models",
      "plugins",
      "secrets",
      "logs",
      "system",
    ];
    const shoot = async (theme: "dark" | "light", routes: readonly string[]) => {
      const page = await open(stage, { theme });
      for (const route of routes) {
        await page.goto(`${stage.base}/ui#/${route}`);
        await settle(page);
        if (route === "models") {
          await page.getByRole("button", { name: "Sign in with OpenRouter", exact: true }).click();
          await page.getByRole("link", { name: "Open the sign-in page" }).waitFor({ timeout: 4_000 });
        }
        await still(page, `${route.split("/")[0]}-${theme}`);
      }
      await page.context().close();
    };
    await shoot("dark", [...both, ...more]);
    await shoot("light", both);
  },

  /** The project site's pictures. */
  async site(stage) {
    const assets = path.join(repo, "site", "assets");
    if (wanted.length > 0 && !wanted.includes("stills")) seedApprovals(stage.runtime);
    const page = await open(stage, { theme: "dark", size: { width: 1440, height: 950 }, scale: 1 });
    for (const route of ["overview", "live", "sessions/ui%3Ahome-server", "usage"]) {
      await page.goto(`${stage.base}/ui#/${route}`);
      await settle(page);
      await page.screenshot({ path: path.join(assets, `${route.split("/")[0]}.png`) });
    }
    await page.context().close();
    const phone = await open(stage, {
      theme: "light",
      phone: true,
      route: "approvals",
      size: { width: 390, height: 844 },
      scale: 1,
    });
    await phone.screenshot({ path: path.join(assets, "mobile.png") });
    await phone.context().close();
  },
};

/** WebP, at about a tenth of the PNG's size: these are checked in. */
async function still(page: Page, name: string): Promise<void> {
  const ffmpeg = Bun.spawn(
    [
      "ffmpeg",
      "-y",
      "-loglevel",
      "error",
      "-f",
      "image2pipe",
      "-c:v",
      "png",
      "-i",
      "-",
      "-c:v",
      "libwebp",
      "-quality",
      "88",
      path.join(outDir, `${name}.webp`),
    ],
    { stdin: await page.screenshot(), stderr: "inherit" },
  );
  if ((await ffmpeg.exited) !== 0) throw new Error("ffmpeg failed");
}

async function main(): Promise<void> {
  const executable = [process.env["CHROMIUM_PATH"], "/opt/pw-browsers/chromium"].find(
    (file) => file !== undefined && existsSync(file),
  );
  const browser = await chromium.launch(executable ? { executablePath: executable } : {});
  mkdirSync(outDir, { recursive: true });
  const root = mkdtempSync(path.join(tmpdir(), "atlas-"));
  const port = await freePort();
  process.env["APPROVAL_SECRET"] = SECRET;
  // The daily backup runs in a child process, which finds the data here.
  process.env["DATA_DIR"] = path.join(root, "data");
  const shop = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(SHOP_PAGE, { headers: { "content-type": "text/html" } }),
  });
  mkdirSync(path.join(root, "data"), { recursive: true, mode: 0o700 });
  process.env["DEMO_X_TOKEN"] = "demo";
  writeFileSync(
    path.join(root, "data", "plugins.json"),
    JSON.stringify({ plugins: { x: { settings: { accounts: ["example"], bearerToken: "env:DEMO_X_TOKEN" } } } }),
  );
  // Stands in for X's API: one account, nothing new.
  const xFetch = Object.assign(async () => Response.json({ data: [{ id: "1", username: "example" }] }), {
    preconnect: () => undefined,
  });
  const runtime = createRuntime({
    plugins: [createXPlugin({ fetchImpl: xFetch })],
    brain: demoBrain,
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      // Named as in use, but the scripted model above answers: nothing is sent to it.
      brain: "anthropic",
      anthropicApiKey: "demo",
      approvalSecret: SECRET,
      webhookSecret: "demo",
      port,
      host: "127.0.0.1",
      uiDir: path.join(repo, "dist", "ui"),
      sandbox: "none",
      compactWithModel: false,
      webFetchAllowPrivate: true,
      ...(executable ? { browserExecutable: executable } : {}),
      heartbeatCron: "0 * * * *",
      agentName: "Atlas",
      outreachHours: { start: 0, end: 24 },
    },
  });
  await setPassword(runtime.db, runtime.config, "setup", PASSWORD);
  const checkpointId = await seed(runtime);
  const controller = new AbortController();
  const serving = runtime.startAll(controller.signal);
  try {
    say(runtime, "ui:mornings", "What came in overnight?");
    say(runtime, "ui:home-server", "How much disk is left on the backup volume?");
    await pause(3_500);
    const stage = {
      browser,
      runtime,
      base: `http://127.0.0.1:${port}`,
      shop: `http://127.0.0.1:${shop.port}/`,
      checkpointId,
    };
    for (const [name, scene] of Object.entries(scenes)) {
      if (wanted.length === 0 || wanted.includes(name)) await scene(stage);
    }
  } finally {
    await browser.close();
    controller.abort();
    await serving;
    await runtime.close();
    await shop.stop(true);
    rmSync(root, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
