import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Config } from "../core/config.js";
import type { Db } from "../core/db.js";
import type { AlertsView } from "../http/ui/types.js";
import { pendingApprovalIds } from "../permissions/defer.js";
import { errorMessage, InputError } from "../util/errors.js";
import { tryParseJson } from "../util/json.js";
import { log } from "./log.js";

/**
 * Tells the operator's phones and computers that an approval waits, over Web Push (RFC 8030, signed as in
 * RFC 8292). A push carries no content at all: Apple, Google, Mozilla or Microsoft pass it on and learn only
 * that there was one. The page's service worker (ui/src/sw.ts) then asks this server what waits.
 */

const MAX_DEVICES = 20;
const CHECK_MS = 2_000;
/** An approval waits a day; a push that comes later has nothing to say. */
const TTL_SECONDS = 24 * 60 * 60;
/** Apple refuses tokens valid for more than a day, and asks not to renew one more than once an hour. */
const TOKEN_SECONDS = 12 * 60 * 60;
const RETRY_AFTER_MS: readonly number[] = [2_000, 15_000];
const TIMEOUT_MS = 10_000;
/** Push services want a way to reach whoever wrote the sender. It is the project, never the operator. */
const CONTACT = "https://github.com/dipjyotimetia/always-on-agents";

/** The push services of the browsers. The address comes from a browser, so nothing else is ever called. */
const PUSH_HOSTS =
  /^(?:fcm\.googleapis\.com|(?:[\w-]+\.)+push\.apple\.com|(?:[\w-]+\.)*push\.services\.mozilla\.com|(?:[\w-]+\.)+notify\.windows\.com)$/;

const deviceSchema = z.object({
  endpoint: z.string(),
  label: z.string(),
  addedAt: z.string(),
  /** Why the last alert did not go out; null once one did. */
  problem: z.string().nullable(),
});
const fileSchema = z.object({
  key: z.object({ kty: z.literal("EC"), crv: z.literal("P-256"), x: z.string(), y: z.string(), d: z.string() }),
  devices: z.array(deviceSchema),
});
type Device = z.infer<typeof deviceSchema>;
type Stored = z.infer<typeof fileSchema>;

type Sent = { ok: true } | { ok: false; gone: boolean; message: string };

/** Names a device without giving away its address, which is all it takes to reach it. The page computes the same. */
const idOf = (endpoint: string): string => createHash("sha256").update(endpoint).digest("hex").slice(0, 16);
const base64url = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

export class PushAlerts {
  private readonly file: string;
  private readonly fetcher: typeof fetch;
  private readonly tokens = new Map<string, { value: string; expires: number }>();

  constructor(config: Pick<Config, "pushPath">, fetcher: typeof fetch = fetch) {
    this.file = config.pushPath;
    this.fetcher = fetcher;
  }

  view(): AlertsView {
    const { key, devices } = this.load();
    return {
      publicKey: publicKey(key),
      devices: devices.map(({ endpoint, ...device }) => ({ id: idOf(endpoint), ...device })),
    };
  }

  add(endpoint: string, label: string): void {
    const url = URL.parse(endpoint);
    if (url?.protocol !== "https:" || url.port || url.username || !PUSH_HOSTS.test(url.hostname))
      throw new InputError("this browser uses a push service that is not supported");
    const stored = this.load();
    const others = stored.devices.filter((device) => device.endpoint !== endpoint);
    if (others.length >= MAX_DEVICES) throw new InputError(`at most ${MAX_DEVICES} devices; remove one first`, 409);
    this.save({
      ...stored,
      devices: [...others, { endpoint, label, addedAt: new Date().toISOString(), problem: null }],
    });
  }

  /** The label of the device that was removed. */
  remove(id: string): string {
    const { label } = this.find(id);
    this.forget(id);
    return label;
  }

  async test(id: string): Promise<{ ok: boolean; message: string }> {
    const device = this.find(id);
    const sent = await this.send(device);
    this.settle(device, sent);
    return sent.ok ? { ok: true, message: `Alert sent to ${device.label}` } : { ok: false, message: sent.message };
  }

  /** Alert every device. A device that is gone for good is forgotten. */
  async alertAll(signal?: AbortSignal): Promise<void> {
    await Promise.all(
      this.load().devices.map(async (device) => {
        const sent = await this.send(device, signal);
        if (signal?.aborted) return;
        this.settle(device, sent);
        if (!sent.ok) log.warn("push.failed", { device: device.label, gone: sent.gone, error: sent.message });
      }),
    );
  }

