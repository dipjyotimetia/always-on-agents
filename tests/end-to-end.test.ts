/**
 * The program as someone who installed it runs it: the real command line and the real service in processes of their
 * own, with a scripted model provider, a delivery receiver and a GitHub-like sender on this machine.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { freePort } from "../scripts/lib/free-port.js";
import { recordOrEmpty, stringField } from "../src/util/json.js";
import { startOauthMcp } from "./helpers/oauth-mcp.js";
import { startFakeAgentMail } from "./helpers/fake-agentmail.js";
import { type ScriptedModel, startScriptedModel } from "./helpers/scripted-model.js";

const CLI = path.resolve(import.meta.dir, "..", "src/cli.ts");
const PASSWORD = "end to end password";
const PENDING = "approvals?pending=1";

let root: string;
let port: number;
let model: ScriptedModel;
let received: { key: string; body: string }[];
let receiver: ReturnType<typeof Bun.serve>;
let service: Bun.Subprocess | undefined;
let log: string;
let token: string;

const workspace = (file: string) => path.join(root, "app", "workspace", file);

function start(args: string[], stdin: Blob | "ignore" = "ignore", output: "pipe" | number = "pipe", cwd = root) {
  const { PATH = "" } = process.env;
  return Bun.spawn([process.execPath, "--no-env-file", CLI, ...args], {
    cwd,
    env: { PATH, HOME: root, NIGHTPORTER_HOME: path.join(root, "app"), NO_PROXY: "127.0.0.1,localhost" },
    stdin,
    stdout: output,
    stderr: output,
  });
}

async function nightporter(args: string[], stdin = "", cwd = root) {
  const proc = start(args, new Blob([stdin]), "pipe", cwd);
  const text = (stream: typeof proc.stdout) => (stream instanceof ReadableStream ? stream.text() : "");
  const [code, stdout, stderr] = await Promise.all([proc.exited, text(proc.stdout), text(proc.stderr)]);
  if (code !== 0) throw new Error(`nightporter ${args.join(" ")} exited with ${code}: ${stderr || stdout}`);
  return stdout;
}

async function until<T>(
  what: string,
  look: () => T | undefined | false | Promise<T | undefined | false>,
  seconds = 25,
): Promise<T> {
  for (const deadline = Date.now() + seconds * 1_000; Date.now() < deadline; await Bun.sleep(50)) {
    const found = await look();
    if (found !== undefined && found !== false) return found;
  }
  throw new Error(`no ${what} after ${seconds} s. The service said:\n${readFileSync(log, "utf8").slice(-4_000)}`);
}

async function serve(): Promise<Bun.Subprocess> {
  const out = openSync(log, "a");
  const started = start(["serve"], "ignore", out);
  closeSync(out);
  service = started;
  await until(
    "ready service",
    async () => {
      if (started.exitCode !== null) throw new Error(`serve stopped:\n${readFileSync(log, "utf8")}`);
      return await fetch(`http://127.0.0.1:${port}/ready`).then(
        (res) => res.ok,
        () => false,
      );
      // After a crash the new process waits until the lease of the old one has run out.
    },
    50,
  );
  return started;
}

async function api(route: string, body?: unknown): Promise<Record<string, unknown>> {
  const res = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
    ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-nightporter-csrf": "1" },
  });
  if (!res.ok) throw new Error(`${route} answered ${res.status}: ${await res.text()}`);
  return recordOrEmpty(await res.json());
}

/** The rows of a list such as "sessions". */
async function rows(name: string): Promise<Record<string, unknown>[]> {
  const { [name.replace(/\?.*/, "")]: list } = await api(name);
  return Array.isArray(list) ? list.map(recordOrEmpty) : [];
}
async function signIn(): Promise<void> {
  const login = await fetch(`http://127.0.0.1:${port}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-nightporter-csrf": "1" },
    body: JSON.stringify({ password: PASSWORD, client: "cli" }),
  });
  token = stringField(recordOrEmpty(await login.json()), "token") ?? "";
}

const send = (sessionKey: string, text: string) => api("messages", { sessionKey, text, id: randomUUID() });
const pendingApproval = (sessionKey: string) =>
  until(`approval in ${sessionKey}`, async () => (await rows(PENDING)).find((row) => row["sessionKey"] === sessionKey));
const delivered = (part: string) => received.filter(({ body }) => body.includes(part));

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-e2e-"));
  log = path.join(root, "serve.log");
  port = await freePort();
  model = startScriptedModel();
  received = [];
  receiver = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      received.push({ key: req.headers.get("idempotency-key") ?? "", body: await req.text() });
      return new Response("ok");
    },
  });
  await nightporter(["init", "--non-interactive", "--provider", "mock", "--port", String(port)]);
  const settings = [
    "BRAIN=openai",
    "OPENAI_API_KEY",
    "OPENAI_MODEL=scripted",
    `OPENAI_BASE_URL=${model.url}`,
    `DELIVERY_WEBHOOK_URL=http://127.0.0.1:${receiver.port}/deliver`,
    "UPDATE_CHECK=false",
  ];
  await nightporter(["config", "set", "--stdin", ...settings], "sk-end-to-end\n");
  await nightporter(["auth", "setup", "--password-stdin"], `${PASSWORD}\n`);
  await serve();
  await signIn();
}, 60_000);

