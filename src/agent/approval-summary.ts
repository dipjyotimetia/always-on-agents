import type { Db } from "../core/db.js";
import { describeRoutineRequest } from "../timers/routine-request.js";
import { BROWSER_TOOLS } from "../tools/browser.js";
import { splitSeen } from "../tools/seen-files.js";
import { stringField } from "../util/json.js";
import { argText } from "./catalog/define.js";

/** What an approval message says about a call, with what the operator should know before deciding. */
export function approvalSummary(db: Db, name: string, args: Record<string, unknown>, tainted: boolean): string {
  if (name !== "save_routine") {
    const { args: asked, seen } = splitSeen(name, args);
    return `${summarizeArgs(name, asked)}${seen ? `\non these files: ${seen.files}` : ""}`;
  }
  const origin = tainted
    ? "Careful: this conversation has read untrusted content, which may have shaped this routine.\n"
    : "";
  return clip(`${origin}${describeRoutineRequest(db, args)}`, 1800);
}

/** Cut a request for a message, and say so: what is missing may be the part that matters. */
export function clip(text: string, max: number): string {
  return text.length > max
    ? `${text.slice(0, max)}\n[cut: ${text.length - max} more characters; read the full request before you approve]`
    : text;
}

function summarizeArgs(name: string, args: Record<string, unknown>): string {
  if (name === "run_command") {
    const cwd = stringField(args, "cwd");
    return `${clip(`$ ${argText(args, "command")}`, 1500)}${cwd ? `\nin ${cwd}` : ""}`;
  }
  if (name === "write_file") return `write ${argText(args, "path")} (${argText(args, "content").length} chars)`;
  if (name === "edit_file") return `edit ${argText(args, "path")}`;
  if (name === "outline_file") return `outline ${argText(args, "path")}`;
  if (name === "web_fetch") return `GET ${argText(args, "url")}`;
  const page = stringField(args, "page");
  if (name === "browser_handover") {
    return `Your turn in the agent's browser: ${argText(args, "reason")}${page ? `\non ${page}` : ""}\nOpen Browser in the control UI, do the step, then approve.`.slice(
      0,
      1500,
    );
  }
  if (BROWSER_TOOLS.has(name) && page !== undefined) {
    const { page: _page, element: _element, ref: _ref, ...rest } = args;
    const what = stringField(args, "element");
    const more = Object.keys(rest).length > 0 ? ` with ${JSON.stringify(rest)}` : "";
    return clip(`${name.replace("browser_", "")}${what ? ` ${what}` : ""}${more}\non ${page}`, 1500);
  }
  return clip(JSON.stringify(args), 1500);
}
