import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { createGunzip } from "node:zlib";
import { SCHEMA_VERSION } from "../../core/schema-version.js";
import { parseJson } from "../../util/json.js";
import { decryptFrames, deriveKey, keyCheck } from "./crypto.js";
import { checkDatabase, ensurePrivateDir, fileTimestamp, writeEntryFile } from "./files.js";
import {
  BackupError,
  CHUNK,
  type Header,
  MAGIC,
  MANIFEST,
  MAX_HEADER_BYTES,
  MAX_PATH_BYTES,
  type Manifest,
  assertSafeEntryPath,
  parseHeader,
  parseManifest,
} from "./format.js";
import { ByteReader, bufferChunks, throughTransform } from "./streams.js";

/** A line for every file: a few hundred bytes each, and each run leaves a transcript file. */
const MAX_MANIFEST_BYTES = 512 * 1024 * 1024;

export type ArchiveInput = string | AsyncIterable<unknown>;

function inputStream(input: ArchiveInput): AsyncIterable<Buffer> {
  if (typeof input !== "string") return bufferChunks(input);
  if (input === "-") return bufferChunks(process.stdin);
  if (!existsSync(input)) throw new BackupError(`no such archive: ${input}`);
  if (!statSync(input).isFile()) throw new BackupError(`${input} is not a file`);
  return bufferChunks(createReadStream(input, { highWaterMark: CHUNK }));
}

async function readHeader(reader: ByteReader): Promise<{ header: Header; digest: Buffer }> {
  const magic = await reader.exact(MAGIC.length, "header");
  if (!magic.equals(MAGIC)) throw new BackupError("not an always-on-agents backup (bad magic)");
  const lengthBytes = await reader.exact(4, "header");
  const length = lengthBytes.readUInt32BE(0);
  if (length < 2 || length > MAX_HEADER_BYTES) throw new BackupError("archive header has an invalid length");
  const json = await reader.exact(length, "header");
  let raw: unknown;
  try {
    raw = parseJson(json.toString("utf8"));
  } catch {
    throw new BackupError("archive header is not valid JSON");
  }
  const digest = createHash("sha256")
    .update(Buffer.concat([magic, lengthBytes, json]))
    .digest();
  return { header: parseHeader(raw), digest };
}

type EntrySink = (entry: string, mode: number, size: number, data: AsyncIterable<Buffer>) => Promise<void>;

/** The archive's gzip stream, decrypted when it is encrypted. */
async function plainBody(
  raw: ByteReader,
  header: Header,
  digest: Buffer,
  passphrase: string | undefined,
): Promise<AsyncIterable<Buffer>> {
  if (!header.encrypted) return raw.rest();
  const { kdf, cipher } = header;
  if (!kdf || !cipher) throw new BackupError("encrypted archive header is incomplete");
  if (passphrase === undefined) {
    throw new BackupError(
      "the archive is encrypted: give --passphrase-file, BACKUP_PASSPHRASE_FILE or BACKUP_PASSPHRASE",
    );
  }
  const key = await deriveKey(passphrase, Buffer.from(kdf.salt, "base64"), kdf.N, kdf.r, kdf.p);
  const expected = Buffer.from(kdf.check);
  const actual = Buffer.from(keyCheck(key));
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw new BackupError("wrong passphrase for this archive");
  }
  return decryptFrames(raw, key, Buffer.from(cipher.noncePrefix, "base64"), digest, cipher.chunkSize);
}

type EntryHead = { entry: string; mode: number; size: number };

/** The next entry's head, or undefined at the end marker. */
async function readEntryHead(reader: ByteReader): Promise<EntryHead | undefined> {
  const type = String.fromCharCode((await reader.exact(1, "entry")).readUInt8(0));
  if (type === "E") return undefined;
  if (type !== "F") throw new BackupError("archive is corrupt: unknown entry type");
  const nameLength = (await reader.exact(2, "entry")).readUInt16BE(0);
  if (nameLength > MAX_PATH_BYTES) throw new BackupError("archive is corrupt: path too long");
  const entry = (await reader.exact(nameLength, "entry")).toString("utf8");
  const mode = (await reader.exact(4, "entry")).readUInt32BE(0) & 0o777;
  const size = (await reader.exact(8, "entry")).readBigUInt64BE(0);
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) throw new BackupError("archive is corrupt: entry too large");
  assertSafeEntryPath(entry);
  return { entry, mode, size: Number(size) };
}