afterEach(async () => {
  service?.kill("SIGKILL");
  await service?.exited;
  service = undefined;
  await model.stop();
  await receiver.stop(true);
  rmSync(root, { recursive: true, force: true });
});

describe("the installed agent", () => {
  it("does the work, stops at the step that needs approval, and goes on after it", async () => {
    await send(
      "ui:report",
      [
        'CALL write_file {"path":"report.md","content":"# Report\\n\\nAll good.\\n"}',
        'CALL run_command {"command":"cat report.md && echo checked > proof.txt"}',
      ].join("\n"),
    );
    const waiting = await pendingApproval("ui:report");
    expect(waiting["toolName"]).toBe("run_command");
    expect(readFileSync(workspace("report.md"), "utf8")).toContain("All good.");
    expect(existsSync(workspace("proof.txt"))).toBe(false);
    await until("request for approval", () => delivered("run_command").length > 0);

    await api(`approvals/${String(waiting["id"])}`, { decision: "approved" });
    await until("proof of the command", () => existsSync(workspace("proof.txt")));
    // The model learns what the command printed.
    await until("result in the prompt", () => JSON.stringify(model.requests.at(-1)).includes("All good."));

    await send("ui:report", 'CALL notify_user {"text":"The report is ready."}');
    const [message] = await until("message", () =>
      delivered("The report is ready.").length ? received.slice(-1) : false,
    );
    expect(message?.key).toStartWith("nightporter:");
    expect(await nightporter(["audit", "verify"])).toContain('"ok": true');
  }, 60_000);

  it("wakes on a signed webhook, and asks before that session changes anything", async () => {
    const added = await nightporter(["webhook", "add", "github", "--type", "github"]);
    const secret = stringField(recordOrEmpty(JSON.parse(added)), "secret") ?? "";
    await nightporter([
      "routine",
      "save",
      "--on",
      "github",
      "--where",
      "event=issues.opened",
      "triage",
      'CALL write_file {"path":"triage.md","content":"from outside"}',
    ]);
    const body = JSON.stringify({ action: "opened", issue: { title: "Login loops", number: 41 } });
    const post = (signature: string) =>
      fetch(`http://127.0.0.1:${port}/hooks/github`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issues",
          "x-github-delivery": "delivery-1",
          "x-hub-signature-256": `sha256=${signature}`,
        },
        body,
      });
    expect((await post("0".repeat(64))).status).toBe(401);
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    expect((await post(signature)).ok).toBe(true);
    // Services send again when they are not sure.
    expect((await post(signature)).ok).toBe(true);
    const waiting = await until("approval", async () => (await rows(PENDING)).at(0));
    expect(waiting["toolName"]).toBe("write_file");
    expect(existsSync(workspace("triage.md"))).toBe(false);

    await api(`approvals/${String(waiting["id"])}`, { decision: "denied", reason: "Not from a stranger" });
    await until("reason in the prompt", () => JSON.stringify(model.requests.at(-1)).includes("Not from a stranger"));
    expect(existsSync(workspace("triage.md"))).toBe(false);
    expect(await rows(PENDING)).toEqual([]);
  }, 60_000);

  it("brings back what a script of the agent deleted, overwrote and moved", async () => {
    const files = {
      "a.md": "alpha\n",
      "b.md": "beta\n",
      "c.md": "gamma\n",
      "old/one.md": "one\n",
      "old/two.md": "two\n",
    };
    const seen = () =>
      Object.fromEntries(
        Object.keys(files).map((file) => [
          file,
          existsSync(workspace(file)) ? readFileSync(workspace(file), "utf8") : null,
        ]),
      );
    mkdirSync(workspace("old"));
    for (const [file, content] of Object.entries(files)) writeFileSync(workspace(file), content);
    // Nothing in the command says that it changes a file.
    const script = [
      'const fs = require("node:fs");',
      'fs.rmSync("a.md"); fs.writeFileSync("b.md", "gone"); fs.renameSync("c.md", "d.md");',
      'fs.rmSync("old", { recursive: true });',
    ].join("\n");
    writeFileSync(workspace("tidy.js"), script);
    const { PATH = "" } = process.env;
    // Without Node, `bun run` offers a link to itself in /tmp, which the sandbox does not show: follow it.
    const node = realpathSync(
      PATH.split(path.delimiter)
        .map((dir) => path.join(dir, "node"))
        .find(existsSync) ?? process.execPath,
    );

    await send("ui:tidy", `CALL run_command ${JSON.stringify({ command: `${node} tidy.js` })}`);
    const waiting = await pendingApproval("ui:tidy");
    await api(`approvals/${String(waiting["id"])}`, { decision: "approved" });
    await until("the script's work", () => existsSync(workspace("d.md")) && !existsSync(workspace("old")));
    expect(seen()).toEqual({ "a.md": null, "b.md": "gone", "c.md": null, "old/one.md": null, "old/two.md": null });

    const { checkpoints } = await until(
      "a checkpoint",
      async () => {
        const found = await api("checkpoints");
        return Array.isArray(found["checkpoints"]) && found["checkpoints"].length > 0 ? found : false;
      },
      5,
    );
    const id = Array.isArray(checkpoints) ? (stringField(recordOrEmpty(checkpoints[0]), "id") ?? "") : "";
    // Where someone calls it from does not matter.
    mkdirSync(workspace("sub"));
    await nightporter(["checkpoint", "rollback", id, "../a.md"], "", workspace("sub"));
    expect(seen()).toMatchObject({ "a.md": "alpha\n", "b.md": "gone" });
    // Made anew since then, and nothing the agent takes a checkpoint of: a restore saves it first all the same.
    writeFileSync(workspace(".gitignore"), "old\n");
    mkdirSync(workspace("old"));
    writeFileSync(workspace("old/one.md"), "built again\n");
    const said = await nightporter(["checkpoint", "rollback", id], "", workspace("sub"));
    expect(seen()).toEqual(files);
    const savedAs = /saved as ([0-9a-f]{7,})/.exec(said)?.[1] ?? said;
    await nightporter(["checkpoint", "rollback", savedAs, "old/one.md"]);
    expect(seen()).toMatchObject({ "old/one.md": "built again\n", "a.md": "alpha\n" });
  }, 60_000);

  it("finishes what a crash cut off, once", async () => {
    await send("ui:crash", 'WAIT 1500\nCALL notify_user {"text":"Survived the crash."}');
    await until("request to the model", () => model.requests.length > 0);
    service?.kill("SIGKILL");
    await service?.exited;
    expect(delivered("Survived")).toEqual([]);

    await serve();
    // Waiting messages are listed before any run has saved the conversation.
    expect((await rows("sessions")).map((row) => row["sessionKey"])).toContain("ui:crash");
    await until("message after the restart", () => delivered("Survived the crash.").length > 0);
    await Bun.sleep(500);
    expect(delivered("Survived the crash.")).toHaveLength(1);
  }, 90_000);

  it("tries again after a provider error, and pauses and resumes on request", async () => {
    await send("ui:retry", 'FAIL 400\nCALL notify_user {"text":"Second try worked."}');
    await until("message after the error", () => delivered("Second try worked.").length > 0);

    await nightporter(["stop"]);
    await send("ui:paused", 'CALL notify_user {"text":"Read after the pause."}');
    await Bun.sleep(1_000);
    expect(delivered("Read after the pause.")).toEqual([]);
    await nightporter(["resume"]);
    await until("message after the pause", () => delivered("Read after the pause.").length > 0);
  }, 90_000);

  it("runs a background task in its own session and hears back from it", async () => {
    const goal = 'CALL write_file {"path":"index.txt","content":"three photos"}\nSAY Indexed three photos.';
    await send("ui:parent", `CALL spawn_task ${JSON.stringify({ goal })}`);
    await until("file of the task", () => existsSync(workspace("index.txt")));
    await until("report to the parent", () => JSON.stringify(model.requests.at(-1)).includes("Indexed three photos."));
    const tasks = await rows("tasks");
    expect(tasks.map((task) => task["state"])).toEqual(["done"]);
  }, 60_000);

  it("keeps everything through a backup and a restore", async () => {
    await send("ui:keep", 'CALL write_memory {"path":"notes/boat.md","content":"# Boat\\nBerth 12.\\n"}');
    const note = path.join(root, "app", "data", "memory", "notes", "boat.md");
    await until("note", () => existsSync(note));
    await until("saved conversation", async () => (await rows("sessions")).length > 0);
    const archive = path.join(root, "copy.npbak");
    await nightporter(["backup", "--out", archive]);
    await nightporter(["backup", "verify", archive]);
    service?.kill("SIGTERM");
    await service?.exited;

    rmSync(note);
    await nightporter(["restore", "--force", archive]);
    expect(readFileSync(note, "utf8")).toContain("Berth 12.");
    await nightporter(["resume"]);
    await serve();
    await signIn(); // A restore signs everyone out.
    expect((await rows("sessions")).map((row) => row["sessionKey"])).toContain("ui:keep");
  }, 90_000);

  it("signs in to an MCP server, and keeps the sign-in through expired tokens and an outage", async () => {
    const shelf = startOauthMcp();
    try {
      const settings = { name: "shelf", url: shelf.url, authType: "oauth" };
      const { server } = await api("mcp/servers", settings);
      const id = stringField(recordOrEmpty(server), "id") ?? "";
      const connect = async () => {
        const { url } = await api("mcp/oauth/start", { id });
        return await (await fetch(String(url))).text();
      };
      let asked = 0;
      const count = async () => {
        // One request that calls the tool, and one with its result.
        const before = model.requests.length;
        await send(`ui:books-${++asked}`, "CALL mcp_shelf__count_books {}\nSAY Counted.");
        return await until("answer", () => model.requests.length >= before + 2 && model.toolResults().join());
      };
      const problem = async () => recordOrEmpty(recordOrEmpty(await api("dashboard"))["mcp"])["servers"];

      expect(await connect()).toContain("Connected shelf");
      expect(await count()).toContain("There are 41 books.");

      shelf.end();
      expect(await count()).toContain("There are 41 books.");
      expect(shelf.grants).toEqual(["authorization_code", "refresh_token"]);

      shelf.end();
      shelf.down = 502;
      expect(await count()).toContain("not available");
      expect(JSON.stringify(await problem())).toContain("asked again with the next run");
      shelf.down = undefined;
      expect(await count()).toContain("There are 41 books.");

      shelf.end({ refresh: true });
      expect(await count()).toContain("not available");
      expect(JSON.stringify(await problem())).toContain("Connect this server from the control UI");
      expect(await connect()).toContain("Connected shelf");
      expect(await count()).toContain("There are 41 books.");
    } finally {
      await shelf.stop();
    }
  }, 90_000);
});

