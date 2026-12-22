import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline/promises";
import {
  chatGptAccount,
  chatGptModels,
  chatGptSignOut,
  startSignIn,
  type ChatGptAccount,
  type Fetcher,
} from "../agent/brains/chatgpt-auth.js";
import { loadConfig, type Config } from "../core/config.js";
import { errorMessage } from "../util/errors.js";
import { envFilePath } from "./env-file.js";
import { applySettings } from "./settings.js";
import { ask, confirm, interactiveTerminal } from "./terminal.js";

const CALLBACK_PATH = "/auth/callback";
const WAIT_MS = 15 * 60_000;

/** A page for the browser once the sign-in is over. TEXT is ours, never what the request held. */
const page = (text: string) => `<!doctype html><meta charset="utf-8"><title>always-on</title><p>${text}</p>`;

export type SignInOptions = { newAccount?: boolean; port?: number; fetcher?: Fetcher; show?: (url: string) => void };

/**
 * Sign in through the operator's browser. OpenAI sends the browser to 127.0.0.1, which is this machine only when
 * the browser runs here or an SSH tunnel leads here. Otherwise the page fails to load, and its address is pasted instead.
 */
export async function signInWithChatGpt(
  config: Pick<Config, "dataDir" | "chatgptAuthPath">,
  options: SignInOptions = {},
): Promise<ChatGptAccount> {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const arrived = Promise.withResolvers<URL>();
  // The attempt needs the listener's port, so the listener comes first and refuses everything until then.
  let matches = (_callback: URL): boolean => false;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const ours = req.method === "GET" && url.pathname === CALLBACK_PATH && matches(url);
    res.writeHead(ours ? 200 : 404, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      connection: "close",
    });
    res.end(page(ours ? "Done here. Go back to the terminal." : "Not found."));
    if (ours) arrived.resolve(url);
  });
  const listen = (port: number) =>
    new Promise<number>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        const address = server.address();
        resolve(typeof address === "object" && address ? address.port : port);
      });
    });
  const wanted = options.port ?? 1455;
  const port = await listen(wanted).catch(() => listen(0));
  const stop = new AbortController();
  const timer = setTimeout(() => arrived.reject(new Error("nobody finished the sign-in within 15 minutes")), WAIT_MS);
  try {
    const attempt = startSignIn(config.chatgptAuthPath, `http://127.0.0.1:${port}${CALLBACK_PATH}`, {
      ...(options.newAccount ? { newAccount: true } : {}),
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    });
    ({ matches } = attempt);
    const show =
      options.show ?? ((url: string) => console.error(`\nOpen this address in a browser and sign in:\n\n${url}\n`));
    show(attempt.url);
    if (interactiveTerminal()) {
      console.error(
        "If the browser runs on another machine, its last page will not load. Copy that page's address and paste it here.",
      );
      void pasted(attempt.matches, stop.signal).then(arrived.resolve, arrived.reject);
    }
    return await attempt.finish(await arrived.promise);
  } finally {
    clearTimeout(timer);
    stop.abort();
    server.close();
  }
}

/** The address pasted by the operator, asked for until it answers this sign-in. */
async function pasted(matches: (callback: URL) => boolean, signal: AbortSignal): Promise<URL> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 0 });
  const closed = Promise.withResolvers<never>();
  rl.once("close", () => closed.reject(new Error("cancelled")));
  try {
    for (;;) {
      const text = (await Promise.race([rl.question("Address: ", { signal }), closed.promise])).trim();
      const url = URL.canParse(text) ? new URL(text) : undefined;
      if (url && matches(url)) return url;
      if (text) console.error("That is not the address this sign-in ends at. It starts with http://127.0.0.1");
    }
  } catch (error) {
    // The browser got here first, so nobody waits for this answer.
    if (signal.aborted) return await new Promise<URL>(() => undefined);
    throw error;
  } finally {
    rl.close();
  }
}

/** The model to use: the configured one when the plan offers it, else the operator's pick, else OpenAI's first. */
export async function chooseChatGptModel(
  config: Pick<Config, "chatgptAuthPath" | "openaiModel">,
  fetcher?: Fetcher,
): Promise<string> {
  const models = await chatGptModels(config.chatgptAuthPath, fetcher);
  const [first] = models;
  if (!first) throw new Error("your ChatGPT plan offers no model to this app");
  if (models.some((model) => model.id === config.openaiModel)) return config.openaiModel;
  if (!interactiveTerminal() || models.length === 1) return first.id;
  console.error("\nWhich model should the agent use?");
  for (const [index, model] of models.entries()) console.error(`  ${index + 1}) ${model.name} (${model.id})`);
  for (;;) {
    const chosen = models[Number((await ask(`Choose 1-${models.length} [1]: `)) || "1") - 1];
    if (chosen) return chosen.id;
  }
}

const who = (account: ChatGptAccount) => account.email ?? "your ChatGPT account";

/** `always-on chatgpt login` */
export async function chatGptLoginCommand(options: { newAccount?: boolean; port: number }): Promise<void> {
  const config = loadConfig();
  if (options.newAccount) await signOut(config);
  const account = await signInWithChatGpt(config, options);
  console.log(`Signed in as ${who(account)}.`);
  const model = await chooseChatGptModel(config);
  const changes = new Map<string, string>();
  if (config.openaiAuth !== "chatgpt") changes.set("OPENAI_AUTH", "chatgpt");
  if (config.brain !== "openai") changes.set("BRAIN", "openai");
  if (config.openaiModel !== model) changes.set("OPENAI_MODEL", model);
  // The Agent SDK runs Claude only.
  if (config.engine !== "native") changes.set("ENGINE", "native");
  if (changes.size === 0) return;
  const list = [...changes].map(([name, value]) => `${name}=${value}`).join(" ");
  const file = envFilePath();
  if (
    file &&
    existsSync(file) &&
    interactiveTerminal() &&
    (await confirm(`Use the plan for the agent now (${list})?`, true))
  ) {
    await applySettings(changes);
  } else console.log(`To use the plan, set: ${list}`);
}

/** `always-on chatgpt status` */
export async function chatGptStatusCommand(): Promise<void> {
  const config = loadConfig();
  const account = chatGptAccount(config.chatgptAuthPath);
  if (!account?.signedIn) {
    console.log("Not signed in. Run: always-on chatgpt login");
    process.exitCode = 1;
    return;
  }
  console.log(`Signed in as ${who(account)}.`);
  const used = config.engine === "native" && config.openaiAuth === "chatgpt";
  console.log(
    used
      ? `The agent's OpenAI calls use this plan, model ${config.openaiModel}.`
      : "The agent does not use it: OPENAI_AUTH is not chatgpt, or ENGINE is not native.",
  );
  for (const model of await chatGptModels(config.chatgptAuthPath)) console.log(`  ${model.id}  ${model.name}`);
}

async function signOut(config: Config): Promise<void> {
  const problem = await chatGptSignOut(config.chatgptAuthPath).catch((error: unknown) => errorMessage(error));
  if (problem) {
    console.error(
      `The tokens here are gone, but OpenAI was not told (${problem}). Disconnect always-on-agents in ChatGPT's settings.`,
    );
  }
}

/** `always-on chatgpt logout` */
export async function chatGptLogoutCommand(): Promise<void> {
  const config = loadConfig();
  await signOut(config);
  console.log("Signed out of ChatGPT.");
  if (config.openaiAuth === "chatgpt")
    console.log(
      "The agent still expects the plan. To use an API key: always-on config set OPENAI_AUTH=api-key OPENAI_API_KEY",
    );
}
