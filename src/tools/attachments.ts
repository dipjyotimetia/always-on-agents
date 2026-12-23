import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Config } from "../core/config.js";
import { numberField, stringField } from "../util/json.js";
import { lockWorkspace, writeWorkspaceFile } from "./fs.js";
import { realResolve, within } from "../util/paths.js";
import { textWindow } from "./web.js";

/** An email attachment as its provider serves it. */
export type Attachment = {
  filename: string;
  contentType: string;
  bytes: Uint8Array;
  /** The text the provider extracted, for files such as PDFs. */
  text?: string;
};
export type AttachmentReader = (messageId: string, attachmentId: string, signal: AbortSignal) => Promise<Attachment>;

const FOLDER = "attachments";
const TEXT_TYPE = /^text\/|[/+](json|xml|yaml|csv)\b/i;

/** A saved attachment, wherever its path shows up. */
const SAVED = new RegExp(`\\b${FOLDER}/[0-9a-f]{8}-`);

/**
 * Whether a file tool or command read saved attachments, going by the paths it named and
 * printed. They are a stranger's words in every session, not only the one that saved them.
 */
export function readsAttachments(
  config: Config,
  args: Record<string, unknown>,
  output: string,
  cwd = stringField(args, "cwd") ?? ".",
): boolean {
  const folder = path.join(realResolve(config.workspaceDir), FOLDER);
  if (!existsSync(folder)) return false;
  const from = path.resolve(config.workspaceDir, cwd);
  const named = stringField(args, "path") ?? stringField(args, "file_path") ?? ".";
  const target = realResolve(path.resolve(from, named));
  return (
    within(target, folder) ||
    SAVED.test(target) ||
    SAVED.test(output) ||
    new RegExp(`\\b${FOLDER}\\b`).test(stringField(args, "command") ?? "")
  );
}

/** Save an attachment in the workspace's attachments folder and return its text, if it has any. */
export async function saveAttachment(
  config: Config,
  read: AttachmentReader,
  args: Record<string, unknown>,
  signal: AbortSignal,
): Promise<string> {
  const messageId = stringField(args, "message_id");
  const attachmentId = stringField(args, "attachment_id");
  if (!messageId || !attachmentId) throw new Error("message_id and attachment_id are required");
  const attachment = await read(messageId, attachmentId, signal);
  // The sender chose the name: keep plain characters, and add a prefix so no name hides a file or replaces another email's.
  const safe =
    path
      .basename(attachment.filename.replaceAll("\\", "/"))
      .replace(/[^\p{L}\p{N}._ -]/gu, "_")
      .replace(/^\.+/, "")
      .slice(-100) || "attachment";
  const prefix = createHash("sha256").update(`${messageId}\n${attachmentId}`).digest("hex").slice(0, 8);
  const file = await lockWorkspace(config, () =>
    writeWorkspaceFile(config, path.join(FOLDER, `${prefix}-${safe}`), attachment.bytes, 0o600),
  );
  const text =
    attachment.text ??
    (TEXT_TYPE.test(attachment.contentType) ? Buffer.from(attachment.bytes).toString("utf8") : undefined);
  return [
    `Saved ${file} (${attachment.contentType || "unknown type"}, ${attachment.bytes.byteLength} bytes)`,
    text === undefined
      ? "No text could be read from it."
      : textWindow(text, numberField(args, "offset") ?? 0, config.maxToolOutputBytes),
  ].join("\n\n");
}
