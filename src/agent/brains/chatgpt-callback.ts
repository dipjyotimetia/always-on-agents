import { createServer } from "node:http";

const CALLBACK_PATH = "/auth/callback";
export const SIGN_IN_MS = 15 * 60_000;

/** A page for the browser once the sign-in is over. TEXT is ours, never what the request held. */
const page = (text: string) => `<!doctype html><meta charset="utf-8"><title>Nightporter</title><p>${text}</p>`;

export type CallbackListener = {
  redirectUri: string;
  /** Accept the address that MATCHES. Everything is refused until this is called. */
  expect(matches: (callback: URL) => boolean): void;
  /** The address the browser came back to. Rejects when nobody came in time. */
  arrived: Promise<URL>;
  close(): void;
};

/**
 * Where OpenAI sends the browser: 127.0.0.1, which is this machine only when the browser runs here or an
 * SSH tunnel leads here. Otherwise that page fails to load, and the operator pastes its address instead.
 */
export async function listenForCallback(wanted = 1455): Promise<CallbackListener> {
  const arrived = Promise.withResolvers<URL>();
  // Whoever stops waiting early has no use for the timeout.
  arrived.promise.catch(() => undefined);
  let matches = (_callback: URL): boolean => false;
  const server = createServer((req, res) => {
    const url = URL.parse(req.url ?? "/", "http://127.0.0.1");
    const ours = req.method === "GET" && url?.pathname === CALLBACK_PATH && matches(url);
    res.writeHead(ours ? 200 : 404, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      connection: "close",
    });
    res.end(page(ours ? "Done here. You can close this page and go back to Nightporter." : "Not found."));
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
  const port = await listen(wanted).catch(() => listen(0));
  const timer = setTimeout(
    () => arrived.reject(new Error("nobody finished the sign-in within 15 minutes")),
    SIGN_IN_MS,
  );
  return {
    redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
    expect(next) {
      matches = next;
    },
    arrived: arrived.promise,
    close() {
      clearTimeout(timer);
      server.close();
    },
  };
}
