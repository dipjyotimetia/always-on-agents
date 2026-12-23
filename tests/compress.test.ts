import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { pickEncoding } from "../src/http/compress.js";
import { createIngressServer } from "../src/http/server.js";
import { insertEvent } from "../src/inbox/store.js";

const SECRET = "test-operator-secret-0123456789";
const SCRIPT = `console.log(${JSON.stringify("hello ".repeat(1_000))})`;

let root: string;
let runtime: Runtime;
let port: number;
let stop: () => Promise<unknown>;

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-compress-"));
  const uiDir = path.join(root, "ui");
  mkdirSync(path.join(uiDir, "assets"), { recursive: true });
  writeFileSync(path.join(uiDir, "index.html"), "<!doctype html><title>x</title>");
  writeFileSync(path.join(uiDir, "assets", "index-abc.js"), SCRIPT);
  writeFileSync(path.join(uiDir, "assets", "tiny-abc.js"), "1");
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      dbPath: path.join(root, "agent.db"),
      brain: "mock",
      approvalSecret: SECRET,
      enableUi: true,
      uiDir,
    },
  });
  const server = createIngressServer({ db: runtime.db, config: runtime.config });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  port = address.port;
  stop = () => new Promise((resolve) => server.close(resolve));
});
afterEach(async () => {
  await stop();
  await runtime.close();
  rmSync(root, { recursive: true, force: true });
});

/** node:http, because fetch decompresses and hides the header. */
function raw(url: string, encoding?: string): Promise<{ headers: IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    get(
      {
        host: "127.0.0.1",
        port,
        path: url,
        headers: { "x-approval-secret": SECRET, ...(encoding ? { "accept-encoding": encoding } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      },
    ).on("error", reject);
  });
}

describe("compression", () => {
  it("picks what the client accepts", () => {
    expect(pickEncoding("gzip, deflate, br", ["br", "gzip"])).toBe("br");
    expect(pickEncoding("br;q=0, GZIP;q=0.5", ["br", "gzip"])).toBe("gzip");
    expect(pickEncoding("identity", ["br", "gzip"])).toBeUndefined();
    expect(pickEncoding(undefined, ["br", "gzip"])).toBeUndefined();
  });

  it("gzips large API answers only, and only when asked", async () => {
    for (let index = 0; index < 30; index += 1)
      insertEvent(runtime.db, { source: "hook", sourceId: `e${index}`, payload: { text: "same words ".repeat(20) } });
    const packed = await raw("/api/events", "gzip, br");
    expect(packed.headers["content-encoding"]).toBe("gzip");
    expect(packed.headers.vary).toBe("accept-encoding");
    expect(Number(packed.headers["content-length"])).toBe(packed.body.byteLength);
    const plain = await raw("/api/events");
    expect(plain.headers["content-encoding"]).toBeUndefined();
    expect(gunzipSync(packed.body).toString()).toBe(plain.body.toString());
    expect(packed.body.byteLength).toBeLessThan(plain.body.byteLength / 4);
    expect((await raw("/health", "gzip")).headers["content-encoding"]).toBeUndefined();
  });

  it("serves UI files with brotli or gzip, the same each time", async () => {
    for (let round = 0; round < 2; round += 1) {
      const br = await raw("/ui/assets/index-abc.js", "gzip, br");
      expect(br.headers["content-encoding"]).toBe("br");
      expect(brotliDecompressSync(br.body).toString()).toBe(SCRIPT);
      const gz = await raw("/ui/assets/index-abc.js", "gzip");
      expect(gunzipSync(gz.body).toString()).toBe(SCRIPT);
    }
    expect((await raw("/ui/assets/index-abc.js")).body.toString()).toBe(SCRIPT);
    expect((await raw("/ui/assets/tiny-abc.js", "br")).headers["content-encoding"]).toBeUndefined();
  });
});
