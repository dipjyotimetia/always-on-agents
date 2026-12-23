import { mkdirSync } from "node:fs";
import type { Config } from "../../core/config.js";
import {
  MODEL_KEY_KINDS,
  type ModelProviderId,
  type ModelProvidersResponse,
  type ModelProviderStatus,
  type SignInProviderId,
} from "../../http/ui/types.js";
import { accessWays, modelChosen } from "../../core/model-choice.js";
import { keyField, keySource } from "../../core/stored-keys.js";
import { errorMessage, InputError } from "../../util/errors.js";
import { log } from "../../ops/log.js";
import { listenForCallback, SIGN_IN_MS } from "./chatgpt-callback.js";
import { chatGptAccount, chatGptSignOut, startSignIn, type Fetcher } from "./chatgpt-auth.js";
import { defaultModel, resolveBrainKind } from "./label.js";
import type { ResolvedBrain } from "../types.js";
import {
  OPENROUTER_KEYS_PAGE,
  openRouterSignedIn,
  openRouterSignOut,
  startOpenRouterSignIn,
} from "./openrouter-auth.js";

/** Signing in to model providers while the agent runs, for the control UI. */

const NAMES: Record<ModelProviderId, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  openrouter: "OpenRouter",
};

/** What makes the agent use a provider by its sign-in, apart from the model. The Agent SDK engine runs Claude only. */
export const SIGN_IN_SETTINGS: Record<SignInProviderId, readonly (readonly [name: string, value: string])[]> = {
  openai: [
    ["OPENAI_AUTH", "chatgpt"],
    ["BRAIN", "openai"],
    ["ENGINE", "native"],
  ],
  openrouter: [
    ["BRAIN", "openrouter"],
    ["ENGINE", "native"],
  ],
};

const isSignIn = (id: ModelProviderId): id is SignInProviderId => id === "openai" || id === "openrouter";

type Stored = { signedIn: boolean; account: string | null; problem: string | null };

function stored(config: Config, id: SignInProviderId): Stored {
  if (id === "openrouter") return { signedIn: openRouterSignedIn(config), account: null, problem: null };
  try {
    const account = chatGptAccount(config.chatgptAuthPath);
    return { signedIn: account?.signedIn ?? false, account: account?.email ?? null, problem: null };
  } catch (error) {
    return { signedIn: false, account: null, problem: errorMessage(error) };
  }
}

/** The provider that answers now, or undefined when the settings name one without a key. */
export function inUse(config: Config): ResolvedBrain | undefined {
  if (config.engine === "claude-agent-sdk") return "anthropic";
  try {
    return resolveBrainKind(config);
  } catch {
    return undefined;
  }
}

function access(config: Config, id: ModelProviderId): ModelProviderStatus["access"] {
  const key = (value: string | undefined) => (value ? "api-key" : "none");
  switch (id) {
    case "anthropic":
      if (config.engine === "claude-agent-sdk" || !config.anthropicApiKey)
        return accessWays(config, id).find((way) => way.engine === "claude-agent-sdk")?.access ?? "none";
      return "api-key";
    case "openai":
      return config.openaiAuth === "chatgpt" ? "sign-in" : key(config.openaiApiKey);
    case "gemini":
      return key(config.geminiApiKey);
    case "openrouter":
      if (config.openrouterApiKey) return "api-key";
      return inUse(config) === "openrouter" || openRouterSignedIn(config) ? "sign-in" : "none";
  }
}

/** Why the agent's main provider cannot answer, when a sign-in would fix that. */
export function signInMissing(config: Config): string | null {
  const id = inUse(config);
  if ((id !== "openai" && id !== "openrouter") || access(config, id) !== "sign-in") return null;
  return stored(config, id).signedIn ? null : NAMES[id];
}

type Pending = {
  busy?: boolean;
  url: string;
  expiresAt: number;
  finish(answer: string): Promise<void>;
  close(): void;
};

export class ModelSignIns {
  readonly #config: Config;
  /** Reaches the providers; tests replace it. */
  readonly fetcher: Fetcher;
  readonly #port: number | undefined;
  readonly #pending = new Map<SignInProviderId, Pending>();
  /** Why the last attempt failed: the browser's return has no other place to say it. */
  readonly #problems = new Map<SignInProviderId, string>();

  constructor(config: Config, opts: { fetcher?: Fetcher; port?: number } = {}) {
    this.#config = config;
    this.fetcher = opts.fetcher ?? fetch;
    this.#port = opts.port;
  }

