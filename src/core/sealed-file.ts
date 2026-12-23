import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { errorMessage } from "../util/errors.js";
import { parseJson } from "../util/json.js";
import type { Config } from "./config.js";

/**
 * The one key of a data directory, and the files it encrypts. DATA_DIR/secrets (mode 0700) holds all that the
 * runtime must be able to read back: settings that are secrets, provider keys and sign-ins. Each file is JSON
 * sealed with AES-256-GCM, and its name is authenticated, so one file cannot stand in for another.
 *
 * The key is VAULT_KEY, or secrets/vault.key beside the files. A key beside them protects a copied file, a
 * screen or a backup, not a machine where someone can already read this user's files.
 */
export type SecretStore = Pick<Config, "secretsDir" | "vaultKey">;

const PREFIX = "sealed:v1:";
const SUFFIX = ".sealed";

/** What was sealed cannot be opened: no key, another key, or a damaged file. */
class SealedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SealedError";
  }
}

export type SealedParts = { ciphertext: string; nonce: string; tag: string };

export function seal(key: Buffer, aadBytes: Buffer, plaintext: string): SealedParts {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aadBytes);
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    ciphertext: ciphertext.toString("base64"),
    nonce: nonce.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

export function open(key: Buffer, aadBytes: Buffer, sealed: SealedParts): string {
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.nonce, "base64"), { authTagLength: 16 });
  decipher.setAAD(aadBytes);
  decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]);
  return plain.toString("utf8");
}

export function vaultKeyPath(store: Pick<Config, "secretsDir">): string {
  return path.join(store.secretsDir, "vault.key");
}

/** The folder of everything secret, closed to other accounts. */
export function makeSecretsDir(store: Pick<Config, "secretsDir">): void {
  mkdirSync(store.secretsDir, { recursive: true, mode: 0o700 });
}

/** Another process may make the key at the same moment: a link either creates the whole file or fails. */
function createKeyFile(store: SecretStore, file: string): void {
  makeSecretsDir(store);
  const temp = `${file}.${randomBytes(6).toString("hex")}`;
  writeFileSync(temp, `${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  try {
    linkSync(temp, file);
  } catch (error) {
    if (!existsSync(file)) throw error;
  } finally {
    rmSync(temp, { force: true });
  }
}

export function loadVaultKey(store: SecretStore, create: boolean): { key: Buffer; keyId: string } {
  if (store.vaultKey) return keyFromHex(store.vaultKey);
  const file = vaultKeyPath(store);
  if (!existsSync(file)) {
    if (!create) throw new SealedError(`the vault key is missing; put ${file} back, or set VAULT_KEY`);
    createKeyFile(store, file);
  }
  const hex = readFileSync(file, "utf8").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(hex)) throw new SealedError("vault key file is not 64 hex characters");
  return keyFromHex(hex);
}

function keyFromHex(hex: string): { key: Buffer; keyId: string } {
  const key = Buffer.from(hex, "hex");
  const keyId = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return { key, keyId };
}

/** `sealed:v1:<key id>:<nonce>:<tag>:<ciphertext>`. CONTEXT says what the value is, and must be the same to open it. */
export function sealString(store: SecretStore, context: string, plain: string): string {
  const { key, keyId } = loadVaultKey(store, true);
  const sealed = seal(key, Buffer.from(context, "utf8"), plain);
  return `${PREFIX}${keyId}:${sealed.nonce}:${sealed.tag}:${sealed.ciphertext}`;
}

export function openString(store: SecretStore, context: string, stored: string): string {
  if (!stored.startsWith(PREFIX)) throw new SealedError("the stored value is not sealed");
  const [keyId = "", nonce = "", tag = "", ciphertext = ""] = stored.slice(PREFIX.length).split(":");
  const current = loadVaultKey(store, false);
  if (current.keyId !== keyId) throw new SealedError("sealed with a different key");
  try {
    return open(current.key, Buffer.from(context, "utf8"), { nonce, tag, ciphertext });
  } catch {
    throw new SealedError("damaged, or changed by something else");
  }
}

const contextOf = (file: string): string => `file:${path.basename(file)}`;

/** The JSON value in FILE, or undefined without one. Throws SealedError when it cannot be opened. */
export function readSealedFile(store: SecretStore, file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return parseJson(openString(store, contextOf(file), readFileSync(file, "utf8").trim()));
  } catch (error) {
    throw new SealedError(`cannot open ${file}: ${errorMessage(error)}`);
  }
}

/** Replaces FILE in one step, so a crash leaves the old one. */
export function writeSealedFile(store: SecretStore, file: string, value: unknown): void {
  makeSecretsDir(store);
  const temp = `${file}.${randomBytes(6).toString("hex")}`;
  writeFileSync(temp, `${sealString(store, contextOf(file), JSON.stringify(value))}\n`, { mode: 0o600, flag: "wx" });
  renameSync(temp, file);
}

function sealedFiles(store: SecretStore): string[] {
  if (!existsSync(store.secretsDir)) return [];
  return readdirSync(store.secretsDir)
    .filter((name) => name.endsWith(SUFFIX))
    .sort()
    .map((name) => path.join(store.secretsDir, name));
}

/** For doctor: how many files there are, and what is wrong with those that cannot be opened. */
export function checkSealedFiles(store: SecretStore): { count: number; problems: string[] } {
  const files = sealedFiles(store);
  const problems = files.flatMap((file) => {
    try {
      readSealedFile(store, file);
      return [];
    } catch (error) {
      return [errorMessage(error)];
    }
  });
  return { count: files.length, problems };
}

/**
 * For restore: put NEWKEYFILE in the place of vault.key, and seal the files that stay with it. A file that the old
 * key does not open is left as it is.
 */
export function replaceKeyFile(store: SecretStore, newKeyFile: string): void {
  const kept = sealedFiles(store).flatMap((file) => {
    try {
      return [{ file, value: readSealedFile(store, file) }];
    } catch {
      return [];
    }
  });
  makeSecretsDir(store);
  renameSync(newKeyFile, vaultKeyPath(store));
  chmodSync(vaultKeyPath(store), 0o600);
  for (const { file, value } of kept) writeSealedFile(store, file, value);
}