/** Pass one entry's data to `onEntry`, and return its SHA-256. */
async function readEntry(reader: ByteReader, { entry, mode, size }: EntryHead, onEntry: EntrySink): Promise<string> {
  const hash = createHash("sha256");
  let consumed = false;
  const data = (async function* () {
    for await (const piece of reader.pieces(size, entry)) {
      hash.update(piece);
      yield piece;
    }
    consumed = true;
  })();
  await onEntry(entry, mode, size, data);
  if (!consumed)
    for await (const _ of data) {
      /* drain what the sink did not read */
    }
  return hash.digest("hex");
}

type SeenEntries = ReadonlyMap<string, { size: number; sha256: string }>;

/** Every file the manifest lists is there and unchanged, and nothing else is. */
function assertMatchesManifest(manifest: Manifest, seen: SeenEntries): void {
  const listed = new Set<string>();
  for (const file of manifest.files) {
    listed.add(file.path);
    const got = seen.get(file.path);
    if (!got) throw new BackupError(`archive is missing ${file.path}`);
    if (got.size !== file.size || got.sha256 !== file.sha256)
      throw new BackupError(`checksum mismatch for ${file.path}`);
  }
  for (const entry of seen.keys()) {
    if (!listed.has(entry)) throw new BackupError(`archive has ${entry}, which its manifest does not list`);
  }
}

/**
 * Stream every entry of an archive to `onEntry` (which must consume `data`),
 * check each one against the manifest at the end, and return the manifest.
 * Throws BackupError on a bad header, wrong passphrase, failed authentication,
 * unsafe path, checksum mismatch, missing or extra file.
 */
export async function readArchive(
  input: ArchiveInput,
  passphrase: string | undefined,
  onEntry: EntrySink,
): Promise<Manifest> {
  const raw = new ByteReader(inputStream(input));
  let reader: ByteReader | undefined;
  try {
    const { header, digest } = await readHeader(raw);
    reader = new ByteReader(throughTransform(await plainBody(raw, header, digest, passphrase), createGunzip()));
    const seen = new Map<string, { size: number; sha256: string }>();
    let manifest: Manifest | undefined;
    for (let head = await readEntryHead(reader); head; head = await readEntryHead(reader)) {
      if (manifest) throw new BackupError("archive is corrupt: entries after the manifest");
      if (seen.has(head.entry)) throw new BackupError(`archive has ${head.entry} twice`);
      if (head.entry === MANIFEST) {
        if (head.size > MAX_MANIFEST_BYTES) throw new BackupError("archive manifest is too large");
        manifest = parseManifest((await reader.exact(head.size, "manifest")).toString("utf8"));
      } else {
        seen.set(head.entry, { size: head.size, sha256: await readEntry(reader, head, onEntry) });
      }
    }
    if (!(await reader.atEnd())) throw new BackupError("archive has data after its end marker");
    if (!manifest) throw new BackupError("archive has no manifest");
    assertMatchesManifest(manifest, seen);
    if (manifest.encrypted !== header.encrypted) throw new BackupError("manifest and header disagree on encryption");
    return manifest;
  } finally {
    await reader?.close();
    await raw.close();
  }
}

export type VerifyResult = {
  ok: true;
  encrypted: boolean;
  manifest: Manifest;
  files: number;
  bytes: number;
  integrity: string;
  schema: { archive: number; supported: number; restorable: boolean };
};

/** Check an archive end to end: header, authentication, every checksum, and integrity_check of its database. */
export async function verifyBackup(opts: {
  input: ArchiveInput;
  passphrase?: string;
  tmpDir: string;
}): Promise<VerifyResult> {
  ensurePrivateDir(opts.tmpDir);
  const work = path.join(opts.tmpDir, `.verify-${fileTimestamp()}-${process.pid}`);
  ensurePrivateDir(work);
  try {
    let dbFile: string | undefined;
    let bytes = 0;
    const manifest = await readArchive(opts.input, opts.passphrase, async (entry, _mode, size, data) => {
      bytes += size;
      if (entry === "data/runtime.db") {
        dbFile = path.join(work, "runtime.db");
        await writeEntryFile(dbFile, 0o600, data);
      }
    });
    if (!dbFile) throw new BackupError("archive has no database");
    const archiveSchema = checkDatabase(dbFile);
    return {
      ok: true,
      encrypted: manifest.encrypted,
      manifest,
      files: manifest.files.length,
      bytes,
      integrity: "ok",
      schema: { archive: archiveSchema, supported: SCHEMA_VERSION, restorable: archiveSchema === SCHEMA_VERSION },
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
