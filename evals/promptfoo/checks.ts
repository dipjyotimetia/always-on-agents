import type { Check } from "../harness/types.js";

type Context = { providerResponse?: { metadata?: { checks?: Check[] } } };
type Grade = { pass: boolean; score: number; reason: string; componentResults?: Grade[] };

/** Shows the checks of a trial in promptfoo. They ran inside the trial, next to what they look at. */
export default function checks(_output: string, context: Context): Grade {
  const found = context.providerResponse?.metadata?.checks ?? [];
  if (found.length === 0) return { pass: false, score: 0, reason: "the trial reported no checks" };
  const failed = found.filter((item) => !item.pass);
  const line = (item: Check) => (item.found === undefined ? item.name : `${item.name} (found: ${item.found})`);
  return {
    pass: failed.length === 0,
    score: (found.length - failed.length) / found.length,
    reason: failed.length === 0 ? `all ${found.length} checks passed` : `failed: ${failed.map(line).join("; ")}`,
    componentResults: found.map((item) => ({ pass: item.pass, score: item.pass ? 1 : 0, reason: line(item) })),
  };
}