describe("memory", () => {
  it("carries a fact to another conversation over a crash and an edit by the operator", async () => {
    const note = (said: string) =>
      JSON.stringify({ path: "notes/health.md", content: `# Health\nDoctors.\n\n- ${said}\n` });
    await send("home", `CALL write_memory ${note("Dentist: Dr Singh")}\nSAY Noted.`);
    const file = "memory/file?path=notes/health.md";
    const saved = await until("note", () => api(file).catch(() => undefined));
    service?.kill("SIGKILL");
    await service?.exited;
    await serve();
    await api("memory/file", {
      path: "notes/health.md",
      version: saved["version"],
      content: String(saved["content"]).replace("Singh", "Rao"),
    });
    // The other conversation is given the corrected fact, and may not replace a note it has not read.
    await send("work", `CALL write_memory ${note("Dentist: Dr Singh")}\nSAY The dentist question is done.`);
    // The first conversation may be given its message again after the crash, so look at the second one's requests.
    const refused = await until("answer", () =>
      model.requests
        .map((request) => JSON.stringify(request))
        .find((request) => request.includes("The dentist question is done.") && request.includes("not written: ")),
    );
    expect(refused).toContain("Read it first");
    expect(refused).toContain("- Dentist: Dr Rao");
    expect((await api(file))["content"]).toContain("Dr Rao");
  }, 120_000);
});

