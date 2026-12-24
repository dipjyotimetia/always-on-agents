import { createInterface } from "node:readline/promises";

export function interactiveTerminal(): boolean {
  return process.stdin.isTTY && process.stderr.isTTY;
}

/** A line on stderr that is no error: on a terminal Bun prints console.error in red. */
export function tell(line: string): void {
  process.stderr.write(`${line}\n`);
}

/** One question on stderr, so stdout stays clean for the result. */
export async function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true, historySize: 0 });
  const abort = new AbortController();
  // Without this, Ctrl-C or Ctrl-D would leave the question unanswered and exit as if all went well.
  rl.once("close", () => abort.abort(new Error("cancelled")));
  try {
    return (await rl.question(question, { signal: abort.signal })).trim();
  } catch {
    throw new Error("cancelled");
  } finally {
    rl.close();
  }
}

export async function confirm(question: string, fallback: boolean): Promise<boolean> {
  for (;;) {
    const answer = (await ask(`${question} [${fallback ? "Y/n" : "y/N"}] `)).toLowerCase();
    if (!answer) return fallback;
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
  }
}