  view(): ModelProvidersResponse {
    return { providers: this.list(), chosen: modelChosen(this.#config), engine: this.#config.engine };
  }

  list(): ModelProviderStatus[] {
    const config = this.#config;
    const main = inUse(config);
    const status = (id: ModelProviderId): ModelProviderStatus => ({
      id,
      name: NAMES[id],
      inUse: main === id,
      fallback: main !== id && config.engine === "native" && config.brainFallback.includes(id),
      model: defaultModel(config, id),
      access: access(config, id),
      ways: accessWays(config, id).filter(
        ({ access: way }) => way !== "sign-in" || (isSignIn(id) && stored(config, id).signedIn),
      ),
      keys: MODEL_KEY_KINDS.flatMap((kind) => {
        const field = keyField(id, kind);
        return field ? [{ kind, from: keySource(config, field) }] : [];
      }),
      signIn: isSignIn(id) ? this.#signIn(id) : null,
    });
    const rows = [status("anthropic"), status("openai"), status("gemini"), status("openrouter")];
    // The one that answers comes first.
    return rows.toSorted((a, b) => Number(b.inUse) - Number(a.inUse));
  }

  #signIn(id: SignInProviderId): NonNullable<ModelProviderStatus["signIn"]> {
    const { signedIn, account, problem } = stored(this.#config, id);
    const pending = this.#open(id);
    return {
      id,
      signedIn,
      account,
      problem: problem ?? this.#problems.get(id) ?? null,
      pending: pending ? { url: pending.url, expiresAt: new Date(pending.expiresAt).toISOString() } : null,
    };
  }

  #open(id: SignInProviderId): Pending | undefined {
    const pending = this.#pending.get(id);
    if (pending && pending.expiresAt <= Date.now()) {
      this.cancel(id);
      return undefined;
    }
    return pending;
  }

  /** Starts a sign-in, in place of one that was not finished. DONE runs once it has worked. */
  async start(id: SignInProviderId, opts: { newAccount: boolean; done: () => void }): Promise<void> {
    this.cancel(id);
    this.#problems.delete(id);
    const attempt = id === "openai" ? await this.#startChatGpt(opts) : this.#startOpenRouter(opts.done);
    // Another start may have come first while the listener opened.
    this.cancel(id);
    this.#pending.set(id, attempt);
  }

  #startOpenRouter(done: () => void): Pending {
    const { url, finish } = startOpenRouterSignIn(this.#config.openrouterAuthPath, this.fetcher);
    return {
      url,
      expiresAt: Date.now() + SIGN_IN_MS,
      finish: async (code) => {
        await finish(code);
        done();
      },
      close: () => undefined,
    };
  }

  async #startChatGpt({ newAccount, done }: { newAccount: boolean; done: () => void }): Promise<Pending> {
    mkdirSync(this.#config.dataDir, { recursive: true, mode: 0o700 });
    const listener = await listenForCallback(this.#port);
    try {
      const { url, matches, finish } = startSignIn(this.#config.chatgptAuthPath, listener.redirectUri, {
        newAccount,
        fetcher: this.fetcher,
      });
      listener.expect(matches);
      const attempt: Pending = {
        url,
        expiresAt: Date.now() + SIGN_IN_MS,
        finish: async (answer) => {
          const callback = URL.parse(answer);
          if (!callback || !matches(callback))
            throw new InputError("that is not the address this sign-in ends at; it starts with http://127.0.0.1");
          await finish(callback);
          done();
        },
        close: () => {
          listener.close();
        },
      };
      void this.#awaitBrowser(listener.arrived, attempt);
      return attempt;
    } catch (error) {
      listener.close();
      throw error;
    }
  }

  /** The browser runs on this machine, so it came back by itself. */
  async #awaitBrowser(arrived: Promise<URL>, attempt: Pending): Promise<void> {
    try {
      const callback = await arrived;
      if (this.#pending.get("openai") === attempt) await this.finish("openai", callback.toString());
    } catch (error) {
      log.error("model.sign_in_failed", { provider: "openai", error: errorMessage(error) });
    }
  }

  /** ANSWER is the code or the address that the operator pasted. */
  async finish(id: SignInProviderId, answer: string): Promise<void> {
    const pending = this.#open(id);
    if (!pending) throw new InputError("no sign-in is waiting; start it again");
    // The browser and the operator can both bring the answer, and it works once.
    if (pending.busy) throw new InputError("this sign-in is already being finished");
    pending.busy = true;
    try {
      await pending.finish(answer);
    } catch (error) {
      pending.busy = false;
      // A wrong paste leaves the attempt open. The provider's refusal ends it, because a code works once.
      if (!(error instanceof InputError)) {
        this.#problems.set(id, errorMessage(error));
        this.#drop(id, pending);
      }
      throw error;
    }
    this.#problems.delete(id);
    this.#drop(id, pending);
  }

  #drop(id: SignInProviderId, pending: Pending): void {
    pending.close();
    if (this.#pending.get(id) === pending) this.#pending.delete(id);
  }

  cancel(id: SignInProviderId): void {
    const pending = this.#pending.get(id);
    if (pending) this.#drop(id, pending);
  }

  /** Returns what the operator still has to do at the provider, if anything. */
  async signOut(id: SignInProviderId): Promise<string | null> {
    this.cancel(id);
    this.#problems.delete(id);
    if (id === "openrouter") {
      openRouterSignOut(this.#config.openrouterAuthPath);
      return `The key is gone from here. Delete it at OpenRouter too: ${OPENROUTER_KEYS_PAGE}`;
    }
    const problem = await chatGptSignOut(this.#config.chatgptAuthPath, this.fetcher);
    return problem
      ? `The tokens are gone from here, but OpenAI was not told (${problem}). Disconnect always-on-agents in ChatGPT's settings.`
      : null;
  }

  close(): void {
    for (const id of this.#pending.keys()) this.cancel(id);
  }
}
