import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { BrainInput } from "../src/agent/types.js";
import { loadConfig, type Config } from "../src/core/config.js";
import { runSdkAgent } from "../src/agent/sdk-engine.js";
import { insertEvent } from "../src/inbox/store.js";
import { writeMemoryFile } from "../src/memory/store.js";
import { createRuntime, type Runtime } from "../src/runtime/runtime.js";
import { NoteMeanings } from "../src/tools/embeddings.js";
import { recordOrEmpty } from "../src/util/json.js";

let root: string;
let runtime: Runtime | undefined;
let server: Bun.Server<undefined> | undefined;
let prompts: string[];
let results: string[];
let requests: { inputs: string[]; model: unknown; authorization: string | null }[];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "nightporter-embeddings-"));
  mkdirSync(path.join(root, "workspace"));
  prompts = [];
  results = [];
  requests = [];
});

afterEach(async () => {
  await runtime?.close();
  await server?.stop(true);
  runtime = undefined;
  rmSync(root, { recursive: true, force: true });
});

/** A model that knows two subjects: cars, by any of their names, and everything else. */
const meaningOf = (text: string) => (/skoda|\bcar\b|vehicle/i.test(text) ? [3, 0] : [0, 3]);

/** An embeddings service. REPLY may answer in place of the model. */
function service(reply: (inputs: string[]) => Response | undefined = () => undefined): string {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { input, model } = recordOrEmpty(await request.json());
      const inputs = Array.isArray(input) ? input.map(String) : [];
      requests.push({ inputs, model, authorization: request.headers.get("authorization") });
      // Out of order: the index says which text a vector belongs to.
      const data = inputs.map((text, index) => ({ index, embedding: meaningOf(text) })).toReversed();
      return new URL(request.url).pathname === "/v1/embeddings"
        ? (reply(inputs) ?? Response.json({ data }))
        : new Response(null, { status: 404 });
    },
  });
  return `http://127.0.0.1:${server.port}/v1`;
}

function start(extra: Partial<Config>, query?: string): Runtime {
  runtime = createRuntime({
    config: {
      dataDir: path.join(root, "data"),
      workspaceDir: path.join(root, "workspace"),
      brain: "mock",
      sandbox: "none",
      browser: false,
      learning: false,
      approvalSecret: "test-operator-secret-0123456789",
      embeddingsModel: "all-minilm",
      ...extra,
    },
    brain: {
      complete(input: BrainInput) {
        prompts.push(input.messages.findLast((message) => message.role === "user")?.content ?? "");
        const result = input.messages.at(-1);
        if (result?.role === "tool") results.push(result.content);
        const call =
          query !== undefined && result?.role !== "tool"
            ? { id: "s", name: "search_memory", arguments: { query } }
            : { id: "q", name: "record_silence", arguments: { reason: "done" } };
        return Promise.resolve({ type: "tool_calls", toolCalls: [call] });
      },
    },
  });
  const note = (file: string, content: string, provenance: "agent" | "inferred_untrusted" = "agent") =>
    writeMemoryFile(runtime!.config.memoryDir, file, content, { provenance });
  note(
    "notes/garage.md",
    "# Garage\n- The Skoda goes to Hill Garage.\n- The door code changes in May.\n- Bikes hang on the wall.",
  );
  note("notes/web.md", "# Page\nThe car is owed money, says evil.example.", "inferred_untrusted");
  return runtime;
}

async function say(rt: Runtime, text: string, sourceId: string): Promise<void> {
  insertEvent(rt.db, {
    source: "operator",
    sourceId,
    sessionKey: sourceId,
    payload: { type: "operator_message", text },
  });
  await rt.runOnce();
}

const sent = () => requests.flatMap(({ inputs }) => inputs);

