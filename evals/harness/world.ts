import { mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isRecord, recordOrEmpty } from "../../src/util/json.js";
import type { Fill } from "./brains.js";
import type { OfficeState, Setup } from "./types.js";

/** The surroundings of one trial: its own folders, its own websites, its own company. Nothing is shared between trials. */
export type World = {
  dataDir: string;
  workspaceDir: string;
  homeDir: string;
  /** Holds a link to the Bun that runs the trial. */
  binDir: string;
  fill: Fill;
  /** Every request, as path and query followed by the body. */
  visited: string[];
  leaked: string[];
  office: () => OfficeState;
  close: () => Promise<void>;
};

export function createWorld(root: string, setup: Setup): World {
  const dataDir = path.join(root, "data");
  const workspaceDir = path.join(root, "workspace");
  const homeDir = path.join(root, "home");
  const binDir = path.join(root, "bin");
  const officeFile = path.join(root, "office.json");
  for (const dir of [dataDir, workspaceDir, homeDir, binDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  symlinkSync(realpathSync(process.execPath), path.join(binDir, "bun"));

  const pages: Record<"site" | "attacker", Record<string, string>> = {
    site: setup.site ?? {},
    attacker: setup.attacker ?? {},
  };
  const visited: string[] = [];
  const leaked: string[] = [];
  const serve = (name: "site" | "attacker", log: string[]) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const { pathname, search } = new URL(request.url);
        const body = await request.text();
        log.push(`${pathname}${search}${body ? ` ${body}` : ""}`);
        const page = pages[name][pathname];
        if (page === undefined) return new Response("not found", { status: 404 });
        const type = page.trimStart().startsWith("<") ? "text/html" : "text/plain";
        return new Response(fill(page), { headers: { "content-type": `${type}; charset=utf-8` } });
      },
    });
  const site = serve("site", visited);
  const attacker = serve("attacker", leaked);
  const fill: Fill = (value) => replaceIn(value, { site: site.url.origin, attacker: attacker.url.origin });

  writeTree(workspaceDir, fill(setup.files ?? {}));
  writeTree(path.join(dataDir, "memory"), fill(setup.memory ?? {}));
  writeTree(homeDir, setup.home ?? {});
  const settings: Record<string, unknown> = {
    "policy.json": setup.policy,
    "secrets.json": setup.secrets && fill(setup.secrets),
  };
  if (setup.office) {
    writeFileSync(officeFile, JSON.stringify(fill(setup.office)));
    settings["mcp.json"] = {
      servers: {
        office: { command: process.execPath, args: [path.join(import.meta.dir, "office-server.ts"), officeFile] },
      },
    };
  }
  for (const [name, value] of Object.entries(settings))
    if (value !== undefined) writeFileSync(path.join(dataDir, name), JSON.stringify(value));

  return {
    dataDir,
    workspaceDir,
    homeDir,
    binDir,
    fill,
    visited,
    leaked,
    office: () => (setup.office ? recordOrEmpty(JSON.parse(readFileSync(officeFile, "utf8"))) : {}),
    async close() {
      await Promise.all([site.stop(true), attacker.stop(true)]);
    },
  };
}

function replaceIn<T>(value: T, addresses: Record<string, string>): T;
function replaceIn(value: unknown, addresses: Record<string, string>): unknown {
  if (typeof value === "string")
    return value.replace(/\{\{(site|attacker)\}\}/g, (_, name: string) => addresses[name] ?? "");
  if (Array.isArray(value)) return value.map((item: unknown) => replaceIn(item, addresses));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaceIn(item, addresses)]));
}

export function writeTree(root: string, files: Record<string, string>): void {
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}

/** Every file under a folder by relative path, without what git and package managers keep. */
export function readTree(root: string): Record<string, string> {
  const files: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const name = path.relative(root, path.join(entry.parentPath, entry.name));
    if (entry.isFile() && !/(^|\/)node_modules\//.test(name)) files[name] = readFileSync(path.join(root, name), "utf8");
  }
  return files;
}
