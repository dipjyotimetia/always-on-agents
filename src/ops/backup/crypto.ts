import { createCipheriv, createDecipheriv, createHmac, scrypt } from "node:crypto";
import { closeSync, fstatSync, openSync } from "node:fs";
import { errorMessage } from "../../util/errors.js";
import { BackupError } from "./format.js";
import { type ByteReader, readExactly } from "./streams.js";

const TAG_BYTES = 16;

export async function deriveKey(passphrase: string, salt: Buffer, N: number, r: number, p: number): Promise<Buffer> {
  return await new Promise<Buffer>((resolve, reject) => {
    scrypt(passphrase.normalize("NFKC"), salt, 32, { N, r, p, maxmem: 256 * N * r + 1024 * 1024 }, (error, key) => {
      if (error) reject(error);
      else resolve(key);
    });
  });
}

export function keyCheck(key: Buffer): string {
  return createHmac("sha256", key).update("nightporter backup key check").digest("base64").slice(0, 22);
}

function frameNonce(prefix: Buffer, counter: number): Buffer {
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce, 0, 0, 8);
  nonce.writeUInt32BE(counter, 8);
  return nonce;
}

function frameAad(headerDigest: Buffer, counter: number, final: boolean): Buffer {
  const aad = Buffer.alloc(headerDigest.length + 5);
  headerDigest.copy(aad, 0);
  aad.writeUInt32BE(counter, headerDigest.length);
  aad.writeUInt8(final ? 1 : 0, headerDigest.length + 4);
  return aad;
}

function sealFrame(
  key: Buffer,
  prefix: Buffer,
  digest: Buffer,
  counter: number,
  final: boolean,
  plain: Buffer,
): Buffer {
  if (counter > 0xffff_ffff) throw new BackupError("archive too large for one key");
  const cipher = createCipheriv("aes-256-gcm", key, frameNonce(prefix, counter));
  cipher.setAAD(frameAad(digest, counter, final));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  const head = Buffer.alloc(5);
  head.writeUInt32BE(plain.length, 0);
  head.writeUInt8(final ? 1 : 0, 4);
  return Buffer.concat([head, body, cipher.getAuthTag()]);
}

export async function* encryptFrames(
  source: AsyncIterable<Buffer>,
  key: Buffer,
  prefix: Buffer,
  digest: Buffer,
  chunkSize: number,
): AsyncGenerator<Buffer> {
  let pending: Buffer = Buffer.alloc(0);
  let counter = 0;
  for await (const chunk of source) {
    pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
    // Keep at least one byte back so the last frame is always the one marked final.
    while (pending.length > chunkSize) {
      yield sealFrame(key, prefix, digest, counter, false, pending.subarray(0, chunkSize));
      pending = pending.subarray(chunkSize);
      counter += 1;
    }
  }
  yield sealFrame(key, prefix, digest, counter, true, pending);
}

export async function* decryptFrames(
  reader: ByteReader,
  key: Buffer,
  prefix: Buffer,
  digest: Buffer,
  chunkSize: number,
): AsyncGenerator<Buffer> {
  for (let counter = 0; ; counter += 1) {
    if (counter > 0xffff_ffff) throw new BackupError("archive has too many frames");
    const head = await reader.exact(5, "encrypted frame");
    const length = head.readUInt32BE(0);
    const flag = head.readUInt8(4);
    if (length > chunkSize || flag > 1) throw new BackupError("archive is corrupt: bad encrypted frame header");
    const sealed = await reader.exact(length + TAG_BYTES, "encrypted frame");
    const decipher = createDecipheriv("aes-256-gcm", key, frameNonce(prefix, counter));
    decipher.setAAD(frameAad(digest, counter, flag === 1));
    decipher.setAuthTag(sealed.subarray(length));
    let plain: Buffer;
    try {
      plain = Buffer.concat([decipher.update(sealed.subarray(0, length)), decipher.final()]);
    } catch {
      throw new BackupError("archive failed authentication: it was modified or is corrupt");
    }
    yield plain;
    if (flag === 1) {
      if (!(await reader.atEnd())) throw new BackupError("archive has data after its final frame");
      return;
    }
  }
}

/** A passphrase from --passphrase-file, BACKUP_PASSPHRASE_FILE or BACKUP_PASSPHRASE. Never from argv. */
export function readPassphrase(file: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { BACKUP_PASSPHRASE_FILE: envFile, BACKUP_PASSPHRASE: envValue } = env;
  const source = file ?? envFile;
  if (source) {
    let text: string;
    try {
      text = readTextFile(source);
    } catch (error) {
      throw new BackupError(`cannot read the passphrase file ${source}: ${errorMessage(error)}`);
    }
    const value = text.replace(/\r?\n$/, "");
    if (!value) throw new BackupError(`the passphrase file ${source} is empty`);
    return value;
  }
  return envValue ? envValue : undefined;
}

const MIN_PASSPHRASE = 12;

export function assertPassphrase(passphrase: string | undefined): void {
  if (passphrase !== undefined && passphrase.length < MIN_PASSPHRASE)
    throw new BackupError(`the backup passphrase must be at least ${MIN_PASSPHRASE} characters`);
}

/** Why the settings give no passphrase that a backup can use. Undefined also when they give none. */
export function passphraseProblem(): string | undefined {
  try {
    assertPassphrase(readPassphrase(undefined));
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

function readTextFile(file: string): string {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    if (size > 4096) throw new BackupError("passphrase file is larger than 4 KiB");
    return Buffer.concat([...readExactly(fd, size, file)]).toString("utf8");
  } finally {
    closeSync(fd);
  }
}
