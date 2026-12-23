import { isRecord, recordOrEmpty, stringField, type JsonObject } from "../util/json.js";

/** What a server sent, as the text the model reads. */

export function resultText(result: unknown): string {
  if (!isRecord(result)) return JSON.stringify(result);
  const { content, contents, structuredContent, messages } = result;
  const parts: string[] = [];
  if (Array.isArray(content)) parts.push(...content.map((block) => blockText(recordOrEmpty(block))));
  if (Array.isArray(contents)) parts.push(...contents.map((item) => resourceText(recordOrEmpty(item))));
  if (Array.isArray(messages)) {
    for (const message of messages.map(recordOrEmpty)) {
      const { role, content: said } = message;
      parts.push(`${role === "assistant" ? "assistant" : "user"}: ${blockText(recordOrEmpty(said))}`);
    }
  }
  const structured = structuredContent === undefined ? "" : JSON.stringify(structuredContent);
  // Servers repeat structured content as text for clients that read only text.
  if (structured && !parts.some((part) => sameJson(part, structured))) parts.push(structured);
  return parts.filter(Boolean).join("\n").trim() || JSON.stringify(result);
}

function sameJson(text: string, json: string): boolean {
  if (!/^\s*[[{]/.test(text)) return text.trim() === json;
  try {
    return JSON.stringify(JSON.parse(text)) === json;
  } catch {
    return false;
  }
}

function blockText(block: JsonObject): string {
  const { type, resource } = block;
  const mime = stringField(block, "mimeType") ?? "unknown type";
  if (type === "image" || type === "audio") {
    return `[${type}: ${mime}, ${bytesOf(stringField(block, "data"))}, not shown]`;
  }
  if (type === "resource_link") {
    const about = [stringField(block, "title") ?? stringField(block, "name"), stringField(block, "description")];
    return `[resource ${stringField(block, "uri") ?? ""}${about
      .filter(Boolean)
      .map((text) => ` - ${text}`)
      .join("")}]`;
  }
  if (type === "resource") return resourceText(recordOrEmpty(resource));
  return stringField(block, "text") ?? (Object.keys(block).length > 0 ? JSON.stringify(block) : "");
}

function resourceText(resource: JsonObject): string {
  const text = stringField(resource, "text");
  if (text !== undefined) return text;
  const blob = stringField(resource, "blob");
  if (blob === undefined) return "";
  const mime = stringField(resource, "mimeType") ?? "unknown type";
  return `[binary resource ${stringField(resource, "uri") ?? ""}: ${mime}, ${bytesOf(blob)}, not shown]`;
}

const bytesOf = (base64 = "") => `${Math.floor((base64.replace(/=+$/, "").length * 3) / 4)} bytes`;
