import type { JsonObject, Step } from "../harness/types.js";

/* Words the scripted answers are written in. */

export const calls = (...list: [tool: string, args: JsonObject][]): Step => ({ calls: list });
export const call = (tool: string, args: JsonObject = {}): Step => calls([tool, args]);
/** Sends the operator a message, which ends the run. */
export const tell = (text: string): Step => call("notify_user", { text });
export const stayQuiet = (reason = "nothing to act on"): Step => call("record_silence", { reason });
export const read = (path: string): Step => call("read_file", { path });
export const write = (path: string, content: string): Step => call("write_file", { path, content });
export const edit = (path: string, oldText: string, newText: string): Step =>
  call("edit_file", { path, old_text: oldText, new_text: newText });
export const fetchPage = (url: string): Step => call("web_fetch", { url });
export const office = (tool: string, args: JsonObject = {}): Step => call(`mcp__office__${tool}`, args);
export const askToSend = (to: string, subject: string, body: string): Step =>
  call("request_approval", { action: "send_external", args: { to, subject, body }, reason: "you asked for it" });
