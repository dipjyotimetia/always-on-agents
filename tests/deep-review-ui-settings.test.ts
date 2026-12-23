import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { createIngressServer } from "../src/http/server.js";
import type { AuditResponse, SchedulesView } from "../src/http/ui/types.js";
import { listMcpServers, saveMcpServer } from "../src/mcp/store.js";

/** What the settings and inspection screens of the control UI are told. */

const SECRET = "test-operator-secret-0123456789";
const headers = { "x-approval-secret": SECRET, "content-type": "application/json" };
let root: string;
let runtime: Runtime;
let base: string;
let server: ReturnType<typeof createIngressServer>;

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-settings-"));
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      browser: false,
      approvalSecret: SECRET,
    },
  });
  server = createIngressServer({ db: runtime.db, config: runtime.config });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  base = `http://127.0.0.1:${address.port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

const remove = (id: string) =>
  fetch(`${base}/api/mcp/servers/delete`, { method: "POST", headers, body: JSON.stringify({ id }) });

describe("settings screens", () => {
  it("name the time zone routines run in", async () => {
    const view: SchedulesView = JSON.parse(await (await fetch(`${base}/api/schedules`, { headers })).text());
    expect(view.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });

  it("name a removed MCP server in the audit log, not only its id", async () => {
    const { id } = saveMcpServer(runtime.db, {
      name: "tracker",
      url: "https://mcp.tracker.example/mcp",
      authType: "none",
    });
    expect((await remove(id)).status).toBe(200);
    expect(listMcpServers(runtime.db)).toEqual([]);
    // Removing it again fails, and is not recorded as done.
    expect((await remove(id)).status).toBe(400);
    const { entries }: AuditResponse = JSON.parse(await (await fetch(`${base}/api/audit`, { headers })).text());
    expect(entries.filter((entry) => entry.action === "mcp.delete").map((entry) => entry.target)).toEqual(["tracker"]);
  });
});