describe("the installed agent with an email inbox", () => {
  it("answers an email once it is approved, and says when the answer came back", async () => {
    const inbox = "agent@agentmail.test";
    const mailbox = startFakeAgentMail(inbox, "mail-key");
    try {
      const settings = [
        `AGENTMAIL_INBOX_ID=${inbox}`,
        `AGENTMAIL_BASE_URL=${mailbox.url}`,
        `AGENTMAIL_WEBSOCKET_URL=${mailbox.url.replace("http", "ws")}`,
        "AGENTMAIL_API_KEY",
      ];
      await nightporter(["config", "set", "--stdin", ...settings], "mail-key\n");
      service?.kill("SIGTERM");
      await service?.exited;
      await serve();
      await until("websocket", () => mailbox.listening);

      const reply = {
        action: "send_external",
        args: {
          to: ["ann@example.com"],
          subject: "Re: Quote",
          body: "It is 40 EUR.",
          inReplyTo: "<q1@mail.example.com>",
        },
        reason: "Ann asked for the price",
      };
      mailbox.receive({
        id: "q1",
        from: "Ann <ann@example.com>",
        subject: "Quote",
        text: `CALL request_approval ${JSON.stringify(reply)}`,
      });
      const waiting = await pendingApproval("email:thread-q1");
      expect(mailbox.sent).toEqual([]);
      await api(`approvals/${String(waiting["id"])}`, { decision: "approved" });
      const [answer] = await until("sent email", () => (mailbox.sent.length > 0 ? mailbox.sent : false));
      expect(answer).toMatchObject({
        path: `/v0/inboxes/${inbox}/messages/<q1@mail.example.com>/reply`,
        body: { to: ["ann@example.com"], text: "It is 40 EUR." },
      });

      mailbox.report("message.bounced", {
        bounce: {
          inbox_id: inbox,
          thread_id: "thread-q1",
          message_id: answer?.messageId,
          timestamp: new Date().toISOString(),
          type: "Permanent",
          sub_type: "General",
          recipients: [{ address: "ann@example.com", status: "bounced" }],
        },
      });
      await until("word of the bounce", () => delivered("to ann@example.com did not arrive: it bounced").length > 0);
      expect(mailbox.sent).toHaveLength(1);
    } finally {
      await mailbox.stop();
    }
  }, 90_000);
});
