import { z } from "zod";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import { type Meaning, partTexts } from "../memory/notes.js";
import { log } from "../ops/log.js";
import { abortable } from "../util/abort.js";
import { errorMessage } from "../util/errors.js";
import { expectShape, parseJson } from "../util/json.js";

/** A message waits this long for its meaning and those of new notes. Then the search goes by word alone. */
const WAIT_MS = 3_000;
const REQUEST_MS = 60_000;
const PAUSE_MS = 60_000;
const BATCH = 64;
/** Fits in every embeddings model in use, the smallest of which take 256 tokens. */
const SHORT_CHARS = 500;
/** Beyond this many facts, the oldest are found by word alone. */
const MAX_TEXTS = 10_000;

const answerSchema = z.object({
  data: z.array(z.object({ index: z.number().int(), embedding: z.array(z.number()).min(1) })),
});

class EmbeddingsError extends Error {
  readonly status: number;
  constructor(status: number) {
    super(`the embeddings service returned HTTP ${status}`);
    this.name = "EmbeddingsError";
    this.status = status;
  }
}

/** What services answer to a text longer than the model takes. */
const tooMuch = (error: unknown) => error instanceof EmbeddingsError && [400, 413, 422].includes(error.status);

type Settings = Pick<Config, "embeddingsUrl" | "embeddingsModel" | "embeddingsApiKey" | "memoryDir">;

/**
 * Search by meaning, through the OpenAI-compatible embeddings service the operator chose. The endpoint comes
 * from configuration, never from the model, so it may be a private address. The vectors are kept in memory
 * alone: the notes stay the only copy, and after a restart their meanings are asked for again.
 */
export class NoteMeanings {
  readonly #db: Db;
  readonly #settings: Settings;
  readonly #redact: (text: string) => string;
  /** By the text of a part. One the service refuses has an empty vector. */
  readonly #vectors = new Map<string, Float32Array>();
  readonly #closed = new AbortController();
  #filling: Promise<void> | undefined;
  #pausedUntil = 0;

  constructor(db: Db, settings: Settings, redact: (text: string) => string) {
    this.#db = db;
    this.#settings = settings;
    this.#redact = redact;
  }

  /** What QUESTION means, next to the notes. Undefined when the service does not answer in time: never a reason to fail. */
  async of(question: string, signal?: AbortSignal): Promise<Meaning | undefined> {
    if (!question.trim() || Date.now() < this.#pausedUntil) return undefined;
    const texts = partTexts(this.#db, this.#settings.memoryDir).slice(0, MAX_TEXTS);
    if (texts.length === 0) return undefined;
    const wait = AbortSignal.any([AbortSignal.timeout(WAIT_MS), this.#closed.signal, ...(signal ? [signal] : [])]);
    let of: Float32Array | undefined;
    try {
      of = await this.#meaningOf(question, wait);
    } catch (error) {
      // Busy with the notes, it may only be late.
      if (!signal?.aborted && !this.#filling) this.#pause(error);
      return undefined;
    }
    if (!of) return undefined;
    this.#filling ??= this.#fill(texts).finally(() => {
      this.#filling = undefined;
    });
    const { promise: late, resolve } = Promise.withResolvers<void>();
    wait.addEventListener("abort", () => resolve(), { once: true });
    if (!wait.aborted) await Promise.race([this.#filling, late]);
    return { of, part: (text) => this.#vectors.get(text) };
  }

  /** A long message may be more than the model takes. Its start says what it is about, and is no reason to pause. */
  async #meaningOf(question: string, wait: AbortSignal): Promise<Float32Array | undefined> {
    try {
      return (await this.#embed([question], wait))[0];
    } catch (error) {
      if (!tooMuch(error) || question.length <= SHORT_CHARS) throw error;
      // Masked before it is cut: half a secret would not be known as one.
      return (await this.#embed([this.#redact(question).slice(0, SHORT_CHARS)], wait))[0];
    }
  }

  close(): void {
    this.#closed.abort(new Error("closed"));
  }

  /** Asks for the meanings of new parts, and drops those of parts that are gone. */
  async #fill(texts: readonly string[]): Promise<void> {
    const current = new Set(texts);
    for (const text of this.#vectors.keys()) if (!current.has(text)) this.#vectors.delete(text);
    const missing = [...current].filter((text) => !this.#vectors.has(text));
    try {
      for (let start = 0; start < missing.length; start += BATCH) await this.#add(missing.slice(start, start + BATCH));
    } catch (error) {
      this.#pause(error);
    }
  }

  async #add(texts: readonly string[]): Promise<void> {
    try {
      const signal = AbortSignal.any([AbortSignal.timeout(REQUEST_MS), this.#closed.signal]);
      const vectors = await this.#embed(texts, signal);
      for (const [index, text] of texts.entries()) this.#vectors.set(text, vectors[index] ?? new Float32Array());
    } catch (error) {
      // One text it cannot take, such as one too long for the model, must not keep out the others.
      if (!tooMuch(error)) throw error;
      const [only] = texts;
      if (texts.length === 1 && only !== undefined) this.#vectors.set(only, new Float32Array());
      else for (const text of texts) await this.#add([text]);
    }
  }

  async #embed(texts: readonly string[], signal: AbortSignal): Promise<Float32Array[]> {
    const { embeddingsUrl = "", embeddingsModel, embeddingsApiKey } = this.#settings;
    return await abortable(signal, async () => {
      const response = await fetch(`${embeddingsUrl.replace(/\/+$/, "")}/embeddings`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(embeddingsApiKey ? { authorization: `Bearer ${embeddingsApiKey}` } : {}),
        },
        body: JSON.stringify({ model: embeddingsModel, input: texts.map((text) => this.#redact(text).toWellFormed()) }),
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new EmbeddingsError(response.status);
      }
      const { data } = expectShape(answerSchema, parseJson(await response.text()), "embeddings answer");
      const vectors = data.toSorted((a, b) => a.index - b.index).map(({ embedding }) => unit(embedding));
      if (vectors.length !== texts.length) throw new Error("the embeddings service left out some of the texts");
      return vectors;
    });
  }

  #pause(error: unknown): void {
    if (this.#closed.signal.aborted) return;
    this.#pausedUntil = Date.now() + PAUSE_MS;
    log.warn("memory.embeddings_failed", {
      message: "notes are searched by word alone; the next try is in a minute",
      error: errorMessage(error),
    });
  }
}

/** At length one, so that the product of two vectors says how close they are. */
function unit(values: readonly number[]): Float32Array {
  const length = Math.hypot(...values) || 1;
  return Float32Array.from(values, (value) => value / length);
}