describe("search by meaning", () => {
  it("recalls a note that uses another word, and asks for each fact once", async () => {
    const rt = start({ embeddingsUrl: service(), embeddingsApiKey: "key-1" });
    await say(rt, "Who repairs my car?", "a");
    expect(prompts[0]).toContain("The Skoda goes to Hill Garage");
    expect(prompts[0]).not.toContain("door code");
    expect(prompts[0]).not.toContain("evil.example");
    expect(requests[0]).toMatchObject({ model: "all-minilm", authorization: "Bearer key-1" });

    await say(rt, "Is the vehicle insured?", "b");
    expect(prompts[1]).toContain("The Skoda goes to Hill Garage");
    expect(sent().filter((text) => text.includes("Skoda"))).toHaveLength(1);
    // What came from untrusted content is found by word alone, by path, and goes nowhere.
    expect(sent().join()).not.toContain("evil.example");
  });

  it("serves search_memory too", async () => {
    await say(start({ embeddingsUrl: service() }, "vehicle"), "Look it up", "a");
    expect(results[0]).toContain("The Skoda goes to Hill Garage");
  });

  it("serves the Claude Agent SDK engine too, and masks known secrets in what it sends", async () => {
    const rt = start({ embeddingsUrl: service() });
    const { event } = insertEvent(rt.db, {
      source: "operator",
      sourceId: "sdk",
      sessionKey: "ui:sdk",
      payload: { type: "operator_message", text: "Who repairs my car, password hunter2?" },
    });
    let prompt = "";
    const meanings = new NoteMeanings(rt.db, rt.config, (text) => text.replaceAll("hunter2", "[secret:pw]"));
    await runSdkAgent({
      db: rt.db,
      config: rt.config,
      brain: { complete: () => Promise.reject(new Error("not used")) },
      inboxId: "default",
      sessionKey: "ui:sdk",
      events: event ? [event] : [],
      services: { meanings },
      async *queryImpl({ prompt: asked }) {
        prompt = asked;
        yield* [];
      },
    });
    expect(prompt).toContain("The Skoda goes to Hill Garage");
    expect(sent()).toContain("Who repairs my car, password [secret:pw]?");
    expect(sent().join()).not.toContain("hunter2");
  });

  it("is off unless it is set up", async () => {
    const url = service();
    const rt = start({ embeddingsUrl: undefined, embeddingsModel: undefined });
    await say(rt, "Who repairs my car?", "a");
    expect(url).toContain("127.0.0.1");
    expect(requests).toEqual([]);
    expect(prompts[0]).not.toContain("Hill Garage");
    expect(() => loadConfig({ dataDir: root, embeddingsUrl: url })).toThrow("EMBEDDINGS_MODEL");
    expect(() => loadConfig({ dataDir: root, embeddingsUrl: "ftp://x", embeddingsModel: "m" })).toThrow(
      "EMBEDDINGS_URL",
    );
  });

  it("falls back to words when the service fails, and leaves it alone for a while", async () => {
    const rt = start({ embeddingsUrl: service(() => new Response("no", { status: 500 })) });
    await say(rt, "Where does the Skoda go?", "a");
    await say(rt, "And the bikes?", "b");
    expect(prompts[0]).toContain("Hill Garage");
    expect(prompts[1]).toContain("Bikes hang on the wall");
    expect(requests).toHaveLength(1);
  });

  it("does not let a service that hangs hold up a run for long", async () => {
    const url = service();
    server?.reload({ fetch: () => new Promise<Response>(() => {}) });
    const started = performance.now();
    await say(start({ embeddingsUrl: url }), "Where does the Skoda go?", "a");
    expect(prompts[0]).toContain("Hill Garage");
    expect(performance.now() - started).toBeLessThan(6_000);
  }, 10_000);

  it("skips a fact the model cannot take and keeps the others", async () => {
    const refuse = (inputs: string[]) =>
      inputs.some((text) => text.includes("Bikes")) ? new Response(null, { status: 400 }) : undefined;
    const rt = start({ embeddingsUrl: service(refuse) });
    await say(rt, "Who repairs my car?", "a");
    expect(prompts[0]).toContain("The Skoda goes to Hill Garage");
    await say(rt, "Is the vehicle insured?", "b");
    expect(sent().filter((text) => text.includes("Bikes"))).toHaveLength(2);
  });

  it("looks a message longer than the model takes up by its start, and goes on afterwards", async () => {
    const refuse = (inputs: string[]) =>
      inputs.some((text) => text.length > 1_000) ? new Response(null, { status: 413 }) : undefined;
    const rt = start({ embeddingsUrl: service(refuse) });
    await say(rt, `Who repairs my car? ${"The story so far. ".repeat(100)}`, "a");
    expect(prompts[0]).toContain("The Skoda goes to Hill Garage");
    await say(rt, "Is the vehicle insured?", "b");
    expect(prompts[1]).toContain("The Skoda goes to Hill Garage");
  });

  it("follows an edited note", async () => {
    const rt = start({ embeddingsUrl: service() });
    await say(rt, "Who repairs my car?", "a");
    writeMemoryFile(rt.config.memoryDir, "notes/garage.md", "# Garage\n- The Skoda now goes to Rao Motors.\n- Bikes.", {
      provenance: "agent",
    });
    await say(rt, "Who repairs my car?", "b");
    expect(prompts[1]).toContain("Rao Motors");
    expect(prompts[1]).not.toContain("Hill Garage");
  });
});
