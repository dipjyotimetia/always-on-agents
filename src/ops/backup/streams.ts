import { once } from "node:events";
import { readSync } from "node:fs";
import type { Transform } from "node:stream";
import { BackupError, CHUNK } from "./format.js";

/** Run an async iterable through a zlib transform, as an async iterable. Errors on either side propagate. */
export async function* throughTransform(source: AsyncIterable<Buffer>, transform: Transform): AsyncGenerator<Buffer> {
  const abort = new AbortController();
  const pump = (async () => {
    try {
      for await (const chunk of source) {
        if (!transform.write(chunk)) await once(transform, "drain", { signal: abort.signal });
      }
      transform.end();
    } catch (error) {
      if (!abort.signal.aborted) transform.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  })();
  try {
    for await (const chunk of transform) yield toBuffer(chunk);
  } finally {
    abort.abort();
    transform.destroy();
    await pump;
  }
}

function toBuffer(chunk: unknown): Buffer {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (typeof chunk === "string") return Buffer.from(chunk);
  throw new BackupError("unexpected chunk type in stream");
}

export async function* bufferChunks(source: AsyncIterable<unknown>): AsyncGenerator<Buffer> {
  for await (const chunk of source) yield toBuffer(chunk);
}

/** Pull-based reader over an async iterable of buffers. */
export class ByteReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;

  constructor(source: AsyncIterable<Buffer>) {
    this.iterator = source[Symbol.asyncIterator]();
  }

  private async fill(n: number): Promise<boolean> {
    while (this.buffer.length < n && !this.ended) {
      const next = await this.iterator.next();
      if (next.done) this.ended = true;
      else if (next.value.length > 0) {
        this.buffer = this.buffer.length === 0 ? next.value : Buffer.concat([this.buffer, next.value]);
      }
    }
    return this.buffer.length >= n;
  }

  async exact(n: number, what: string): Promise<Buffer> {
    if (!(await this.fill(n))) throw new BackupError(`archive is truncated (reading ${what})`);
    const out = this.buffer.subarray(0, n);
    this.buffer = this.buffer.subarray(n);
    return out;
  }

  async atEnd(): Promise<boolean> {
    return !(await this.fill(1));
  }

  /** The next `n` bytes, in pieces, without holding them all. */
  async *pieces(n: number, what: string): AsyncGenerator<Buffer> {
    let remaining = n;
    while (remaining > 0) {
      if (!(await this.fill(1))) throw new BackupError(`archive is truncated (reading ${what})`);
      const take = Math.min(remaining, this.buffer.length, CHUNK);
      const out = this.buffer.subarray(0, take);
      this.buffer = this.buffer.subarray(take);
      remaining -= take;
      yield out;
    }
  }

  /** Everything that is left. */
  async *rest(): AsyncGenerator<Buffer> {
    while (await this.fill(1)) {
      const out = this.buffer;
      this.buffer = Buffer.alloc(0);
      yield out;
    }
  }

  async close(): Promise<void> {
    await this.iterator.return?.();
  }
}

/** Read exactly `size` bytes of an open file, or fail if it shrank. */
export function* readExactly(fd: number, size: number, entry: string): Generator<Buffer> {
  let offset = 0;
  while (offset < size) {
    const buffer = Buffer.alloc(Math.min(CHUNK, size - offset));
    const n = readSync(fd, buffer, 0, buffer.length, offset);
    if (n === 0) throw new BackupError(`${entry} changed while it was being backed up; run the backup again`);
    offset += n;
    yield n === buffer.length ? buffer : buffer.subarray(0, n);
  }
}