  /** Watches for new approvals, whichever process stored them, until the signal aborts. */
  async watch(db: Db, signal: AbortSignal): Promise<void> {
    let known = new Set(pendingApprovalIds(db));
    const sending = new Set<Promise<void>>();
    while (!signal.aborted) {
      const pending = pendingApprovalIds(db);
      const isNew = pending.some((id) => !known.has(id));
      known = new Set(pending);
      if (isNew && existsSync(this.file)) {
        // Not awaited: a push service that is slow must not delay the alert for the next approval.
        const task = this.alertAll(signal)
          .catch((error: unknown) => log.warn("push.failed", { error: errorMessage(error) }))
          .finally(() => sending.delete(task));
        sending.add(task);
      }
      await delay(CHECK_MS, undefined, { signal }).catch((error: unknown) => {
        if (!signal.aborted) throw error;
      });
    }
    await Promise.all(sending);
  }

  private async send(device: Device, signal?: AbortSignal): Promise<Sent> {
    for (let attempt = 0; ; attempt++) {
      const { retry, ...sent } = await this.post(device.endpoint, signal);
      const wait = RETRY_AFTER_MS[attempt];
      if (sent.ok || !retry || wait === undefined || signal?.aborted) return sent;
      await delay(wait, undefined, signal ? { signal } : {}).catch(() => {});
    }
  }

  private async post(endpoint: string, signal?: AbortSignal): Promise<Sent & { retry?: boolean }> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    const { origin, hostname } = new URL(endpoint);
    try {
      const response = await this.fetcher(endpoint, {
        method: "POST",
        headers: {
          authorization: this.authorization(origin),
          ttl: String(TTL_SECONDS),
          urgency: "high",
          topic: "approvals",
        },
        redirect: "error",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      await response.body?.cancel();
      if (response.ok) return { ok: true };
      if (response.status === 404 || response.status === 410)
        return { ok: false, gone: true, message: "this device no longer takes alerts; turn them on again there" };
      return {
        ok: false,
        gone: false,
        retry: response.status === 429 || response.status >= 500,
        message: `${hostname} answered HTTP ${response.status}`,
      };
    } catch (error) {
      return { ok: false, gone: false, retry: true, message: `could not reach ${hostname}: ${errorMessage(error)}` };
    }
  }

  private settle(device: Device, sent: Sent): void {
    const id = idOf(device.endpoint);
    if (!sent.ok && sent.gone) return this.forget(id);
    const problem = sent.ok ? null : sent.message;
    // Read again: the list may have changed while the push was on its way.
    const stored = this.load();
    const now = stored.devices.find((item) => idOf(item.endpoint) === id);
    if (!now || now.problem === problem) return;
    now.problem = problem;
    this.save(stored);
  }

  private forget(id: string): void {
    const stored = this.load();
    this.save({ ...stored, devices: stored.devices.filter((device) => idOf(device.endpoint) !== id) });
  }

  private find(id: string): Device {
    const device = this.load().devices.find((item) => idOf(item.endpoint) === id);
    if (!device) throw new InputError("unknown device", 404);
    return device;
  }

  private authorization(origin: string): string {
    const now = Math.floor(Date.now() / 1000);
    const { key } = this.load();
    const id = `${key.x} ${origin}`;
    let token = this.tokens.get(id);
    if (!token || token.expires - now < 60 * 60) {
      const expires = now + TOKEN_SECONDS;
      const claims = `${base64url({ typ: "JWT", alg: "ES256" })}.${base64url({ aud: origin, exp: expires, sub: CONTACT })}`;
      const signature = sign("sha256", Buffer.from(claims), {
        key: createPrivateKey({ key, format: "jwk" }),
        dsaEncoding: "ieee-p1363",
      });
      token = { value: `${claims}.${signature.toString("base64url")}`, expires };
      this.tokens.set(id, token);
    }
    return `vapid t=${token.value}, k=${publicKey(key)}`;
  }

  /** The key pair is made on first use. Browsers tie a device to it, so losing it means turning alerts on again. */
  private load(): Stored {
    if (existsSync(this.file)) {
      const parsed = fileSchema.safeParse(tryParseJson(readFileSync(this.file, "utf8")));
      if (parsed.success) return parsed.data;
      log.warn("push.file_unreadable", { file: this.file });
    }
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const stored = fileSchema.parse({ key: privateKey.export({ format: "jwk" }), devices: [] });
    this.save(stored);
    return stored;
  }

  private save(stored: Stored): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${randomBytes(6).toString("hex")}`;
    writeFileSync(temp, `${JSON.stringify(stored, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, this.file);
  }
}

/** The uncompressed point, as pushManager.subscribe and the vapid header take it. */
function publicKey(key: Stored["key"]): string {
  return Buffer.concat([Buffer.from([4]), Buffer.from(key.x, "base64url"), Buffer.from(key.y, "base64url")]).toString(
    "base64url",
  );
}
