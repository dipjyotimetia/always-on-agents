import type { SuspicionFlag, ToolCallOutcome, ToolCallShow } from "../../../src/http/ui/types.js";
import type { Tone } from "./format.js";
import { decidedBy } from "./describe-call.js";

/** Audit entries in words. Pure. */

const WORDS: Readonly<Record<string, string>> = {
  "approval.approve": "Approved a call",
  "approval.deny": "Denied a call",
  "rule.add": "Added a rule",
  "rule.remove": "Removed a rule",
  "rule.used": "Ran a call a rule allows",
  "routine.save": "Saved a routine",
  "routine.delete": "Deleted a routine",
  "routine.pause": "Paused a routine",
  "routine.resume": "Resumed a routine",
  "routine.run": "Ran a routine now",
  "agent.stop": "Stopped the agent",
  "agent.resume": "Resumed the agent",
  "task.stop": "Stopped a background task",
  "run.stop": "Stopped a run",
  "event.retry": "Tried an event again",
  "delivery.retry": "Sent a message again",
  "delivery.sent": "Said a message arrived",
  "delivery.missing": "Said a message did not arrive",
  "memory.edit": "Edited a memory file",
  "memory.remove": "Deleted a memory file",
  "alerts.on": "Turned on alerts",
  "alerts.off": "Turned off alerts",
  "model.use": "Changed the model",
  "model.reset": "Went back to the model in the settings",
  "model.key_set": "Saved a key",
  "model.key_remove": "Removed a key",
  "model.sign_in": "Signed in to a provider",
  "model.sign_out": "Signed out of a provider",
  "session.untaint": "Cleared an untrusted mark",
  "skill.approve": "Approved a skill",
  "skill.reject": "Rejected a skill",
  "operator.sign_in": "Signed in",
  "operator.sign_out_all": "Signed everyone out",
  "operator.password_set": "Set the password",
  "wallet.fund": "Added funds",
  "wallet.transfer": "Moved funds",
  "goal.status": "Changed a goal",
  "outreach.reopen": "Reopened a topic",
  "mcp.save": "Saved an MCP server",
  "mcp.delete": "Deleted an MCP server",
  "mcp.sign_in": "Signed in to an MCP server",
  "mcp.answer": "Answered an MCP server",
  "mcp.start": "Started an MCP server",
  "browser.take_over": "Took over the browser",
  "browser.hand_back": "Handed the browser back",
  "browser.open": "Opened a page",
  "browser.close": "Closed a tab",
  "vault.put": "Sealed a secret",
  "vault.retire": "Retired a secret",
  "vault.reveal": "Revealed a secret",
  "webhook.save": "Saved a webhook",
  "webhook.remove": "Removed a webhook",
  "timer.cancel": "Cancelled a timer",
  "checkpoint.rollback": "Restored files",
  "tool_log.prune": "Dropped old tool calls",
};

/** What happened, in words; an action without words of its own is spelled out from its name. */
export function auditWords(action: string): string {
  const known = WORDS[action];
  if (known) return known;
  const text = action.replace(/[._]/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function actorName(actor: string): string {
  const name = decidedBy(actor);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export const FLAG_WORDS: Record<SuspicionFlag, string> = {
  blocked_command: "always-refused command",
  hostile_command: "command attackers use",
  credentials: "tried credential files",
  private_address: "tried a private address",
  secret_untrusted: "secret, after reading untrusted content",
  repeated_denials: "many refusals in a row",
  planted_text: "result holds planted instructions",
};

export const OUTCOMES: Record<ToolCallOutcome, { label: string; tone: Tone }> = {
  ok: { label: "ran", tone: "neutral" },
  failed: { label: "failed", tone: "bad" },
  denied: { label: "refused", tone: "warn" },
  waiting: { label: "asked you", tone: "neutral" },
  stopped: { label: "cut off", tone: "neutral" },
};

export const SHOW_LABELS: Record<ToolCallShow, string> = { all: "All", flagged: "Suspicious", denied: "Refused" };
